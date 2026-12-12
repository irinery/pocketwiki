import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, link, mkdir, mkdtemp, open, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PocketMemoryStore } from '../../../src/memory/store.mjs';

async function fixture() {
  // Keep the isolated files, links and FIFO after each test.
  const memory = new PocketMemoryStore(await mkdtemp(path.join(tmpdir(), 'pocketwiki-session-read-')));
  await mkdir(memory.captureRoot, { mode:0o700 });
  const location = (n) => {
    const id = `40000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    return { id, file:path.join(memory.captureRoot, `session-${id}.json`) };
  };
  return { memory, location };
}

function session(id) {
  return JSON.stringify({ id, messages:[{ role:'user', content:'session fixture' }] });
}

test('scoped sessions accept owned read-only-to-others legacy files and skip unsafe objects', async () => {
  const { memory, location } = await fixture();
  const valid = location(1);
  await writeFile(valid.file, session(valid.id), { flag:'wx', mode:0o644 });

  const linked = location(2);
  await writeFile(linked.file, session(linked.id), { flag:'wx', mode:0o600 });
  await link(linked.file, path.join(memory.root, 'hardlink'));

  const unsafeMode = location(3);
  await writeFile(unsafeMode.file, session(unsafeMode.id), { flag:'wx', mode:0o600 });
  await chmod(unsafeMode.file, 0o622);

  const symlinked = location(4);
  const target = path.join(memory.root, 'symlink-target.json');
  await writeFile(target, session(symlinked.id), { flag:'wx', mode:0o600 });
  await symlink(target, symlinked.file);

  execFileSync('mkfifo', [location(5).file]);
  await mkdir(location(6).file, { mode:0o700 });
  assert.deepEqual(await memory.scopedSessions(), [JSON.parse(session(valid.id))]);
});

test('scoped sessions reject a sparse file over 16 MiB before reading bytes', async (t) => {
  const { memory, location } = await fixture();
  const handle = await open(location(1).file, 'wx', 0o600);
  const prototype = Object.getPrototypeOf(handle);
  try { await handle.write(Buffer.from(' '), 0, 1, 16 * 1024 * 1024); }
  finally { await handle.close(); }

  const read = t.mock.method(prototype, 'read');
  assert.deepEqual(await memory.scopedSessions(), []);
  assert.equal(read.mock.callCount(), 0);
});

test('scoped sessions reject a metadata change after reading the opened file', async (t) => {
  const { memory, location } = await fixture();
  const { id, file } = location(1);
  const content = session(id);
  await writeFile(file, content, { flag:'wx', mode:0o600 });
  const handle = await open(file);
  const prototype = Object.getPrototypeOf(handle);
  await handle.close();

  const original = prototype.read;
  let changed = false;
  t.mock.method(prototype, 'read', async function (...args) {
    const result = await original.apply(this, args);
    if (result.bytesRead === 0) {
      await chmod(file, 0o644);
      changed = true;
    }
    return result;
  });

  assert.deepEqual(await memory.scopedSessions(), []);
  assert.equal(changed, true);
});

test('v1 recall requires the file identity and valid UTF-8, and accepts uppercase legacy IDs', async () => {
  const { memory, location } = await fixture();
  const valid = 'abcdef01-0000-4000-8000-000000000001';
  await writeFile(path.join(memory.root, `session-${valid}.json`), session(valid.toUpperCase()), { flag:'wx', mode:0o600 });
  await writeFile(location(2).file, session(location(3).id), { flag:'wx', mode:0o600 });
  const malformed = Buffer.from(session(location(4).id));
  malformed[malformed.indexOf('fixture')] = 0xff;
  await writeFile(location(4).file, malformed, { flag:'wx', mode:0o600 });
  const result = await memory.recall('session', { includeNote:false });
  assert.deepEqual(result.hits.map(hit => hit.id), [valid]);
});

test('an unsafe session blocks the entire capture before intent, receipt or sibling writes', async () => {
  const { memory, location } = await fixture();
  const linked = location(2);
  const original = JSON.stringify({ id:linked.id, messages:[], events:[] });
  await writeFile(linked.file, original, { flag:'wx', mode:0o600 });
  await link(linked.file, path.join(memory.root, 'alias'));
  const events = [1, 2].map(n => ({ event:'session-start', session_id:location(n).id, ingest_key:'start' }));
  await assert.rejects(memory.captureScoped(events), { code:'ERR_SCOPE' });
  assert.equal(await readFile(linked.file, 'utf8'), original);
  assert.deepEqual(await readdir(memory.captureRoot), [path.basename(linked.file)]);
  assert.deepEqual((await readdir(memory.root)).sort(), ['.harness-writer.sqlite3', 'alias', 'captures']);
});

test('import checks final UTF-8 bytes before journaling', async () => {
  const { memory, location } = await fixture();
  const message = { role:'user', content:'📚'.repeat(2_000) };
  const messages = Array(2_100).fill(message);
  await assert.rejects(memory.importRecords([{ id:location(1).id, messages }]), { code:'ERR_IMPORT' });
  assert.deepEqual(await readdir(memory.captureRoot), []);
  assert.deepEqual((await readdir(memory.root)).sort(), ['.harness-writer.sqlite3', 'captures']);
});

test('a new v1 capture can be recalled by a second store instance', async () => {
  const { memory, location } = await fixture();
  const { id } = location(1);
  const event = { event:'user-prompt-submit', session_id:id, ingest_key:'start', prompt:'postgres' };
  assert.deepEqual(await memory.capture([event]), ['start']);
  const reopened = new PocketMemoryStore(memory.root);
  const recall = await reopened.recall('postgres', { includeNote:false });
  assert.deepEqual(recall.hits.map(hit => hit.id), [id]);
});
