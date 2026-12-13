import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exportR1Client } from './go-service.mjs';

test('R1 extracts only the four pinned source blobs and refuses reuse, stale or unsafe targets', async t => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const dir = await mkdtemp(path.join(os.tmpdir(), 'r1-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const deadline = Date.now() + 30_000;
  for (const name of ['permissions', 'workspaces']) {
    const dest = path.join(dir, name);
    await exportR1Client(root, sha, dest, name, deadline);
    const entries = await readdir(dest, { recursive: true, withFileTypes: true });
    const files = entries.filter(e => e.isFile()).map(e => path.relative(dest, path.join(e.parentPath, e.name)));
    assert.deepEqual(files.sort(), ['Tests/Harness/' + name + '/owner-flow.mjs', 'src/harness/' + name + '/projection.mjs',
      'src/harness/contracts/validate.mjs', 'src/harness/contracts/harness-v1.schema.json'].sort());
    for (const file of files) assert.deepEqual(await readFile(path.join(dest, file)),
      execFileSync('git', ['cat-file', 'blob', sha + ':' + file], { cwd: root }));
    await assert.rejects(exportR1Client(root, sha, dest, name, deadline), { code: 'EEXIST' });
  }
  await assert.rejects(exportR1Client(root, sha, dir, '../outside', deadline), /invalid R1/);
  await assert.rejects(exportR1Client(root, '0'.repeat(40), dir, 'permissions', deadline), /differs/);
  await assert.rejects(exportR1Client(root, sha, dir, 'permissions', 0), /deadline/);
});
