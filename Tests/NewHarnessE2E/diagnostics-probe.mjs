// Partial local probe only. This cannot generate a gate report.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, open, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_FIXTURE_SEED as seed, fixtureUUID } from '../Harness/runtime/fixture-identities.mjs';
import { runWithinDeadline } from './deadline-sync.mjs';
import { readDependencyPins } from './dependency-pins.mjs';
import { decodeDiagnosticsProof, validateDiagnosticsObservations } from './diagnostics-proof.mjs';
import { assertPinnedDependencies, assertSameIdentity, targetIdentity } from './gate-aggregator.mjs';
import { exportGitSnapshot } from './git-snapshot.mjs';
import { isolatedEnvironment } from './isolated-environment.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const deadline = Date.now() + 180_000;
let step = 'configuração';
const digest = data => createHash('sha256').update(data).digest('hex');
const fixture = name => fixtureUUID(seed, 'diagnostics-proof-' + name);

async function readProof(file) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.uid !== process.getuid() || info.nlink !== 1 ||
        (info.mode & 0o777) !== 0o600 || info.size < 1 || info.size > 16_384) throw new Error();
    const buffer = Buffer.alloc(info.size + 1);
    if ((await handle.read(buffer)).bytesRead !== info.size) throw new Error();
    return decodeDiagnosticsProof(buffer.subarray(0, info.size));
  } finally { await handle.close(); }
}

async function probe() {
  const [flag, reportDir, ...extra] = process.argv.slice(2);
  const { POCKETKERNEL_NH00_ROOT: kernelRoot, MIDDLEWAREAUTH_NHTEST_ROOT: authRoot, GOMODCACHE, GOCACHE } = process.env;
  if (flag !== '--report-dir' || extra.length ||
      ![reportDir, kernelRoot, authRoot, GOMODCACHE, GOCACHE].every(dir => dir && path.isAbsolute(dir))) throw new Error();
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', timeout: 5000 }).trim();
  const identify = () => targetIdentity(root, kernelRoot, authRoot, sha, 'E2');
  step = 'identidade dos checkouts e pins E2';
  const identity = await identify();
  assertPinnedDependencies(identity, await readDependencyPins(root, 'E2'));
  step = 'diretório privado novo';
  await mkdir(reportDir, { mode: 0o700 });
  const home = await mkdtemp(path.join(reportDir, 'private-'));
  step = 'snapshots Git';
  const kernel = await exportGitSnapshot(kernelRoot, identity.pocketkernel_sha, path.join(home, 'kernel'), deadline);
  const auth = await exportGitSnapshot(authRoot, identity.middlewareauth_sha, path.join(home, 'auth'), deadline);
  const buildEnv = { ...isolatedEnvironment(home), TMPDIR: home, GOMODCACHE, GOCACHE, GOWORK: 'off',
    GOENV: 'off', GOTOOLCHAIN: 'go1.26.0', GOPROXY: 'off', GOVCS: '*:off', GOTELEMETRY: 'off' };
  async function run(cwd, args, env = {}) {
    const result = await runWithinDeadline('go', args, { cwd, env: { ...buildEnv, ...env }, maxBuffer: 256 * 1024 }, deadline);
    if (result.status !== 0) throw new Error();
    return result.stdout;
  }
  step = 'build offline do MiddlewareAuth';
  const binary = path.join(home, 'middleware');
  await run(auth, ['build', '-work', '-trimpath', '-mod=readonly', '-buildvcs=true', '-o', binary, './cmd/middleware-codex-oauth']);
  const info = await lstat(binary);
  if (!info.isFile() || info.uid !== process.geteuid() || info.nlink !== 1 || info.size < 1 ||
      info.size > 32 * 1024 * 1024) throw new Error();
  await chmod(binary, 0o500);
  step = 'metadados do MiddlewareAuth';
  const fields = (await run(auth, ['version', '-m', binary])).split('\n').map(line => line.trim());
  if (!fields.includes('build\tvcs.revision=' + identity.middlewareauth_sha) || !fields.includes('build\tvcs.modified=false')) throw new Error();
  const observations = await observeDiagnostics({ home, binary, binarySHA256: digest(await readFile(binary)), identity, runHost: env =>
    run(kernel, ['test', '-work', '-race', '-mod=readonly', '-tags', 'nhmiddlewareproduction',
      './internal/harnessauth', '-run', '^TestHealthHostWithPrivateMiddleware$', '-count=1'], env) });
  assertSameIdentity(identity, await identify());
  if (Date.now() > deadline) throw new Error();
  step = 'publicação do resumo local';
  const bytes = Buffer.from(JSON.stringify({ version: 1, partial: true, auth_mode: 'host_local', seed, identity, observations }) + '\n');
  await writeFile(path.join(reportDir, 'diagnostics-probe.json'), bytes, { flag: 'wx', mode: 0o600 });
  console.log('Diagnóstico privado parcial, SHA-256 ' + digest(bytes));
}

export async function observeDiagnostics({ home, binary, binarySHA256, identity, runHost }) {
  if (typeof binarySHA256 !== 'string' || !/^[a-f0-9]{64}$/.test(binarySHA256)) throw new Error();
  const file = path.join(home, 'observation.json');
  step = 'host privado com detector de corridas';
  await runHost({
    MIDDLEWARE_PRIVATE_BINARY: binary, MIDDLEWARE_PRIVATE_BINARY_SHA256: binarySHA256,
    MIDDLEWARE_PRIVATE_SOURCE_SHA: identity.middlewareauth_sha,
    POCKETKERNEL_HEALTH_REF: identity.pocketkernel_sha, POCKETKERNEL_HEALTH_PROOF: file,
    POCKETKERNEL_HEALTH_SEEDED: '1', POCKETKERNEL_HEALTH_PRINCIPAL: fixture('principal'),
    POCKETKERNEL_HEALTH_ENVIRONMENT: fixture('environment'), POCKETKERNEL_HEALTH_THREAD: fixture('thread')
  });
  step = 'verificação independente de identidade, bytes e replay';
  const raw = await readProof(file);
  if (raw.principal_id !== fixture('principal') || raw.environment_id !== fixture('environment')) throw new Error();
  return validateDiagnosticsObservations(raw, identity.pocketkernel_sha);
}

if (path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) probe().catch(() => {
  console.error('Falha na etapa de ' + step);
  process.exitCode = 1;
});
