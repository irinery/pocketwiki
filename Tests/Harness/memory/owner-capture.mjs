import { isDeepStrictEqual } from 'node:util';
import { MemoryHarnessService } from '../../../src/harness/memory/service.mjs';
import { parseUnique } from './private-json.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_COMMAND_BYTES = 1 << 20;
const MAX_FIRST_BYTES = MAX_COMMAND_BYTES + '{"principal_id":"","command":}'.length + 36;
const MAX_ACK_BYTES = 4096;
const utf8 = new TextDecoder('utf-8', { fatal:true });

function exact(value, keys) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype ||
      Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) throw new Error();
}

function uuid(value) {
  return typeof value === 'string' && UUID.test(value);
}

function parseFrame(bytes) {
  if (bytes[0] !== 123 || bytes.at(-1) !== 125) throw new Error();
  let string = false, escaped = false;
  for (const byte of bytes) {
    if (escaped) escaped = false;
    else if (string && byte === 92) escaped = true;
    else if (byte === 34) string = !string;
    else if (!string && (byte === 32 || byte === 9 || byte === 13)) throw new Error();
  }
  return parseUnique(utf8.decode(bytes));
}

async function* lines(input) {
  const parts = [];
  let size = 0, count = 0;
  for await (const chunk of input) {
    for (let start = 0; start < chunk.length;) {
      if (count >= 2) throw new Error();
      const lf = chunk.indexOf(10, start);
      const end = lf < 0 ? chunk.length : lf;
      size += end - start;
      if (size > (count === 0 ? MAX_FIRST_BYTES : MAX_ACK_BYTES)) throw new Error();
      parts.push(chunk.subarray(start, end));
      if (lf < 0) break;
      const frame = Buffer.concat(parts, size);
      size = 0;
      parts.length = 0;
      count++;
      start = end + 1;
      yield parseFrame(frame);
    }
  }
  if (size !== 0 || count !== 2) throw new Error();
}

function write(frame) {
  return new Promise((resolve, reject) => {
    process.stdout.write(frame + '\n', error => error ? reject(error) : resolve());
  });
}

async function run() {
  const input = lines(process.stdin);
  const { value:request } = await input.next();
  exact(request, ['principal_id', 'command']);
  const { principal_id, command } = request;
  exact(command, ['protocol_major', 'command_id', 'environment_id', 'expected_revision', 'operation', 'input']);
  if (!uuid(principal_id) || command.protocol_major !== 1 || !uuid(command.command_id) || !uuid(command.environment_id) ||
      !Number.isSafeInteger(command.expected_revision) || command.expected_revision < 0 ||
      command.operation !== 'memory.capture_scoped') throw new Error();
  exact(command.input, ['namespace', 'events']);
  const { namespace, events } = command.input;
  if (!Array.isArray(events) || events.length < 1 || events.length > 32) throw new Error();
  // Kernel emits one accepted key per event, including repeated keys.
  const expectedKeys = events.map(event => event?.ingest_key);
  exact(namespace, ['environment_id', 'project_id', 'thread_id', 'schema_version', 'note_revision']);
  const { environment_id, project_id, thread_id } = namespace;
  if (environment_id !== command.environment_id || !uuid(project_id) || !uuid(thread_id)) throw new Error();

  const wire = JSON.stringify(command);
  if (Buffer.byteLength(wire) > MAX_COMMAND_BYTES) throw new Error();
  const identity = { principal_id, environment_id, aggregate_id:project_id, thread_id, scopes:['memory.write'] };
  const grant = { environment_id, project_id, thread_id };
  const bound = (actor, ns) => isDeepStrictEqual(actor, identity) && isDeepStrictEqual(ns, grant);
  let authorized = 0, associated = 0, submitted = 0;
  const service = new MemoryHarnessService({
    policy(actor, {namespace, scope, personal}) {
      return ++authorized === 1 && scope === 'memory.write' && personal === false && bound(actor, namespace);
    },
    association(actor, namespace) {
      return ++associated === 1 && bound(actor, namespace);
    },
    async submitCapture(actor, capture) {
      if (++submitted !== 1 || authorized !== 1 || associated !== 1 ||
          !isDeepStrictEqual(actor, identity) || !isDeepStrictEqual(capture, command.input)) throw new Error();
      await write(wire);
      const { value:ack } = await input.next();
      exact(ack, ['accepted_keys']);
      if (!isDeepStrictEqual(ack.accepted_keys, expectedKeys) || !(await input.next()).done) throw new Error();
      return ack;
    },
  });
  const result = await service.captureScoped(identity, command.input);
  if (submitted !== 1 || !isDeepStrictEqual(result, { accepted_keys:expectedKeys })) throw new Error();
  await write('PASS');
}

process.stdout.on('error', () => process.exit(1));
try { await run(); }
catch { process.exitCode = 1; process.stdin.destroy(); }
