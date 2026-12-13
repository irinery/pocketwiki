import { createHash, randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runWithinDeadline } from './deadline-sync.mjs';
import { isolatedEnvironment } from './isolated-environment.mjs';
import { execFileSync } from 'node:child_process';
import { assertTrackedFlags, exportGitSnapshot } from './git-snapshot.mjs';
import { DEFAULT_FIXTURE_SEED } from '../Harness/runtime/fixture-identities.mjs';
import { verifyGoTests } from './probe-go.mjs';

// Read only pinned trees and keep the process credentials and raw stream private.
export async function runGoService({ root, kernelRoot, artifactDir, tempHome, identity, deadline },
    { id, name, expected, tag, nonceKey, proofKey, parse }) {
  const home = path.join(tempHome, name);
  await mkdir(home, { mode: 0o700 });
  const env = { ...isolatedEnvironment(home), TMPDIR: home };
  // Use explicitly provisioned caches. No network fallback, user GOENV,
  // workspace override or ambient credentials in the build or test process.
  const { GOMODCACHE, GOCACHE } = process.env;
  if (![GOMODCACHE, GOCACHE].every(cache => cache && path.isAbsolute(cache))) {
    throw new Error(id + ': informe GOMODCACHE e GOCACHE locais por caminho absoluto');
  }
  const buildEnv = { ...env, GOMODCACHE, GOCACHE, GOWORK: 'off', GOENV: 'off',
    GOTOOLCHAIN: 'go1.26.0', GOPROXY: 'off', GOVCS: '*:off', GOTELEMETRY: 'off' };
  const nonce = randomBytes(16).toString('hex');
  const kernel = await exportGitSnapshot(kernelRoot, identity.pocketkernel_sha, path.join(home, 'kernel'), deadline);
  const wiki = await exportR1Client(root, identity.pocketwiki_sha, path.join(home, 'wiki'), name, deadline);

  const names = [...new Set(Object.values(expected).flat().map(name => name.split('/')[0]))];
  const args = ['test', '-mod=readonly', '-race', '-count=1', '-json', '-timeout=175s', '-tags', tag,
    '-run', '^(' + names.join('|') + ')$', ...Object.keys(expected).map(pkg => './' + pkg)];
  const result = await runWithinDeadline('go', args, { cwd: kernel, maxBuffer: 1024 * 1024,
    env: { ...buildEnv, [proofKey]: '1', PK_WIKI_DIR: wiki, PK_NODE_BINARY: process.execPath,
      [nonceKey]: nonce } }, deadline);
  let observations;
  try {
    observations = parse(verifyGoTests(result, expected), nonce);
  } catch {
    return failure(artifactDir, name, summarizeFailure(result, expected));
  }
  const proof = { version: 1, id, nonce, identity, auth_mode: 'host_local',
    seed: DEFAULT_FIXTURE_SEED, observations };
  const bytes = Buffer.from(JSON.stringify(proof) + '\n');
  const filename = name + '-service.json';
  const relative = path.posix.join(path.basename(artifactDir), filename);
  await writeFile(path.join(artifactDir, filename), bytes, { flag: 'wx', mode: 0o600 });
  return { ok: true, artifacts: [relative], evidence: { [name + '_nonce']: nonce, [name + '_proof_path']: relative,
    [name + '_proof_sha256']: createHash('sha256').update(bytes).digest('hex') } };
}

// Only emit fixed categories and names already in this runner's test list.
// Test output, paths, credentials and unknown test names stay in memory.
export function summarizeFailure(result, expected) {
  const failed = new Set();
  const stdout = typeof result.stdout === 'string' ? result.stdout : '';
  for (const line of stdout.split('\n')) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event?.Action !== 'fail' && event?.Action !== 'skip') continue;
    for (const [pkg, tests] of Object.entries(expected)) {
      if (event.Package === 'github.com/irinery/pocketkernel/' + pkg && tests.includes(event.Test)) failed.add(event.Test);
    }
  }
  const reason = result.error?.code === 'ETIMEDOUT' ? 'timeout'
    : /no space left on device/i.test(stdout + '\n' + result.stderr) ? 'storage'
    : result.status !== 0 || result.error ? 'process' : 'observations';
  return { reason, tests: [...failed].sort() };
}

async function failure(directory, service, diagnostic) {
  const name = service + '-failure.json';
  await writeFile(path.join(directory, name), JSON.stringify(diagnostic),
    { flag: 'wx', mode: 0o600 });
  return { ok: false, artifacts: [path.posix.join(path.basename(directory), name)] };
}

// Neither client needs a checkout of the UI, local caches or other services.
// Extract only its closed import graph, directly from the pinned commit.
export async function exportR1Client(root, sha, destination, name, deadline) {
  if (!['workspaces', 'permissions'].includes(name) || !/^[0-9a-f]{40}$/.test(sha)) throw new Error('invalid R1 target');
  assertTrackedFlags(root, deadline);
  function git(...args) {
    const timeout = Math.min(5000, deadline - Date.now());
    if (!(timeout > 0)) throw new Error('R1 snapshot deadline exceeded');
    return execFileSync('git', ['--no-replace-objects', ...args], { cwd: root, timeout,
      maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  }
  if (git('rev-parse', 'HEAD').toString().trim() !== sha ||
      git('status', '--porcelain=v1', '--untracked-files=no').length) throw new Error('pinned R1 checkout differs');
  await mkdir(destination, { mode: 0o700 });
  for (const file of ['Tests/Harness/' + name + '/owner-flow.mjs', 'src/harness/' + name + '/projection.mjs',
    'src/harness/contracts/validate.mjs', 'src/harness/contracts/harness-v1.schema.json']) {
    const entry = git('ls-tree', sha, '--', file).toString();
    const blob = /^100(?:644|755) blob ([0-9a-f]{40})\t/.exec(entry)?.[1];
    if (!blob) throw new Error('invalid R1 source');
    const target = path.join(destination, file);
    await mkdir(path.dirname(target), { mode: 0o700, recursive: true });
    await writeFile(target, git('cat-file', 'blob', blob), { flag: 'wx', mode: 0o400 });
  }
  return destination;
}
