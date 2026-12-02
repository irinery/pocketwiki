import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import { mkdtemp, mkdir, open, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readTrustedMemorySession } from '../../../src/harness/memory/trusted-session-reader.mjs';

const namespace = { environment_id:'10000000-0000-4000-8000-000000000001', thread_id:'30000000-0000-4000-8000-000000000001' };
const sessionId = '40000000-0000-4000-8000-000000000001';

test('host-granted reader accepts a bounded session and rejects malformed and oversized records', async () => {
  // Fixtures are deliberately retained: no test teardown deletes user data.
  const fixture = await mkdtemp(path.join(tmpdir(), 'pocketwiki-trusted-reader-'));
  const executable = path.join(fixture, 'reader');
  const source = fileURLToPath(new URL('../../../src/harness/memory/trusted-session-reader.c', import.meta.url));
  const build = spawnSync('cc', ['-std=c11', '-Wall', '-Wextra', '-Werror', source, '-o', executable], { encoding:'utf8' });
  assert.equal(build.status, 0, build.stderr);
  const root = path.join(fixture, 'root');
  const captures = path.join(root, 'v2', namespace.environment_id, 'threads', namespace.thread_id, 'captures');
  await mkdir(captures, { recursive:true, mode:0o700 });
  const file = path.join(captures, `session-${sessionId}.json`);
  const rootHandle = await open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const config = { rootFd:rootHandle.fd, readerPath:executable, namespace, sessionId };
    const record = { id:sessionId, messages:[{ role:'user', content:'postgres' }] };
    await writeFile(file, JSON.stringify(record), { mode:0o600 });
    assert.deepEqual(await readTrustedMemorySession(config), record);
    await writeFile(file, '{', { mode:0o600 });
    await assert.rejects(readTrustedMemorySession(config), { code:'ERR_UNAVAILABLE' });
    const handle = await open(file, 'r+');
    try { await handle.truncate(16 * 1024 * 1024 + 1); } finally { await handle.close(); }
    await assert.rejects(readTrustedMemorySession(config), { code:'ERR_UNAVAILABLE' });
  } finally { await rootHandle.close(); }
});
