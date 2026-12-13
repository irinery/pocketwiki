import { parseUnique } from './private-json.mjs';
// One operation, one trusted private process. The Kernel verifies the grants
// and association, selects the directory and sends no credentials. The root
// belongs exclusively to this fixture for the entire operation.
import { createHash } from 'node:crypto';
import { fstatSync, lstatSync } from 'node:fs';
import { MemoryHarnessService } from '../../../src/harness/memory/service.mjs';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const inputLimit = 128 * 1024;
function exact(object, fields) {
  if (object === null || typeof object !== 'object' || Object.getPrototypeOf(object) !== Object.prototype ||
      Object.keys(object).length !== fields.length || !fields.every(key => Object.hasOwn(object, key))) throw new Error();
}
function verifyDirectory() {
  const root = lstatSync(process.cwd(), { bigint:true });
  const held = fstatSync(3, { bigint:true });
  if (!held.isDirectory() || !root.isDirectory() || root.dev !== held.dev || root.ino !== held.ino ||
      root.uid !== BigInt(process.geteuid()) || (root.mode & 0o077n) !== 0n) throw new Error();
}
async function run(frame, projectionBatch = false) {
  verifyDirectory();
  const request = parseUnique(new TextDecoder('utf-8', { fatal:true }).decode(frame));
  const { grant, operation } = request;
  const legacy = operation === 'memory.map_legacy';
  if ((projectionBatch && legacy) || (!legacy && operation !== 'memory.note.put')) throw new Error();
  exact(request, legacy ? ['operation','grant','session_id'] : ['operation','grant','content','expected_revision']);
  exact(grant, ['principal_id','environment_id','thread_id','project_id']);
  if (!Object.values(grant).every(s => typeof s === 'string' && uuid.test(s)) ||
      (legacy && (typeof request.session_id !== 'string' || !uuid.test(request.session_id)))) throw new Error();
  const { principal_id, environment_id, thread_id, project_id } = grant;
  const namespace = { environment_id, thread_id, project_id, schema_version:2,
    note_revision:legacy ? 0 : request.expected_revision };
  const identity = { principal_id, environment_id, thread_id, aggregate_id:project_id, scopes:['memory.write'] };
  const bound = (actor, ns) => actor === identity && ns.environment_id === environment_id &&
    ns.thread_id === thread_id && ns.project_id === project_id;
  const service = new MemoryHarnessService({
    root:process.cwd(),
    policy:(actor, { namespace, scope, personal }) => scope === 'memory.write' && !personal && bound(actor,namespace),
    association:bound
  });
  try {
    if (legacy) {
      const result = await service.mapLegacy(identity, { namespace, legacy_session_id:request.session_id });
      if (result.mapped !== true || result.session_id !== request.session_id) throw new Error();
      return 'MAPPED';
    }
    const { content, expected_revision } = request;
    const result = await service.notePut(identity, { namespace, content, expected_revision });
    if (result.revision !== expected_revision + 1 || result.content !== content) throw new Error();
    return 'SAVED ' + result.revision + ' ' + createHash('sha256').update(result.content).digest('hex');
  } catch (err) {
    if (err.code === 'ERR_CONFLICT') return 'CONFLICT';
    throw err;
  }
}

async function reply(frame, projectionBatch) {
  const result = await run(frame, projectionBatch);
  verifyDirectory();
  await new Promise((resolve, reject) => process.stdout.write(result + '\n', error => error ? reject(error) : resolve()));
}

async function serve(projectionBatch) {
  let chunks = [], size = 0;
  for await (const chunk of process.stdin) {
    let start = 0;
    while (start < chunk.length) {
      const end = projectionBatch ? chunk.indexOf(10, start) : -1;
      const stop = end < 0 ? chunk.length : end;
      size += stop - start;
      if (size > inputLimit) throw new Error();
      chunks.push(chunk.subarray(start, stop));
      if (end < 0) break;
      // The host sends a single frame per guarded operation and awaits its
      // receipt before releasing the guard or sending another frame.
      await reply(Buffer.concat(chunks, size), true);
      chunks = [];
      size = 0;
      start = end + 1;
    }
  }
  if (!projectionBatch) await reply(Buffer.concat(chunks, size), false);
  else if (size !== 0) throw new Error();
}

process.stdout.on('error', () => {});
try {
  const projectionBatch = process.argv.length === 3 && process.argv[2] === '--projection-batch';
  if (!projectionBatch && process.argv.length !== 2) throw new Error();
  await serve(projectionBatch);
} catch {
  process.exitCode = 1;
}
