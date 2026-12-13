// Private diagnostics projection. The host owns authentication and the scope
// object; these DTOs are not a public wire contract.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const uuid = value => typeof value === 'string' && UUID.test(value);
const states = {
  ready: ['OK'], degraded: ['DEGRADED', 'TIMEOUT'],
  unavailable: ['UNAVAILABLE', 'AUTH_INVALID', 'TIMEOUT'], incompatible: ['INCOMPATIBLE']
};
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_EVENTS = 4096;
const integer = n => Number.isSafeInteger(n) && n >= 0;
const size = v => new TextEncoder().encode(JSON.stringify(v)).length;
const plain = v => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const keys = (v, required, optional = []) => plain(v) && required.every(k => Object.hasOwn(v, k)) && Object.keys(v).every(k => required.includes(k) || optional.includes(k));
const clone = v => structuredClone(v);
const canonical = v => Array.isArray(v) ? `[${v.map(canonical).join(',')}]` : plain(v) ? `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : JSON.stringify(v);
export function isDiagnosticComponent(c) {
  return keys(c, ['component_id', 'state', 'code'], ['last_event_seq']) &&
    (['runtime', 'bridge', 'store', 'middlewareauth'].includes(c.component_id) || (typeof c.component_id === 'string' && c.component_id.startsWith('component-') && UUID.test(c.component_id.slice(10)))) &&
    typeof c.state === 'string' && Object.hasOwn(states, c.state) && states[c.state].includes(c.code) &&
    (!Object.hasOwn(c, 'last_event_seq') || integer(c.last_event_seq));
}
function validPage(page) {
  return keys(page, ['snapshot_id', 'revision', 'as_of_seq', 'components'], ['next_cursor']) && uuid(page.snapshot_id) && integer(page.revision) && integer(page.as_of_seq) &&
    Array.isArray(page.components) && page.components.length <= 100 && size(page) <= MAX_BYTES &&
    (!Object.hasOwn(page, 'next_cursor') || (page.components.length > 0 && typeof page.next_cursor === 'string' && /^[!-~]{1,512}$/.test(page.next_cursor)));
}
function validEvent(event, environment) {
  return keys(event, ['environment_id', 'event_id', 'seq', 'entity_type', 'entity_key', 'value', 'committed_at_ms']) &&
    event.environment_id === environment && uuid(event.event_id) && integer(event.seq) && event.seq > 0 && integer(event.committed_at_ms) &&
    event.entity_type === 'ComponentHealth' && isDiagnosticComponent(event.value) && event.entity_key === JSON.stringify(event.value.component_id);
}
const blank = () => ({ revision: 0, seq: 0, components: new Map(), batches: new Map(), ids: new Map(), sequences: new Map(), bytes: 0 });
function batchInto(state, batch, environment, streamEvent) {
  if (!keys(batch, ['after_seq', 'scanned_seq', 'events']) || !integer(batch.after_seq) || !integer(batch.scanned_seq) || batch.scanned_seq < batch.after_seq || !Array.isArray(batch.events) || batch.events.length > 100 ||
      (streamEvent ? batch.events.length !== 1 || batch.events[0]?.seq !== batch.scanned_seq : batch.scanned_seq - batch.after_seq > 100)) throw new Error('invalid batch');
  const bytes = size(batch);
  if (bytes > MAX_BYTES) throw new Error('invalid batch');
  const batchKey = `${batch.after_seq}:${batch.scanned_seq}`, digest = canonical(batch);
  if (state.batches.has(batchKey)) {
    if (state.batches.get(batchKey) !== digest) throw new Error('conflicting replay');
    return;
  }
  if (batch.after_seq !== state.seq) throw new Error('batch boundary mismatch');
  if (state.batches.size >= MAX_EVENTS || state.bytes + bytes > MAX_BYTES) throw new Error('replay window exceeded');
  // Validate the entire change set before mutating state. Appending one
  // SSE frame must not clone the complete replay window each time.
  const additions = new Map();
  let previous = batch.after_seq;
  for (const event of batch.events) {
    if (!validEvent(event, environment) || event.seq <= previous || event.seq > batch.scanned_seq || state.ids.has(event.event_id) || state.sequences.has(event.seq) || additions.has(event.event_id) || state.ids.size + additions.size >= MAX_EVENTS) throw new Error('invalid event');
    previous = event.seq;
    additions.set(event.event_id, clone(event));
  }
  for (const event of additions.values()) {
    state.ids.set(event.event_id, event.seq);
    state.sequences.set(event.seq, event.event_id);
    state.components.set(event.value.component_id, event.value);
  }
  state.seq = batch.scanned_seq;
  state.batches.set(batchKey, digest);
  state.bytes += bytes;
}
export class DiagnosticsProjection {
  #scope; #principal; #environment; #state = blank(); #pending = null;
  constructor(scope) {
    if (!plain(scope) || !uuid(scope.principal_id) || !uuid(scope.environment_id)) throw new Error('invalid scope');
    this.#scope = scope; this.#principal = scope.principal_id; this.#environment = scope.environment_id;
  }
  #check(scope) {
    if (scope !== this.#scope || scope.principal_id !== this.#principal || scope.environment_id !== this.#environment) throw new Error('scope changed');
  }
  read(scope) {
    this.#check(scope);
    return { revision: this.#state.revision, seq: this.#state.seq, components: [...this.#state.components.values()].sort((a, b) => a.component_id < b.component_id ? -1 : a.component_id > b.component_id ? 1 : 0).map(clone) };
  }
  begin(page, scope) {
    this.#check(scope);
    this.#pending = null;
    if (!validPage(page) || page.revision < this.#state.revision || page.as_of_seq < this.#state.seq) throw new Error('invalid snapshot');
    this.#pending = { id: page.snapshot_id, revision: page.revision, boundary: page.as_of_seq, cursor: undefined, cursors: new Set(), components: new Map(), bytes: 0, batches: [], stream: { ...blank(), seq: page.as_of_seq } };
    this.append(page, undefined, scope);
  }
  append(page, requestedCursor, scope) {
    this.#check(scope);
    try {
      const p = this.#pending;
      if (!p || requestedCursor !== p.cursor || !validPage(page) || page.snapshot_id !== p.id || page.revision !== p.revision || page.as_of_seq !== p.boundary || p.bytes + size(page) > MAX_BYTES) throw new Error('invalid snapshot page');
      for (const component of page.components) {
        if (!isDiagnosticComponent(component) || p.components.has(component.component_id)) throw new Error('invalid snapshot component');
        p.components.set(component.component_id, clone(component));
      }
      if (page.next_cursor !== undefined && p.cursors.has(page.next_cursor)) throw new Error('cursor loop');
      if (page.next_cursor !== undefined) p.cursors.add(page.next_cursor);
      p.bytes += size(page); p.cursor = page.next_cursor;
      if (p.cursor === undefined) {
        const next = { ...blank(), revision: p.revision, seq: p.boundary, components: p.components };
        for (const {batch, streamEvent} of p.batches) batchInto(next, batch, this.#environment, streamEvent);
        this.#state = next; this.#pending = null;
      }
    } catch (err) { this.#pending = null; throw err; }
  }
  applyBatch(batch, scope) {
    this.#apply(batch, scope, false);
  }
  applyStreamEvent(afterSeq, event, scope) {
    this.#apply({after_seq:afterSeq, scanned_seq:event?.seq, events:[event]}, scope, true);
  }
  #apply(batch, scope, streamEvent) {
    this.#check(scope);
    if (!this.#pending) {
      batchInto(this.#state, batch, this.#environment, streamEvent);
      return;
    }
    try {
      const pending = this.#pending;
      const prior = pending.stream.batches.size;
      batchInto(pending.stream, batch, this.#environment, streamEvent);
      if (pending.stream.batches.size !== prior) pending.batches.push({batch:clone(batch), streamEvent});
    } catch (err) { this.#pending = null; throw err; }
  }
}
