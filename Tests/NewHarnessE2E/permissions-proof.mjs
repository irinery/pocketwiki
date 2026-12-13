import { isDeepStrictEqual } from 'node:util';

// This records a host candidate, not the SERVICE-0006 gate: the approval
// receipt, effect execution, restart recovery and shared R1 boundary remain absent.
const expected = Object.freeze({
  type: 'permissions-host-candidate', version: 1,
  winner_count: 1, conflict_count: 1, winner_revision: 2,
  denial_status: 'denied', denial_revision: 2,
  scope_error: 'ERR_FORBIDDEN', hash_error: 'ERR_ACTION_CHANGED',
  superseded_error: 'ERR_ACTION_CHANGED', closed_handle_error: 'ERR_NOT_RESUMABLE',
  snapshot_pages: 2, page_sizes: [1, 1], snapshot_revision: 2, snapshot_seq: 2,
  events_after_boundary: 1, event_seq: 3, events_after_replay: 0,
  approval_receipts: 0, effect_intents: 0, callback_calls: 0
});

function readFrame({ status, stdout } = {}, marker, testName, pattern) {
  if (status !== 0 || typeof stdout !== 'string' || Buffer.byteLength(stdout) > 65_536) throw new Error('permissions host test did not pass');
  const lines = stdout.split(/\r?\n/);
  const reports = lines.filter(line => line.includes(marker));
  const passed = lines.filter(line => /^--- PASS: (\w+) \(\d+(?:\.\d+)?s\)$/.exec(line)?.[1] === testName);
  const frame = pattern.exec(reports[0] || '');
  if (reports.length !== 1 || passed.length !== 1 || !frame) throw new Error('missing or ambiguous permissions proof');
  let value;
  try { value = JSON.parse(frame[1]); } catch { throw new Error('invalid permissions observation'); }
  if (!value || JSON.stringify(value) !== frame[1]) throw new Error('invalid permissions observation');
  return value;
}

export function parsePermissionsProof(result) {
  const value = readFrame(result, 'PERMISSIONS_PROOF', 'TestServicePermissionsHostCandidateIntegration',
    /^\s+service_candidate_integration_test\.go:\d+: PERMISSIONS_PROOF (\{[^\r\n]*\})$/);
  if (!['approved', 'denied'].includes(value.winner_status)) throw new Error('invalid permissions observation');
  const { winner_status, ...rest } = value;
  if (!isDeepStrictEqual(rest, expected)) throw new Error('invalid permissions observation');
  return value;
}

export function parseDecisionProof(result) {
  const value = readFrame(result, 'DECISION_PROOF', 'TestPermissionsDecisionLedgerCandidate',
    /^\s+ledger_response_test\.go:\d+: DECISION_PROOF (\{[^\r\n]*\})$/);
  // One winner of the race, plus a deterministic approval and denial.
  const { approved_count, denied_count, ...rest } = value;
  if (![1, 2].includes(approved_count) || denied_count !== 3 - approved_count ||
      !isDeepStrictEqual(rest, {
        type: 'permissions-decision-candidate', version: 1, decision_receipts: 3, thread_decision_events: 3,
        ambient_receipt_events: 0, winner_count: 1, conflict_count: 1, cross_thread_error: 'ERR_FORBIDDEN',
        replay_duplicate: true, replay_same_receipt: true, replay_same_output: true,
        rollback_receipts: 0, rollback_events: 0, effect_intents: 0, callback_calls: 0
      })) throw new Error('invalid private decision proof');
  return value;
}
