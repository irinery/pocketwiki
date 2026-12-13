import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseServiceObservations, validatePermissionsArtifact, parsePermissionsProof, parseDecisionProof, parseEffectProof, parseGlobalPermissionProof } from './permissions-proof.mjs';

const observation = { approval_receipts:0, callback_calls:0, closed_handle_error:'ERR_NOT_RESUMABLE', conflict_count:1,
  denial_revision:2, denial_status:'denied', effect_intents:0, event_seq:3, events_after_boundary:1,
  events_after_replay:0, hash_error:'ERR_ACTION_CHANGED', page_sizes:[1,1], scope_error:'ERR_FORBIDDEN',
  snapshot_pages:2, snapshot_revision:2, snapshot_seq:2, superseded_error:'ERR_ACTION_CHANGED',
  type:'permissions-host-candidate', version:1, winner_count:1, winner_revision:2, winner_status:'denied' };
const frame = value => `    service_candidate_integration_test.go:253: PERMISSIONS_PROOF ${JSON.stringify(value)}`;
const passed = '--- PASS: TestServicePermissionsHostCandidateIntegration (0.07s)';

const decision = { type:'permissions-decision-candidate', version:1, decision_receipts:3, thread_decision_events:3,
  approved_count:2, denied_count:1, ambient_receipt_events:0, winner_count:1, conflict_count:1,
  cross_thread_error:'ERR_FORBIDDEN', replay_duplicate:true, replay_same_receipt:true, replay_same_output:true,
  rollback_receipts:0, rollback_events:0, effect_intents:0, callback_calls:0 };
const effect = { type:'permissions-literal-effect', version:1, writes:1, callback_calls:0,
  durable_state:'succeeded', failed_output:'uncertain', blocked:5, recovered_receipt:true, replay_duplicate:true };
const global = { type:'permissions-global-read', version:1, snapshot_pages:3, snapshot_requests:3, replay_pages:5,
  global_frames_scanned:5, non_permission_frames:3, permission_events:2, events_applied:2, events_deduplicated:2,
  decision_receipts:2, decision_duplicates:2, foreign_denials:3, revoked_denials:3, callback_calls:0 };
const run = (file, marker, name, value) => '    ' + file + '_test.go:42: ' + marker + ' ' + JSON.stringify(value) +
  '\n--- PASS: ' + name + ' (0.01s)\n';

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
  const value = decision;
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

test('SERVICE-0006 binds six cases to all eight observations and the R1 nonce', () => {
  const nonce = 'f'.repeat(32);
  const stdout = frame(observation) + '\n' + passed + '\n' +
    run('literal_output', 'EFFECT_PROOF', 'TestLiteralEffectIntegration', effect) +
    run('global_read', 'GLOBAL_PERMISSIONS_PROOF', 'TestGlobalPermissionSnapshotReplay', global) +
    run('ledger_response', 'DECISION_PROOF', 'TestPermissionsDecisionLedgerCandidate', decision) +
    run('lost_response', 'LOST_PROOF', 'TestLostPermissionProcess',
      { exit: 83, not_resumable: 1, events: 1, receipts: 0, intents: 0, outbox: 0 }) +
    run('review_boundary', 'REVIEW_PROOF', 'TestReviewedPermissionBoundary',
      { displayed: 2, forbidden: 1, stale: 1, decisions: 1, intents: 1, effects: 1, output_bytes: 21,
        output_sha256: '91a42b549fa942dde0bdbc0a33a00807c65025f4fcb53e878ff3e1f87b7c04f4', callbacks: 0 }) +
    run('question_delivery', 'QUESTION_PROOF', 'TestLiveQuestionDeliveryCandidate',
      { type:'permissions-question-delivery-candidate', version:1, literal_text:true, literal_option:true,
        text_only:true, null_option:true, deny_revoked_producer:true, deny_revoked_reader:true,
        deny_closed_handle:true, deny_closed_run:true, deny_altered_answer:true, deny_swapped_receipt:true,
        deny_altered_event:true, no_effects:true }) +
    run('permission_r1', 'R1_PROOF', 'TestPermissionR1OwnerFlow', { nonce, pages:2, requests:101, buffered:1,
      applied:1, duplicates:1, foreign_denied:2, hashes:101, full_question:true, final_match:true });
  const observations = parseServiceObservations({ status:0, stdout }, nonce);
  assert.equal(Object.keys(observations.cases).length, 6);
  for (const log of [stdout + stdout, stdout.replace(nonce, '0'.repeat(32)), stdout.replace('R1_PROOF', 'OTHER'),
    stdout.replace('"applied":1', '"applied":1,"applied":1'), stdout.replace('question_delivery_test', 'other_test')]) {
    assert.throws(() => parseServiceObservations({ status:0, stdout:log }, nonce));
  }
  const identity = { pocketwiki_sha:'a'.repeat(40), pocketkernel_sha:'b'.repeat(40), middlewareauth_sha:'c'.repeat(40),
    schema_sha256:'d'.repeat(64), fixture_sha256:'e'.repeat(64), matrix_sha256:'f'.repeat(64) };
  const report = { ...identity, seed:20261102, auth_mode:'host_local' };
  const proof = { version:1, id:'SERVICE-0006', nonce, identity, auth_mode:report.auth_mode, seed:report.seed, observations };
  function validate(value, suffix = '\n', digest) {
    const bytes = Buffer.from(JSON.stringify(value) + suffix);
    validatePermissionsArtifact(bytes, { permissions_nonce:nonce,
      permissions_proof_sha256:digest ?? createHash('sha256').update(bytes).digest('hex') }, report);
  }
  validate(proof);
  assert.throws(() => validate(proof, '\n', 'e'.repeat(64)));
  assert.throws(() => validate(proof, '\n\n'));
  for (const change of [p => { delete p.observations.cases['01-06']; }, p => { p.observations.review.effects++; },
    p => { p.observations.r1.nonce = '0'.repeat(32); }, p => { p.observations.delivery.text = 'private'; },
    p => { p.observations.lost.receipts++; }, p => { p.identity.fixture_sha256 = '0'.repeat(64); },
    p => { p.observations.decision.conflict_count = 0; }, p => { p.observations.global_snapshot.events_applied++; }]) {
    const edited = structuredClone(proof);
    change(edited);
    assert.throws(() => validate(edited));
  }
});
