import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DiagnosticsR1Projection } from '../../../src/harness/diagnostics/r1-projection.mjs';
import { DiagnosticsR1Transport, parseDiagnosticsJSON } from '../../../src/harness/diagnostics/r1-transport.mjs';
import { validateAgainst } from '../../../src/harness/contracts/validate.mjs';
import { previewBytes } from '../../../src/harness/diagnostics/service.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const fail = () => { throw new Error('diagnostics fixture rejected'); };
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function exactFields(value, keys) {
  return value && Object.getPrototypeOf(value) === Object.prototype &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

async function exportJSON(response, status) {
  if (response.status !== status || response.headers.get('content-type') !== 'application/json' ||
      response.headers.get('cache-control') !== 'no-store' || !response.body) {
    await response.body?.cancel();
    fail();
  }
  const reader = response.body.getReader();
  try {
    const chunks = [];
    let size = 0;
    for (;;) {
      const {value, done} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 2048) { await reader.cancel(); fail(); }
      chunks.push(value);
    }
    return parseDiagnosticsJSON(new TextDecoder('utf-8', {fatal:true}).decode(Buffer.concat(chunks, size)));
  } finally { reader.releaseLock(); }
}

export async function runDiagnosticsR1Flow(input, fetchImpl = fetch, inventory = false) {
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
  const request = async (method, path, body, token = bearer) => {
    const headers = {authorization:`Bearer ${token}`,accept:'application/json'};
    if (body !== undefined) headers['content-type'] = 'application/json';
    return fetchImpl(new URL(path,base), {method, redirect:'error', cache:'no-store', signal:controller.signal,
      headers, body:body === undefined ? undefined : JSON.stringify(body)});
  };
  const post = async path => {
    const response = await request('POST', path);
    if (response.status !== 204) { await response.body?.cancel(); fail(); }
    await response.body?.cancel();
  };
  const exportError = async (response, status, code) => {
    const error = await exportJSON(await response, status);
    if (!validateAgainst('harnessError', error).valid || error.code !== code || error.message !== code) fail();
  };
  const denied = async promise => { try { await promise; } catch (error) { if (error.status === 403) return; } fail(); };
  const pageSize = inventory ? 100 : 1;
  const boundary = inventory ? 101 : 2;
  const snapshotRevision = inventory ? 2 : 1;
  const updatedSeq = boundary + 2;
  const options = { pageSize, signal:controller.signal };
  const bridge = {component_id:'bridge',state:'unavailable',code:'AUTH_INVALID'};
  const extra = inventory ? Array.from({ length:99 }, (_, index) => ({
    component_id:'component-d1a60000-0000-4000-8000-' + (index + 1).toString(16).padStart(12, '0'),
    state:'ready', code:'OK',
  })) : [];
  const initial = [bridge, ...extra, {component_id:'runtime',state:'ready',code:'OK'}];
  const expected = [bridge, ...extra, {component_id:'runtime',state:'degraded',code:'DEGRADED'}];
  let stream, replay;
  try {
    const first = await transport.snapshot(options);
    if (first.data?.revision !== snapshotRevision || first.data?.as_of_seq !== boundary || !first.data?.next_cursor ||
        !equal(first.data.components, initial.slice(0, pageSize))) fail();
    projection.begin(first,scope);
    if (!equal(projection.read(scope),{revision:0,seq:0,components:[]})) fail();
    await denied(foreign.snapshot({...options,cursor:first.data.next_cursor}));
    // Resolve headers before the fixture advances: this is the watcher barrier.
    stream = await transport.openStream({afterSeq:boundary,signal:controller.signal});
    await post('/__fixture/diagnostics/advance');
    const event = await stream.next();
    if (event?.seq !== updatedSeq) fail();
    await stream.close(); stream = undefined;
    projection.applyStreamEvent(first.data.as_of_seq,event,scope);
    if (!equal(projection.read(scope),{revision:0,seq:0,components:[]})) fail();
    const second = await transport.snapshot({...options,cursor:first.data.next_cursor});
    if (second.data?.next_cursor !== undefined || !equal(second.data?.components, initial.slice(pageSize))) fail();
    projection.append(second,first.data.next_cursor,scope);
    const reconstructed = projection.read(scope);
    if (reconstructed.revision !== snapshotRevision || reconstructed.seq !== updatedSeq || !equal(reconstructed.components,expected)) fail();
    replay = await transport.openStream({afterSeq:boundary,signal:controller.signal});
    const repeated = await replay.next();
    await replay.close(); replay = undefined;
    if (!equal(repeated,event)) fail();
    projection.applyStreamEvent(first.data.as_of_seq,repeated,scope);
    if (!equal(projection.read(scope),reconstructed)) fail();
    const fresh = await transport.snapshot(options);
    if (fresh.data?.revision !== snapshotRevision + 2 || fresh.data?.as_of_seq !== updatedSeq || !fresh.data?.next_cursor ||
        fresh.data.components.length !== pageSize) fail();
    freshClient = new DiagnosticsR1Projection(scope); freshClient.begin(fresh,scope);
    const freshSecond = await transport.snapshot({...options,cursor:fresh.data.next_cursor});
    if (freshSecond.data?.next_cursor !== undefined || freshSecond.data?.components?.length !== 1) fail();
    freshClient.append(freshSecond,fresh.data.next_cursor,scope);
    const final = freshClient.read(scope);
    if (final.revision !== snapshotRevision + 2 || final.seq !== updatedSeq || !equal(final.components,reconstructed.components)) fail();
    if (inventory) {
      const query = () => transport.querySnapshot({includeLogs:false,maxBytes:256 * 1024,signal:controller.signal});
      const report = await query();
      if (!report.truncated || !equal(report.report.components, expected.slice(0, 100))) fail();
      await post('/__fixture/diagnostics/revoke');
      await denied(query());
      await denied(transport.snapshot(options));
      await denied(transport.openStream({afterSeq:updatedSeq,signal:controller.signal}));
      for (const client of [projection, freshClient]) {
        try { client.read(scope); } catch (error) {
          if (error.message === 'diagnostics session discarded') continue;
        }
        fail();
      }
      return;
    }
    const query = (includeLogs, runId) => transport.querySnapshot({includeLogs,maxBytes:1024,runId,signal:controller.signal});
    const runId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const runDenied = await query(false, runId).then(() => false, error =>
      error instanceof Error && error.message === 'diagnostics request rejected' &&
      error.status === 403 && error.code === 'ERR_FORBIDDEN' &&
      Object.keys(error).length === 2 && error.cause === undefined);
    if (!runDenied || !equal(projection.read(scope), reconstructed) || !equal(freshClient.read(scope), final)) fail();
    const normal = await query(false);
    const omitted = await query(true);
    const retried = await query(true);
    const preview = previewBytes(omitted.report);
    if (normal.truncated || !omitted.truncated || normal.report_id === omitted.report_id ||
        !equal(omitted, retried) || !preview.equals(previewBytes(normal.report)) ||
        !equal(omitted.report.components, final.components) || omitted.report.correlation_ids.length !== 0) fail();
    const sha256 = createHash('sha256').update(preview).digest('hex');
    const approval = await exportJSON(await request('POST', '/__fixture/diagnostics/approve', {
      report_id:omitted.report_id, sha256, size_bytes:preview.length,
    }), 200);
    if (!exactFields(approval, ['command_id', 'expected_revision']) || typeof approval.command_id !== 'string' ||
        !UUID.test(approval.command_id) || approval.expected_revision !== final.revision) fail();
    const command = {protocol_major:1, command_id:approval.command_id, environment_id:input.environment_id,
      expected_revision:approval.expected_revision, operation:'diagnostics.export',
      input:{report_id:omitted.report_id, approval_preview_sha256:sha256}};
    const commandPath = '/v1/harness/commands';
    const receiptPath = '/v1/harness/receipts/' + command.command_id;
    await exportError(request('POST', commandPath, {...command, expected_revision:command.expected_revision - 1}), 409, 'ERR_CONFLICT');
    await exportError(request('POST', commandPath, command, otherBearer), 403, 'ERR_FORBIDDEN');
    const receipt = await exportJSON(await request('POST', commandPath, command), 202);
    if (!validateAgainst('httpCommandReceipt', receipt).valid || receipt.command_id !== command.command_id ||
        receipt.environment_id !== input.environment_id || receipt.duplicate || receipt.state !== 'succeeded' ||
        receipt.revision <= approval.expected_revision || !UUID.test(receipt.result_ref ?? '')) fail();
    const stored = await exportJSON(await request('GET', receiptPath), 200);
    if (!equal(stored, receipt)) fail();
    const resultPath = '/v1/harness/results/' + receipt.result_ref;
    const result = await exportJSON(await request('GET', resultPath), 200);
    if (!exactFields(result, ['filename', 'sha256', 'size_bytes']) || typeof result.filename !== 'string' ||
        !result.filename.startsWith('diagnostics-') || !result.filename.endsWith('.json') ||
        !UUID.test(result.filename.slice(12, -5)) || result.sha256 !== sha256 || result.size_bytes !== preview.length) fail();
    const duplicate = await exportJSON(await request('POST', commandPath, command), 200);
    if (!equal(duplicate, {...receipt, duplicate:true}) ||
        !equal(await exportJSON(await request('GET', resultPath), 200), result)) fail();
    await exportError(request('GET', receiptPath, undefined, otherBearer), 403, 'ERR_FORBIDDEN');
    await exportError(request('GET', resultPath, undefined, otherBearer), 403, 'ERR_FORBIDDEN');
    await post('/__fixture/diagnostics/revoke');
    await exportError(request('POST', commandPath, command), 403, 'ERR_FORBIDDEN');
    await exportError(request('GET', receiptPath), 403, 'ERR_FORBIDDEN');
    await exportError(request('GET', resultPath), 403, 'ERR_FORBIDDEN');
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
    const inventory = process.argv[2] === '--inventory';
    if (process.argv.length !== (inventory ? 3 : 2)) fail();
    const chunks = []; let size = 0;
    for await (const chunk of process.stdin) { size += chunk.length; if (size > 4096) fail(); chunks.push(chunk); }
    const input = parseDiagnosticsJSON(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
    await runDiagnosticsR1Flow(input, fetch, inventory);
    process.stdout.write(inventory ? 'DIAGNOSTICS_R1_INVENTORY_OK\n' : 'DIAGNOSTICS_R1_OK\n');
  } catch { process.exitCode = 1; }
}
