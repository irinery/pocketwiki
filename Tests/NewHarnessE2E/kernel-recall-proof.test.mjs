import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareRecallSources, hostedCaptureTests, requiredRecallTests } from './kernel-recall-proof.mjs';
import { verifyGoTests } from './probe-go.mjs';

test('exports only pinned recall inputs into a fresh directory', async () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const dest = path.join(await mkdtemp(path.join(tmpdir(), 'recall-')), 'wiki');
  const deadline = Date.now() + 10_000;
  await assert.rejects(prepareRecallSources(root, 'HEAD', dest, deadline));
  await prepareRecallSources(root, sha, dest, deadline);
  assert.deepEqual((await readdir(dest)).sort(), ['Sources', 'Tests', 'script', 'src']);
  assert.deepEqual((await readdir(path.join(dest, 'Tests/Harness/memory'))).sort(), [
    'CaptureJournalWorker.swift', 'CaptureJournalWorkerTests.swift', 'OwnerCaptureWorker.swift',
    'PrivateMemoryProjectionTests.swift', 'ProjectionUniqueJSON.swift',
    'ProjectionWorker.swift', 'capture-materializer.mjs', 'kernel-notes-worker.mjs',
    'kernel-recall-worker.mjs', 'kernel-write-worker.mjs', 'owner-capture.mjs', 'owner-export.mjs', 'private-json.mjs', 'projection-worker.mjs'
  ]);
  const { stages } = JSON.parse(await readFile(path.join(root, 'docs/rfcs/new-harness/fixture-hashes-v1.json')));
  // The contract has a separate digest in the gate identity.
  const pinned = new Set([...stages.E0, ...stages.E1, ...stages.E2, 'src/harness/contracts/harness-v1.schema.json']);
  for (const file of await readdir(dest, { recursive:true, withFileTypes:true })) {
    if (file.isFile()) {
      const name = path.relative(dest, path.join(file.parentPath, file.name));
      assert.ok(pinned.has(name), name);
    }
  }
  const publisher = 'script/provision_immutable_recall_ci.sh';
  assert.deepEqual(await readFile(path.join(dest, publisher)), execFileSync('git', ['show', sha + ':' + publisher], { cwd: root }));
  const swiftDir = 'Sources/PocketWikiMac/Services/Harness/Memory';
  assert.deepEqual((await readdir(path.join(dest, swiftDir))).sort(),
    ['PocketMemoryHarnessService.swift', 'PrivateMemoryProjection.swift']);
  for (const swift of ['Tests/Harness/memory/OwnerCaptureWorker.swift',
    swiftDir + '/PocketMemoryHarnessService.swift', swiftDir + '/PrivateMemoryProjection.swift']) {
    assert.deepEqual(await readFile(path.join(dest, swift)), execFileSync('git', ['show', sha + ':' + swift], { cwd: root }));
  }
  const source = 'src/harness/memory/trusted-session-reader.c';
  assert.deepEqual(await readFile(path.join(dest, source)), execFileSync('git', ['show', sha + ':' + source], { cwd: root }));
  await assert.rejects(prepareRecallSources(root, sha, dest, deadline), { code: 'EEXIST' });
});

test('a successful parent without any one of the required guard cases is insufficient', () => {
  const pkg = 'internal/harnessmemory';
  const tests = [...requiredRecallTests, ...hostedCaptureTests];
  const results = list => ({ status: 0, stdout: [...list, undefined].map(Test =>
    JSON.stringify({ Action: 'pass', Package: 'github.com/irinery/pocketkernel/' + pkg, Test })).join('\n') });
  verifyGoTests(results(tests), { [pkg]: tests });
  for (const omitted of tests) {
    assert.throws(() => verifyGoTests(results(tests.filter(item => item !== omitted)), { [pkg]: tests }));
  }
});

test('the publisher refuses local use and invalid selectors before any privileged utility', () => {
  const script = 'script/provision_immutable_recall_ci.sh';
  const id = '40000000-0000-4000-8000-000000000001';
  const invoke = args => {
    try {
      execFileSync('/bin/sh', [script, ...args], { env: {}, stdio: 'pipe', timeout: 3000 });
    } catch (err) {
      assert.equal(err.status, 2);
      assert.equal(err.stdout.length, 0);
      return err.stderr.toString();
    }
    assert.fail('unexpected local publication');
  };
  for (const args of [[], ['--captured-session', id, id, id]]) {
    assert.match(invoke(args), /Isolated GitHub-hosted macOS fixture required/);
  }
  for (const invalid of ['../root', id + '\n', id + '/path', '-n', id.slice(0, -1) + 'A', '']) {
    assert.equal(invoke(['--captured-session', id, invalid, id]), '');
  }
  assert.equal(invoke(['--captured-session', id]), '');
});

test('provisionamento do bridge recusa ambiente local e destino externo sem privilégio', () => {
  for (const args of [[], ['/private/var/nh-bridge.abcdefgh']]) {
    assert.throws(() => execFileSync('/bin/sh', ['script/provision_immutable_bridge_ci.sh', ...args],
      { env:{}, input:'synthetic', stdio:'pipe', timeout:3000 }), err =>
      err.status === 2 && err.stdout.length === 0 && err.stderr.length === 0);
  }
});
