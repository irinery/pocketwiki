// Evidence of individual integrations only. No CaseResult, JUnit or release gate.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { DEFAULT_FIXTURE_SEED as seed } from '../Harness/runtime/fixture-identities.mjs';
import { assertPinnedDependencies, assertSameIdentity, targetIdentity } from './gate-aggregator.mjs';
import { readDependencyPins, darwinBridgeSHA256 as binaryDigest } from './dependency-pins.mjs';
import { exportGitSnapshot } from './git-snapshot.mjs';
import { isolatedEnvironment } from './isolated-environment.mjs';
import { runWithinDeadline } from './deadline-sync.mjs';
import { goFailureCategory, fitsProviderSocket, checkProviderOutput, verifyDiagnosticsIsolation, verifyGoTests, verifyProviderClients, verifyLostAck } from './probe-go.mjs';
import { prepareDiagnosticsSources, prepareRecallSources, recallCases, descriptorCases, writeCases, captureCases, captureFileCases, captureReplayCases, capturePublicationDenials, resumeDenials, hostedCaptureTests, reconcileCases, requiredRecallTests } from './kernel-recall-proof.mjs';
import { runMemoryProjectionProcessProof } from '../Harness/memory/projection-process-proof.mjs';
import { runMemoryServiceProof } from './memory-service.mjs';
import { verifyPartialBytes, verifyPartialFile } from './partial-evidence.mjs';
import { observeDiagnostics } from './diagnostics-probe.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const scenarios = ['SERVICE-0003', 'SERVICE-0013', 'SERVICE-0016'];
const hostedEnv = { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted',
  RUNNER_OS: 'macOS', GITHUB_REPOSITORY: 'irinery/pocketwiki' };
export function requireHostedMac() {
  if (process.platform !== 'darwin' || process.arch !== 'arm64' || process.geteuid() === 0 ||
      Object.entries(hostedEnv).some(([key, value]) => process.env[key] !== value)) throw new Error();
}

let step = 'argumentos';

// The runner serializes scenarios. Only static step labels can leave this module.
export function currentProbeStep() { return step; }

export async function probe(scenario, home, identity, kernelRoot, authRoot, deadline = Date.now() + 180_000) {
  if (scenario === 'SERVICE-0003' && (process.platform !== 'darwin' || process.arch !== 'arm64')) {
    step = 'SERVICE-0003 exige Darwin arm64';
    throw new Error();
  }
  if (scenario === 'SERVICE-0003' && !fitsProviderSocket(home)) {
    step = 'comprimento do socket Unix (use um diretório de relatório curto em /tmp)';
    throw new Error();
  }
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
    const result = await go(kernel, args, env);
    try {
      if (scenario === 'SERVICE-0016' && expected['internal/harnessauth']) return verifyDiagnosticsIsolation(result, expected);
      return verifyGoTests(result, expected, scenario === 'SERVICE-0003' ? checkProviderOutput : undefined);
    } catch (error) {
      console.error('Go check: ' + goFailureCategory(result, expected));
      throw error;
    }
  }
  if (scenario === 'SERVICE-0013') {
    step = 'captura, recuperação e replay de memória';
    const { checks, additional, missing } = await runMemoryServiceProof({ workDir: path.join(home, 'memory'), deadline, seed });
    step = 'snapshot, mutação e replay de notas em processos distintos';
    const projection = await runMemoryProjectionProcessProof({ parent: home, seed });
    if (Date.now() >= deadline) throw new Error();
    step = 'autorização e associação do Kernel com leitura por descritor';
    const wiki = await prepareRecallSources(root, identity.pocketwiki_sha, path.join(home, 'wiki'), deadline);
    step = 'compilação e validação do redutor Swift de memória';
    const swift = path.join(home, 'capture-worker');
    const validation = path.join(home, 'capture-checks');
    const swiftOwner = path.join(home, 'owner-worker');
    const swiftProjection = path.join(home, 'projection-worker');
    const projectionChecks = path.join(home, 'projection-checks');
    const projectionSource = 'Sources/PocketWikiMac/Services/Harness/Memory/PrivateMemoryProjection.swift';
    for (const [command, args] of [
      ['swiftc', ['-swift-version', '6', 'Sources/PocketWikiMac/Services/PocketMemoryStore.swift',
        'Tests/Harness/memory/CaptureJournalWorker.swift', '-o', swift]],
      ['swiftc', ['-swift-version', '6', '-parse-as-library', 'Tests/Harness/memory/CaptureJournalWorkerTests.swift', '-o', validation]],
      [validation, [swift]],
      ['swiftc', ['-swift-version', '6', 'Sources/PocketWikiMac/Services/PocketMemoryStore.swift',
        'Sources/PocketWikiMac/Services/Harness/Memory/PocketMemoryHarnessService.swift',
        'Tests/Harness/memory/ProjectionUniqueJSON.swift', 'Tests/Harness/memory/OwnerCaptureWorker.swift', '-o', swiftOwner]],
      ['swiftc', ['-swift-version', '6', '-parse-as-library', projectionSource,
        'Tests/Harness/memory/PrivateMemoryProjectionTests.swift', '-o', projectionChecks]],
      [projectionChecks, []],
      ['swiftc', ['-swift-version', '6', '-parse-as-library', projectionSource,
        'Tests/Harness/memory/ProjectionUniqueJSON.swift', 'Tests/Harness/memory/ProjectionWorker.swift',
        '-o', swiftProjection]]
    ]) {
      const result = await runWithinDeadline(command, args, { cwd: wiki, env: buildEnv, maxBuffer: 1024 * 1024 }, deadline);
      if (result.status !== 0) throw new Error();
    }
    step = 'projeção Swift com o produtor de notas JS';
    const swiftReplay = await runMemoryProjectionProcessProof({ parent: home, seed, swiftBinary: swiftProjection });
    if (!isDeepStrictEqual(swiftReplay, projection) || Date.now() >= deadline) throw new Error();
    step = 'provisionamento da árvore de leitura';
    const published = process.env.PK_RECALL_IMMUTABLE_PARENT;
    const expected = [...requiredRecallTests, 'TestImmutableProjectRecallRejectsReaderOwnedDirectory'];
    const provision = {};
    if (published !== undefined) {
      if (process.platform !== 'darwin' || !path.isAbsolute(published) || await realpath(published) !== published ||
          process.geteuid() === 0) throw new Error();
      provision.PK_RECALL_IMMUTABLE_ROOT_A = path.join(published, 'a');
      provision.PK_RECALL_IMMUTABLE_ROOT_B = path.join(published, 'b');
      provision.PK_RECALL_IMMUTABLE_OWNER_UID = '0';
      provision.PK_RECALL_IMMUTABLE_READER_GID = String(process.getegid());
      requireHostedMac();
      Object.assign(provision, hostedEnv, { PK_CAPTURE_CROSS_UID:'1' });
      expected.push('TestImmutableProjectRecallCrossUID', ...hostedCaptureTests);
    }
    step = 'leitura por descritor, gravação e replay com reinício do Kernel';
    await tests({ 'internal/harnessmemory': expected,
      prompt: ['TestHistoricalMemoryScopeAndLimits', 'TestHistoricalMemoryLifetime'],
      model: ['TestHistoricalDeliveryAuthorization',
        ...['requires_opt_in_and_fixed_model', 'base_url', 'token', 'model', 'http_identity', 'question',
          'system_policy', 'provider', 'profile', 'model_override', 'bridge_project', 'pointer_and_cancellation',
          'one_attempt_no_gateway_retry'].map(part => 'TestHistoricalDeliveryAuthorization/' + part),
        'TestHistoricalMemoryWire', 'TestHistoricalMemoryWire/openai', 'TestHistoricalMemoryWire/middlewareauth'] },
      { PK_WIKI_DIR: wiki, PK_CAPTURE_SWIFT: swift, PK_CAPTURE_OWNER_SWIFT: swiftOwner, PK_MEMORY_PROJECTION_SWIFT: swiftProjection, ...provision }, ['-tags', 'nhmemory']);
    return { observations: { checks, additional, projection, swift_replay: swiftReplay,
      immutable_cross_uid: published !== undefined,
      committed_recall: { clients: ['js', 'swift'], confirmed_after_restart: true, exact_sessions: true,
        publication_denials: capturePublicationDenials, cancellation_reserved: true,
        activation_checked: published !== undefined, cross_uid: published !== undefined },
      historical_delivery: { separate_user_data: true, question_bound: true, system_unchanged: true, redirects_denied: true,
        single_use: true, destination_bound: true, expires_after_handoff: true, middleware_requires_strict_output: true },
      guarded_snapshot: { clients:['js','swift'], boundary:101, pages:[50,50,1], replayed:3,
        applied:1, final_notes:102, fresh_pages:[50,50,2], exact_inventory:true },
      guarded_projection: { pages: 2, boundary: 2, applied: 2, final_notes: 3, revision: 4,
        edited_note_revision: 2, clients: ['js', 'swift'], revoked_read_denied: true, separate_principals: true },
      authorized_writes: writeCases, kernel_project_read: recallCases, bound_descriptor: descriptorCases, journal_stage: captureCases,
      capture_files: captureFileCases, committed_replay: captureReplayCases,
      approved_export: { private_host:true, separate_approval:true, exact_bytes:true, personal_note:false,
        text_redacted:true, destination_bound:true, revoked_denied:true, files:1 },
      capture_resume: { owner_clients:['js','swift'], exclusive_writer:true, terminal_integrity:true,
        guarded_ack:true, owner_recall:true, denied:resumeDenials }, reconciliation_writer_reserved: true, reconciliation_denials: reconcileCases },
      missing: missing.filter(item => item !== 'authorized_recovery' && item !== 'export_approval')
        .map(item => item === 'kernel_authorization_and_association' ? 'production_binding_and_capture_authority' : item) };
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
  const binaryBytes = await readFile(binary);
  const localDigest = createHash('sha256').update(binaryBytes).digest('hex');
  if (scenario === 'SERVICE-0003' || (process.platform === 'darwin' && process.arch === 'arm64')) {
    if (localDigest !== binaryDigest) throw new Error();
  }
  if (scenario === 'SERVICE-0003') {
    step = 'clientes JS e Swift, política de conta e troca de provider';
    const wiki = await exportGitSnapshot(root, identity.pocketwiki_sha, path.join(home, 'wiki'), deadline);
    const session = 'TestProviderSessionWithMiddlewareProcess';
    const failures = 'TestOwnerHTTPProviderDomainFailures';
    const result = await tests({
      'harness/datastore': [session, session + '/WikiOwnerFlow-js', session + '/WikiOwnerFlow-swift',
        session + '/LostACKRestart', 'TestProviderClientMarkerBounded', 'TestOwnerHTTPProviderErrorWikiSchema',
        ...[1,2,3].map(mode => 'TestOwnerHTTPProviderErrorWikiSchema/' + mode), failures,
        ...['ERR_PROVIDER_UNAVAILABLE1', 'ERR_CATALOG_STALE2', 'ERR_UNSUPPORTED3',
          'ERR_UNAVAILABLE4', 'ERR_CATALOG_STALE5', 'ERR_UNSUPPORTED6'].map(name => failures + '/' + name)],
      'harness/providers/sealedexec': ['TestOtherPlatformsFailClosed'],
      'internal/harnessprovider/testrig': ['TestMiddlewareProcessThroughHTTPHost'],
      'harness/providers': ['TestManagedMiddlewareRigGuards', 'TestMiddlewareProcessInferenceAndAccountSwitch', 'TestRejectedSelectionsSpawnNoCodexProcess',
        'TestInvalidAndForeignSelectionsStopBeforeCatalogOrProcess', 'TestHostPolicyUsesRealVerifierAndExplicitAccountGrant']
    }, { PK_WIKI_DIR: wiki, NH_MIDDLEWARE_BINARY: binary, NH_MIDDLEWARE_BINARY_SHA256: binaryDigest,
      NH_MIDDLEWARE_SOURCE_SHA: identity.middlewareauth_sha }, ['-tags', 'nhmiddleware']);
    step = 'identidade dos clientes de provider';
    const clients = verifyProviderClients(result.stdout, identity);
    step = 'replay de provider após reinício';
    return { observations: { clients, binary_sha256: binaryDigest,
      restart: verifyLostAck(result.stdout), http_failures: [503, 409, 422],
      account_switch: true, rejected_before_spawn: true, darwin_sealed_exec_denied: true,
      middleware_transport:'managed_unix', upstream:'lmstudio_loopback_fixture' },
      missing: ['production_cli_agent', 'installed_listener', 'production_auth_rotation', 'hosted_agent_evidence'] };
  }
  if (scenario !== 'SERVICE-0016') throw new Error();
  step = 'limite em bytes, recusa, expiração e retomada da exportação';
  await tests({
    'harness/diagnostics/testhost': ['TestHealthPreviewUsesRuntimeStoreAndFailsClosed', 'TestHealthPreviewTruncatesAtJSONByteLimit'],
    'harness/diagnostics': ['TestHealthExportOmitsRequestedLogs', 'TestExportHealthGuardedTruncationAndCollision', 'TestExportHealthGuardedRevocationAndPreview',
      'TestExportHealthGuardedRejectsChangedStoredPreview', 'TestExportHealthGuardedExpiryBoundary', 'TestExportHealthGuardedFencedRecovery']
  });
  step = 'host privado, exportação aprovada e replay de diagnóstico';
  const wiki = await prepareDiagnosticsSources(root, identity.pocketwiki_sha, path.join(home, 'wiki'), deadline);
  let executable = binary;
  const immutable = process.env.PK_DIAGNOSTICS_IMMUTABLE !== undefined;
  if (immutable) {
    step = 'instalação imutável do bridge em outro UID';
    requireHostedMac();
    const timeout = deadline - Date.now();
    if (timeout <= 0 || process.env.PK_DIAGNOSTICS_IMMUTABLE !== '1' || localDigest !== binaryDigest) throw new Error();
    const installed = spawnSync('/bin/sh', ['script/provision_immutable_bridge_ci.sh'], {
      cwd:wiki, env:hostedEnv, input:binaryBytes, encoding:'utf8', maxBuffer:1024, timeout
    });
    if (installed.status !== 0 || installed.error ||
        !/^\/private\/var\/nh-bridge\.[A-Za-z0-9]{8}\/middleware\n$/.test(installed.stdout)) throw new Error();
    executable = installed.stdout.trimEnd();
  }
  step = 'bootstrap e autorização do bridge privado';
  const observations = await observeDiagnostics({ home, binary:executable, binarySHA256: localDigest, identity, runHost: env =>
    tests({ 'harness/diagnostics': ['TestManagedBridgeProductionBootstrap', 'TestManagedBridgeProductionBootstrap/pin_mismatch',
        'TestManagedBridgeChildExitBeforeBootstrap',
        ...(immutable ? ['TestManagedBridgeProductionBootstrap/immutable_executable'] : [])],
      'internal/harnessdiagnosticstest': ['TestMiddlewarePinRejectsInvalidImmutableMode',
        'TestMiddlewarePinImmutableRejectsLocalOwnerFile'],
      'internal/harnessauth': ['TestHealthHostWithPrivateMiddleware', 'TestHealthHostWithPrivateMiddleware/R1Client',
      'TestHealthHostWithPrivateMiddleware/R1Inventory', 'TestDiagnosticsV1PrivateIsolation',
      'TestHealthHostWithPrivateMiddleware/VersionNegotiation', 'TestDiagnosticsR1Server', 'TestDiagnosticsPicker', 'TestDiagnosticsExportWire', 'TestDiagnosticsExportRecoversLostACK'],
      'internal/harnessdiagnostics':['TestSnapshotQueryPrivateHTTP',
        ...['closed_input', 'closed_input/run_denied', 'closed_input/null_run', 'closed_input/duplicate',
          'closed_http', 'chunked_limit', 'saved_preview', 'body_timeout', 'revoked_during_request']
          .map(part => 'TestSnapshotQueryPrivateHTTP/' + part),
        'TestR1GuardedFlush', 'TestR1GuardedFlush/revoked_before_publication',
        'TestR1GuardedFlush/deadline', 'TestR1GuardedFlush/cancellation'] },
      { ...env, ...(immutable ? { MIDDLEWARE_PRIVATE_IMMUTABLE:'1' } : {}), PK_WIKI_DIR: wiki, PK_NODE_BINARY: process.execPath }, ['-tags', 'nhmiddlewareproduction']) });
  step = 'exclusão de campos privados e comparação da prévia com o arquivo aprovado';
  const redaction = await runWithinDeadline(process.execPath, ['Tests/Harness/diagnostics/redaction-worker.mjs',
    identity.pocketkernel_sha], { cwd:wiki, env:isolatedEnvironment(home), maxBuffer:1024 }, deadline);
  if (redaction.status !== 0 || redaction.error || redaction.stderr !== '' ||
      redaction.stdout !== observations.export_hash + '\n') throw new Error();
  return { observations: { ...observations, unsupported_logs_excluded:true, requested_logs_marked_truncated:true, binary_sha256: localDigest, guarded_export: true, recovered_export_after_restart: true, export_expiry_boundary_checked: true, byte_limit: true,
      bridge_bootstrap: { authorized_status: 200, rejected_status: 401, unsafe_environment_denied: true, pin_mismatch_denied: true, child_exit_no_tcp: true, immutable_executable: immutable },
      negotiation: { incompatible_status:426, legacy_before:200, legacy_after:200, ledger_unchanged:true },
      client_preview: { independent_approval: true, exact_bytes: true, report_count: 2, export_count: 1, revoked_approval_denied: true },
      export_command: { accepted: 202, duplicate: 200, receipt_and_result: true, effects: 1, rejected_revision: 409, foreign_denied: true, revoked_denied: true },
      snapshot_query: { private_http: true, saved_preview: true, unauthorized_run: 403, client_cache_preserved: true, environment_after_denial: 200, null_run: 400, revoked_during_request: true },
      r1_stream: { authenticated_sse:true, watcher_before_mutation:true, replay_deduplicated:true, revoked_stream_closed:true },
      v1_isolation: { max_bytes:1024, oversized_body:true, filtered_event:true, child_output_private:true,
        saved_reports:2, truncated_on_request:true, exact_file:true, effects:1 },
      r1_inventory: { boundary:101, pages:[100,1], final_seq:103, revision:4, applied:1, fresh_equal:true,
        preview_count:100, truncated:true, foreign_cursor_denied:true, revoked_cache_discarded:true },
      r1_client: { pages: 2, boundary: 2, scanned: 4, applied: 1, foreign_cursor_denied: true, revoked: true } },
    missing: ['negotiated_log_export', 'run_authorization', 'public_registration', 'production_provisioning'] };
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
      const audit = scenario !== 'SERVICE-0003';
      const result = { ...(audit ? {version:2, auth_mode:'host_local'} : {version:1}), scenario, status: 'partial', gate_passed: false, seed, identity, elapsed_ms, ...evidence };
      const file = path.join(reportDir, scenario.toLowerCase() + '.partial.json');
      const bytes = Buffer.from(JSON.stringify(result, null, 2) + '\n');
      let expected;
      if (audit) {
        step = 'verificação integral do relatório parcial';
        const crossUID = scenario === 'SERVICE-0013' ? process.env.PK_RECALL_IMMUTABLE_PARENT !== undefined :
          process.env.PK_DIAGNOSTICS_IMMUTABLE === '1';
        expected = { scenario, identity, crossUID,
          binarySHA256:process.platform === 'darwin' && process.arch === 'arm64' ? binaryDigest : evidence.observations.binary_sha256 };
        verifyPartialBytes(bytes, expected);
      }
      await writeFile(file, bytes, { flag: 'wx', mode: 0o600 });
      if (audit) {
        const summary = await verifyPartialFile(file, bytes, expected);
        if (Date.now() - started > 180_000) throw new Error();
        console.log(JSON.stringify(summary));
      }
      console.log(scenario + ' parcial em ' + elapsed_ms + ' ms, sem aprovação de gate');
    } catch {
      console.error(scenario + ' falhou na etapa de ' + step);
      process.exitCode = 1;
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch(() => {
  console.error('Falha na etapa de ' + step);
  process.exitCode = 2;
});
