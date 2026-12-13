import test from 'node:test';
import assert from 'node:assert/strict';
import { DiagnosticsProjection } from '../../../src/harness/diagnostics/projection.mjs';

const scope = () => ({ principal_id: '11111111-1111-4111-8111-111111111111', environment_id: '22222222-2222-4222-8222-222222222222' });
const snapshot = '33333333-3333-4333-8333-333333333333';
const cursor = '44444444-4444-4444-8444-444444444444';
const eventID = '55555555-5555-4555-8555-555555555555';
const runtime = { component_id: 'runtime', state: 'ready', code: 'OK' };
const bridge = { component_id: 'bridge', state: 'unavailable', code: 'UNAVAILABLE' };
const page = (components, extra = {}) => ({ snapshot_id: snapshot, revision: 3, as_of_seq: 8, components, ...extra });
const event = (id = scope().environment_id) => ({ environment_id: id, event_id: eventID, seq: 10, entity_type: 'ComponentHealth', entity_key: '"runtime"', value: { ...runtime, state: 'degraded', code: 'DEGRADED' }, committed_at_ms: 1 });
const batch = () => ({ after_seq: 8, scanned_seq: 12, events: [event()] });

test('monta snapshot atomico e aplica evento no fluxo ambiental intercalado', () => {
  const auth = scope(), projection = new DiagnosticsProjection(auth);
  projection.begin(page([runtime], { next_cursor: cursor }), auth);
  assert.deepEqual(projection.read(auth), { revision: 0, seq: 0, components: [] });
  projection.applyBatch(batch(), auth);
  projection.applyBatch(batch(), auth);
  projection.append(page([bridge]), cursor, auth);
  assert.deepEqual(projection.read(auth), { revision: 3, seq: 12, components: [bridge, { ...runtime, state: 'degraded', code: 'DEGRADED' }] });
  projection.applyBatch(batch(), auth);
  projection.applyBatch({ after_seq: 12, scanned_seq: 15, events: [] }, auth);
  assert.equal(projection.read(auth).seq, 15);
});

test('erro preserva cache confirmado e recusa identidade e cursor trocados', () => {
  const auth = scope(), projection = new DiagnosticsProjection(auth);
  projection.begin(page([runtime]), auth);
  const before = projection.read(auth);
  projection.begin(page([bridge], { next_cursor: cursor }), auth);
  assert.throws(() => projection.append(page([runtime]), '55555555-5555-4555-8555-555555555555', auth));
  assert.deepEqual(projection.read(auth), before);
  assert.throws(() => projection.begin(page([bridge]), { ...auth }));
  projection.begin(page([bridge], { next_cursor: cursor }), auth);
  assert.throws(() => projection.append(page([runtime], { revision: 4 }), cursor, auth));
  assert.deepEqual(projection.read(auth), before);
  const changed = auth.environment_id;
  auth.environment_id = '66666666-6666-4666-8666-666666666666';
  assert.throws(() => projection.read(auth));
  auth.environment_id = changed;
  assert.deepEqual(projection.read(auth), before);
});

test('recusa evento cruzado, falsificação e lotes incompletos sem modificar cache', () => {
  const auth = scope(), projection = new DiagnosticsProjection(auth);
  projection.begin(page([runtime]), auth);
  const before = projection.read(auth);
  for (const bad of [
    { after_seq: 9, scanned_seq: 12, events: [] },
    { after_seq: 8, scanned_seq: 12, events: [event('66666666-6666-4666-8666-666666666666')] },
    { after_seq: 8, scanned_seq: 12, events: [{ ...event(), entity_key: '"bridge"' }] },
    { after_seq: 8, scanned_seq: 12, events: [{ ...event(), value: { ...runtime, code: 'secret' } }] },
    { after_seq: 8, scanned_seq: 9, events: [event()] },
    { after_seq: 8, scanned_seq: 12, events: [event(), event()] }
  ]) {
    assert.throws(() => projection.applyBatch(bad, auth));
    assert.deepEqual(projection.read(auth), before);
  }
  projection.applyBatch(batch(), auth);
  assert.throws(() => projection.applyBatch({ ...batch(), events: [] }, auth));
  assert.equal(projection.read(auth).seq, 12);
});

test('recusa duplicatas, cursor circular e dados de saúde fora da allowlist', () => {
  const auth = scope(), p = new DiagnosticsProjection(auth);
  assert.throws(() => p.begin(page([{ ...runtime, code: 'injected' }]), auth));
  p.begin(page([runtime], { next_cursor: cursor }), auth);
  assert.throws(() => p.append(page([runtime]), cursor, auth));
  p.begin(page([runtime], { next_cursor: cursor }), auth);
  assert.throws(() => p.append(page([bridge], { next_cursor: cursor }), cursor, auth));
  assert.deepEqual(p.read(auth).components, []);
});

test('cursor opaco do Kernel e combinações válidas de estado e código', () => {
  const auth = scope(), p = new DiagnosticsProjection(auth);
  const opaque = cursor + snapshot;
  p.begin(page([bridge], { next_cursor: opaque }), auth);
  p.append(page([runtime]), opaque, auth);
  assert.deepEqual(p.read(auth).components, [bridge, runtime]);
  assert.throws(() => p.begin(page([{ ...runtime, code: 'AUTH_INVALID' }]), auth));
  assert.throws(() => p.begin(page([{ ...runtime, state: 'unavailable' }]), auth));
  assert.throws(() => p.begin(page([], { next_cursor: opaque }), auth));
  assert.throws(() => p.applyBatch({ after_seq: 8, scanned_seq: 109, events: [] }, auth));
});

test('lote com segundo evento inválido não consome a sequência nem o ID do primeiro', () => {
  const auth = scope(), projection = new DiagnosticsProjection(auth);
  projection.begin(page([runtime]),auth);
  const before = projection.read(auth);
  for (const bad of [{...event(),seq:11}, {...event(),seq:11,event_id:cursor,entity_key:'"bridge"'}]) {
    assert.throws(() => projection.applyBatch({...batch(),events:[event(),bad]},auth));
    assert.deepEqual(projection.read(auth),before);
  }
  projection.applyBatch(batch(),auth);
  assert.equal(projection.read(auth).seq,12);
});
