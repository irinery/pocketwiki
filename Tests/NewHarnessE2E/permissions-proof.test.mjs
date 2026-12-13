import assert from 'node:assert/strict';
import test from 'node:test';
import { parsePermissionsProof } from './permissions-proof.mjs';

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
