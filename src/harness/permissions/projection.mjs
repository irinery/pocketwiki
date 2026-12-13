import { createHash } from 'node:crypto';
import { validateAgainst } from '../contracts/validate.mjs';

const MAX_BYTES = 4 * 1024 * 1024;
const FRAME_BYTES = 256 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const uuid = (value) => typeof value === 'string' && UUID.test(value);
const utf8 = (value) => typeof value === 'string' && value.isWellFormed();
const bytes = (value) => Buffer.byteLength(value);
const valid = (schema, value) => validateAgainst(schema, value).valid;

function canonical(value) {
  if (typeof value === 'string' && !utf8(value)) throw new Error('invalid Unicode');
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${canonical(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function digest(value) {
  return createHash('sha256').update(canonical(value)).digest('hex');
}

function relative(path) {
  return !/[\\\x00-\x1f\x7f]/u.test(path) &&
    (path === '.' || path.split('/').every((part) => part && part !== '.' && part !== '..'));
}

function validRequest(request, scope) {
  const { action, action_sha256, principal_id, thread_id, run_id, node_id, request_id, revision } = request;
  if (principal_id !== scope.principal_id || thread_id !== scope.thread_id ||
      ![run_id, node_id, request_id].every(uuid) || revision < 1) return false;
  if (action.kind === 'command' && (!uuid(action.workspace_id) || !relative(action.cwd_relative))) return false;
  if (action.kind === 'edit' && (!uuid(action.workspace_id) ||
      !action.edits.every((entry) => relative(entry.relative_path)) ||
      action.edits.reduce((total, entry) => total + bytes(entry.patch), 0) > 65536)) return false;
  if (action.kind === 'question') {
    const ids = action.options.map(({ id }) => id);
    if (ids.some((id) => id === '') || new Set(ids).size !== ids.length) return false;
  }
  return digest({ principal_id, thread_id, run_id, node_id, action }) === action_sha256;
}

function readEvent(event, scope) {
  if (event?.environment_id !== scope.environment_id || event.thread_id !== scope.thread_id ||
      event.module !== 'permissions' || event.delivery !== 'inline' ||
      !uuid(event.event_id) || event.seq < 1 || !valid('streamEnvelope', event)) throw new Error('invalid permissions event');
  const wire = JSON.stringify(event);
  if (bytes(`id: ${event.seq}\ndata: ${wire}\n\n`) > FRAME_BYTES) throw new Error('permissions frame exceeds limit');

  const payload = event.payload;
  // The stream contract also admits deletes for superseded requests.
  const key = JSON.parse(payload.entity_key);
  if (!uuid(key) || JSON.stringify(key) !== payload.entity_key ||
      (payload.change === 'upsert' && (payload.value.request_id !== key || !validRequest(payload.value, scope)))) {
    throw new Error('invalid permissions entity');
  }
  return { key, size: bytes(wire), digest: digest(event) };
}

function replay(state, event, fingerprint) {
  const previous = state.ids.get(event.event_id);
  if (previous !== undefined) {
    if (previous.seq !== event.seq || previous.digest !== fingerprint) throw new Error('conflicting permissions replay');
    return 'duplicate';
  }
  if (state.sequences.has(event.seq)) throw new Error('conflicting permissions sequence');
  if (event.seq <= state.boundary) return 'covered';
  if (event.seq <= state.seq) throw new Error('permissions events out of order');
  return undefined;
}

function record(state, event, fingerprint) {
  state.ids.set(event.event_id, { seq: event.seq, digest: fingerprint });
  state.sequences.set(event.seq, event.event_id);
  state.seq = event.seq;
}

function update(requests, event, key) {
  if (event.payload.change === 'delete') {
    requests.delete(key);
    return;
  }
  const next = event.payload.value;
  const previous = requests.get(key);
  if (previous && (previous.revision >= next.revision || previous.action_sha256 !== next.action_sha256)) {
    throw new Error('invalid permissions transition');
  }
  requests.set(key, structuredClone(next));
}

function blank(boundary = 0, revision = 0) {
  return { boundary, revision, seq: boundary, requests: new Map(), ids: new Map(), sequences: new Map() };
}

export class PermissionsProjection {
  #scope;
  #identity;
  #pageSize;
  #current = blank();
  #pending = null;

  constructor(scope, pageSize = 100) {
    if (!scope || ![scope.environment_id, scope.principal_id, scope.thread_id].every(uuid) ||
        !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) throw new Error('invalid permissions scope');
    this.#scope = scope;
    this.#identity = { environment_id: scope.environment_id, principal_id: scope.principal_id, thread_id: scope.thread_id };
    this.#pageSize = pageSize;
  }

  #check(scope) {
    if (scope !== this.#scope || Object.keys(this.#identity).some((key) => scope[key] !== this.#identity[key])) {
      throw new Error('permissions scope changed');
    }
  }

  read(scope) {
    this.#check(scope);
    const { boundary, revision, seq, requests } = this.#current;
    return { as_of_seq: boundary, revision, seq, requests: [...requests.keys()].sort().map((key) => structuredClone(requests.get(key))) };
  }

  abort(scope) {
    this.#check(scope);
    this.#pending = null;
  }

  begin(page, scope) {
    this.#check(scope);
    this.#pending = null;
    if (!page || !Number.isSafeInteger(page.as_of_seq) || page.as_of_seq < this.#current.seq ||
        !Number.isSafeInteger(page.revision) || page.revision < this.#current.revision) {
      throw new Error('invalid permissions snapshot');
    }
    this.#pending = {
      id: page.snapshot_id, cursor: undefined, cursors: new Set(), lastKey: '',
      state: blank(page.as_of_seq, page.revision), events: [], bytes: 0,
    };
    this.append(page, undefined, scope);
  }

  append(page, cursor, scope) {
    this.#check(scope);
    try {
      const pending = this.#pending;
      if (!pending || cursor !== pending.cursor || !valid('permissionsFeatureSnapshot', page) ||
          !uuid(page.snapshot_id) || page.snapshot_id !== pending.id || page.as_of_seq !== pending.state.boundary ||
          page.revision !== pending.state.revision || page.requests.length > this.#pageSize ||
          bytes(JSON.stringify(page)) > MAX_BYTES ||
          (cursor !== undefined && page.requests.length === 0)) throw new Error('invalid permissions page');

      for (const request of page.requests) {
        if (request.request_id <= pending.lastKey || !validRequest(request, this.#identity)) throw new Error('invalid permissions request');
        pending.lastKey = request.request_id;
        pending.state.requests.set(request.request_id, structuredClone(request));
      }
      const next = page.next_cursor;
      if (next !== undefined) {
        if (!utf8(next) || next === '' || bytes(next) > 512 || page.requests.length === 0 || pending.cursors.has(next)) {
          throw new Error('invalid permissions cursor');
        }
        pending.cursors.add(next);
        pending.cursor = next;
        return;
      }

      for (const { event, key } of pending.events) update(pending.state.requests, event, key);
      for (const [id, prior] of this.#current.ids) pending.state.ids.set(id, prior);
      for (const [seq, id] of this.#current.sequences) pending.state.sequences.set(seq, id);
      this.#current = pending.state;
      this.#pending = null;
    } catch (error) {
      this.#pending = null;
      throw error;
    }
  }

  receive(event, scope) {
    this.#check(scope);
    try {
      const { key, digest: fingerprint, size } = readEvent(event, this.#identity);
      const pending = this.#pending;
      const state = pending?.state ?? this.#current;
      if (pending && (this.#current.ids.has(event.event_id) || this.#current.sequences.has(event.seq))) {
        return replay(this.#current, event, fingerprint);
      }
      const seen = replay(state, event, fingerprint);
      if (seen) return seen;
      if (pending) {
        if (pending.bytes + size > MAX_BYTES) throw new Error('permissions snapshot buffer overflow');
        pending.events.push({ event: structuredClone(event), key });
        pending.bytes += size;
      } else {
        update(state.requests, event, key);
      }
      record(state, event, fingerprint);
      return pending ? 'buffered' : 'applied';
    } catch (error) {
      this.#pending = null;
      throw error;
    }
  }
}
