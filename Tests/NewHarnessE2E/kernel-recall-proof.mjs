import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

// The cross-process reader needs just these tracked blobs. Never run an
// ignored helper or give it the rest of the checkout in its working tree.
const sources = [
  'script/provision_immutable_recall_ci.sh',
  'Tests/Harness/memory/capture-materializer.mjs',
  'Tests/Harness/memory/owner-capture.mjs',
  'Tests/Harness/memory/owner-export.mjs',
  'Tests/Harness/memory/OwnerCaptureWorker.swift',
  'Sources/PocketWikiMac/Services/Harness/Memory/PocketMemoryHarnessService.swift',
  'Tests/Harness/memory/CaptureJournalWorker.swift',
  'Tests/Harness/memory/CaptureJournalWorkerTests.swift',
  'Tests/Harness/memory/PrivateMemoryProjectionTests.swift',
  'Tests/Harness/memory/ProjectionUniqueJSON.swift',
  'Tests/Harness/memory/ProjectionWorker.swift',
  'Sources/PocketWikiMac/Services/Harness/Memory/PrivateMemoryProjection.swift',
  'Sources/PocketWikiMac/Services/PocketMemoryStore.swift',
  'Tests/Harness/memory/kernel-notes-worker.mjs',
  'Tests/Harness/memory/private-json.mjs',
  'Tests/Harness/memory/projection-worker.mjs',
  'src/harness/memory/private-projection.mjs',
  'src/harness/contracts/validate.mjs',
  'src/harness/contracts/harness-v1.schema.json',
  'Tests/Harness/memory/kernel-recall-worker.mjs',
  'Tests/Harness/memory/kernel-write-worker.mjs',
  'src/harness/memory/service.mjs',
  'src/harness/memory/trusted-session-reader.c',
  'src/harness/memory/trusted-session-reader.mjs',
  'src/memory/store.mjs'
];

export const recallCases = Object.freeze([
  'authorized_descriptor', 'missing_thread_grant', 'missing_project_grant',
  'wrong_project_association', 'missing_descriptor', 'substituted_descriptor',
  'canceled_after_read', 'canceled_before_publish', 'deadline_after_read', 'oversized_private_response', 'expired_credential'
]);

export const descriptorCases = Object.freeze([
  'scoped_prompt', 'retains_owned_descriptor', 'rejects_swap_between_authorized_projects', 'opt_in_blocks_legacy_callback',
  'rejects_revoked_project_grant', 'revalidates_generation_after_worker_reply'
]);

export const captureCases = Object.freeze([
  'RejectsAssociationABA', 'SurvivesRestartWithoutReplay', 'RestartBlocksClaimBeforeFile', 'RejectsObjectSwap'
]);

export const captureFileCases = Object.freeze([
  'resume', 'interrupted', 'session_link', 'hard_link', 'captures_swap', 'unexpected_file',
  'substituted_journal', 'invalid_output', 'missing_after_archive'
]);

export const captureReplayCases = Object.freeze([
  'js/lost_ack', 'js/before_receipt', 'js/reconcile_lost_ack', 'js/after_intent', 'js/after_first_session',
  'swift/lost_ack', 'swift/before_receipt', 'swift/reconcile_lost_ack', 'swift/after_intent', 'swift/after_first_session'
]);
export const capturePublicationDenials = Object.freeze([
  'pending', 'revoked', 'archive_tamper', 'session_tamper', 'ledger_tamper', 'receipt_swapped',
  'effect_swapped', 'result_swapped', 'command_changed', 'canceled'
]);
export const hostedCaptureTests = Object.freeze(['js', 'swift'].flatMap(client => [
  'TestCaptureProcessReplay/' + client + '/reconcile_lost_ack/published_cross_uid',
  'TestCaptureOwnerClientRecall/' + client + '/published_cross_uid'
]));
export const reconcileCases = Object.freeze([
  'pending_journal', 'revoked', 'association_aba', 'stale_generation', 'changed_session', 'missing_ledger', 'canceled_verification'
]);
export const resumeDenials = Object.freeze([
  'missing_intent', 'stage_only', 'changed_command', 'changed_intent', 'changed_session',
  'revoked', 'association_aba', 'stale_generation', 'wrong_descriptor', 'canceled_worker'
]);
const settlementCases = [
  'revoked_write', 'association_aba', 'wrong_descriptor', 'command_conflict', 'effect_divergence', 'journal_divergence',
  'legacy_stage', 'unsettled_restart', 'cancelled_apply'
];

export const writeCases = Object.freeze([
  'TestMemoryWriteCandidateAuthority', 'TestMemoryWriteCandidateFence', 'TestMemoryWriteCandidateLegacySource',
  'TestAuthorizedMemoryWriteProcess', 'TestAuthorizedMemoryWriteProcess/legacy', 'TestAuthorizedMemoryWriteProcess/note_cas'
]);

export const requiredRecallTests = Object.freeze([
  ...writeCases, 'TestAuthorizedNotesProjection101',
  'TestProjectPromptRejectsInvalidQuestionsBeforeIO', 'TestProjectHistoryRejectsAmbiguousOrPersonalData',
  'TestProjectPromptTruncatesOnlyWholeHits',
  'TestProjectNotesAuthority', 'TestProjectNotesAuthority/requires_both_scopes', 'TestProjectNotesAuthority/pinned_actor_and_aggregate',
  'TestProjectNotesRevocationABA', 'TestProjectNotesDeadlineAndCancellation', 'TestProjectNotesDeliveryBlocksGrantChange',
  ...['TestAuthorizedNotesProjectionProcess', 'TestAuthorizedNotesSwiftProjectionProcess']
    .flatMap(name => [name, name + '/same_project_other_principal', name + '/symlink_root']),
  'TestUniqueCaptureJSON', 'TestValidatedCaptureOutputsCanonicalizesReviewedRecords',
  'TestValidatedCaptureOutputsRejectsChangedTranscript', 'TestValidatedCaptureOutputsRejectsInvalidJournal',
  'TestValidatedCaptureOutputsCountsCanonicalBytes',
  'TestCaptureFilesAnchored', ...captureFileCases.map(part => 'TestCaptureFilesAnchored/' + part),
  'TestCaptureDirectoryWriterLock', 'TestCaptureDirectoryWriterLockHeldThroughCommit',
  ...['stage', 'apply', 'reconcile', 'resume', 'deliver', 'unsafe_mode', 'cross_process']
    .map(name => 'TestCaptureDirectoryWriterLock/' + name),
  ...['TestCaptureTerminalReplayRejectsTamper', 'TestCaptureResumeTerminalReplayRejectsTamper']
    .flatMap(test => [test, ...['session', 'receipts', 'inventory'].map(name => test + '/' + name)]),
  'TestCaptureOwnerClientResume', 'TestCaptureOwnerClientResume/js', 'TestCaptureOwnerClientResume/swift',
  'TestCaptureOwnerClientRecall',
  ...['js', 'swift'].flatMap(client => ['TestCaptureOwnerClientRecall/' + client,
    'TestCaptureOwnerClientRecall/' + client + '/committed_recall']),
  'TestApprovedCaptureExportPrivateHost',
  ...['approved', 'cancel_after_write', 'existing_destination', 'digest', 'size', 'destination', 'bytes',
    'project', 'actor', 'source_digest', 'read_revoked', 'revoked', 'grant_rotated', 'association_aba']
    .map(name => 'TestApprovedCaptureExportPrivateHost/' + name),
  'TestDeliverCaptureAck',
  ...['valid', 'revoked_before_ack', 'tampered_archive', 'tampered_session', 'tampered_receipts',
    'wrong_receipt', 'wrong_effect', 'wrong_result', 'wrong_keys', 'canceled_callback']
    .map(name => 'TestDeliverCaptureAck/' + name),
  'TestCaptureResumeRechecksFilesBeforeSettlement', 'TestCaptureResumeRefuses',
  ...resumeDenials.map(name => 'TestCaptureResumeRefuses/' + name),
  'TestCaptureProcessReplay', ...captureReplayCases.map(part => 'TestCaptureProcessReplay/' + part),
  ...['js', 'swift'].map(client => 'TestCaptureProcessReplay/' + client + '/reconcile_lost_ack/committed_recall'),
  'TestCapturePublisherHandshake', ...['allowed', 'revoked_before_activation', 'wrong_digest']
    .map(name => 'TestCapturePublisherHandshake/' + name),
  'TestDeliverCommittedCaptureKeepsReservationAfterCancellation',
  'TestDeliverCommittedCaptureRechecksPreparedFiles', ...['archive', 'session', 'receipts']
    .map(name => 'TestDeliverCommittedCaptureRechecksPreparedFiles/' + name),
  'TestDeliverCommittedCapture', 'TestDeliverCommittedCaptureRefuses',
  ...capturePublicationDenials.map(name => 'TestDeliverCommittedCaptureRefuses/' + name),
  'TestDeliverCommittedCaptureFailedHandoff', 'TestDeliverCommittedCaptureFailedHandoff/callback_error',
  'TestDeliverCommittedCaptureFailedHandoff/canceled_before_commit',
  'TestPublishedCaptureRejectsMissingAuthority', 'TestPublishedCaptureTreeRejectsUntrustedAncestor',
  'TestPublishedCaptureTreeRejectsReaderOwnedDirectory',
  'TestCaptureReconcileWriterReservation',
  'TestCaptureReconcileRefuses', ...reconcileCases.map(part => 'TestCaptureReconcileRefuses/' + part),
  ...settlementCases.map(part => 'TestCaptureSettlementRejectsRevokedOrDivergent/' + part),
  'TestCaptureSettlementReplaysAfterLostAck', 'TestCaptureSettlementRejectsRevokedOrDivergent',
  ...captureCases.map(name => 'TestCaptureJournalCandidate' + name),
  'TestInheritedProjectRecall', ...recallCases.map(part => 'TestInheritedProjectRecall/' + part),
  'TestDescriptorBoundProjectRecall', ...descriptorCases.map(part => 'TestDescriptorBoundProjectRecall/' + part),
  'TestDescriptorRecallPartialInstallDisablesCallback', 'TestBoundedRecallFrameRejectsOversizedCopy',
  'TestProjectRecallRejectsNonReadingDescriptor'
]);

export function prepareRecallSources(repository, sha, destination, deadline) {
  return prepareWorker(repository, sha, destination, deadline, sources);
}

export function prepareDiagnosticsSources(repository, sha, destination, deadline) {
  return prepareWorker(repository, sha, destination, deadline, [
    'script/provision_immutable_bridge_ci.sh',
    'Tests/Harness/diagnostics/r1-owner-flow.mjs', 'Tests/Harness/diagnostics/redaction-worker.mjs',
    'src/harness/diagnostics/service.mjs',
    'src/harness/diagnostics/r1-transport.mjs', 'src/harness/diagnostics/r1-projection.mjs', 'src/harness/diagnostics/projection.mjs',
    'src/harness/contracts/validate.mjs', 'src/harness/contracts/harness-v1.schema.json'
  ]);
}

async function prepareWorker(repository, sha, destination, deadline, files) {
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('invalid worker source revision');
  await mkdir(destination, { mode: 0o700 });
  for (const source of files) {
    const timeout = Math.min(5_000, deadline - Date.now());
    if (!(timeout > 0)) throw new Error('worker snapshot deadline exceeded');
    const bytes = execFileSync('git', ['cat-file', 'blob', sha + ':' + source], {
      cwd: repository, timeout, maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe']
    });
    const file = path.join(destination, source);
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(file, bytes, { flag: 'wx', mode: 0o400 });
  }
  return destination;
}
