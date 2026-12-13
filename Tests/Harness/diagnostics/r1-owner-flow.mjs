import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DiagnosticsR1Projection } from '../../../src/harness/diagnostics/r1-projection.mjs';
import { DiagnosticsR1Transport, parseDiagnosticsJSON } from '../../../src/harness/diagnostics/r1-transport.mjs';
import { previewBytes } from '../../../src/harness/diagnostics/service.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const fail = () => { throw new Error('diagnostics fixture rejected'); };
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export async function runDiagnosticsR1Flow(input, fetchImpl = fetch) {
  const fields = ['base_url','bearer','other_bearer','environment_id','principal_id','other_principal_id'];
  if (!input || Object.getPrototypeOf(input) !== Object.prototype || Object.keys(input).length !== fields.length || fields.some(k => !Object.hasOwn(input,k)) ||
      ![input.environment_id,input.principal_id,input.other_principal_id].every(x => typeof x === 'string' && UUID.test(x)) ||
      input.principal_id === input.other_principal_id || ![input.bearer,input.other_bearer].every(x => typeof x === 'string' && /^[\x21-\x7e]{32,2048}$/.test(x)) ||
      input.bearer === input.other_bearer || typeof fetchImpl !== 'function') fail();
  const base = new URL(input.base_url);
  if (base.protocol !== 'http:' || base.hostname !== '127.0.0.1' || base.username || base.password || base.pathname !== '/' || base.search || base.hash || !base.port) fail();
  const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), 20_000);
  const scope = { principal_id:input.principal_id, environment_id:input.environment_id };
  const { bearer, other_bearer: otherBearer } = input;
  const projection = new DiagnosticsR1Projection(scope);
  let freshClient;
  const transport = new DiagnosticsR1Transport({baseURL:base.href,bearer,environmentId:input.environment_id,fetchImpl,
    onRevoked:() => { projection.discard(scope); freshClient?.discard(scope); }});
  const foreign = new DiagnosticsR1Transport({baseURL:base.href,bearer:otherBearer,environmentId:input.environment_id,fetchImpl});
  const post = async (path, body) => {
    const headers = {authorization:`Bearer ${bearer}`,accept:'application/json'};
    if (body !== undefined) headers['content-type'] = 'application/json';
    const response = await fetchImpl(new URL(path,base),{method:'POST',redirect:'error',cache:'no-store',signal:controller.signal,
      headers, body:body === undefined ? undefined : JSON.stringify(body)});
    if (response.status !== 204) { await response.body?.cancel(); fail(); }
    await response.body?.cancel();
  };
  const denied = async promise => { try { await promise; } catch (error) { if (error.status === 403) return; } fail(); };
  let stream, replay;
  try {
    const first = await transport.snapshot({pageSize:1,signal:controller.signal});
    if (first.data?.revision !== 1 || first.data?.as_of_seq !== 2 || !first.data?.next_cursor || first.data.components?.length !== 1) fail();
    projection.begin(first,scope);
    if (!equal(projection.read(scope),{revision:0,seq:0,components:[]})) fail();
    await denied(foreign.snapshot({cursor:first.data.next_cursor,pageSize:1,signal:controller.signal}));
    // Resolve headers before the fixture advances: this is the watcher barrier.
    stream = await transport.openStream({afterSeq:2,signal:controller.signal});
    await post('/__fixture/diagnostics/advance');
    const event = await stream.next();
    if (event?.seq !== 4) fail();
    await stream.close(); stream = undefined;
    projection.applyStreamEvent(first.data.as_of_seq,event,scope);
    if (!equal(projection.read(scope),{revision:0,seq:0,components:[]})) fail();
    const second = await transport.snapshot({cursor:first.data.next_cursor,pageSize:1,signal:controller.signal});
    if (second.data?.next_cursor !== undefined || second.data?.components?.length !== 1) fail();
    projection.append(second,first.data.next_cursor,scope);
    const reconstructed = projection.read(scope);
    const expected = [{component_id:'bridge',state:'unavailable',code:'AUTH_INVALID'}, {component_id:'runtime',state:'degraded',code:'DEGRADED'}];
    if (reconstructed.revision !== 1 || reconstructed.seq !== 4 || !equal(reconstructed.components,expected)) fail();
    replay = await transport.openStream({afterSeq:2,signal:controller.signal});
    const repeated = await replay.next();
    await replay.close(); replay = undefined;
    if (!equal(repeated,event)) fail();
    projection.applyStreamEvent(first.data.as_of_seq,repeated,scope);
    if (!equal(projection.read(scope),reconstructed)) fail();
    const fresh = await transport.snapshot({pageSize:1,signal:controller.signal});
    if (fresh.data?.revision !== 3 || fresh.data?.as_of_seq !== 4 || !fresh.data?.next_cursor) fail();
    freshClient = new DiagnosticsR1Projection(scope); freshClient.begin(fresh,scope);
    const freshSecond = await transport.snapshot({cursor:fresh.data.next_cursor,pageSize:1,signal:controller.signal});
    freshClient.append(freshSecond,fresh.data.next_cursor,scope);
    const final = freshClient.read(scope);
    if (final.revision !== 3 || final.seq !== 4 || !equal(final.components,reconstructed.components)) fail();
    const query = includeLogs => transport.querySnapshot({includeLogs,maxBytes:1024,signal:controller.signal});
    const normal = await query(false);
    const omitted = await query(true);
    const retried = await query(true);
    const preview = previewBytes(omitted.report);
    if (normal.truncated || !omitted.truncated || normal.report_id === omitted.report_id ||
        !equal(omitted, retried) || !preview.equals(previewBytes(normal.report)) ||
        !equal(omitted.report.components, final.components) || omitted.report.correlation_ids.length !== 0) fail();
    await post('/__fixture/diagnostics/approve', {
      report_id:omitted.report_id, sha256:createHash('sha256').update(preview).digest('hex'), size_bytes:preview.length,
    });
    await post('/__fixture/diagnostics/revoke');
    await denied(query(false));
    await denied(transport.snapshot({pageSize:1,signal:controller.signal}));
    for (const client of [projection, freshClient]) {
      const forbidden = [
        () => client.read(scope),
        () => client.begin(first,scope),
        () => client.append(second,first.data.next_cursor,scope),
        () => client.applyStreamEvent(first.data.as_of_seq,event,scope),
      ];
      for (const operation of forbidden) {
        try { operation(); } catch (error) {
          if (error.message === 'diagnostics session discarded') continue;
        }
        fail();
      }
    }
    await denied(transport.openStream({afterSeq:4,signal:controller.signal}));
  } finally { await stream?.close(); await replay?.close(); clearTimeout(timer); }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const chunks = []; let size = 0;
    for await (const chunk of process.stdin) { size += chunk.length; if (size > 4096) fail(); chunks.push(chunk); }
    const input = parseDiagnosticsJSON(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
    await runDiagnosticsR1Flow(input);
    process.stdout.write('DIAGNOSTICS_R1_OK\n');
  } catch { process.exitCode = 1; }
}
