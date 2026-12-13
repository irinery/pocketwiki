import { createHash } from 'node:crypto';
import { parseUnique } from './private-json.mjs';

const LIMIT = 2 * 1024 * 1024;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const keyPattern = /^[A-Za-z0-9_-]{1,64}$/;
const eventNames = new Set(['session-start', 'user-prompt-submit', 'assistant-response', 'stop', 'session-end']);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const validUUID = x => typeof x === 'string' && x.length === 36 && uuidPattern.test(x);
const exact = (x, required, optional = []) => x && Object.getPrototypeOf(x) === Object.prototype &&
  required.every(key => Object.hasOwn(x, key)) && Object.keys(x).every(key => required.includes(key) || optional.includes(key));
const validTimestamp = x => typeof x === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(x) &&
  Number.isFinite(Date.parse(x)) && new Date(x).toISOString() === x;
const nullableMeta = x => x === null || (typeof x === 'string' && x.isWellFormed() && [...x].length <= 120);
const validText = x => typeof x === 'string' && x.isWellFormed() && [...x].length >= 1 && [...x].length <= 8000 && /\S/u.test(x);
function check(value) { if (!value) throw new Error(); }

function exportSession(input) {
  check(exact(input, ['namespace', 'session']));
  const {namespace, session} = input;
  check(exact(namespace, ['environment_id', 'project_id', 'thread_id', 'schema_version', 'note_revision']) &&
    validUUID(namespace.environment_id) && validUUID(namespace.project_id) && validUUID(namespace.thread_id) &&
    namespace.schema_version === 2 && namespace.note_revision === 0);
  check(exact(session, ['id', 'schema_version', 'created_at', 'updated_at', 'messages', 'events']) &&
    validUUID(session.id) && session.schema_version === 1 && validTimestamp(session.created_at) &&
    session.updated_at === session.created_at && Array.isArray(session.events) && session.events.length >= 1 &&
    session.events.length <= 32 && Array.isArray(session.messages) && session.messages.length <= 32);
  const messages = [], events = [], seenKeys = new Set(); let previous = 0, messageIndex = 0;
  for (const event of session.events) {
    check(exact(event, ['created_at', 'event', 'ingest_key', 'model_id', 'provider_id', 'sequence', 'session_id'], ['prompt', 'message']) &&
      event.created_at === session.created_at && eventNames.has(event.event) && event.session_id === session.id &&
      typeof event.ingest_key === 'string' && keyPattern.exec(event.ingest_key)?.[0] === event.ingest_key &&
      !seenKeys.has(event.ingest_key) &&
      Number.isSafeInteger(event.sequence) && event.sequence > previous && event.sequence <= 32 &&
      nullableMeta(event.model_id) && nullableMeta(event.provider_id));
    previous = event.sequence;
    seenKeys.add(event.ingest_key);
    const isPrompt = event.event === 'user-prompt-submit';
    const isMessage = event.event === 'assistant-response';
    check(Object.hasOwn(event, 'prompt') === isPrompt && Object.hasOwn(event, 'message') === isMessage &&
      (!isPrompt || validText(event.prompt)) && (!isMessage || validText(event.message)));
    if (isPrompt || isMessage) {
      const item = session.messages[messageIndex++];
      check(exact(item, ['content', 'created_at', 'model_id', 'provider_id', 'role']) &&
        item.role === (isPrompt ? 'user' : 'assistant') && item.content === (isPrompt ? event.prompt : event.message) &&
        item.created_at === event.created_at && item.model_id === event.model_id && item.provider_id === event.provider_id);
      messages.push({role:item.role, content:'[redacted]', created_at:item.created_at});
    }
    events.push({event:event.event, session_id:session.id,
      ingest_key:sha256(`memory-export\0${event.ingest_key}`),
      ...(isPrompt ? {prompt:'[redacted]'} : {}), ...(isMessage ? {message:'[redacted]'} : {}), sequence:event.sequence});
  }
  check(messageIndex === session.messages.length);
  const content = JSON.stringify({schema_version:2,
    namespace:{environment_id:namespace.environment_id, project_id:namespace.project_id, thread_id:namespace.thread_id},
    sessions:[{schema_version:1, id:session.id, created_at:session.created_at, updated_at:session.updated_at, messages, events}]});
  check(Buffer.byteLength(content) <= LIMIT);
  return {content, sha256:sha256(content)};
}

process.stdout.on('error', () => {});
try {
  const chunks = []; let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length; check(size <= LIMIT); chunks.push(chunk);
  }
  const input = parseUnique(new TextDecoder('utf-8', {fatal:true}).decode(Buffer.concat(chunks, size)));
  const response = Buffer.from(JSON.stringify(exportSession(input)) + '\n');
  check(response.length <= LIMIT);
  await new Promise((resolve, reject) => process.stdout.write(response, error => error ? reject(error) : resolve()));
} catch { process.exitCode = 1; }
