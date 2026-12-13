import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { mkdir, readFile, readdir, rename, writeFile, chmod, lstat, realpath, unlink, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

const EVENTS = new Set(['session-start', 'user-prompt-submit', 'assistant-response', 'stop', 'session-end']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY = /^[A-Za-z0-9_-]{1,64}$/;
const STOPWORDS = new Set(['como', 'com', 'para', 'pelo', 'pela', 'que', 'qual', 'quais', 'uma', 'uns', 'das', 'dos', 'the', 'and', 'for', 'this']);
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function memoryNamespacePath(root, namespace) {
  if (!namespace || typeof namespace !== 'object' || !CANONICAL_UUID.test(namespace.environment_id || '')) {
    throw memoryError('ERR_INVALID', 'Invalid memory environment namespace');
  }
  const projectID = namespace.project_id;
  const threadID = namespace.thread_id;
  if ((projectID !== undefined && !CANONICAL_UUID.test(projectID)) ||
      (threadID !== undefined && !CANONICAL_UUID.test(threadID)) || (!projectID && !threadID)) {
    throw memoryError('ERR_INVALID', 'Invalid memory project or thread namespace');
  }
  const kind = projectID ? 'projects' : 'threads';
  const id = projectID || threadID;
  return path.join(path.resolve(root), 'v2', namespace.environment_id, kind, id);
}

function memoryError(code, message) {
  return Object.assign(new Error(message), { code });
}

const MAX_SESSION_BYTES = 16 * 1024 * 1024;
const RECALL_SESSION_LIMIT = 500;

function encodeSession(record, importing = false) {
  // Compact JSON avoids expanding nested legacy extensions with indentation.
  const encoded = JSON.stringify(record);
  if (Buffer.byteLength(encoded) > MAX_SESSION_BYTES) {
    if (importing) throw memoryError('ERR_IMPORT', 'Memory session too large');
    throw new Error('memory_session_full');
  }
  return encoded;
}

async function readOptionalSession(filename) {
  try {
    const record = await readSessionFile(filename);
    if (!record || typeof record !== 'object' || Array.isArray(record)) throw new Error('invalid_session_record');
    return record;
  }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function validSessionFile(info) {
  return info.isFile() && info.nlink === 1n && info.uid === BigInt(process.geteuid()) &&
    (info.mode & 0o022n) === 0n && info.size >= 0n && info.size <= BigInt(MAX_SESSION_BYTES);
}

function sameSessionFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mode === b.mode &&
    a.uid === b.uid && a.gid === b.gid && a.nlink === b.nlink &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

// This guards the final path component. Callers that need to anchor ancestor
// directories use the separate reader backed by a host-owned directory descriptor.
async function readSessionFile(filename, expected) {
  if (!fsConstants.O_NOFOLLOW || !fsConstants.O_NONBLOCK || typeof process.geteuid !== 'function') {
    throw memoryError('ERR_UNAVAILABLE', 'Safe memory session reads are unavailable');
  }
  const invalid = () => memoryError('ERR_SCOPE', 'Unsafe or changed memory session file');
  let handle;
  try {
    handle = await open(filename, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK |
      (fsConstants.O_NOCTTY ?? 0));
  } catch (error) {
    if (error.code === 'ELOOP') throw invalid();
    throw error;
  }
  try {
    const before = await handle.stat({ bigint:true });
    if (!validSessionFile(before) || (expected && !sameSessionFile(expected, before))) throw invalid();
    const bytes = Buffer.allocUnsafe(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) throw invalid();
      offset += bytesRead;
    }
    const { bytesRead } = await handle.read(Buffer.allocUnsafe(1), 0, 1, bytes.length);
    const after = await handle.stat({ bigint:true });
    if (bytesRead !== 0 || !validSessionFile(after) || !sameSessionFile(before, after)) throw invalid();
    return JSON.parse(new TextDecoder('utf-8', { fatal:true, ignoreBOM:true }).decode(bytes));
  } finally {
    await handle.close();
  }
}

async function secureDirectory(root, parts = []) {
  await mkdir(root, { recursive:true, mode:0o700 });
  const rootInfo = await lstat(root);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw memoryError('ERR_SCOPE', 'Memory root must be a real directory');
  let current = await realpath(root);
  for (const part of parts) {
    current = path.join(current, part);
    try { await mkdir(current, { mode:0o700 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    const info = await lstat(current);
    if (!info.isDirectory() || info.isSymbolicLink()) throw memoryError('ERR_SCOPE', 'Memory namespace contains a symlink');
    await chmod(current, 0o700);
  }
  return current;
}

async function requireNoPendingIntent(root, name) {
  try { await lstat(path.join(root, name)); }
  catch (cause) {
    if (cause.code === 'ENOENT') return;
    throw memoryError('ERR_MEMORY_UNAVAILABLE', 'Memory recovery authority is unavailable');
  }
  // Preserve every existing journal, including legacy or forged envelopes, for reconciliation.
  throw memoryError('ERR_MEMORY_UNAVAILABLE', 'Memory recovery authority is unavailable');
}

const writeQueues = new Map();
function serializeWrite(key, operation) {
  const root = key.replace(/:(note|capture)$/, '');
  const previous = writeQueues.get(root) || Promise.resolve();
  const next = previous.catch(() => {}).then(async () => {
    // Only operations taking the writer lock need SQLite. Descriptor-based recall does not.
    const { DatabaseSync } = await import('node:sqlite');
    const directory = await secureDirectory(root);
    const file = path.join(directory, '.harness-writer.sqlite3');
    let fd;
    try {
      fd = await open(file, fsConstants.O_CREAT | fsConstants.O_RDWR | fsConstants.O_NOFOLLOW, 0o600);
      const info = await fd.stat();
      if (!info.isFile()) throw memoryError('ERR_SCOPE', 'Invalid memory writer database');
      await fd.chmod(0o600);
    } finally { await fd?.close(); }
    const db = new DatabaseSync(file);
    try {
      db.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE');
      try {
        for (const name of ['.capture-intent.json', '.note-intent.json', '.import-intent.json']) {
          await requireNoPendingIntent(root, name);
        }
        const result = await operation();
        db.exec('COMMIT');
        return result;
      } catch (cause) {
        try { db.exec('ROLLBACK'); } catch {}
        throw cause;
      }
    } catch (cause) {
      if (String(cause?.message || '').includes('database is locked')) throw memoryError('ERR_UNAVAILABLE', 'Memory writer lock unavailable');
      throw cause;
    } finally { db.close(); }
  });
  const queued = next.catch(() => {}).finally(() => {
    if (writeQueues.get(root) === queued) writeQueues.delete(root);
  });
  writeQueues.set(root, queued);
  return next;
}

export function defaultMemoryDirectory() {
  return process.platform === 'darwin'
    ? path.join(homedir(), 'Library/Application Support/PocketWiki/AI Memory')
    : path.join(process.env.XDG_DATA_HOME || path.join(homedir(), '.local/share'), 'pocketwiki/memory');
}

function words(value) {
  return [...new Set(String(value).normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .match(/[a-z0-9]{3,}/g)?.filter(word => !STOPWORDS.has(word)) || [])];
}

// Keep normalization and cancellation bounded even for an imported session
// with one very long message. Terms contain only normalized ASCII. A suffix
// of the longest term minus one suffices for matches across chunk boundaries.
function score(content, terms, overlap, check) {
  let missing = terms;
  let tail = '';
  for (let start = 0; start < content.length && missing.length;) {
    check?.();
    let end = Math.min(start + 32_768, content.length);
    const last = content.charCodeAt(end - 1);
    if (end < content.length && last >= 0xd800 && last <= 0xdbff) end--;
    const text = tail + content.slice(start, end).normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
    if (start === 0 && end === content.length) {
      return terms.reduce((sum, term) => sum + Number(text.includes(term)), 0);
    }
    missing = missing.filter(term => !text.includes(term));
    tail = overlap ? text.slice(-overlap) : '';
    start = end;
  }
  return terms.length - missing.length;
}

function recallPrefix(value, limit, scalars) {
  if (!scalars) return value.slice(0, limit);
  // Limit input before expanding code points. Joining detaches the result
  // from the possibly much larger backing string of a historical record.
  return [...value.slice(0, 2 * limit)].slice(0, limit).join('');
}

export function validateMemoryEvents(events, { unicodeScalars = false } = {}) {
  if (!Array.isArray(events) || events.length < 1 || events.length > 32) throw new Error('invalid_event_batch');
  const invalidMetadata = value => value != null &&
    (typeof value !== 'string' || value.length > 240 || !value.isWellFormed() || [...value].length > 120);
  const metadata = value => typeof value === 'string' ? (unicodeScalars ? value : value.slice(0, 120)) : null;
  return events.map(item => {
    if (!EVENTS.has(item?.event) || !UUID.test(item.session_id || '') || !KEY.test(item.ingest_key || '') ||
        (item.prompt != null && (typeof item.prompt !== 'string' || item.prompt.length > 16_000 || (unicodeScalars ? [...item.prompt].length : item.prompt.length) > 8000)) ||
        (item.message != null && (typeof item.message !== 'string' || item.message.length > 16_000 || (unicodeScalars ? [...item.message].length : item.message.length) > 8000)) ||
        (unicodeScalars && (invalidMetadata(item.provider_id) || invalidMetadata(item.model_id) ||
          item.prompt?.isWellFormed() === false || item.message?.isWellFormed() === false)) ||
        (item.event === 'user-prompt-submit' && !item.prompt?.trim()) ||
        (item.event === 'assistant-response' && !item.message?.trim())) throw new Error('invalid_event');
    return {
      event:item.event,
      session_id:item.session_id.toLowerCase(),
      ingest_key:item.ingest_key,
      ...(item.prompt != null ? { prompt:item.prompt } : {}),
      ...(item.message != null ? { message:item.message } : {}),
      provider_id:metadata(item.provider_id),
      model_id:metadata(item.model_id)
    };
  });
}

function scopedEventPayload({ event, prompt, message, provider_id, model_id }) {
  return {
    event,
    prompt:prompt ?? undefined,
    message:message ?? undefined,
    provider_id:provider_id ?? null,
    model_id:model_id ?? null
  };
}

function scopedEventIndex(record) {
  const positions = new Map();
  const conflicts = new Set();
  for (const [position, item] of record.events.entries()) {
    const key = item?.ingest_key;
    if (typeof key !== 'string') continue;
    const prior = positions.get(key);
    if (prior === undefined) positions.set(key, position);
    else if (!isDeepStrictEqual(scopedEventPayload(record.events[prior]), scopedEventPayload(item))) conflicts.add(key);
    if (item.session_id != null && (typeof item.session_id !== 'string' || item.session_id.toLowerCase() !== record.id)) {
      conflicts.add(key);
    }
  }
  return { positions, conflicts };
}

// Build the exact session writes before any journal or session is persisted.
async function reduceCaptureRecords(events, now, scoped, loadSession) {
  const records = new Map();
  const scopedIndexes = scoped ? new Map() : null;
  const changed = new Set();
  const acceptedKeys = [];
  for (const item of events) {
    let record = records.get(item.session_id);
    if (!record) {
      record = loadSession ? await loadSession(item.session_id) : undefined;
      if (record === undefined) {
        record = { schema_version:1, id:item.session_id, created_at:now, updated_at:now, messages:[], events:[] };
      }
      if (record.id !== item.session_id || !Array.isArray(record.events) || !Array.isArray(record.messages)) {
        throw new Error('invalid_session_record');
      }
      records.set(item.session_id, record);
      if (scopedIndexes) scopedIndexes.set(item.session_id, scopedEventIndex(record));
    }
    const index = scopedIndexes?.get(item.session_id);
    const existingIndex = index ? (index.positions.get(item.ingest_key) ?? -1)
      : record.events.findIndex(event => event.ingest_key === item.ingest_key);
    if (existingIndex >= 0) {
      const existing = record.events[existingIndex];
      if (index && (index.conflicts.has(item.ingest_key) || !isDeepStrictEqual(scopedEventPayload(existing), scopedEventPayload(item)))) {
        throw memoryError('ERR_CONFLICT', 'Memory ingest key already has different content');
      }
      if (item.sequence && !existing.sequence) {
        changed.add(item.session_id);
        record.events[existingIndex] = { ...existing, sequence:item.sequence };
        record.updated_at = now;
      }
      acceptedKeys.push(item.ingest_key);
      continue;
    }
    if (record.events.length >= 5000) throw new Error('memory_session_full');
    changed.add(item.session_id);
    index?.positions.set(item.ingest_key, record.events.length);
    record.events.push({ ...item, created_at:now });
    const content = item.event === 'user-prompt-submit' ? item.prompt
      : item.event === 'assistant-response' ? item.message : null;
    if (content) record.messages.push({
      role:item.event === 'user-prompt-submit' ? 'user' : 'assistant',
      content, created_at:now, provider_id:item.provider_id, model_id:item.model_id
    });
    record.updated_at = now;
    acceptedKeys.push(item.ingest_key);
  }
  // Validate the full batch before persisting an intent. Replace each parsed
  // record with its exact on-disk representation as we go.
  const writes = scopedIndexes ? changed : new Set(records.keys());
  for (const id of writes) records.set(id, encodeSession(records.get(id)));
  return { records, writes, acceptedKeys };
}

function captureObject(value, fields) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));
}

// Private host worker input only: a checked first batch with an empty starting
// state. No session loader, journal handling, or filesystem access is provided.
export async function materializeInitialCapture(journal, timestamp) {
  const invalid = () => new Error('invalid initial capture journal');
  if (typeof timestamp !== 'string' || timestamp.length !== 24 ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(timestamp) ||
      !Number.isFinite(Date.parse(timestamp)) || new Date(timestamp).toISOString() !== timestamp ||
      !captureObject(journal, ['events', 'ledger']) || !captureObject(journal.ledger, ['sequence', 'accepted_keys']) ||
      !Array.isArray(journal.events) || journal.events.length < 1 || journal.events.length > 32) throw invalid();

  const { accepted_keys, sequence } = journal.ledger;
  if (!accepted_keys || typeof accepted_keys !== 'object' || Array.isArray(accepted_keys) ||
      !Number.isSafeInteger(sequence) || sequence < 1 || sequence > journal.events.length ||
      Object.keys(accepted_keys).length !== sequence) throw invalid();

  const assigned = new Map();
  const fields = ['event', 'session_id', 'ingest_key', 'provider_id', 'model_id', 'sequence'];
  for (const event of journal.events) {
    const text = event?.event === 'user-prompt-submit' ? 'prompt' : event?.event === 'assistant-response' ? 'message' : null;
    if (!captureObject(event, text ? [...fields, text] : fields) ||
        typeof event.session_id !== 'string' || event.session_id.length !== 36 || !CANONICAL_UUID.test(event.session_id) ||
        typeof event.ingest_key !== 'string' || !KEY.test(event.ingest_key) || /[^A-Za-z0-9_-]/.test(event.ingest_key) ||
        (text !== null && typeof event[text] !== 'string') ||
        ![event.provider_id, event.model_id].every(value => value === null || typeof value === 'string')) {
      throw invalid();
    }
    const key = `${event.session_id}:${event.ingest_key}`;
    const expected = assigned.get(key) ?? assigned.size + 1;
    if (event.sequence !== expected || !Object.hasOwn(accepted_keys, key) || accepted_keys[key] !== expected) throw invalid();
    assigned.set(key, expected);
  }
  if (assigned.size !== sequence) throw invalid();

  const prepared = validateMemoryEvents(journal.events, { unicodeScalars:true })
    .map((event, index) => ({ ...event, sequence:journal.events[index].sequence }));
  const { records } = await reduceCaptureRecords(prepared, timestamp, true);
  return records;
}

export async function rankMemoryRecall(question, candidates, { maxCharacters, limit, unicodeScalars, note = '', check }) {
  const terms = words(question);
  const overlap = terms.reduce((max, term) => Math.max(max, term.length - 1), 0);
  const blocks = [];
  let remaining = maxCharacters;
  if (note) {
    const block = recallPrefix(`Fonte: MEMORY.md\n${note}`, Math.min(3000, remaining), unicodeScalars);
    blocks.push(block);
    remaining -= unicodeScalars ? [...block].length : block.length;
  }
  const byID = new Map();
  for await (const { source, record } of candidates) {
    check?.();
    if (typeof record?.id !== 'string' || !UUID.test(record?.id || '') || !Array.isArray(record.messages)) continue;
    const sessionID = record.id.toLowerCase();
    const messages = record.messages.slice(-500).filter(item =>
      ['user', 'assistant'].includes(item?.role) && typeof item.content === 'string'
    );
    let best = { score:0, index:-1 };
    // Latest equal score wins. A perfect match cannot be improved.
    for (let index = messages.length - 1; index >= 0 && best.score < terms.length; --index) {
      const rank = score(messages[index].content, terms, overlap, check);
      if (rank > best.score) best = { score:rank, index };
    }
    if (best.index < 0) continue;
    const excerptText = messages.slice(Math.max(0, best.index - 1), Math.min(messages.length, best.index + 2))
      .map(item => `[${item.role}] ${item.content.slice(0, unicodeScalars ? 4400 : 2200)}`).join('\n\n');
    const excerpt = recallPrefix(excerptText, 2200, unicodeScalars);
    const candidate = { source, id:sessionID, score:best.score, excerpt,
      updated:Date.parse(record.updated_at || record.created_at) || 0 };
    const prior = byID.get(sessionID);
    if (!prior || candidate.score > prior.score || (candidate.score === prior.score && source === 'local')) {
      byID.set(sessionID, candidate);
    }
  }
  check?.();
  const hits = [...byID.values()].sort((a, b) => b.score - a.score || b.updated - a.updated || a.id.localeCompare(b.id)).slice(0, limit);
  for (const hit of hits) {
    if (remaining <= 0) break;
    const block = recallPrefix(`Fonte: ${hit.source}/session-${hit.id}.json\n${hit.excerpt}`, remaining, unicodeScalars);
    blocks.push(block);
    remaining -= unicodeScalars ? [...block].length : block.length;
  }
  const context = blocks.join('\n\n---\n\n');
  return { context:unicodeScalars ? recallPrefix(context, maxCharacters, true) : context, hits:hits.map(({ source, id, score, excerpt }) => ({ source, id, score, snippet:excerpt })) };
}

export class PocketMemoryStore {
  constructor(root) {
    this.root = path.resolve(root);
    this.captureRoot = path.join(this.root, 'captures');
  }

  // HTTP v1 and scoped operations may share a directory and writer lock.
  readNote() { return serializeWrite(this.root, () => this.#readNote()); }
  writeNote(content) { return serializeWrite(this.root, () => this.#writeNote(content)); }
  capture(events) { const validated = validateMemoryEvents(events); return serializeWrite(this.root, () => this.#capture(validated)); }
  recall(question, options) { return serializeWrite(this.root, () => this.#recall(question, options)); }

  async #readNote() {
    try {
      return await readFile(path.join(this.root, 'MEMORY.md'), 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return '';
      throw error;
    }
  }

  async #writeNote(content) {
    if (typeof content !== 'string' || Buffer.byteLength(content, 'utf8') > 16 * 1024) {
      throw new Error('invalid_memory_note');
    }
    await this.#writeAtomic(path.join(this.root, 'MEMORY.md'), content);
  }

  namespace(namespace) {
    return new PocketMemoryStore(memoryNamespacePath(this.root, namespace));
  }

  async noteGetCAS(namespace) {
    const directory = await secureDirectory(this.root);
    if (namespace) {
      const state = await readJSON(path.join(directory, '.memory-notes.json'), { sequence:0, notes:{}, events:[] });
      const item = state.notes[JSON.stringify([namespace.environment_id, namespace.project_id || null, namespace.thread_id || null])];
      return item ? { content:item.content, revision:item.revision } : { content:'', revision:0 };
    }
    const statePath = path.join(directory, '.memory-note.json');
    const notePath = path.join(directory, 'MEMORY.md');
    const state = await readJSON(statePath, null);
    if (state && Number.isSafeInteger(state.revision) && typeof state.content === 'string') {
      return { content:state.content, revision:state.revision };
    }
    const metadata = await readJSON(path.join(directory, '.memory-metadata.json'), { schema_version:2, revision:0 });
    const content = await readText(notePath, '');
    return { content, revision: metadata.revision };
  }

  notePutCAS(content, expectedRevision, namespace) {
    if (typeof content !== 'string' || Buffer.byteLength(content, 'utf8') > 16 * 1024 ||
        !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
      return Promise.reject(memoryError('ERR_INVALID', 'Invalid memory note or revision'));
    }
    return serializeWrite(`${this.root}:note`, () => this.#putNoteLocked(content, expectedRevision, namespace));
  }

  async #putNoteLocked(content, expectedRevision, namespace) {
      await this.#recoverNoteIntent();
      await this.#recoverImportIntent();
      const current = await this.noteGetCAS(namespace);
      if (current.revision !== expectedRevision) {
        throw Object.assign(memoryError('ERR_CONFLICT', 'Memory note revision changed'), { revision:current.revision });
      }
      const next = { content, revision:current.revision + 1 };
      if (namespace) {
        const intent = await this.#makeNoteIntent(namespace, next);
        await this.#writeAtomic(path.join(this.root, '.note-intent.json'), JSON.stringify(intent));
        await this.#commitNoteIntent(intent);
        return next;
      }
      await this.#writeAtomic(path.join(this.root, '.memory-note.json'), JSON.stringify({ schema_version:2, ...next }));
      await this.#writeAtomic(path.join(this.root, 'MEMORY.md'), content);
      return next;
  }

  async #makeNoteIntent(namespace, next) {
    const state = await readJSON(path.join(this.root, '.memory-notes.json'), { sequence:0, notes:{}, events:[] });
    const key = JSON.stringify([namespace.environment_id, namespace.project_id || null, namespace.thread_id || null]);
    const value = { namespace:{ ...namespace, schema_version:2, note_revision:next.revision }, ...next };
    state.notes[key] = value;
    state.sequence += 1;
    state.events.push({ event_id:randomUUID(), sequence:state.sequence,
      entity_type:'MemoryNote', entity_key:key, change:'upsert', value });
    if (Buffer.byteLength(JSON.stringify(state)) > 16 * 1024 * 1024) throw memoryError('ERR_UNAVAILABLE', 'Memory note journal full');
    return { state, namespace, content:next.content };
  }

  async #recoverNoteIntent() {
    await requireNoPendingIntent(this.root, '.note-intent.json');
  }

  // Only the current write can commit its in-memory intent. Disk metadata is not authority.
  async #commitNoteIntent(intent) {
    const intentPath = path.join(this.root, '.note-intent.json');
    const namespace = intent.namespace;
    try { memoryNamespacePath('/memory-root', namespace); }
    catch { throw memoryError('ERR_MEMORY_UNAVAILABLE', 'Invalid memory note intent'); }
    const key = JSON.stringify([namespace.environment_id, namespace.project_id || null, namespace.thread_id || null]);
    const value = intent.state?.notes?.[key];
    if (typeof intent.content !== 'string' || Buffer.byteLength(intent.content) > 16 * 1024 ||
        !Number.isSafeInteger(intent.state?.sequence) || intent.state.sequence < 1 ||
        !Array.isArray(intent.state.events) || value?.content !== intent.content ||
        !Number.isSafeInteger(value?.revision) || value.revision < 1) {
      throw memoryError('ERR_MEMORY_UNAVAILABLE', 'Invalid memory note intent');
    }
    const encoded = JSON.stringify(intent.state);
    if (Buffer.byteLength(encoded) > 16 * 1024 * 1024) throw memoryError('ERR_MEMORY_UNAVAILABLE', 'Memory note journal full');
    const noteDirectory = await secureDirectory(this.root, ['.notes', namespace.thread_id || 'project']);
    await this.#writeAtomic(path.join(noteDirectory, 'MEMORY.md'), intent.content);
    await this.#writeAtomic(path.join(this.root, '.memory-notes.json'), encoded);
    await unlink(intentPath);
  }

  scopedNoteGet(namespace) {
    return serializeWrite(`${this.root}:note`, async () => {
      await this.#recoverNoteIntent();
      await this.#recoverImportIntent();
      return this.noteGetCAS(namespace);
    });
  }

  notesProjection(namespace) {
    return serializeWrite(`${this.root}:note`, async () => {
      await this.#recoverNoteIntent();
      await this.#recoverImportIntent();
      const state = await readJSON(path.join(this.root, '.memory-notes.json'), { sequence:0, notes:{}, events:[] });
      const notes = Object.entries(state.notes).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
        .map(([, value]) => value)
        .filter((value) => !namespace.thread_id || value.namespace.thread_id === namespace.thread_id);
      return { notes, sequence:state.sequence };
    });
  }

  notesEvents(afterSequence) {
    return serializeWrite(`${this.root}:note`, async () => {
      await this.#recoverNoteIntent();
      await this.#recoverImportIntent();
      const state = await readJSON(path.join(this.root, '.memory-notes.json'), { sequence:0, notes:{}, events:[] });
      return state.events.filter((event) => event.sequence > afterSequence);
    });
  }

  notesRetentionAvailable(afterSequence) {
    return serializeWrite(`${this.root}:note`, async () => {
      await this.#recoverNoteIntent();
      await this.#recoverImportIntent();
      const state = await readJSON(path.join(this.root, '.memory-notes.json'), { sequence:0, notes:{}, events:[] });
      if (!Number.isSafeInteger(state.sequence) || state.sequence < afterSequence || !Array.isArray(state.events)) return false;
      const later = state.events.filter((event) => event.sequence > afterSequence);
      return later.length === state.sequence - afterSequence &&
        later.every((event, index) => event.sequence === afterSequence + index + 1);
    });
  }

  captureScoped(events) {
    const validated = validateMemoryEvents(events, { unicodeScalars:true });
    return serializeWrite(`${this.root}:capture`, async () => {
      await this.#recoverCaptureIntent();
      await this.#recoverImportIntent();
      const ledgerPath = path.join(this.root, '.memory-receipts.json');
      await secureDirectory(this.root, ['captures']);
      const ledger = await readJSON(ledgerPath, { sequence:0, accepted_keys:{} });
      if (!ledger.accepted_keys || Array.isArray(ledger.accepted_keys)) ledger.accepted_keys = {};
      let sequence = ledger.sequence || 0;
      const byKey = new Map();
      const prepared = validated.map((item) => {
        const key = `${item.session_id}:${item.ingest_key}`;
        let assigned = ledger.accepted_keys[key] || byKey.get(key);
        if (!assigned) { assigned = ++sequence; byKey.set(key, assigned); }
        return { ...item, sequence:assigned };
      });
      for (const [key, assigned] of byKey) ledger.accepted_keys[key] = assigned;
      ledger.sequence = sequence;
      const intent = { events:prepared, ledger };
      await this.#commitCaptureIntent(intent, byKey.size > 0);
      return prepared.map((item) => item.ingest_key);
    });
  }

  recoverCapture() {
    return serializeWrite(`${this.root}:capture`, async () => {
      await this.#recoverNoteIntent();
      await this.#recoverCaptureIntent();
      await this.#recoverImportIntent();
    });
  }

  scopedSessionsConsistent() {
    return serializeWrite(`${this.root}:capture`, async () => {
      await this.#recoverCaptureIntent();
      await this.#recoverImportIntent();
      return this.scopedSessions();
    });
  }

  async #recoverCaptureIntent() {
    await requireNoPendingIntent(this.root, '.capture-intent.json');
  }

  // Only the current write can commit its in-memory intent. Disk metadata is not authority.
  async #commitCaptureIntent(intent, ledgerChanged) {
    const file = path.join(this.root, '.capture-intent.json');
    if (!Array.isArray(intent.events) || !intent.ledger ||
        !Number.isSafeInteger(intent.ledger.sequence) || intent.ledger.sequence < 0 ||
        !intent.ledger.accepted_keys || typeof intent.ledger.accepted_keys !== 'object') {
      throw memoryError('ERR_MEMORY_UNAVAILABLE', 'Memory capture intent is invalid');
    }
    const events = intent.events.map(({ sequence, ...event }) => ({ sequence, event }));
    const valid = validateMemoryEvents(events.map(({ event }) => event), { unicodeScalars:true });
    if (events.some(({ sequence }, index) => !Number.isSafeInteger(sequence) || sequence < 1 ||
        sequence > intent.ledger.sequence || intent.ledger.accepted_keys[`${valid[index].session_id}:${valid[index].ingest_key}`] !== sequence)) {
      throw memoryError('ERR_MEMORY_UNAVAILABLE', 'Memory capture intent is invalid');
    }
    let staged = false;
    await this.#capture(valid.map((event, index) => ({ ...event, sequence:events[index].sequence })),
      async sessionsChanged => {
        if (!sessionsChanged && !ledgerChanged) return;
        await this.#writeAtomic(file, JSON.stringify(intent));
        staged = true;
      });
    if (!staged) return;
    if (ledgerChanged) await this.#writeAtomic(path.join(this.root, '.memory-receipts.json'), JSON.stringify(intent.ledger));
    await unlink(file);
  }

  async scopedSessions() {
    const records = [];
    const folder = this.captureRoot;
    let names;
    try { names = await readdir(folder); }
    catch (error) { if (error.code === 'ENOENT') return records; throw error; }
    for (const name of names.filter((item) => /^session-[0-9a-f-]{36}\.json$/.test(item))) {
      const filename = path.join(folder, name);
      try {
        const record = await readSessionFile(filename);
        if (record.id === name.slice(8, -5) && Array.isArray(record.messages)) records.push(record);
      } catch { continue; }
    }
    return records.sort((a, b) => String(a.id).localeCompare(String(b.id)));
  }

  async scopedEvents() {
    const records = await this.scopedSessions();
    return records.flatMap((record) => Array.isArray(record.events) ? record.events
      .filter((event) => Number.isSafeInteger(event.sequence) && event.sequence > 0)
      .map((event) => ({ session_id:record.id, event:event.event, ingest_key:event.ingest_key, sequence:event.sequence })) : []);
  }

  async scopedReceipts() {
    return readJSON(path.join(this.root, '.memory-receipts.json'), { sequence:0, accepted_keys:{} });
  }

  async importRecords(records, { namespace, note } = {}) {
    return serializeWrite(`${this.root}:capture`, async () => {
      await this.#recoverNoteIntent();
      await this.#recoverCaptureIntent();
      await this.#recoverImportIntent();
      const normalized = records.map((record) => ({
        schema_version:1, id:record.id,
        created_at:record.created_at || new Date(0).toISOString(),
        updated_at:record.updated_at || new Date(0).toISOString(),
        messages:record.messages, events:Array.isArray(record.events) ? record.events : []
      }));
      if (new Set(normalized.map((record) => record.id)).size !== normalized.length) throw memoryError('ERR_IMPORT', 'Duplicate import session');
      await secureDirectory(this.root, ['captures']);
      for (const record of normalized) {
        const target = path.join(this.captureRoot, `session-${record.id}.json`);
        try { await lstat(target); throw memoryError('ERR_CONFLICT', 'Memory session already exists'); }
        catch (cause) { if (cause.code !== 'ENOENT') throw cause; }
      }
      let noteIntent;
      if (note !== undefined) {
        const current = await this.noteGetCAS(namespace);
        if (current.revision !== 0) throw Object.assign(memoryError('ERR_CONFLICT', 'Memory note revision changed'), { revision:current.revision });
        noteIntent = await this.#makeNoteIntent(namespace, { content:note.content, revision:1 });
      }
      const intent = { records:normalized, ...(noteIntent ? { note_intent:noteIntent } : {}) };
      const journal = JSON.stringify(intent);
      if (Buffer.byteLength(journal) > 32 * 1024 * 1024) throw memoryError('ERR_IMPORT', 'Memory import intent too large');
      const encoded = normalized.map((record) => encodeSession(record, true));
      await this.#writeAtomic(path.join(this.root, '.import-intent.json'), journal);
      await this.#commitImportIntent(intent, encoded);
      return normalized.length;
    });
  }

  async #recoverImportIntent() {
    await requireNoPendingIntent(this.root, '.import-intent.json');
  }

  // Only the current write can commit its in-memory intent. Disk metadata is not authority.
  async #commitImportIntent(intent, encoded) {
    const file = path.join(this.root, '.import-intent.json');
    if (!Array.isArray(intent.records) || intent.records.length > 500 ||
        intent.records.some((record) => !CANONICAL_UUID.test(record?.id || '') || !Array.isArray(record.messages) ||
          !Array.isArray(record.events)) || new Set(intent.records.map((record) => record.id)).size !== intent.records.length) {
      throw memoryError('ERR_MEMORY_UNAVAILABLE', 'Invalid memory import intent');
    }
    await secureDirectory(this.root, ['captures']);
    for (const [index, record] of intent.records.entries()) {
      const target = path.join(this.captureRoot, `session-${record.id}.json`);
      const existing = await readOptionalSession(target);
      if (existing && !isDeepStrictEqual(existing, record)) throw memoryError('ERR_CONFLICT', 'Import session changed during recovery');
      if (!existing) await this.#writeAtomic(target, encoded[index]);
    }
    if (intent.note_intent) {
      await this.#writeAtomic(path.join(this.root, '.note-intent.json'), JSON.stringify(intent.note_intent));
      await this.#commitNoteIntent(intent.note_intent);
    }
    await unlink(file);
  }

  async mapLegacySession(sessionID, legacyRoot = this.root) {
    return serializeWrite(`${this.root}:capture`, async () => {
      await this.#recoverCaptureIntent();
      await this.#recoverImportIntent();
      return this.#mapLegacySession(sessionID, legacyRoot);
    });
  }

  async #mapLegacySession(sessionID, legacyRoot) {
    if (!CANONICAL_UUID.test(sessionID || '')) throw memoryError('ERR_INVALID', 'Invalid legacy session ID');
    const legacyCandidates = [
      path.join(legacyRoot, `session-${sessionID}.json`),
      path.join(legacyRoot, 'captures', `session-${sessionID}.json`)
    ];
    let sourcePath;
    let record;
    for (const candidate of legacyCandidates) {
      try {
        record = await readSessionFile(candidate);
        sourcePath = candidate;
        break;
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    if (!record || record.id?.toLowerCase() !== sessionID) throw memoryError('ERR_IMPORT', 'Legacy session is not a valid v1 record');
    if (!Array.isArray(record.messages)) throw memoryError('ERR_IMPORT', 'Legacy session messages are invalid');
    const marker = path.join(this.root, '.legacy-mappings', `${sessionID}.json`);
    const prior = await readJSON(marker, null);
    const target = path.join(this.captureRoot, `session-${sessionID}.json`);
    const existing = await readOptionalSession(target);
    if (prior && existing) return { mapped:true, session_id:sessionID };
    const events = Array.isArray(record.events) ? record.events : [];
    const imported = {
      schema_version:1,
      id:sessionID,
      created_at:typeof record.created_at === 'string' ? record.created_at : new Date(0).toISOString(),
      updated_at:typeof record.updated_at === 'string' ? record.updated_at : new Date(0).toISOString(),
      messages:record.messages.filter((item) => ['user', 'assistant'].includes(item?.role) && typeof item.content === 'string')
        .map((item) => ({ role:item.role, content:item.content, created_at:item.created_at || record.updated_at || record.created_at || new Date(0).toISOString() })),
      events
    };
    if (existing && !isDeepStrictEqual(existing, imported)) throw memoryError('ERR_CONFLICT', 'Legacy session already has a different scoped record');
    if (!existing) await this.#writeAtomic(target, encodeSession(imported, true));
    await this.#writeAtomic(marker, JSON.stringify({ schema_version:1, session_id:sessionID, source:'legacy-v1', mapped_at:new Date().toISOString() }));
    if (!sourcePath) throw memoryError('ERR_IMPORT', 'Legacy source not found');
    return { mapped:true, session_id:sessionID };
  }

  async #capture(events, writeIntent) {
    const now = new Date().toISOString();
    const { records, writes, acceptedKeys } = await reduceCaptureRecords(events, now, Boolean(writeIntent), async id => {
      try { return await readSessionFile(path.join(this.captureRoot, `session-${id}.json`)); }
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    });
    await writeIntent?.(writes.size > 0);
    for (const id of writes) {
      await this.#writeAtomic(path.join(this.captureRoot, `session-${id}.json`), records.get(id));
    }
    return acceptedKeys;
  }

  async #recall(question, { maxCharacters = 5000, limit = 3, includeNote = true, unicodeScalars = false } = {}) {
    if (typeof question !== 'string' || question.length > 4000 || !question.trim() || (unicodeScalars ? [...question].length : question.length) > 2000) throw new Error('invalid_question');
    const note = includeNote ? (await this.#readNote()).trim() : '';
    const candidates = this.#sessionCandidates();
    return rankMemoryRecall(question, candidates, { maxCharacters, limit, unicodeScalars, note });
  }

  async *#sessionCandidates() {
    const entries = [];
    const newest = (a, b) => b.mtime - a.mtime;
    for (const [folder, source] of [[this.root, 'local'], [this.captureRoot, 'captured']]) {
      let names;
      try {
        names = (await readdir(folder)).filter(name => /^session-[0-9a-f-]{36}\.json$/i.test(name));
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }
      for (const name of names) {
        const filename = path.join(folder, name);
        try {
          const info = await lstat(filename, { bigint:true });
          if (!validSessionFile(info)) continue;
          const mtime = Number(info.mtimeNs / 1_000_000n) + Number(info.mtimeNs % 1_000_000n) / 1e6;
          entries.push({ filename, source, info, mtime });
          // Stable selection preserves the legacy tie order across both folders.
          if (entries.length === 2 * RECALL_SESSION_LIMIT) entries.sort(newest).length = RECALL_SESSION_LIMIT;
        } catch {}
      }
    }
    entries.sort(newest);
    for (const { filename, source, info } of entries.slice(0, RECALL_SESSION_LIMIT)) {
      let record;
      try { record = await readSessionFile(filename, info); }
      catch { continue; }
      if (typeof record?.id === 'string' && record.id.toLowerCase() === path.basename(filename).slice(8, -5).toLowerCase()) {
        yield { source, record };
      }
    }
  }

  async #writeAtomic(filename, content) {
    await secureDirectory(path.dirname(filename));
    const temporary = `${filename}.${randomUUID()}.tmp`;
    try {
      try {
        const existing = await lstat(filename);
        if (!existing.isFile() || existing.isSymbolicLink()) throw memoryError('ERR_SCOPE', 'Memory file path is not a regular file');
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
      await writeFile(temporary, content, { mode:0o600, flag:'wx' });
      await rename(temporary, filename);
      await chmod(filename, 0o600);
    } catch (error) {
      const { rm } = await import('node:fs/promises');
      await rm(temporary, { force:true }).catch(() => {});
      throw error;
    }
  }
}

async function readJSON(filename, fallback) {
  try {
    const info = await lstat(filename);
    if (!info.isFile() || info.isSymbolicLink()) throw memoryError('ERR_SCOPE', 'Memory metadata path is not a regular file');
    return JSON.parse(await readFile(filename, 'utf8'));
  }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
}

async function readText(filename, fallback) {
  try {
    const info = await lstat(filename);
    if (!info.isFile() || info.isSymbolicLink()) throw memoryError('ERR_SCOPE', 'Memory note path is not a regular file');
    return await readFile(filename, 'utf8');
  }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
}
