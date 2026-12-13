import { createHash, randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runWithinDeadline } from './deadline-sync.mjs';
import { isolatedEnvironment } from './isolated-environment.mjs';
import { exportGitSnapshot } from './git-snapshot.mjs';
import { parseServiceObservations } from './permissions-proof.mjs';
import { DEFAULT_FIXTURE_SEED } from '../Harness/runtime/fixture-identities.mjs';

import { verifyGoTests } from './probe-go.mjs';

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

// Read only pinned trees and keep the process credentials and raw stream private.
export async function runPermissionsService({ root, kernelRoot, artifactDir, tempHome, identity, deadline }) {
  const home = path.join(tempHome, 'permissions');
  await mkdir(home, { mode: 0o700 });
  const env = { ...isolatedEnvironment(home), TMPDIR: home };
  // Use explicitly provisioned caches. No network fallback, user GOENV,
  // workspace override or ambient credentials in the build or test process.
  const { GOMODCACHE, GOCACHE } = process.env;
  if (![GOMODCACHE, GOCACHE].every(cache => cache && path.isAbsolute(cache))) {
    throw new Error('SERVICE-0006: informe GOMODCACHE e GOCACHE locais por caminho absoluto');
  }
  const buildEnv = { ...env, GOMODCACHE, GOCACHE, GOWORK: 'off', GOENV: 'off',
    GOTOOLCHAIN: 'go1.26.0', GOPROXY: 'off', GOVCS: '*:off', GOTELEMETRY: 'off' };
  const nonce = randomBytes(16).toString('hex');
  const kernel = await exportGitSnapshot(kernelRoot, identity.pocketkernel_sha, path.join(home, 'kernel'), deadline);
  const wiki = await exportGitSnapshot(root, identity.pocketwiki_sha, path.join(home, 'wiki'), deadline);

  const names = [...new Set(Object.values(expected).flat().map(name => name.split('/')[0]))];
  const args = ['test', '-mod=readonly', '-race', '-count=1', '-json', '-timeout=175s', '-tags', 'nhpermissions',
    '-run', '^(' + names.join('|') + ')$', ...Object.keys(expected).map(pkg => './' + pkg)];
  const result = await runWithinDeadline('go', args, { cwd: kernel, maxBuffer: 1024 * 1024,
    env: { ...buildEnv, NH_PERMISSIONS_PROOF: '1', PK_WIKI_DIR: wiki, PK_NODE_BINARY: process.execPath,
      PK_PERMISSION_NONCE: nonce } }, deadline);
  let observations;
  try {
    observations = parseServiceObservations(verifyGoTests(result, expected), nonce);
  } catch {
    return failure(artifactDir, 'observations', result.error?.code === 'ETIMEDOUT');
  }
  const proof = { version: 1, id: 'SERVICE-0006', nonce, identity, auth_mode: 'host_local',
    seed: DEFAULT_FIXTURE_SEED, observations };
  const bytes = Buffer.from(JSON.stringify(proof) + '\n');
  const filename = 'permissions-service.json';
  const relative = path.posix.join(path.basename(artifactDir), filename);
  await writeFile(path.join(artifactDir, filename), bytes, { flag: 'wx', mode: 0o600 });
  return { ok: true, artifacts: [relative], evidence: { permissions_nonce: nonce, permissions_proof_path: relative,
    permissions_proof_sha256: createHash('sha256').update(bytes).digest('hex') } };
}

async function failure(directory, scenario, timeout) {
  const name = 'permissions-failure.json';
  await writeFile(path.join(directory, name), JSON.stringify({ scenario, reason: timeout ? 'timeout' : 'failed' }),
    { flag: 'wx', mode: 0o600 });
  return { ok: false, artifacts: [path.posix.join(path.basename(directory), name)] };
}
