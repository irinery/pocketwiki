import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareRecallSources, requiredRecallTests } from './kernel-recall-proof.mjs';
import { verifyGoTests } from './probe-go.mjs';

test('exports only pinned recall inputs into a fresh directory', async () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const dest = path.join(await mkdtemp(path.join(tmpdir(), 'recall-')), 'wiki');
  const deadline = Date.now() + 10_000;
  await assert.rejects(prepareRecallSources(root, 'HEAD', dest, deadline));
  await prepareRecallSources(root, sha, dest, deadline);
  assert.deepEqual((await readdir(dest)).sort(), ['Sources', 'Tests', 'src']);
  assert.deepEqual((await readdir(path.join(dest, 'Tests/Harness/memory'))).sort(), [
    'CaptureJournalWorker.swift', 'CaptureJournalWorkerTests.swift', 'PrivateMemoryProjectionTests.swift', 'ProjectionUniqueJSON.swift',
    'ProjectionWorker.swift', 'capture-materializer.mjs', 'kernel-notes-worker.mjs',
    'kernel-recall-worker.mjs', 'kernel-write-worker.mjs', 'private-json.mjs', 'projection-worker.mjs'
  ]);
  const swift = 'Sources/PocketWikiMac/Services/Harness/Memory/PrivateMemoryProjection.swift';
  assert.deepEqual(await readFile(path.join(dest, swift)), execFileSync('git', ['show', sha + ':' + swift], { cwd: root }));
  const source = 'src/harness/memory/trusted-session-reader.c';
  assert.deepEqual(await readFile(path.join(dest, source)), execFileSync('git', ['show', sha + ':' + source], { cwd: root }));
  await assert.rejects(prepareRecallSources(root, sha, dest, deadline), { code: 'EEXIST' });
});

test('a successful parent without any one of the required guard cases is insufficient', () => {
  const pkg = 'internal/harnessmemory';
  const tests = requiredRecallTests;
  const results = list => ({ status: 0, stdout: [...list, undefined].map(Test =>
    JSON.stringify({ Action: 'pass', Package: 'github.com/irinery/pocketkernel/' + pkg, Test })).join('\n') });
  verifyGoTests(results(tests), { [pkg]: tests });
  for (const omitted of tests) {
    assert.throws(() => verifyGoTests(results(tests.filter(item => item !== omitted)), { [pkg]: tests }));
  }
});
