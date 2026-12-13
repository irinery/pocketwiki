import { parseUnique } from './private-json.mjs';
// One private, Kernel-authorized project read. FD 3 and cwd designate the
// same host-selected directory; no bearer or caller-selected path is accepted.
import { fstatSync, lstatSync } from 'node:fs';
import { MemoryHarnessService } from '../../../src/harness/memory/service.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const INPUT_LIMIT = 4096;
const OUTPUT_LIMIT = 4 * 1024 * 1024;
const plain = object => object !== null && typeof object === 'object' && !Array.isArray(object) && Object.getPrototypeOf(object) === Object.prototype;
const exact = (object, fields) => plain(object) && Object.keys(object).length === fields.length && fields.every(key => Object.hasOwn(object, key));

function verifyDirectory() {
  const root = lstatSync(process.cwd(), {bigint:true});
  const held = fstatSync(3, {bigint:true});
  if (!held.isDirectory() || !root.isDirectory() || root.dev !== held.dev || root.ino !== held.ino ||
      root.uid !== BigInt(process.geteuid()) || (root.mode & 0o077n) !== 0n) throw new Error();
}

async function run() {
  const projection101 = process.argv.length === 3 && process.argv[2] === '--projection-101';
  if (!projection101 && process.argv.length !== 2) throw new Error();
  verifyDirectory();
  const chunks = []; let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > INPUT_LIMIT) throw new Error();
    chunks.push(chunk);
  }
  const request = parseUnique(new TextDecoder('utf-8', {fatal:true}).decode(Buffer.concat(chunks, size)));
  if (!plain(request) || !exact(request.grant, ['principal_id','environment_id','project_id']) ||
      !Object.values(request.grant).every(value => typeof value === 'string' && UUID.test(value))) throw new Error();
  const {principal_id, environment_id, project_id} = request.grant;
  const namespace = {environment_id, project_id, schema_version:2, note_revision:0};
  const identity = {principal_id, environment_id, aggregate_id:project_id, scopes:['context.read','memory.personal.read']};
  const bound = (actor, ns) => actor === identity && ns.environment_id === environment_id &&
    ns.project_id === project_id && ns.thread_id === undefined;
  const service = new MemoryHarnessService({root:process.cwd(),
    policy:(actor, {namespace:ns, scope, personal}) => scope === 'context.read' && personal === true && bound(actor, ns),
    association:bound
  });
  let result;
  if (request.operation === 'snapshot') {
    if (Object.hasOwn(request,'cursor')) {
      if (!exact(request,['grant','operation','cursor']) || typeof request.cursor !== 'string') throw new Error();
      result = await service.snapshot(identity, {namespace, cursor:request.cursor});
    } else {
      if (!exact(request,['grant','operation','page_size']) || request.page_size !== (projection101 ? 50 : 1)) throw new Error();
      result = await service.snapshot(identity, {namespace, page_size:request.page_size});
    }
  } else if (request.operation === 'eventsSince') {
    if (!exact(request,['grant','operation','after_seq']) || !Number.isSafeInteger(request.after_seq) || request.after_seq < 0) throw new Error();
    result = await service.eventsSince(identity, {namespace, after_seq:request.after_seq});
  } else throw new Error();
  verifyDirectory();
  const output = Buffer.from(JSON.stringify(result));
  if (output.length > OUTPUT_LIMIT) throw new Error();
  await new Promise((resolve, reject) => process.stdout.write(output, error => error ? reject(error) : resolve()));
}

process.stdout.on('error', () => {});
try { await run(); } catch { process.exitCode = 1; }
