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

export function parsePermissionsProof({ status, stdout } = {}) {
  if (status !== 0 || typeof stdout !== 'string' || Buffer.byteLength(stdout) > 65_536) throw new Error('permissions host test did not pass');
  const lines = stdout.split(/\r?\n/);
  const reports = lines.filter(line => line.includes('PERMISSIONS_PROOF'));
  const passed = lines.filter(line => /^--- PASS: TestServicePermissionsHostCandidateIntegration \(\d+(?:\.\d+)?s\)$/.test(line));
  const frame = /^\s+service_candidate_integration_test\.go:\d+: PERMISSIONS_PROOF (\{[^\r\n]*\})$/.exec(reports[0] || '');
  if (reports.length !== 1 || passed.length !== 1 || !frame) throw new Error('missing or ambiguous permissions proof');
  let value;
  try { value = JSON.parse(frame[1]); } catch { throw new Error('invalid permissions observation'); }
  // Go's encoding/json emits compact, sorted keys for this closed map. Exact
  // re-encoding additionally rejects duplicate JSON keys and extra syntax.
  if (!value || JSON.stringify(value) !== frame[1] || !['approved', 'denied'].includes(value.winner_status)) throw new Error('invalid permissions observation');
  const { winner_status, ...rest } = value;
  if (!isDeepStrictEqual(rest, expected)) throw new Error('invalid permissions observation');
  return value;
}
