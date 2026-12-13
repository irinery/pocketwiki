import { createHash } from 'node:crypto';
import { validateAgainst } from '../contracts/validate.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
// The private notes journal and persisted snapshot files already cap at 16 MiB.
const MAX_PRIVATE_BYTES = 16 * 1024 * 1024;
const encoder = new TextEncoder();
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const exact = (value, keys) => plain(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const canonical = value => Array.isArray(value) ? `[${value.map(canonical).join(',')}]` : plain(value)
  ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
  : JSON.stringify(value);
const keyOf = namespace => JSON.stringify([namespace.environment_id, namespace.project_id ?? null, namespace.thread_id ?? null]);
const validID = value => typeof value === 'string' && UUID.test(value);
const integer = value => Number.isSafeInteger(value) && value >= 0;
const copy = value => structuredClone(value);
const blank = (revision = 0, seq = 0) => ({ revision, seq, notes:new Map(), seen:new Map(), ids:new Set(), bytes:0 });

// Private local notes DTO only. Authentication, the cursor source and the
// replay transport belong to the caller, not to this projection.
export class PrivateMemoryProjection {
  #scope; #principal; #environment; #project; #thread;
  #state = blank();
  #pending = null;

  constructor(scope) {
    if (!plain(scope) || !validID(scope.principal_id) || !validID(scope.environment_id) ||
        (scope.project_id !== undefined && !validID(scope.project_id)) ||
        (scope.thread_id !== undefined && !validID(scope.thread_id)) || (!scope.project_id && !scope.thread_id)) {
      throw new Error('invalid scope');
    }
    this.#scope = scope;
    this.#principal = scope.principal_id;
    this.#environment = scope.environment_id;
    this.#project = scope.project_id;
    this.#thread = scope.thread_id;
  }

  #check(scope) {
    if (scope !== this.#scope || scope.principal_id !== this.#principal || scope.environment_id !== this.#environment ||
        scope.project_id !== this.#project || scope.thread_id !== this.#thread) throw new Error('scope changed');
  }

  #note(note) {
    if (!validateAgainst('MemoryNote', note).valid || note.namespace.environment_id !== this.#environment ||
        (note.namespace.project_id ?? undefined) !== this.#project || (this.#thread && note.namespace.thread_id !== this.#thread) ||
        note.namespace.schema_version !== 2 || note.namespace.note_revision !== note.revision) throw new Error('invalid note');
    return keyOf(note.namespace);
  }

  #page(page) {
    return validateAgainst('memoryFeatureSnapshot', page).valid && validID(page.snapshot_id) &&
      integer(page.as_of_seq) && page.revision === page.as_of_seq &&
      (!Object.hasOwn(page, 'next_cursor') || (typeof page.next_cursor === 'string' && page.next_cursor.length > 0 && encoder.encode(page.next_cursor).length <= 512));
  }

  read(scope) {
    this.#check(scope);
    const notes = [...this.#state.notes.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, value]) => copy(value));
    return { revision:this.#state.revision, seq:this.#state.seq, notes };
  }

  begin(page, scope) {
    this.#check(scope);
    this.#pending = null;
    if (!this.#page(page) || page.revision < this.#state.revision || page.as_of_seq < this.#state.seq) throw new Error('invalid snapshot');
    this.#pending = { id:page.snapshot_id, revision:page.revision, boundary:page.as_of_seq, cursor:undefined,
      cursors:new Set(), notes:new Map(), bytes:0, stream:blank(page.revision, page.as_of_seq) };
    this.append(page, undefined, scope);
  }

  append(page, cursor, scope) {
    this.#check(scope);
    try {
      const pending = this.#pending;
      if (!pending || cursor !== pending.cursor || !this.#page(page) || page.snapshot_id !== pending.id ||
          page.revision !== pending.revision || page.as_of_seq !== pending.boundary) throw new Error('snapshot mismatch');
      const bytes = encoder.encode(JSON.stringify(page)).length;
      if (pending.bytes + bytes > MAX_PRIVATE_BYTES) throw new Error('snapshot too large');
      for (const note of page.notes) {
        const key = this.#note(note);
        if (pending.notes.has(key)) throw new Error('duplicate note');
        pending.notes.set(key, copy(note));
      }
      if (page.next_cursor !== undefined) {
        if (!page.notes.length || pending.cursors.has(page.next_cursor)) throw new Error('cursor loop');
        pending.cursors.add(page.next_cursor);
      }
      pending.bytes += bytes;
      pending.cursor = page.next_cursor;
      if (pending.cursor === undefined) {
        const notes = new Map(pending.notes);
        for (const [key, value] of pending.stream.notes) {
          const prior = notes.get(key);
          if (prior && value.revision <= prior.revision) throw new Error('note revision regressed');
          notes.set(key, value);
        }
        this.#state = { ...pending.stream, notes };
        this.#pending = null;
      }
    } catch (error) {
      this.#pending = null;
      throw error;
    }
  }

  #apply(state, batch) {
    if (!exact(batch, ['after_seq', 'events']) || !integer(batch.after_seq) ||
        !Array.isArray(batch.events) || batch.events.length > 100) throw new Error('invalid batch');
    const next = { ...state, notes:new Map(state.notes), seen:new Map(state.seen), ids:new Set(state.ids) };
    let previous = batch.after_seq;
    for (const event of batch.events) {
      if (!exact(event, ['event_id', 'sequence', 'entity_type', 'entity_key', 'change', 'value']) ||
          !validID(event.event_id) || !integer(event.sequence) || event.sequence <= previous ||
          event.entity_type !== 'MemoryNote' || event.change !== 'upsert' ||
          (!this.#thread && event.sequence !== previous + 1)) throw new Error('invalid event');
      const key = this.#note(event.value);
      if (event.entity_key !== key) throw new Error('event key mismatch');
      const encoded = canonical(event);
      const digest = createHash('sha256').update(encoded).digest('hex');
      if (event.sequence <= next.seq) {
        if (next.seen.get(event.sequence) !== digest) throw new Error('conflicting replay');
        previous = event.sequence;
        continue;
      }
      if (previous !== next.seq || next.ids.has(event.event_id)) throw new Error('event gap or duplicate');
      const current = next.notes.get(key);
      if (current && event.value.revision <= current.revision) throw new Error('note revision regressed');
      const bytes = Buffer.byteLength(encoded);
      if (next.bytes + bytes > MAX_PRIVATE_BYTES) throw new Error('replay window exceeded');
      next.notes.set(key, copy(event.value));
      next.seq = event.sequence;
      next.revision = event.sequence; // The private notes store uses its sequence as snapshot revision.
      next.seen.set(event.sequence, digest);
      next.ids.add(event.event_id);
      next.bytes += bytes;
      previous = event.sequence;
    }
    if (batch.after_seq > next.seq) throw new Error('batch boundary');
    return next;
  }

  applyBatch(batch, scope) {
    this.#check(scope);
    if (this.#pending) {
      try {
        this.#pending.stream = this.#apply(this.#pending.stream, batch);
      } catch (error) {
        this.#pending = null;
        throw error;
      }
    } else {
      this.#state = this.#apply(this.#state, batch);
    }
  }
}
