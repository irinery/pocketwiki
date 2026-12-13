import { validateAgainst } from '../contracts/validate.mjs';
import { DiagnosticsProjection } from './projection.mjs';

// Adapts already-decoded R1 data; authentication, SSE parsing and recovery
// remain responsibilities of the owning transport. No private ledger DTO is
// claimed as public wire. Unsupported reference/delete requires resnapshot.
export class DiagnosticsR1Projection {
  #scope; #projection;
  constructor(scope) {
    this.#scope = scope;
    this.#projection = new DiagnosticsProjection(scope);
  }
  // The owning transport calls this on denial of this session's credential.
  // Drop committed state and the staged pages and events together.
  discard(scope) {
    if (this.#projection === null) return;
    if (scope !== this.#scope) throw new Error('scope changed');
    this.#projection = null;
    this.#scope = null;
  }
  #active() {
    if (this.#projection === null) throw new Error('diagnostics session discarded');
    return this.#projection;
  }
  read(scope) { return this.#active().read(scope); }
  begin(envelope, scope) {
    this.#active().begin(this.#snapshot(envelope), scope);
  }
  append(envelope, requestedCursor, scope) {
    this.#active().append(this.#snapshot(envelope), requestedCursor, scope);
  }
  #snapshot(envelope) {
    if (!validateAgainst('snapshotEnvelope', envelope).valid || envelope.module !== 'diagnostics' ||
        !validateAgainst('diagnosticsFeatureSnapshot', envelope.data).valid) throw new Error('invalid diagnostics snapshot');
    return envelope.data;
  }
  // scanned_seq must come from an authoritative, contiguous scan, never be
  // inferred from a quiet connection or a heartbeat.
  applyBatch(batch, scope) {
    const projection = this.#active();
    if (!batch || Object.getPrototypeOf(batch) !== Object.prototype || Object.keys(batch).sort().join(',') !== 'after_seq,events,scanned_seq' ||
        !Array.isArray(batch.events) || batch.events.length > 100) throw new Error('invalid diagnostics batch');
    const events = batch.events.map(envelope => this.#event(envelope));
    projection.applyBatch({ after_seq: batch.after_seq, scanned_seq: batch.scanned_seq, events }, scope);
  }
  // A filtered stream carries the next visible event, never the number of
  // unrelated ledger rows scanned between this ID and the previous one.
  applyStreamEvent(afterSeq, envelope, scope) {
    this.#active().applyStreamEvent(afterSeq, this.#event(envelope), scope);
  }
  #event(envelope) {
    if (!validateAgainst('streamEnvelope', envelope).valid || envelope.module !== 'diagnostics' ||
        envelope.environment_id !== this.#scope.environment_id || Object.hasOwn(envelope, 'thread_id') ||
        envelope.delivery !== 'inline' || !validateAgainst('diagnosticsModuleEvent', envelope.payload).valid ||
        envelope.payload.change !== 'upsert' ||
        envelope.payload.entity_key !== JSON.stringify(envelope.payload.value.component_id)) throw new Error('invalid diagnostics event');
    return { environment_id:envelope.environment_id, event_id:envelope.event_id, seq:envelope.seq,
      entity_type:envelope.payload.entity_type, entity_key:envelope.payload.entity_key,
      value:envelope.payload.value, committed_at_ms:envelope.committed_at_ms };
  }
}
