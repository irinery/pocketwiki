import assert from 'node:assert/strict';
import test from 'node:test';
import { parsePermissionsProof, parseDecisionProof, parseEffectProof, parseGlobalPermissionProof } from './permissions-proof.mjs';

const observation = { approval_receipts:0, callback_calls:0, closed_handle_error:'ERR_NOT_RESUMABLE', conflict_count:1,
  denial_revision:2, denial_status:'denied', effect_intents:0, event_seq:3, events_after_boundary:1,
  events_after_replay:0, hash_error:'ERR_ACTION_CHANGED', page_sizes:[1,1], scope_error:'ERR_FORBIDDEN',
  snapshot_pages:2, snapshot_revision:2, snapshot_seq:2, superseded_error:'ERR_ACTION_CHANGED',
  type:'permissions-host-candidate', version:1, winner_count:1, winner_revision:2, winner_status:'denied' };
const frame = value => `    service_candidate_integration_test.go:253: PERMISSIONS_PROOF ${JSON.stringify(value)}`;
const passed = '--- PASS: TestServicePermissionsHostCandidateIntegration (0.07s)';

test('parser accepts only the completed host candidate and both legitimate race outcomes', () => {
  for (const winner_status of ['approved','denied']) {
    const value = { ...observation, winner_status };
    assert.deepEqual(parsePermissionsProof({ status:0, stdout:`${frame(value)}\n${passed}\nPASS\n` }), value);
  }
});
test('parser rejects incomplete, ambiguous, malformed and overclaiming proof', () => {
  const line = frame(observation);
  const outputs = [
    { status:1, stdout:`${line}\n${passed}` },
    { status:0, stdout:`${line}\n--- SKIP: TestServicePermissionsHostCandidateIntegration (0.00s)` },
    { status:0, stdout:`${line}\n${line}\n${passed}` },
    { status:0, stdout:`${line}\n${passed}\n${passed}` },
    { status:0, stdout:`${frame({ ...observation, approval_receipts:1 })}\n${passed}` },
    { status:0, stdout:`${frame({ ...observation, extra:true })}\n${passed}` },
    { status:0, stdout:`${frame({ ...observation, winner_status:'pending' })}\n${passed}` },
    { status:0, stdout:`${line.slice(0,-1)}\n${passed}` },
    { status:0, stdout:`${line.replace('"version":1', '"version":1,"version":1')}\n${passed}` },
    { status:0, stdout:'x'.repeat(65_537) }
  ];
  for (const output of outputs) assert.throws(() => parsePermissionsProof(output));
});

test('private receipts preserve the winner, replay and rollback without exposing decisions in the environment', () => {
  const value = { type:'permissions-decision-candidate', version:1, decision_receipts:3, thread_decision_events:3,
    approved_count:2, denied_count:1, ambient_receipt_events:0, winner_count:1, conflict_count:1,
    cross_thread_error:'ERR_FORBIDDEN', replay_duplicate:true, replay_same_receipt:true, replay_same_output:true,
    rollback_receipts:0, rollback_events:0, effect_intents:0, callback_calls:0 };
  const log = item => '    ledger_response_test.go:318: DECISION_PROOF ' + JSON.stringify(item) +
    '\n--- PASS: TestPermissionsDecisionLedgerCandidate (0.15s)\n';
  for (const approved_count of [1, 2]) {
    const expected = { ...value, approved_count, denied_count:3 - approved_count };
    assert.deepEqual(parseDecisionProof({ status:0, stdout:log(expected) }), expected);
  }
  for (const patch of [{ approved_count:0 }, { denied_count:2 }, { ambient_receipt_events:1 },
    { replay_same_receipt:false }, { rollback_events:1 }, { approval_id:'private' }, { callback_calls:1 }]) {
    assert.throws(() => parseDecisionProof({ status:0, stdout:log({ ...value, ...patch }) }));
  }
  assert.throws(() => parseDecisionProof({ status:0, stdout:log(value) + log(value) }));
  assert.throws(() => parseDecisionProof({ status:0, stdout:log(value).replace('PASS', 'SKIP') }));
});

test('isolates local, global and effect markers and requires exact, sanitized proofs', () => {
  const effect = { type:'permissions-literal-effect', version:1, writes:1, callback_calls:0,
    durable_state:'succeeded', failed_output:'uncertain', blocked:5, recovered_receipt:true, replay_duplicate:true };
  const global = { type:'permissions-global-read', version:1, snapshot_pages:3, snapshot_requests:3, replay_pages:5,
    global_frames_scanned:5, non_permission_frames:3, permission_events:2, events_applied:2, events_deduplicated:2,
    decision_receipts:2, decision_duplicates:2, foreign_denials:3, revoked_denials:3, callback_calls:0 };
  const run = (file, marker, name, value) => '    ' + file + '_test.go:42: ' + marker + ' ' + JSON.stringify(value) +
    '\n--- PASS: ' + name + ' (0.01s)\n';
  const emitEffect = value => run('literal_output', 'EFFECT_PROOF', 'TestLiteralEffectIntegration', value);
  const emitGlobal = value => run('global_read', 'GLOBAL_PERMISSIONS_PROOF', 'TestGlobalPermissionSnapshotReplay', value);
  const mixed = { status:0, stdout:frame(observation) + '\n' + passed + '\n' + emitEffect(effect) + emitGlobal(global) };
  assert.deepEqual(parsePermissionsProof(mixed), observation);
  assert.deepEqual(parseGlobalPermissionProof(mixed), global);
  assert.deepEqual(parseEffectProof(mixed), effect);
  for (const [value, emit, parse] of [[effect, emitEffect, parseEffectProof], [global, emitGlobal, parseGlobalPermissionProof]]) {
    for (const key of Object.keys(value)) {
      assert.throws(() => parse({ status:0, stdout:emit({ ...value, [key]:null }) }));
    }
    for (const stdout of [emit({ ...value, raw:'secret' }), emit(value).repeat(2), emit(value).replace('PASS', 'SKIP'),
      emit(value).replace('"version":1', '"version":0,"version":1')]) assert.throws(() => parse({ status:0, stdout }));
    assert.throws(() => parse({ status:1, stdout:emit(value) }));
  }
});
