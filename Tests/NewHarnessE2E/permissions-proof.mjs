import { createHash } from 'node:crypto';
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
  return validatePermissions(value);
}

function validatePermissions(value) {
  if (!['approved', 'denied'].includes(value.winner_status)) throw new Error('invalid permissions observation');
  const { winner_status, ...rest } = value;
  if (!isDeepStrictEqual(rest, expected)) throw new Error('invalid permissions observation');
  return value;
}

export function parseDecisionProof(result) {
  const value = readFrame(result, 'DECISION_PROOF', 'TestPermissionsDecisionLedgerCandidate',
    /^\s+ledger_response_test\.go:\d+: DECISION_PROOF (\{[^\r\n]*\})$/);
  return validateDecision(value);
}

function validateDecision(value) {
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
  return validateEffect(value);
}

function validateEffect(value) {
  if (!isDeepStrictEqual(value, {
    type: 'permissions-literal-effect', version: 1, writes: 1, callback_calls: 0, durable_state: 'succeeded',
    failed_output: 'uncertain', blocked: 5, recovered_receipt: true, replay_duplicate: true
  })) throw new Error('invalid effect proof');
  return value;
}

export function parseGlobalPermissionProof(result) {
  const value = readFrame(result, 'GLOBAL_PERMISSIONS_PROOF', 'TestGlobalPermissionSnapshotReplay',
    /^\s+global_read_test\.go:\d+: GLOBAL_PERMISSIONS_PROOF (\{[^\r\n]*\})$/);
  return validateGlobalPermission(value);
}

function validateGlobalPermission(value) {
  if (!isDeepStrictEqual(value, {
    type: 'permissions-global-read', version: 1, snapshot_pages: 3, snapshot_requests: 3, replay_pages: 5,
    global_frames_scanned: 5, non_permission_frames: 3, permission_events: 2, events_applied: 2,
    events_deduplicated: 2, decision_receipts: 2, decision_duplicates: 2, foreign_denials: 3,
    revoked_denials: 3, callback_calls: 0
  })) throw new Error('invalid global permissions proof');
  return value;
}

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const literal = Buffer.from('teste %s $(literal) *');
const review = { displayed: 2, forbidden: 1, stale: 1, decisions: 1, intents: 1, effects: 1,
  output_bytes: literal.length, output_sha256: sha(literal), callbacks: 0 };
const lost = { exit: 83, not_resumable: 1, events: 1, receipts: 0, intents: 0, outbox: 0 };
const delivery = { type: 'permissions-question-delivery-candidate', version: 1, literal_text: true,
  literal_option: true, text_only: true, null_option: true, deny_revoked_producer: true, deny_revoked_reader: true,
  deny_closed_handle: true, deny_closed_run: true, deny_altered_answer: true, deny_swapped_receipt: true,
  deny_altered_event: true, no_effects: true };
const r1 = nonce => ({ nonce, pages: 2, requests: 101, buffered: 1, applied: 1, duplicates: 1,
  foreign_denied: 2, hashes: 101, full_question: true, final_match: true });

// A single marker may support multiple cases. Preserve it once and require
// the complete mapping when validating the report outside the test runner.
const cases = {
  '01-01': ['review', 'effect'], '01-02': ['lost'], '01-03': ['decision'],
  '01-04': ['review', 'local_snapshot'], '01-05': ['r1', 'global_snapshot'],
  '01-06': ['review', 'r1', 'delivery']
};

function validateObservations(value, nonce) {
  if (!isDeepStrictEqual(value, { cases, review, lost, delivery, r1: r1(nonce),
    decision: validateDecision(value?.decision), local_snapshot: validatePermissions(value?.local_snapshot),
    effect: validateEffect(value?.effect), global_snapshot: validateGlobalPermission(value?.global_snapshot) })) {
    throw new Error('SERVICE-0006: observações incompletas ou divergentes');
  }
}

export function parseServiceObservations(result, nonce) {
  const observations = { cases: structuredClone(cases), local_snapshot: parsePermissionsProof(result), decision: parseDecisionProof(result),
    effect: parseEffectProof(result), global_snapshot: parseGlobalPermissionProof(result),
    review: readFrame(result, 'REVIEW_PROOF', 'TestReviewedPermissionBoundary',
      /^\s+review_boundary_test\.go:\d+: REVIEW_PROOF (\{[^\r\n]*\})$/),
    lost: readFrame(result, 'LOST_PROOF', 'TestLostPermissionProcess',
      /^\s+lost_response_test\.go:\d+: LOST_PROOF (\{[^\r\n]*\})$/),
    delivery: readFrame(result, 'QUESTION_PROOF', 'TestLiveQuestionDeliveryCandidate',
      /^\s+question_delivery_test\.go:\d+: QUESTION_PROOF (\{[^\r\n]*\})$/),
    r1: readFrame(result, 'R1_PROOF', 'TestPermissionR1OwnerFlow',
      /^\s+permission_r1_test\.go:\d+: R1_PROOF (\{[^\r\n]*\})$/) };
  validateObservations(observations, nonce);
  return observations;
}

export function validatePermissionsArtifact(bytes, result, report) {
  const nonce = result.permissions_nonce;
  if (!Buffer.isBuffer(bytes) || bytes.length > 32_768 || sha(bytes) !== result.permissions_proof_sha256 ||
      typeof nonce !== 'string' || !/^[a-f0-9]{32}$/.test(nonce)) throw new Error('invalid permissions digest or nonce');
  const proof = JSON.parse(bytes);
  const fields = ['pocketwiki_sha', 'pocketkernel_sha', 'middlewareauth_sha', 'schema_sha256', 'fixture_sha256', 'matrix_sha256'];
  const identity = Object.fromEntries(fields.map(key => [key, report[key]]));
  const envelope = { version: 1, id: 'SERVICE-0006', nonce, identity, auth_mode: 'host_local', seed: 20261102,
    observations: proof?.observations };
  if (report.auth_mode !== envelope.auth_mode || report.seed !== envelope.seed ||
      !isDeepStrictEqual(proof, envelope) || !bytes.equals(Buffer.from(JSON.stringify(proof) + '\n'))) {
    throw new Error('invalid permissions artifact identity');
  }
  validateObservations(proof.observations, nonce);
}
