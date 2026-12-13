import { createHash, randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runWithinDeadline } from './deadline-sync.mjs';
import { isolatedEnvironment } from './isolated-environment.mjs';
import { exportGitSnapshot } from './git-snapshot.mjs';
import { validateComposerObservations } from './composer-proof.mjs';
import { DEFAULT_FIXTURE_SEED } from '../Harness/runtime/fixture-identities.mjs';

const scenarios = ['wiki-ledger-process', 'live-object-ledger', 'retention-projection-ledger'];

// Build from the pinned Kernel tree. Discard raw logs and IPC on any failure.
// This is the real SQLite fixture worker, not a production Kernel launcher.
export async function runComposerService({ root, kernelRoot, artifactDir, tempHome, identity, deadline }) {
  const home = path.join(tempHome, 'composer');
  await mkdir(home, { mode: 0o700 });
  const env = { ...isolatedEnvironment(home), TMPDIR: home };
  // Use explicitly provisioned caches. No network fallback, user GOENV,
  // workspace override or ambient credentials in the build or test process.
  const { GOMODCACHE, GOCACHE } = process.env;
  if (![GOMODCACHE, GOCACHE].every(cache => cache && path.isAbsolute(cache))) {
    throw new Error('SERVICE-0005: informe GOMODCACHE e GOCACHE locais por caminho absoluto');
  }
  const buildEnv = { ...env, GOMODCACHE, GOCACHE, GOWORK: 'off', GOENV: 'off',
    GOTOOLCHAIN: 'go1.26.0', GOPROXY: 'off', GOVCS: '*:off', GOTELEMETRY: 'off' };
  const nonce = randomBytes(16).toString('hex');
  const kernel = await exportGitSnapshot(kernelRoot, identity.pocketkernel_sha, path.join(home, 'kernel'), deadline);
  const wiki = await exportGitSnapshot(root, identity.pocketwiki_sha, path.join(home, 'wiki'), deadline);
  const executable = path.join(home, 'composer-receipt-host');
  const build = await runWithinDeadline('go', ['build', '-mod=readonly', '-buildvcs=true', '-o', executable,
    './harness/ledger/testdata/composer-receipt-host'], { env: buildEnv, cwd: kernel }, deadline);
  if (build.status !== 0) throw new Error('SERVICE-0005: build do ledger indisponível');
  const version = await runWithinDeadline('go', ['version', '-m', executable], { env: buildEnv, cwd: kernel }, deadline);
  const fields = version.stdout?.split('\n').map(field => field.trim());
  if (version.status !== 0 || !fields.includes('build\tvcs.revision=' + identity.pocketkernel_sha) ||
      !fields.includes('build\tvcs.modified=false')) throw new Error('SERVICE-0005: identidade do ledger divergente');

  const observations = [];
  for (const name of scenarios) {
    const result = await runWithinDeadline(process.execPath, ['Tests/Harness/composer/' + name + '.test.mjs'], {
      env: { ...env, POCKETWIKI_RECEIPT_HOST: executable }, cwd: wiki, oneIPCMessage: true, maxBuffer: 65_536
    }, deadline);
    if (result.status !== 0) {
      // Only emit a closed category. Child output can contain private paths or payloads.
      const timeout = result.error?.code === 'ETIMEDOUT';
      const category = timeout ? 'timeout'
        : result.stderr?.includes('error:') && result.stderr.includes('secure-read.c') ? 'reader-build'
        : result.stdout?.includes('ERR_ASSERTION') ? 'assertion'
        : result.stdout?.includes('ERR_MODULE_NOT_FOUND') ? 'dependency'
        : result.error?.message === 'missing scenario IPC' ? 'missing-ipc'
        : result.error ? 'process' : 'scenario';
      console.error('SERVICE-0005 ' + name + ' failed: ' + category);
      return failure(artifactDir, name, timeout);
    }
    observations.push(result.observation);
  }
  try { validateComposerObservations(observations); }
  catch {
    console.error('SERVICE-0005 failed: observations');
    return failure(artifactDir, 'observations', false);
  }
  const proof = { version: 1, id: 'SERVICE-0005', nonce, identity, auth_mode: 'host_local',
    seed: DEFAULT_FIXTURE_SEED, observations };
  const bytes = Buffer.from(JSON.stringify(proof) + '\n');
  const filename = 'composer-service.json';
  const relative = path.posix.join(path.basename(artifactDir), filename);
  await writeFile(path.join(artifactDir, filename), bytes, { flag: 'wx', mode: 0o600 });
  return { ok: true, artifacts: [relative], evidence: { composer_nonce: nonce, composer_proof_path: relative,
    composer_proof_sha256: createHash('sha256').update(bytes).digest('hex') } };
}

async function failure(directory, scenario, timeout) {
  const name = 'composer-failure.json';
  await writeFile(path.join(directory, name), JSON.stringify({ scenario, reason: timeout ? 'timeout' : 'failed' }),
    { flag: 'wx', mode: 0o600 });
  return { ok: false, artifacts: [path.posix.join(path.basename(directory), name)] };
}
