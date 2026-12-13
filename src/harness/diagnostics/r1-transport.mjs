import { validateAgainst, validateOperationInput } from '../contracts/validate.mjs';
import { isDiagnosticComponent } from './projection.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_JSON = 4 * 1024 * 1024;
const MAX_FRAME = 256 * 1024;
const MAX_QUERY_ERROR = 1024;
const QUERY_CODES = new Map([
  [400, ['ERR_INVALID']],
  [403, ['ERR_FORBIDDEN']],
  [422, ['ERR_REPORT_LIMIT']],
  [426, ['ERR_INCOMPATIBLE']],
  [503, ['ERR_UNAVAILABLE', 'ERR_COMPONENT_UNAVAILABLE']],
  [504, ['ERR_TIMEOUT']],
]);
const encoder = new TextEncoder();
const invalid = () => { throw new Error('invalid diagnostics response'); };

// JSON.parse by itself silently accepts duplicate object members.
function parseDiagnosticsJSONUnsafe(text) {
  let at = 0;
  const ws = () => { while (/[\x20\t\n\r]/.test(text[at] ?? '\0')) at++; };
  function string() {
    const start = at++;
    while (at < text.length) {
      if (text[at] === '\\') { at += 2; continue; }
      if (text[at++] === '"') return JSON.parse(text.slice(start, at));
    }
    return invalid();
  }
  function value(depth = 0) {
    if (depth > 64) invalid();
    ws();
    if (text[at] === '{') {
      at++; ws(); const keys = new Set();
      if (text[at] === '}') { at++; return; }
      for (;;) {
        ws(); if (text[at] !== '"') invalid(); const key = string();
        if (keys.has(key)) invalid(); keys.add(key); ws(); if (text[at++] !== ':') invalid();
        value(depth + 1); ws(); if (text[at] === '}') { at++; return; }
        if (text[at++] !== ',') invalid();
      }
    }
    if (text[at] === '[') {
      at++; ws(); if (text[at] === ']') { at++; return; }
      for (;;) { value(depth + 1); ws(); if (text[at] === ']') { at++; return; } if (text[at++] !== ',') invalid(); }
    }
    if (text[at] === '"') { string(); return; }
    const start = at; while (at < text.length && !/[\x20\t\n\r,\]}]/.test(text[at])) at++;
    if (at === start) invalid();
  }
  value(); ws(); if (at !== text.length) invalid(); return JSON.parse(text);
}

export function parseDiagnosticsJSON(text) {
  try { return parseDiagnosticsJSONUnsafe(text); } catch { return invalid(); }
}

function abortable(promise, signal) {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, {once:true});
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

async function jsonBody(response, signal, limit = MAX_JSON) {
  if (!response.body) invalid();
  const reader = response.body.getReader(); const chunks = []; let size = 0;
  const abort = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', abort, { once:true });
  try {
    for (;;) {
      const { value, done } = await abortable(reader.read(), signal); signal.throwIfAborted();
      if (done) break;
      size += value.byteLength; if (size > limit) { void reader.cancel().catch(() => {}); invalid(); }
      chunks.push(value);
    }
    const bytes = new Uint8Array(size); let at = 0;
    for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.byteLength; }
    return parseDiagnosticsJSON(new TextDecoder('utf-8', {fatal:true}).decode(bytes));
  } finally { signal.removeEventListener('abort', abort); try { reader.releaseLock(); } catch {} }
}

function isPrivateJSON(response) {
  return /^application\/json(?:\s*;|\s*$)/i.test(response.headers.get('content-type') ?? '') &&
    /(?:^|,)\s*no-store\s*(?:,|$)/i.test(response.headers.get('cache-control') ?? '');
}

function isQueryReport(value, includeLogs, maxBytes) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype || Object.keys(value).length !== 3 ||
      !Object.hasOwn(value, 'report') || !Object.hasOwn(value, 'report_id') || !Object.hasOwn(value, 'truncated') ||
      typeof value.report_id !== 'string' || !UUID.test(value.report_id) || typeof value.truncated !== 'boolean' ||
      (includeLogs && !value.truncated)) return false;
  const report = value.report;
  if (!validateAgainst('DiagnosticReport', report).valid || report.protocol_major !== 1 || report.protocol_minor !== 0 ||
      !report.components.every(isDiagnosticComponent) || new Set(report.components.map(component => component.component_id)).size !== report.components.length ||
      !report.correlation_ids.every(id => UUID.test(id))) return false;
  return encoder.encode(JSON.stringify(report)).length <= maxBytes;
}

export class DiagnosticsR1Transport {
  #base; #bearer; #environment; #fetch; #revoked; #timeout;
  constructor({baseURL, bearer, environmentId, fetchImpl = fetch, onRevoked = () => {}, timeoutMS = 30000}) {
    const base = new URL(baseURL);
    if (!(base.protocol === 'https:' || (base.protocol === 'http:' && base.hostname === '127.0.0.1')) ||
        base.username || base.password || base.pathname !== '/' || base.search || base.hash ||
        typeof bearer !== 'string' || !/^[\x21-\x7e]{32,2048}$/.test(bearer) || typeof environmentId !== 'string' || !UUID.test(environmentId) ||
        typeof fetchImpl !== 'function' || typeof onRevoked !== 'function' || !Number.isInteger(timeoutMS) || timeoutMS < 1 || timeoutMS > 30000) throw new TypeError('invalid diagnostics transport');
    this.#base = base; this.#bearer = bearer; this.#environment = environmentId;
    this.#fetch = fetchImpl; this.#revoked = onRevoked; this.#timeout = timeoutMS;
  }
  async #request(path, signal, accept, body) {
    signal.throwIfAborted();
    const headers = {authorization:`Bearer ${this.#bearer}`,accept};
    if (body !== undefined) headers['content-type'] = 'application/json';
    const pending = this.#fetch(new URL(path, this.#base), { method:body === undefined ? 'GET' : 'POST',
      redirect:'error', cache:'no-store', signal, headers, body });
    Promise.resolve(pending).then(response => { if (signal.aborted) void response.body?.cancel().catch(() => {}); }, () => {});
    const response = await abortable(pending, signal);
    if (signal.aborted) { void response.body?.cancel().catch(() => {}); signal.throwIfAborted(); }
    return response;
  }
  async #get(path, signal, accept) {
    const response = await this.#request(path, signal, accept);
    if (response.status === 401 || response.status === 403) this.#revoked();
    if (response.status !== 200) { void response.body?.cancel().catch(() => {}); throw Object.assign(new Error('diagnostics request rejected'), {status:response.status}); }
    return response;
  }
  async snapshot({cursor, pageSize = 100, signal} = {}) {
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100 ||
        (cursor !== undefined && (typeof cursor !== 'string' || !cursor || encoder.encode(cursor).length > 512))) throw new TypeError('invalid diagnostics request');
    const local = new AbortController(); const combined = signal ? AbortSignal.any([signal,local.signal]) : local.signal;
    const timer = setTimeout(() => local.abort(), this.#timeout);
    try {
      const query = new URLSearchParams({module:'diagnostics',page_size:String(pageSize)}); if (cursor !== undefined) query.set('cursor',cursor);
      const response = await this.#get(`/v1/harness/environments/${this.#environment}/snapshot?${query}`, combined, 'application/json');
      if (!isPrivateJSON(response)) { void response.body?.cancel().catch(() => {}); invalid(); }
      const envelope = await jsonBody(response, combined);
      if (!validateAgainst('snapshotEnvelope',envelope).valid || envelope.module !== 'diagnostics' ||
          !validateAgainst('diagnosticsFeatureSnapshot',envelope.data).valid || envelope.data.components.length > pageSize) invalid();
      return envelope;
    } finally { clearTimeout(timer); }
  }
  async querySnapshot({includeLogs, maxBytes, runId, signal} = {}) {
    const input = {environment_id:this.#environment, include_logs:includeLogs, max_bytes:maxBytes};
    if (runId !== undefined) {
      if (typeof runId !== 'string' || !UUID.test(runId)) throw new TypeError('invalid diagnostics request');
      input.run_id = runId;
    }
    if (!validateOperationInput('diagnostics.snapshot', input).valid) throw new TypeError('invalid diagnostics request');

    const local = new AbortController();
    const combined = signal ? AbortSignal.any([signal, local.signal]) : local.signal;
    const timer = setTimeout(() => local.abort(), this.#timeout);
    let denial;
    try {
      const response = await this.#request('/v1/harness/query/diagnostics.snapshot', combined, 'application/json', JSON.stringify(input));
      const {status} = response;
      // Authentication failures invalidate the credential even on a run query.
      // Only a scope-specific 403 can leave the environment session intact.
      if (status === 401 || (status === 403 && runId === undefined)) this.#revoked();
      if (!isPrivateJSON(response)) { void response.body?.cancel().catch(() => {}); invalid(); }
      if (status === 200) {
        // This owner has no run authorization source. A run request must
        // never accept an environment report as a fallback.
        if (runId !== undefined) { void response.body?.cancel().catch(() => {}); invalid(); }
        // The report's byte budget excludes the small outer response envelope.
        const value = await jsonBody(response, combined, maxBytes + MAX_QUERY_ERROR);
        if (!isQueryReport(value, includeLogs, maxBytes)) invalid();
        return value;
      }
      const codes = QUERY_CODES.get(status);
      if (!codes) { void response.body?.cancel().catch(() => {}); invalid(); }
      const error = await jsonBody(response, combined, MAX_QUERY_ERROR);
      if (!validateAgainst('harnessError', error).valid || !UUID.test(error.correlation_id) || !codes.includes(error.code)) invalid();
      denial = {status, code:error.code};
    } catch { return invalid(); }
    finally { clearTimeout(timer); }
    throw Object.assign(new Error('diagnostics request rejected'), denial);
  }
  async openStream({afterSeq, signal} = {}) {
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) throw new TypeError('invalid diagnostics cursor');
    const local = new AbortController();
    const combined = signal ? AbortSignal.any([signal, local.signal]) : local.signal;
    const timer = setTimeout(() => local.abort(), this.#timeout);
    try {
      const query = new URLSearchParams({after_seq:String(afterSeq), modules:'diagnostics'});
      const response = await this.#get(`/v1/harness/streams/environment/${this.#environment}?${query}`, combined, 'text/event-stream');
      if (!/^text\/event-stream(?:\s*;|\s*$)/i.test(response.headers.get('content-type') ?? '') ||
          !/(?:^|,)\s*no-store\s*(?:,|$)/i.test(response.headers.get('cache-control') ?? '') || !response.body) {
        void response.body?.cancel().catch(() => {}); invalid();
      }
      clearTimeout(timer);
      return new DiagnosticsEventStream(response.body, this.#environment, afterSeq, combined, local, this.#timeout);
    } catch (error) { clearTimeout(timer); local.abort(); throw error; }
  }
}

class DiagnosticsEventStream {
  #reader; #environment; #seq; #signal; #local; #timeout; #timer; #abort;
  #chunk = new Uint8Array(); #offset = 0; #line = new Uint8Array(MAX_FRAME); #lineLength = 0;
  #frameBytes = 0; #id; #data; #comment = false; #closed = false; #reading = false;

  constructor(body, environment, after, signal, local, timeout) {
    this.#reader = body.getReader(); this.#environment = environment; this.#seq = after;
    this.#signal = signal; this.#local = local; this.#timeout = timeout;
    this.#abort = () => { this.#dispose(); };
    signal.addEventListener('abort', this.#abort, {once:true});
    if (signal.aborted) this.#dispose(); else this.#renew();
  }
  #renew() {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#local.abort(), this.#timeout);
  }
  #dispose() {
    if (this.#closed) return;
    this.#closed = true; clearTimeout(this.#timer);
    this.#signal.removeEventListener('abort', this.#abort);
    void this.#reader.cancel().catch(() => {});
    try { this.#reader.releaseLock(); } catch {} // a pending read is rejected on release
    this.#local.abort();
  }
  async close() { this.#dispose(); }
  async next() {
    if (this.#closed || this.#reading) throw new Error('diagnostics stream unavailable');
    this.#reading = true;
    try {
      for (;;) {
        this.#signal.throwIfAborted();
        if (this.#offset === this.#chunk.length) {
          const {value, done} = await abortable(this.#reader.read(), this.#signal);
          this.#signal.throwIfAborted();
          if (done) {
            if (this.#lineLength || this.#id !== undefined || this.#data !== undefined || this.#comment) invalid();
            this.#dispose(); return null;
          }
          this.#chunk = value; this.#offset = 0;
          continue;
        }
        const byte = this.#chunk[this.#offset++];
        if (++this.#frameBytes > MAX_FRAME) invalid();
        if (byte !== 10) { this.#line[this.#lineLength++] = byte; continue; }
        let length = this.#lineLength;
        if (length && this.#line[length - 1] === 13) length--;
        const line = new TextDecoder('utf-8', {fatal:true}).decode(this.#line.subarray(0, length));
        this.#lineLength = 0;
        if (line === '') {
          const id = this.#id, data = this.#data, comment = this.#comment;
          this.#id = undefined; this.#data = undefined; this.#comment = false; this.#frameBytes = 0;
          if (id === undefined && data === undefined) {
            if (comment) this.#renew(); // a valid heartbeat does not advance sequence
            continue;
          }
          if (!/^[1-9]\d*$/.test(id ?? '') || data === undefined) invalid();
          const seq = Number(id); const envelope = parseDiagnosticsJSON(data);
          if (!Number.isSafeInteger(seq) || seq <= this.#seq || !validateAgainst('streamEnvelope', envelope).valid ||
              envelope.seq !== seq || envelope.environment_id !== this.#environment || envelope.module !== 'diagnostics' ||
              Object.hasOwn(envelope, 'thread_id') || envelope.delivery !== 'inline' ||
              !validateAgainst('diagnosticsModuleEvent', envelope.payload).valid || envelope.payload.change !== 'upsert' ||
              envelope.payload.entity_key !== JSON.stringify(envelope.payload.value.component_id)) invalid();
          this.#seq = seq; this.#renew(); return envelope;
        }
        if (line.startsWith(':')) { this.#comment = true; continue; }
        if (line.startsWith('id: ') && this.#id === undefined) this.#id = line.slice(4);
        else if (line.startsWith('data: ') && this.#data === undefined) this.#data = line.slice(6);
        else invalid();
      }
    } catch {
      this.#dispose();
      throw new Error('invalid diagnostics stream');
    } finally { this.#reading = false; }
  }
}
