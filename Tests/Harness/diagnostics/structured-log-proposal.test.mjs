import assert from 'node:assert/strict';
import test from 'node:test';
import { validateAgainst } from '../../../src/harness/contracts/validate.mjs';
import { previewBytes, previewSHA256 } from '../../../src/harness/diagnostics/service.mjs';
import { DEFAULT_FIXTURE_SEED, fixtureUUID } from '../runtime/fixture-identities.mjs';
import { proposedPreview } from './structured-log-proposal.mjs';

const id = key => fixtureUUID(DEFAULT_FIXTURE_SEED, 'health-proposal-' + key);
const environment = id('env');
const value = { component_id: 'runtime', state: 'ready', code: 'OK' };
const base = { protocol_major: 1, protocol_minor: 0, build_ref: 'a'.repeat(40), components: [value], correlation_ids: [] };
const events = count => Array.from({ length: count }, (_, i) => ({
  environment_id: environment, event_id: id(i), seq: i + 1, committed_at_ms: 42,
  entity_type: 'ComponentHealth', entity_key: '"runtime"', value
}));

test('only the experimental preview includes health logs and needs a new approval digest', () => {
  const rows = events(2);
  rows[1].value = { ...value, state: 'degraded', code: 'TIMEOUT', last_event_seq: 2 };
  const { report, truncated } = proposedPreview(base, rows, environment);
  assert.equal(truncated, false);
  assert.deepEqual(report.logs, [value, { ...value, state: 'degraded', code: 'TIMEOUT' }]);
  assert.equal(validateAgainst('DiagnosticReport', base).valid, true);
  assert.equal(validateAgainst('DiagnosticReport', report).valid, false);
  assert.notEqual(previewSHA256(report), previewSHA256(proposedPreview(base, events(2), environment).report));
});

test('count the envelope, delimiters and complete rows within both budgets', () => {
  const rows = events(201);
  const full = proposedPreview(base, rows.slice(0, 200), environment, 1048576);
  const exact = previewBytes(full.report).length;
  assert.equal(full.size, exact);
  assert.equal(full.truncated, false);
  assert.equal(full.report.logs.length, 200);
  assert.deepEqual(proposedPreview(base, rows.slice(0, 200), environment, exact), full);
  const shorter = proposedPreview(base, rows, environment, exact - 1);
  assert.equal(shorter.report.logs.length, 199);
  assert.equal(shorter.size, previewBytes(shorter.report).length);
  assert.equal(shorter.truncated, true);
  Object.defineProperty(rows, 200, { get() { throw new Error('scan exceeded'); } });
  assert.deepEqual(proposedPreview(base, rows, environment), { ...full, truncated: true });
  for (const limit of [1023, 1048577, 1024.5]) assert.throws(() => proposedPreview(base, [], environment, limit));
  assert.throws(() => proposedPreview({ ...base, correlation_ids: rows.slice(0, 40).map(r => r.event_id) }, [], environment, 1024));
});

test('discard free text and refuse invalid health, conflicting scope and replay', () => {
  const rows = events(2);
  const raw = 'token-canary challenge-canary prompt-canary /Users/canary';
  rows[0] = { ...rows[0], entity_type: 'Text', entity_key: raw, value: raw };
  const candidate = proposedPreview(base, rows, environment, 1024);
  assert.equal(candidate.truncated, true);
  assert.deepEqual(candidate.report.logs, [value]);
  assert.doesNotMatch(previewBytes(candidate.report).toString(), /canary|event_id|committed_at_ms|environment_id|seq/);
  for (const change of [{ environment_id: id('other') }, { principal_id: id('caller') }, { run_id: id('run') },
    { thread_id: id('thread') }, { entity_key: raw }, { value: { ...value, message: raw } },
    { value: { ...value, code: raw } }, { value: { ...value, state: raw } },
    { value: { ...value, component_id: 'component-' + id('component') } },
    { seq: 1 }, { event_id: rows[0].event_id }]) {
    assert.throws(() => proposedPreview(base, [rows[0], { ...rows[1], ...change }], environment),
      { message: 'prévia experimental recusada' });
  }
  assert.throws(() => proposedPreview({ ...base, message: raw }, [], environment));
});
