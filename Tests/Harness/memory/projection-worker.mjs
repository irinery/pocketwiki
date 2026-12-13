import { parseUnique } from './private-json.mjs';
import { PrivateMemoryProjection } from '../../../src/harness/memory/private-projection.mjs';

// The Kernel caller owns authorization while exchanging these private frames.
// This process opens no files, executes no commands and receives no bearer.
const MAX_FRAME = 4 * 1024 * 1024;
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const exact = (object, names) => plain(object) && Object.keys(object).length === names.length && names.every(name => Object.hasOwn(object, name));
const scopeKeys = scope => plain(scope) && Object.keys(scope).every(key => ['principal_id', 'environment_id', 'project_id', 'thread_id'].includes(key));
const scopeIdentity = scope => JSON.stringify([scope.principal_id, scope.environment_id,
  Object.hasOwn(scope, 'project_id'), scope.project_id, Object.hasOwn(scope, 'thread_id'), scope.thread_id]);

let projection, scope, identity, closed = false;
function discard() {
  projection = undefined; scope = undefined; identity = undefined; closed = true;
}
function handle(request) {
  if (!plain(request) || typeof request.type !== 'string') throw new Error();
  if (request.type === 'init') {
    if (projection || closed || !exact(request, ['type', 'scope']) || !scopeKeys(request.scope)) throw new Error();
    scope = structuredClone(request.scope);
    projection = new PrivateMemoryProjection(scope);
    identity = scopeIdentity(scope);
    return {ok:true};
  }
  if (request.type === 'close') {
    if (!exact(request, ['type'])) throw new Error();
    discard(); return {ok:true};
  }
  if (!projection || closed || !scopeKeys(request.scope) || scopeIdentity(request.scope) !== identity) {
    discard(); throw new Error();
  }
  switch (request.type) {
    case 'begin':
      if (!exact(request, ['type', 'scope', 'page'])) throw new Error();
      projection.begin(request.page, scope); return {ok:true};
    case 'append':
      if (!exact(request, ['type', 'scope', 'cursor', 'page']) || typeof request.cursor !== 'string') throw new Error();
      projection.append(request.page, request.cursor, scope); return {ok:true};
    case 'batch':
      if (!exact(request, ['type', 'scope', 'after_seq', 'events'])) throw new Error();
      projection.applyBatch({after_seq:request.after_seq, events:request.events}, scope); return {ok:true};
    case 'read':
      if (!exact(request, ['type', 'scope'])) throw new Error();
      return {ok:true, state:projection.read(scope)};
    default: throw new Error();
  }
}

async function reply(value) {
  const data = Buffer.from(JSON.stringify(value) + '\n');
  if (data.length > MAX_FRAME) throw new Error();
  await new Promise((resolve, reject) => process.stdout.write(data, error => error ? reject(error) : resolve()));
}
process.stdout.on('error', () => {});

try {
  let parts = [], size = 0;
  for await (const chunk of process.stdin) {
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf(10, start), stop = end < 0 ? chunk.length : end;
      const part = chunk.subarray(start, stop);
      size += part.length;
      if (size > MAX_FRAME) throw new Error();
      parts.push(part);
      if (end < 0) break;
      const text = new TextDecoder('utf-8', {fatal:true}).decode(Buffer.concat(parts, size));
      parts = []; size = 0;
      await reply(handle(parseUnique(text)));
      if (closed) process.exit(0);
      start = end + 1;
    }
  }
  if (size !== 0 || !closed) throw new Error();
} catch {
  // Never reproduce request content or exceptions.
  discard();
  try { await reply({ok:false}); } catch {}
  process.exitCode = 1;
}
