// Evidence of individual integrations only. No CaseResult, JUnit or release gate.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_FIXTURE_SEED as seed } from '../Harness/runtime/fixture-identities.mjs';
import { assertPinnedDependencies, assertSameIdentity, targetIdentity } from './gate-aggregator.mjs';
import { readDependencyPins } from './dependency-pins.mjs';
import { exportGitSnapshot } from './git-snapshot.mjs';
import { isolatedEnvironment } from './isolated-environment.mjs';
import { runWithinDeadline } from './deadline-sync.mjs';
import { verifyGoTests, verifyProviderClients } from './probe-go.mjs';
import { parsePermissionsProof, parseDecisionProof, parseEffectProof, parseGlobalPermissionProof } from './permissions-proof.mjs';
import { parseWorkspaceProof } from './workspaces-proof.mjs';
import { prepareRecallSources, recallCases, descriptorCases, requiredRecallTests } from './kernel-recall-proof.mjs';
import { runMemoryServiceProof } from './memory-service.mjs';
import { observeDiagnostics } from './diagnostics-probe.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const scenarios = ['SERVICE-0003', 'SERVICE-0006', 'SERVICE-0007', 'SERVICE-0013', 'SERVICE-0016'];
const binaryDigest = '2984245aefc3da494f3e6951a051bf60df4158b5d7ea0c7ebe81234ad5359ada';
let step = 'argumentos';

async function probe(scenario, home, identity, kernelRoot, authRoot) {
  const deadline = Date.now() + 180_000;
  step = 'snapshot do Kernel';
  const kernel = await exportGitSnapshot(kernelRoot, identity.pocketkernel_sha, path.join(home, 'kernel'), deadline);
  const { GOMODCACHE, GOCACHE } = process.env;
  if (![GOMODCACHE, GOCACHE].every(dir => dir && path.isAbsolute(dir))) throw new Error();
  const buildEnv = { ...isolatedEnvironment(home), TMPDIR: home, GOMODCACHE, GOCACHE,
    GOWORK: 'off', GOENV: 'off', GOTOOLCHAIN: 'go1.26.0', GOPROXY: 'off', GOVCS: '*:off', GOTELEMETRY: 'off' };
  const go = (cwd, args, env = {}) => runWithinDeadline('go', args,
    { cwd, env: { ...buildEnv, ...env }, maxBuffer: 1024 * 1024 }, deadline);
  async function tests(expected, env = {}, tags = []) {
    const names = [...new Set(Object.values(expected).flat().map(name => name.split('/')[0]))];
    const args = ['test', '-mod=readonly', '-race', '-count=1', '-json', '-timeout=175s', ...tags,
      '-run', '^(' + names.join('|') + ')$', ...Object.keys(expected).map(pkg => './' + pkg)];
    return verifyGoTests(await go(kernel, args, env), expected);
  }
  if (scenario === 'SERVICE-0013') {
    step = 'captura, recuperação e replay de memória';
    const { checks, additional, missing } = await runMemoryServiceProof({ workDir: path.join(home, 'memory'), deadline, seed });
    step = 'autorização e associação do Kernel com leitura por descritor';
    const wiki = await prepareRecallSources(root, identity.pocketwiki_sha, path.join(home, 'wiki'), deadline);
    await tests({ 'internal/harnessmemory': requiredRecallTests },
      { PK_WIKI_DIR: wiki }, ['-tags', 'nhmemory']);
    return { observations: { checks, additional, kernel_project_read: recallCases, bound_descriptor: descriptorCases },
      missing: missing.map(item => item === 'kernel_authorization_and_association' ? 'production_binding_and_capture_authority' : item) };
  }
  if (scenario === 'SERVICE-0006') {
    step = 'decisões concorrentes no host';
    const result = await tests({
      'internal/harnesspermissions': ['TestServicePermissionsHostCandidateIntegration', 'TestPermissionsDecisionLedgerCandidate',
        'TestPermissionsDecisionReplayRejectsCorruptResult', 'TestDecisionReceiptAfterRestart',
        'TestQuestionPresentationCandidate', 'TestQuestionAnswerCandidate',
        ...['unknown_option', 'changed_hash', 'approve_question', 'wrong_credential'].map(name => 'TestQuestionAnswerCandidate/' + name),
        'TestLiteralPolicy', 'TestLiteralEffectIntegration', 'TestEffectSettlementFailure', 'TestLostPermissionProcess', 'TestGlobalPermissionSnapshotReplay',
        'TestEffectLifecycleTamperRollbackConcurrencyRestart',
        ...['tampered_receipt', 'accept_rollback', 'concurrent', 'expired_before_claim', 'terminal_cannot_regress_or_replace',
          'started_cannot_restart'].map(name => 'TestEffectLifecycleTamperRollbackConcurrencyRestart/' + name)],
      'harness/permissions': ['TestGlobalCandidatePreservesFrozenBoundary', 'TestGlobalCandidateRejectsBrokenAssociations',
        ...['wrong_module', 'wrong_event_ID', 'wrong_payload', 'payload_from_a_different_permission',
          'permission_without_link', 'missing_runtime_frame',
          'missing_linked_frame', 'local_event_without_link'].map(name => 'TestGlobalCandidateRejectsBrokenAssociations/' + name)],
      'harness/ledger': ['TestPermissionDecisionReceipt', 'TestPermissionDecisionReceipt/effects=false',
        'TestPermissionDecisionReceipt/effects=true']
    }, { NH_PERMISSIONS_PROOF: '1' });
    return { observations: { local_snapshot: parsePermissionsProof(result), decision: parseDecisionProof(result),
      effect: parseEffectProof(result), global_snapshot: parseGlobalPermissionProof(result),
      question: { complete_snapshot: true, answer_bound_to_node: true, no_execution_grant: true, receipt_after_close: true },
      lost_callback_after_process_exit: true, recovered_after_reopen: true, principal_isolation: true },
      missing: ['public_r1_client', 'live_question_delivery', 'service_case_evidence'] };
  }
  if (scenario === 'SERVICE-0007') {
    step = 'diretórios autorizados, binding de provider e reabertura do ledger';
    const result = await tests({
      'harness/datastore': ['TestWorkspaceServiceOwnerProof', 'TestWorkspaceBindingOwnerProof'],
      'harness/workspaces': ['TestPhysicalRootCandidate', 'TestSettingsBindingCandidate',
        'TestSettingsLedgerBindingAuthorityAndConcurrentCAS', 'TestProjectPrepareBindingAuthorityAcrossReaders',
        ...['revocation_blocks_active_settings_before_new_lease', 'reset_keeps_historical_boundary_while_authorized',
          'regrant_cannot_revive_frozen_binding'].map(name => 'TestProjectPrepareBindingAuthorityAcrossReaders/' + name)],
      'harness/providers': ['TestProviderReplayLookupUsesIndex']
    }, { NH_WORKSPACES_PROOF: '1' });
    return { observations: parseWorkspaceProof(result),
      missing: ['filesystem_exclusion_during_io', 'git_worktree_recovery', 'public_r1_client'] };
  }
  step = 'build offline do MiddlewareAuth';
  const auth = await exportGitSnapshot(authRoot, identity.middlewareauth_sha, path.join(home, 'auth'), deadline);
  const binDir = await mkdtemp(path.join(home, 'bin-'));
  const binary = path.join(binDir, 'middleware');
  const built = await go(auth, ['build', '-trimpath', '-mod=readonly', '-buildvcs=true', '-o', binary, './cmd/middleware-codex-oauth']);
  if (built.status !== 0) throw new Error();
  const infoFile = await lstat(binary);
  if (!infoFile.isFile() || infoFile.uid !== process.geteuid() || infoFile.nlink !== 1 ||
      infoFile.size < 1 || infoFile.size > 32 * 1024 * 1024) throw new Error();
  await chmod(binary, 0o500);
  await chmod(binDir, 0o500);
  step = 'proveniência do MiddlewareAuth';
  const info = await go(auth, ['version', '-m', binary]);
  const metadata = info.stdout?.split('\n').map(line => line.trim());
  if (info.status !== 0 || !metadata.includes('build\tvcs.revision=' + identity.middlewareauth_sha) ||
      !metadata.includes('build\tvcs.modified=false')) throw new Error();
  step = 'pin do binário darwin/arm64';
  const localDigest = createHash('sha256').update(await readFile(binary)).digest('hex');
  if (scenario === 'SERVICE-0003' || (process.platform === 'darwin' && process.arch === 'arm64')) {
    if (localDigest !== binaryDigest) throw new Error();
  }
  if (scenario === 'SERVICE-0003') {
    step = 'clientes JS e Swift, política de conta e troca de provider';
    const wiki = await exportGitSnapshot(root, identity.pocketwiki_sha, path.join(home, 'wiki'), deadline);
    const session = 'TestProviderSessionWithMiddlewareProcess';
    const result = await tests({
      'harness/datastore': [session, session + '/WikiOwnerFlow-js', session + '/WikiOwnerFlow-swift'],
      'internal/harnessprovider/testrig': ['TestMiddlewareProcessThroughHTTPHost'],
      'harness/providers': ['TestMiddlewareProcessInferenceAndAccountSwitch', 'TestRejectedSelectionsSpawnNoCodexProcess',
        'TestInvalidAndForeignSelectionsStopBeforeCatalogOrProcess', 'TestHostPolicyUsesRealVerifierAndExplicitAccountGrant']
    }, { PK_WIKI_DIR: wiki, NH_MIDDLEWARE_BINARY: binary, NH_MIDDLEWARE_BINARY_SHA256: binaryDigest,
      NH_MIDDLEWARE_SOURCE_SHA: identity.middlewareauth_sha }, ['-tags', 'nhmiddleware']);
    return { observations: { clients: verifyProviderClients(result.stdout, identity), binary_sha256: binaryDigest,
      account_switch: true, rejected_before_spawn: true, upstream: 'lmstudio_loopback_fixture' },
      missing: ['production_cli_agent', 'installed_listener', 'production_auth_rotation', 'restart_recovery'] };
  }
  if (scenario !== 'SERVICE-0016') throw new Error();
  step = 'limite em bytes, recusa, expiração e retomada da exportação';
  await tests({
    'harness/diagnostics/testhost': ['TestHealthPreviewUsesRuntimeStoreAndFailsClosed', 'TestHealthPreviewTruncatesAtJSONByteLimit'],
    'harness/diagnostics': ['TestExportHealthGuardedTruncationAndCollision', 'TestExportHealthGuardedRevocationAndPreview',
      'TestExportHealthGuardedRejectsChangedStoredPreview', 'TestExportHealthGuardedExpiryBoundary', 'TestExportHealthGuardedFencedRecovery']
  });
  step = 'host privado, exportação aprovada e replay de diagnóstico';
  const observations = await observeDiagnostics({ home, binary, identity, runHost: env =>
    tests({ 'internal/harnessauth': ['TestHealthHostWithPrivateMiddleware'] }, env, ['-tags', 'nhmiddlewareproduction']) });
  return { observations: { ...observations, binary_sha256: localDigest, guarded_export: true, byte_limit: true },
    missing: ['negotiated_log_export', 'public_r1_client', 'production_provisioning'] };
}

async function main() {
  const [flag, reportDir, option, selected, ...extra] = process.argv.slice(2);
  if (flag !== '--report-dir' || !reportDir || !path.isAbsolute(reportDir) || extra.length ||
      (option !== undefined && (option !== '--only-service' || !scenarios.includes(selected)))) throw new Error();
  const { POCKETKERNEL_NH00_ROOT: kernel, MIDDLEWAREAUTH_NHTEST_ROOT: auth } = process.env;
  if (![kernel, auth].every(dir => dir && path.isAbsolute(dir))) throw new Error();
  step = 'identidade dos checkouts e pins E2';
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', timeout: 5000 }).trim();
  const identify = () => targetIdentity(root, kernel, auth, sha, 'E2');
  const identity = await identify();
  assertPinnedDependencies(identity, await readDependencyPins(root, 'E2'));
  step = 'diretório privado novo';
  await mkdir(reportDir, { mode: 0o700 });
  for (const scenario of selected ? [selected] : scenarios) {
    try {
      step = 'diretório de trabalho privado';
      const home = await realpath(await mkdtemp(path.join(reportDir, 'p-')));
      const started = Date.now();
      const evidence = await probe(scenario, home, identity, kernel, auth);
      step = 'identidade final e publicação';
      assertSameIdentity(identity, await identify());
      const elapsed_ms = Date.now() - started;
      if (elapsed_ms > 180_000) throw new Error();
      const result = { version: 1, scenario, status: 'partial', gate_passed: false, seed, identity, elapsed_ms, ...evidence };
      await writeFile(path.join(reportDir, scenario.toLowerCase() + '.partial.json'),
        JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      console.log(scenario + ' parcial em ' + elapsed_ms + ' ms, sem aprovação de gate');
    } catch {
      console.error(scenario + ' falhou na etapa de ' + step);
      process.exitCode = 1;
    }
  }
}

main().catch(() => {
  console.error('Falha na etapa de ' + step);
  process.exitCode = 2;
});
