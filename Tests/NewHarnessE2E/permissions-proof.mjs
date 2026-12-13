import { isDeepStrictEqual } from 'node:util';

// The original host fixture is intentionally independent of the ledger and global stream.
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
  const reports = lines.filter(line => line.includes(' ' + marker));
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

export function parseEffectProof(result) {
  const value = readFrame(result, 'EFFECT_PROOF', 'TestLiteralEffectIntegration',
    /^\s+literal_output_test\.go:\d+: EFFECT_PROOF (\{[^\r\n]*\})$/);
  if (!isDeepStrictEqual(value, {
    type: 'permissions-literal-effect', version: 1, writes: 1, callback_calls: 0, durable_state: 'succeeded',
    failed_output: 'uncertain', blocked: 5, recovered_receipt: true, replay_duplicate: true
  })) throw new Error('invalid effect proof');
  return value;
}

export function parseGlobalPermissionProof(result) {
  const value = readFrame(result, 'GLOBAL_PERMISSIONS_PROOF', 'TestGlobalPermissionSnapshotReplay',
    /^\s+global_read_test\.go:\d+: GLOBAL_PERMISSIONS_PROOF (\{[^\r\n]*\})$/);
  if (!isDeepStrictEqual(value, {
    type: 'permissions-global-read', version: 1, snapshot_pages: 3, snapshot_requests: 3, replay_pages: 5,
    global_frames_scanned: 5, non_permission_frames: 3, permission_events: 2, events_applied: 2,
    events_deduplicated: 2, decision_receipts: 2, decision_duplicates: 2, foreign_denials: 3,
    revoked_denials: 3, callback_calls: 0
  })) throw new Error('invalid global permissions proof');
  return value;
}
