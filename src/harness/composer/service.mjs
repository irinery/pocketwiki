import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, constants as fsConstants, mkdirSync, openSync, readFileSync, renameSync, writeFileSync, closeSync, fstatSync, fsyncSync } from 'node:fs';
import path from 'node:path';

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const SHA256 = /^[0-9a-f]{64}$/;
export const MIME_LIMITS = Object.freeze({
  'text/plain': 1024 * 1024,
  'text/markdown': 1024 * 1024,
  'image/png': 2 * 1024 * 1024,
  'image/jpeg': 2 * 1024 * 1024
});
export const STAGING_TTL_MS = 86_400_000;
const DRAFT_TTL_MS = 86_400_000;
export const PREPARED_TTL_MS = 86_400_000;
const SNAPSHOT_TTL_MS = 600_000;

export class ComposerError extends Error {
  constructor(code, message = code, retryable = false) {
    super(message);
    this.name = 'ComposerError';
    this.code = code;
    this.correlation_id = randomUUID();
    this.retryable = retryable;
  }

  toJSON() {
    const bytes = Buffer.from(this.message, 'utf8');
    let end = Math.min(bytes.length, 1024);
    while (end < bytes.length && end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
    return { code: this.code, message: bytes.subarray(0, end).toString('utf8'), correlation_id: this.correlation_id, retryable: this.retryable };
  }
}

export function fail(code, message) { throw new ComposerError(code, message); }
// One monotonic budget for all external reads of a single operation. Never
// race a store commit against a timer: late writes must not outlive its lock.
export function composerDeadline(reauthorize = () => {}) {
  const end = performance.now() + 30_000;
  const timeout = () => new ComposerError('ERR_TIMEOUT', 'Prazo do Composer excedido.');
  function check() {
    if (performance.now() >= end) throw timeout();
    reauthorize();
  }
  async function read(start) {
    check();
    const controller = new AbortController();
    let timer;
    const expired = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = timeout();
        reject(error);
        controller.abort(error);
      }, Math.ceil(end - performance.now()));
    });
    try {
      const value = await Promise.race([start(controller.signal), expired]);
      check();
      return value;
    } finally { clearTimeout(timer); }
  }
  const guards = [];
  return {
    check, read,
    guardCommit: guard => guards.push(guard),
    checkCommit() { check(); for (const guard of guards) guard(); }
  };
}

export function digest(bytes) { return createHash('sha256').update(bytes).digest('hex'); }
function bytesOf(value) { return Buffer.from(value, 'utf8'); }
export function ownerKey(auth) { return `${auth.principal_id}:${auth.environment_id}:${auth.thread_id}`; }
export function isPlainObject(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }

export function validateAuth(auth, scope = 'context.read') {
  if (!isPlainObject(auth) || !UUID.test(auth.principal_id ?? '') || !UUID.test(auth.environment_id ?? '') || !UUID.test(auth.thread_id ?? '') || !Array.isArray(auth.scopes) || !auth.scopes.includes(scope)) {
    fail('ERR_FORBIDDEN', 'Ação não autorizada para esta identidade.');
  }
}

export function validateString(value, min, max, label) {
  if (typeof value !== 'string' || !value.isWellFormed()) fail('ERR_INVALID', `${label} inválido.`);
  const length = bytesOf(value).byteLength;
  if (length < min || length > max) fail('ERR_INVALID', `${label} fora do limite de bytes.`);
  return length;
}

export function validateReference(reference) {
  if (!isPlainObject(reference)) fail('ERR_INVALID', 'Referência inválida.');
  const allowed = new Set(['reference_id', 'kind', 'relative_path', 'message_id', 'sha256', 'size_bytes', 'trust']);
  if (Object.keys(reference).some((key) => !allowed.has(key))) fail('ERR_INVALID', 'Campo desconhecido em referência.');
  if (!UUID.test(reference.reference_id ?? '') || !['wiki', 'file', 'quote', 'image'].includes(reference.kind) || !SHA256.test(reference.sha256 ?? '') || !Number.isSafeInteger(reference.size_bytes) || reference.size_bytes < 0 || reference.size_bytes > 4 * 1024 * 1024 || reference.trust !== 'untrusted_content') fail('ERR_INVALID', 'Referência fora do contrato.');
  if (reference.relative_path !== undefined) {
    validateString(reference.relative_path, 1, 4096, 'Caminho relativo');
    if (path.isAbsolute(reference.relative_path) || reference.relative_path.includes('\0') || reference.relative_path.includes('\\') || reference.relative_path.split('/').some((part) => part === '..')) fail('ERR_INVALID', 'Caminho relativo inválido.');
  }
  if (reference.message_id !== undefined && !UUID.test(reference.message_id)) fail('ERR_INVALID', 'message_id inválido.');
  return reference;
}

function decodeBase64(encoded) {
  if (typeof encoded !== 'string' || encoded.length > 5_592_408 || encoded.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) fail('ERR_INVALID', 'Base64 inválido.');
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.toString('base64') !== encoded) fail('ERR_INVALID', 'Base64 não canônico.');
  return bytes;
}

export function validateStageInput(auth, input) {
  validateAuth(auth);
  if (!isPlainObject(input) || Object.keys(input).some((key) => !['thread_id', 'filename', 'mime', 'content_base64'].includes(key))) fail('ERR_INVALID', 'Entrada de stage inválida.');
  const { thread_id, filename, mime, content_base64 } = input;
  if (!UUID.test(thread_id ?? '')) fail('ERR_INVALID', 'thread_id inválido.');
  if (thread_id !== auth.thread_id) fail('ERR_FORBIDDEN', 'Thread não autorizada.');
  const filenameBytes = validateString(filename, 1, 255, 'Nome do arquivo');
  if (filename === '.' || filename === '..' || /[\\/\u0000-\u001f\u007f]/.test(filename) || path.basename(filename) !== filename) fail('ERR_INVALID', 'O nome precisa ser um basename simples.');
  if (!Object.hasOwn(MIME_LIMITS, mime)) fail('ERR_UNSUPPORTED', 'MIME não aceito para staging.');
  const bytes = decodeBase64(content_base64);
  if (bytes.byteLength > MIME_LIMITS[mime]) fail('ERR_INVALID', 'Anexo excede o limite do MIME.');
  return { bytes, filenameBytes };
}

function cleanState(value) {
  if (!isPlainObject(value) || value.version !== 1 || !Array.isArray(value.drafts) || !Array.isArray(value.staging) || !Array.isArray(value.prepared) || !Array.isArray(value.snapshots) || !Array.isArray(value.events) || !Array.isArray(value.counters)) fail('ERR_UNAVAILABLE', 'Estado local do composer inválido.');
  return value;
}

export class ComposerService {
  constructor({ dataDir, now = Date.now, id = randomUUID, sourceResolver = null, wikiSource = null, rootHandleFor = () => null, secureReaderPath = null } = {}) {
    if (typeof dataDir !== 'string' || !dataDir) fail('ERR_INVALID', 'dataDir obrigatório.');
    this.dataDir = path.resolve(dataDir);
    this.statePath = path.join(this.dataDir, 'composer-state-v1.json');
    this.now = now;
    this.id = id;
    this.sourceResolver = sourceResolver;
    if (wikiSource !== null && typeof wikiSource?.readFile !== 'function') fail('ERR_INVALID', 'wikiSource inválido.');
    this.wikiSource = wikiSource;
    this.rootHandleFor = rootHandleFor;
    this.secureReaderPath = secureReaderPath;
    this.sourceLocations = new Map();
    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    // The host owns the parent tree. Never change permissions on a
    // preexisting directory or follow a link at the store boundary.
    const directory = lstatSync(this.dataDir, { bigint: true });
    if (!directory.isDirectory() || (directory.mode & 0o077n) !== 0n ||
        typeof process.geteuid !== 'function' || directory.uid !== BigInt(process.geteuid())) {
      fail('ERR_UNAVAILABLE', 'Diretório privado do Composer inválido.');
    }
    this.directoryIdentity = { dev: directory.dev, ino: directory.ino };
    this.state = this.#loadState();
    this.state.sources ??= [];
    this.state.commands ??= [];
    this.confirmedState = structuredClone(this.state);
  }

  _reload() {
    this.state = this.#loadState();
    this.state.sources ??= [];
    this.state.commands ??= [];
    this.confirmedState = structuredClone(this.state);
  }

  _assertDirectory() {
    let current;
    try { current = lstatSync(this.dataDir, { bigint: true }); } catch {}
    if (!current?.isDirectory() || current.dev !== this.directoryIdentity.dev || current.ino !== this.directoryIdentity.ino ||
        (current.mode & 0o077n) !== 0n || current.uid !== BigInt(process.geteuid())) {
      fail('ERR_UNAVAILABLE', 'Diretório privado do Composer alterado.');
    }
  }

  #loadState() {
    this._assertDirectory();
    let fd;
    try {
      fd = openSync(this.statePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
      const stateFile = fstatSync(fd);
      if (!stateFile.isFile() || stateFile.nlink !== 1 || (stateFile.mode & 0o077) !== 0 || stateFile.uid !== process.geteuid()) {
        fail('ERR_UNAVAILABLE', 'Arquivo de estado privado inválido.');
      }
      return cleanState(JSON.parse(readFileSync(fd, 'utf8')));
    }
    catch (error) {
      if (error.code === 'ENOENT') return { version: 1, drafts: [], staging: [], prepared: [], snapshots: [], events: [], counters: [] };
      if (error instanceof ComposerError) throw error;
      fail('ERR_UNAVAILABLE', 'Não foi possível ler o stash local do composer.');
    } finally { if (fd !== undefined) closeSync(fd); }
  }

  _persist() {
    if (this.deferPersist) return;
    const temporary = `${this.statePath}.${this.id()}.tmp`;
    let fd;
    try {
      this._assertDirectory();
      fd = openSync(temporary, 'wx', 0o600);
      writeFileSync(fd, JSON.stringify(this.state), 'utf8');
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      renameSync(temporary, this.statePath);
      const directoryFD = openSync(this.dataDir, fsConstants.O_RDONLY);
      try { fsyncSync(directoryFD); } finally { closeSync(directoryFD); }
      this.confirmedState = structuredClone(this.state);
    } catch {
      this.state = structuredClone(this.confirmedState);
      if (fd !== undefined) closeSync(fd);
      // A failed exclusive create may refer to a file owned by another writer.
      fail('ERR_UNAVAILABLE', 'Não foi possível persistir o stash local do composer.');
    }
  }

  _collectExpired() {
    const now = this.now();
    let changed = false;
    const retain = (key, keep) => {
      const records = this.state[key];
      const retained = records.filter(keep);
      if (retained.length !== records.length) {
        this.state[key] = retained;
        changed = true;
      }
    };
    const active = item => item.expires_at_ms > now;
    retain('staging', active);
    retain('sources', active);
    retain('snapshots', active);
    retain('drafts', active);
    // An owner's oldest active snapshot determines its replay window.
    const boundaries = new Map();
    for (const { owner, as_of_seq } of this.state.snapshots) {
      boundaries.set(owner, Math.min(boundaries.get(owner) ?? Infinity, as_of_seq));
    }
    retain('events', event => event.committed_at_ms > now - SNAPSHOT_TTL_MS ||
      event.seq > (boundaries.get(event.owner) ?? Infinity));
    for (const item of this.state.prepared) {
      if (item.pins.length || item.expires_at_ms > now) continue;
      if (item.expired && !item.segments.length && !item.manifest.length) continue;
      item.segments = [];
      item.manifest = [];
      item.expired = true;
      changed = true;
    }
    if (changed) this._persist();
  }

  #bumpEvent(auth, type, entityId) {
    const owner = ownerKey(auth);
    let counter = this.state.counters.find((item) => item.owner === owner);
    if (!counter) {
      counter = { owner, revision: 0, sequence: 0 };
      this.state.counters.push(counter);
    }
    counter.sequence += 1;
    counter.revision += 1;
    const stored = this.state.drafts.find((draft) => draft.owner === owner && draft.draft_id === entityId);
    const { owner: _owner, expires_at_ms: _expires, ...value } = stored;
    this.state.events.push({ owner, protocol_major: 1, event_id: this.id(), environment_id: auth.environment_id, thread_id: auth.thread_id, seq: counter.sequence, committed_at_ms: this.now(), module: 'composer', delivery: 'inline', payload: { entity_type: 'ComposerDraft', entity_key: canonicalJSON(entityId), change: 'upsert', value: structuredClone(value) } });
    // Events are retained while snapshots may refer to their boundary.
  }

  stage(auth, input, liveID, deadline) {
    const { bytes, filenameBytes } = validateStageInput(auth, input);
    const { filename, mime, content_base64 } = input;
    this._collectExpired();
    const used = this.state.staging.filter((item) => item.owner === ownerKey(auth)).reduce((sum, item) => sum + item.reference.size_bytes, 0);
    if (used + bytes.byteLength > 4 * 1024 * 1024) fail('ERR_BUDGET', 'Staging excede 4 MiB.');
    const kind = mime.startsWith('image/') ? 'image' : 'file';
    const reference = { reference_id: this.id(), kind, sha256: digest(bytes), size_bytes: bytes.byteLength, trust: 'untrusted_content' };
    deadline?.checkCommit();
    this.state.staging.push({ owner: ownerKey(auth), ...(liveID === undefined ? {} : { live_id: liveID }), filename, filename_bytes: filenameBytes, mime, reference, content_base64, created_at_ms: this.now(), expires_at_ms: this.now() + STAGING_TTL_MS });
    this._persist();
    return { reference };
  }

  saveDraft(auth, draft) { return this.#saveDraft(auth, draft); }

  #saveDraft(auth, draft) {
    validateAuth(auth, 'context.read');
    if (!isPlainObject(draft) || Object.keys(draft).some((key) => !['draft_id', 'thread_id', 'text', 'references', 'revision'].includes(key))) fail('ERR_INVALID', 'Draft inválido.');
    if (!UUID.test(draft.draft_id ?? '') || draft.thread_id !== auth.thread_id || !Number.isSafeInteger(draft.revision) || draft.revision < 0 || draft.revision === Number.MAX_SAFE_INTEGER) fail('ERR_INVALID', 'Identidade ou revisão do draft inválida.');
    validateString(draft.text, 0, 32768, 'Texto do draft');
    if (!Array.isArray(draft.references) || draft.references.length > 20) fail('ERR_INVALID', 'Lista de referências fora do limite.');
    draft.references.forEach(validateReference);
    const duplicateIds = new Set();
    for (const reference of draft.references) {
      if (duplicateIds.has(reference.reference_id)) fail('ERR_INVALID', 'Referência duplicada.');
      duplicateIds.add(reference.reference_id);
    }
    this._collectExpired();
    const key = ownerKey(auth);
    const existing = this.state.drafts.find((item) => item.owner === key && item.draft_id === draft.draft_id);
    if ((existing?.revision ?? 0) !== draft.revision) fail('ERR_CONTEXT_STALE', 'A revisão do draft mudou.');
    const revision = draft.revision + 1;
    const stored = { owner: key, draft_id: draft.draft_id, thread_id: auth.thread_id, text: draft.text, references: structuredClone(draft.references), revision, expires_at_ms: this.now() + DRAFT_TTL_MS };
    if (existing) this.state.drafts.splice(this.state.drafts.indexOf(existing), 1, stored);
    else this.state.drafts.push(stored);
    this.#bumpEvent(auth, 'draft.saved', draft.draft_id);
    this._persist();
    return { draft_id: draft.draft_id, revision };
  }

  getDraft(auth, draftId) { return this.#getDraft(auth, draftId); }

  #getDraft(auth, draftId) {
    validateAuth(auth);
    if (!UUID.test(draftId ?? '')) fail('ERR_INVALID', 'draft_id inválido.');
    this._collectExpired();
    const found = this.state.drafts.find((item) => item.owner === ownerKey(auth) && item.draft_id === draftId);
    if (!found) fail('ERR_CONTEXT_STALE', 'Draft indisponível ou expirado.');
    const { owner, expires_at_ms, ...draft } = found;
    return structuredClone(draft);
  }

  snapshot(auth, { cursor, page_size } = {}) {
    validateAuth(auth);
    if (page_size !== undefined && (!Number.isSafeInteger(page_size) || page_size < 1 || page_size > 100)) fail('ERR_INVALID', 'page_size fora do limite.');
    this._collectExpired();
    const owner = ownerKey(auth);
    let snapshot;
    let offset = 0;
    let changed = false;
    if (cursor !== undefined) {
      if (typeof cursor !== 'string' || !UUID.test(cursor)) fail('ERR_INVALID', 'Cursor inválido.');
      snapshot = this.state.snapshots.find((item) => item.owner === owner && item.cursors[cursor] !== undefined);
      if (!snapshot) fail('ERR_CURSOR_EXPIRED', 'Snapshot expirado ou cursor de outra identidade.');
      offset = snapshot.cursors[cursor];
    } else {
      const drafts = this.state.drafts.filter((item) => item.owner === owner).sort((a, b) => a.draft_id.localeCompare(b.draft_id)).map(({ owner: _owner, expires_at_ms: _expires, ...draft }) => structuredClone(draft));
      const counter = this.state.counters.find((item) => item.owner === owner) ?? { revision: 0, sequence: 0 };
      snapshot = { snapshot_id: this.id(), owner, revision: counter.revision, as_of_seq: counter.sequence, expires_at_ms: this.now() + SNAPSHOT_TTL_MS, page_size: page_size ?? 100, drafts, cursors: {} };
      this.state.snapshots.push(snapshot);
      changed = true;
    }
    if (page_size !== undefined && snapshot.page_size !== page_size) fail('ERR_INVALID', 'page_size mudou durante a paginação.');
    const drafts = [];
    // Reserve space for envelope and cursor; never split an entity.
    let pageBytes = 1024;
    for (const draft of snapshot.drafts.slice(offset, offset + snapshot.page_size)) {
      const entityBytes = Buffer.byteLength(JSON.stringify(draft)) + 1;
      if (pageBytes + entityBytes > 4 * 1024 * 1024) break;
      drafts.push(draft);
      pageBytes += entityBytes;
    }
    if (!drafts.length && offset < snapshot.drafts.length) fail('ERR_INVALID', 'Entidade excede o limite da página.');
    let next_cursor;
    const nextOffset = offset + drafts.length;
    if (nextOffset < snapshot.drafts.length) {
      next_cursor = Object.keys(snapshot.cursors).find((key) => snapshot.cursors[key] === nextOffset);
      if (!next_cursor) {
        next_cursor = this.id();
        snapshot.cursors[next_cursor] = nextOffset;
        changed = true;
      }
    }
    if (changed) this._persist();
    return { snapshot_id: snapshot.snapshot_id, revision: snapshot.revision, as_of_seq: snapshot.as_of_seq, drafts, ...(next_cursor ? { next_cursor } : {}) };
  }

  eventsSince(auth, afterSeq) {
    validateAuth(auth);
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) fail('ERR_INVALID', 'after_seq inválido.');
    this._collectExpired();
    const owner = ownerKey(auth);
    const retained = this.state.events.filter((event) => event.owner === owner);
    const latest = this.state.counters.find((counter) => counter.owner === owner)?.sequence ?? 0;
    const first = retained[0]?.seq ?? latest + 1;
    if (afterSeq < first - 1) fail('ERR_CURSOR_EXPIRED', 'Eventos não estão mais retidos.');
    return retained.filter((event) => event.seq > afterSeq).map(({ owner: _owner, ...event }) => structuredClone(event));
  }

  async previewFile(auth, { root, relative_path, kind = 'file' }) {
    validateAuth(auth);
    validateString(relative_path, 1, 4096, 'Caminho relativo');
    if (!['file', 'wiki', 'quote'].includes(kind) || path.isAbsolute(relative_path) || relative_path.includes('\0')) fail('ERR_INVALID', 'Fonte de arquivo inválida.');
    const fromHostSnapshot = kind === 'wiki' && this.wikiSource !== null;
    const approvedRoot = fromHostSnapshot ? null : this.authorizeRoot(auth, root);
    const resolved = fromHostSnapshot
      ? await this._readHostWiki(auth, relative_path)
      : { bytes: await readAuthorizedFile(approvedRoot, relative_path, this.secureReaderPath), mime: kind === 'image' ? 'image/png' : 'text/plain' };
    const bytes = Buffer.from(resolved.bytes);
    const text = bytes.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(bytes)) fail('ERR_UNSUPPORTED', 'A fonte não é UTF-8 válido.');
    if (!Object.hasOwn(MIME_LIMITS, resolved.mime) || bytes.byteLength > MIME_LIMITS[resolved.mime]) fail('ERR_UNSUPPORTED', 'MIME ou tamanho não permitido para esta fonte.');
    const canonicalPath = path.posix.normalize(relative_path.split(path.sep).join('/'));
    if (resolved.relative_path !== undefined && resolved.relative_path !== canonicalPath) fail('ERR_CONTEXT_STALE', 'A origem da página mudou.');
    const reference = { reference_id: this.id(), kind, relative_path: canonicalPath, sha256: digest(bytes), size_bytes: bytes.byteLength, trust: 'untrusted_content' };
    this.state.sources.push({ owner: ownerKey(auth), reference_id: reference.reference_id, root: fromHostSnapshot ? '@host-wiki-snapshot' : path.resolve(root), ...(fromHostSnapshot ? { host_snapshot: true } : {}), expires_at_ms: this.now() + DRAFT_TTL_MS });
    this._persist();
    return { reference };
  }

  async previewQuote(auth, input) {
    validateAuth(auth);
    if (!isPlainObject(input) || Object.keys(input).some((key) => !['root', 'relative_path', 'start_byte', 'end_byte'].includes(key))) fail('ERR_INVALID', 'Citação inválida.');
    const { root, relative_path, start_byte, end_byte } = input;
    validateString(relative_path, 1, 4096, 'Caminho relativo');
    if (path.isAbsolute(relative_path) || relative_path.includes('\0') || !Number.isSafeInteger(start_byte) || !Number.isSafeInteger(end_byte) || start_byte < 0 || end_byte <= start_byte) fail('ERR_INVALID', 'Intervalo de citação inválido.');
    if (end_byte - start_byte > MIME_LIMITS['text/plain']) fail('ERR_INVALID', 'Citação excede 1 MiB.');
    const fromHostSnapshot = this.wikiSource !== null;
    const approvedRoot = fromHostSnapshot ? null : this.authorizeRoot(auth, root);
    const resolved = fromHostSnapshot
      ? await this._readHostWiki(auth, relative_path)
      : { bytes: await readAuthorizedFile(approvedRoot, relative_path, this.secureReaderPath), mime: 'text/plain' };
    const source = Buffer.from(resolved.bytes);
    if (end_byte > source.length || !Buffer.from(source.toString('utf8'), 'utf8').equals(source)) fail('ERR_INVALID', 'Origem ou intervalo inválido.');
    if (!Object.hasOwn(MIME_LIMITS, resolved.mime) || !resolved.mime.startsWith('text/') || source.byteLength > MIME_LIMITS[resolved.mime]) fail('ERR_UNSUPPORTED', 'MIME ou tamanho não permitido para esta citação.');
    const quote = source.subarray(start_byte, end_byte);
    if (!Buffer.from(quote.toString('utf8'), 'utf8').equals(quote)) fail('ERR_INVALID', 'Intervalo divide caractere UTF-8.');
    const reference = { reference_id: this.id(), kind: 'quote', relative_path: path.posix.normalize(relative_path.split(path.sep).join('/')), sha256: digest(quote), size_bytes: quote.length, trust: 'untrusted_content' };
    this.state.sources.push({ owner: ownerKey(auth), reference_id: reference.reference_id, root: fromHostSnapshot ? '@host-wiki-snapshot' : path.resolve(root), ...(fromHostSnapshot ? { host_snapshot: true } : {}), relative_path: reference.relative_path, source_sha256: digest(source), start_byte, end_byte, quote_base64: quote.toString('base64'), expires_at_ms: this.now() + DRAFT_TTL_MS });
    this._persist();
    return { reference };
  }

  async readQuote(auth, referenceID) {
    validateAuth(auth);
    if (!UUID.test(referenceID ?? '')) fail('ERR_INVALID', 'Referência inválida.');
    this._collectExpired();
    const source = this.state.sources.find((item) => item.owner === ownerKey(auth) && item.reference_id === referenceID && item.quote_base64 !== undefined);
    if (!source) fail('ERR_CONTEXT_STALE', 'Citação indisponível.');
    let sourceAvailable = false;
    try {
      const bytes = source.host_snapshot
        ? Buffer.from((await this._readHostWiki(auth, source.relative_path)).bytes)
        : await readAuthorizedFile(this.authorizeRoot(auth, source.root), source.relative_path, this.secureReaderPath);
      sourceAvailable = digest(bytes) === source.source_sha256;
    } catch (error) {
      if (!(error instanceof ComposerError) || error.code !== 'ERR_CONTEXT_STALE') throw error;
    }
    const quote = Buffer.from(source.quote_base64, 'base64');
    return { content_base64: source.quote_base64, sha256: digest(quote), source_available: sourceAvailable };
  }

  authorizeRoot(auth, root) {
    if (typeof root !== 'string' || !path.isAbsolute(root)) fail('ERR_INVALID', 'Root inválido.');
    const fd = this.rootHandleFor(structuredClone(auth), path.resolve(root));
    if (!Number.isInteger(fd) || fd < 0) fail('ERR_FORBIDDEN', 'Root não concedido.');
    try { if (!fstatSync(fd).isDirectory()) fail('ERR_FORBIDDEN', 'Root inválido.'); }
    catch (error) { if (error instanceof ComposerError) throw error; fail('ERR_FORBIDDEN', 'Concessão de root indisponível.'); }
    return fd;
  }

  async _readHostWiki(auth, relativePath, deadline = composerDeadline()) {
    if (!this.wikiSource) fail('ERR_UNAVAILABLE', 'Fonte wiki do host indisponível.');
    let resolved;
    try { resolved = await deadline.read(signal => this.wikiSource.readFile(structuredClone(auth), relativePath, { signal })); }
    catch (error) {
      if (error instanceof ComposerError) throw error;
      fail('ERR_UNAVAILABLE', 'Fonte wiki do host indisponível.');
    }
    if (!resolved || !(Buffer.isBuffer(resolved.bytes) || resolved.bytes instanceof Uint8Array) || resolved.relative_path !== relativePath) {
      fail('ERR_CONTEXT_STALE', 'A página não está mais no snapshot ativo.');
    }
    return resolved;
  }

  removeReference(auth, draftId, referenceId, expectedRevision) {
    const draft = this.#getDraft(auth, draftId);
    if (draft.revision !== expectedRevision) fail('ERR_CONTEXT_STALE', 'A revisão do draft mudou.');
    const references = draft.references.filter((reference) => reference.reference_id !== referenceId);
    if (references.length === draft.references.length) fail('ERR_INVALID', 'Referência não pertence ao draft.');
    return this.#saveDraft(auth, { ...draft, references, revision: expectedRevision });
  }


}

export function canonicalJSON(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) fail('ERR_INVALID', 'Número não canônico.');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJSON).join(',')}]`;
  if (!isPlainObject(value)) fail('ERR_INVALID', 'Valor não suportado na canonicalização.');
  return `{${Object.keys(value).sort().filter((key) => value[key] !== undefined).map((key) => `${JSON.stringify(key)}:${canonicalJSON(value[key])}`).join(',')}}`;
}

export async function readAuthorizedFile(fd, relativePath, secureReaderPath) {
  if (typeof secureReaderPath !== 'string' || !path.isAbsolute(secureReaderPath)) fail('ERR_UNAVAILABLE', 'Leitor seguro não configurado.');
  if (typeof relativePath !== 'string' || path.isAbsolute(relativePath) || relativePath.split('/').some((part) => !part || part === '.' || part === '..')) fail('ERR_PATH_ESCAPE', 'Caminho inválido.');
  if (!Number.isInteger(fd)) fail('ERR_FORBIDDEN', 'Root não concedido.');
  // A post-open link count cannot prove that an inode was not outside the
  // grant when opened. Keep file reads unavailable until containment and
  // hardlink uniqueness are proved together for the active platform.
  fail('ERR_UNAVAILABLE', 'Leitura de arquivos ainda não está disponível.');
}
