import { fileURLToPath } from 'node:url';
import { DiagnosticsR1Projection } from '../../../src/harness/diagnostics/r1-projection.mjs';

const MAX = 4 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const fail = () => { throw new Error('diagnostics fixture rejected'); };
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Reject duplicate JSON names at every nesting level before using JSON.parse.
function parseJSON(text) {
  let at = 0;
  const ws = () => { while (/[\x20\t\n\r]/.test(text[at] ?? '\0')) at++; };
  function str() {
    const start = at++;
    while (at < text.length) {
      if (text[at] === '\\') { at += 2; continue; }
      if (text[at++] === '"') return JSON.parse(text.slice(start, at));
    }
    return fail();
  }
  function value(depth = 0) {
    if (depth > 64) fail();
    ws();
    if (text[at] === '{') {
      at++; ws(); const keys = new Set();
      if (text[at] === '}') { at++; return; }
      for (;;) {
        ws(); if (text[at] !== '"') fail(); const key = str();
        if (keys.has(key)) fail(); keys.add(key); ws(); if (text[at++] !== ':') fail();
        value(depth + 1); ws(); if (text[at] === '}') { at++; return; }
        if (text[at++] !== ',') fail();
      }
    }
    if (text[at] === '[') {
      at++; ws(); if (text[at] === ']') { at++; return; }
      for (;;) { value(depth + 1); ws(); if (text[at] === ']') { at++; return; } if (text[at++] !== ',') fail(); }
    }
    if (text[at] === '"') { str(); return; }
    const start = at; while (at < text.length && !/[\x20\t\n\r,\]}]/.test(text[at])) at++;
    if (at === start) fail();
  }
  value(); ws(); if (at !== text.length) fail(); return JSON.parse(text);
}

async function readBounded(stream, limit, signal) {
  if (!stream) fail();
  const reader = stream.getReader(); const chunks = []; let size = 0;
  const abort = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', abort, { once:true });
  try {
    for (;;) {
      const { value, done } = await reader.read(); signal.throwIfAborted();
      if (done) break;
      size += value.byteLength; if (size > limit) { await reader.cancel(); fail(); }
      chunks.push(value);
    }
    const bytes = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return new TextDecoder('utf-8', { fatal:true }).decode(bytes);
  } finally { signal.removeEventListener('abort', abort); reader.releaseLock(); }
}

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
  const request = async (path, token, method = 'GET', expected = 200) => {
    const response = await fetchImpl(new URL(path, base), { method, redirect:'error', cache:'no-store', signal:controller.signal,
      headers:{ authorization:`Bearer ${token}`, accept:'application/json' } });
    if (token === bearer && (response.status === 401 || response.status === 403)) {
      projection.discard(scope);
      freshClient?.discard(scope);
    }
    if (response.status !== expected) { await response.body?.cancel(); fail(); }
    if (expected !== 200) { await response.body?.cancel(); return undefined; }
    if (!/^application\/json(?:\s*;|\s*$)/i.test(response.headers.get('content-type') ?? '')) { await response.body?.cancel(); fail(); }
    return parseJSON(await readBounded(response.body, MAX, controller.signal));
  };
  const pagePath = cursor => {
    const q = new URLSearchParams({module:'diagnostics',page_size:'1'}); if (cursor !== undefined) q.set('cursor',cursor);
    return `/v1/harness/environments/${input.environment_id}/snapshot?${q}`;
  };
  const replayPath = seq => `/__fixture/diagnostics/replay?after_seq=${seq}`;
  try {
    const first = await request(pagePath(),bearer);
    if (first.data?.revision !== 1 || first.data?.as_of_seq !== 2 || !first.data?.next_cursor || first.data.components?.length !== 1) fail();
    projection.begin(first,scope);
    if (!equal(projection.read(scope),{revision:0,seq:0,components:[]})) fail();
    await request(pagePath(first.data.next_cursor),otherBearer,'GET',403);
    await request('/__fixture/diagnostics/advance',bearer,'POST',204);
    const batch = await request(replayPath(first.data.as_of_seq),bearer);
    if (batch.after_seq !== 2 || batch.scanned_seq !== 4 || batch.events?.length !== 1 || batch.events[0].seq !== 4) fail();
    projection.applyBatch(batch,scope); projection.applyBatch(batch,scope);
    if (!equal(projection.read(scope),{revision:0,seq:0,components:[]})) fail();
    const second = await request(pagePath(first.data.next_cursor),bearer);
    if (second.data?.next_cursor !== undefined || second.data?.components?.length !== 1) fail();
    projection.append(second,first.data.next_cursor,scope);
    const reconstructed = projection.read(scope);
    const expected = [{component_id:'bridge',state:'unavailable',code:'AUTH_INVALID'}, {component_id:'runtime',state:'degraded',code:'DEGRADED'}];
    if (reconstructed.revision !== 1 || reconstructed.seq !== 4 || !equal(reconstructed.components,expected)) fail();
    projection.applyBatch(batch,scope); if (!equal(projection.read(scope),reconstructed)) fail();
    const empty = await request(replayPath(4),bearer);
    if (!equal(empty,{after_seq:4,scanned_seq:4,events:[]})) fail();
    const fresh = await request(pagePath(),bearer);
    if (fresh.data?.revision !== 3 || fresh.data?.as_of_seq !== 4 || !fresh.data?.next_cursor) fail();
    freshClient = new DiagnosticsR1Projection(scope); freshClient.begin(fresh,scope);
    const freshSecond = await request(pagePath(fresh.data.next_cursor),bearer);
    freshClient.append(freshSecond,fresh.data.next_cursor,scope);
    const final = freshClient.read(scope);
    if (final.revision !== 3 || final.seq !== 4 || !equal(final.components,reconstructed.components)) fail();
    await request('/__fixture/diagnostics/revoke',bearer,'POST',204);
    await request(pagePath(),bearer,'GET',403);
    for (const client of [projection, freshClient]) {
      const forbidden = [
        () => client.read(scope),
        () => client.begin(first,scope),
        () => client.append(second,first.data.next_cursor,scope),
        () => client.applyBatch(batch,scope),
      ];
      for (const operation of forbidden) {
        try { operation(); } catch (error) {
          if (error.message === 'diagnostics session discarded') continue;
        }
        fail();
      }
    }
    await request(replayPath(4),bearer,'GET',403);
  } finally { clearTimeout(timer); }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const chunks = []; let size = 0;
    for await (const chunk of process.stdin) { size += chunk.length; if (size > 4096) fail(); chunks.push(chunk); }
    const input = parseJSON(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
    await runDiagnosticsR1Flow(input);
    process.stdout.write('DIAGNOSTICS_R1_OK\n');
  } catch { process.exitCode = 1; }
}
