import { runGoService } from './go-service.mjs';
import { parseServiceObservations } from './permissions-proof.mjs';

const expected = {
  'internal/harnesspermissions': ['TestServicePermissionsHostCandidateIntegration', 'TestPermissionsDecisionLedgerCandidate',
    'TestPermissionsDecisionReplayRejectsCorruptResult', 'TestDecisionReceiptAfterRestart',
    'TestQuestionPresentationCandidate', 'TestQuestionAnswerCandidate',
    ...['unknown_option', 'changed_hash', 'approve_question', 'wrong_credential'].map(name => 'TestQuestionAnswerCandidate/' + name),
    'TestDecisionOptionPresence', 'TestReviewedPermissionBoundary', 'TestPermissionR1OwnerFlow',
    'TestLiveQuestionDeliveryCandidate', 'TestLiteralPolicy', 'TestLiteralEffectIntegration', 'TestEffectSettlementFailure', 'TestLostPermissionProcess', 'TestGlobalPermissionSnapshotReplay',
    'TestEffectLifecycleTamperRollbackConcurrencyRestart',
    ...['tampered_receipt', 'accept_rollback', 'concurrent', 'expired_before_claim', 'terminal_cannot_regress_or_replace',
      'started_cannot_restart'].map(name => 'TestEffectLifecycleTamperRollbackConcurrencyRestart/' + name)],
  'harness/permissions': ['TestGlobalCandidatePreservesFrozenBoundary', 'TestGlobalCandidateRejectsBrokenAssociations',
    ...['wrong_module', 'wrong_event_ID', 'wrong_payload', 'payload_from_a_different_permission',
      'permission_without_link', 'missing_runtime_frame',
      'missing_linked_frame', 'local_event_without_link'].map(name => 'TestGlobalCandidateRejectsBrokenAssociations/' + name)],
  'harness/ledger': ['TestPermissionDecisionReceipt', 'TestPermissionDecisionReceipt/effects=false',
    'TestPermissionDecisionReceipt/effects=true']
};

export function runPermissionsService(options) {
  return runGoService(options, { id: 'SERVICE-0006', name: 'permissions', expected, tag: 'nhpermissions',
    nonceKey: 'PK_PERMISSION_NONCE', proofKey: 'NH_PERMISSIONS_PROOF', parse: parseServiceObservations });
}
