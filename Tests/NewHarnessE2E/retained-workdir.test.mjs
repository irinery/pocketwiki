import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('local retention protects existing reports and reserves new output', async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'nh-retained-workspace-'));
  const previous = path.join(workspace, 'previous');
  const oldArtifactDir = path.join(previous, 'e2-all');
  await mkdir(oldArtifactDir, { recursive: true });
  const previousReport = path.join(previous, 'e2-all.json');
  const previousLog = path.join(oldArtifactDir, 'old.log');
  await writeFile(previousReport, 'previous report');
  await writeFile(previousLog, 'previous log');

  function run(reportDir) {
    return spawnSync('./script/test_new_harness_e2e.sh', [
      '--stage', 'E2', '--surface', 'all', '--report-dir', reportDir, '--retain-workdir'
    ], {
      env: { ...process.env, POCKETKERNEL_NH00_ROOT: path.join(workspace, 'missing-kernel') },
      encoding: 'utf8'
    });
  }

  const collision = run(previous);
  assert.ifError(collision.error);
  assert.equal(collision.status, 2);
  assert.match(collision.stderr, /exige um --report-dir novo/);
  assert.equal(await readFile(previousReport, 'utf8'), 'previous report');
  assert.equal(await readFile(previousLog, 'utf8'), 'previous log');

  const fresh = path.join(workspace, 'fresh');
  const failedPreflight = run(fresh);
  assert.ifError(failedPreflight.error);
  assert.equal(failedPreflight.status, 2);
  assert.doesNotMatch(failedPreflight.stderr, /exige um --report-dir novo/);
  assert.deepEqual(await readdir(fresh), []);
});
