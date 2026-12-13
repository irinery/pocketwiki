import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { link, mkdir, mkdtemp, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ComposerCommandService } from '../../../src/harness/composer/command.mjs';

test('diretório e estado do Composer recusam links sem alterar a origem', async () => {
  const base = await mkdtemp(path.join(tmpdir(), 'composer-private-'));
  const target = path.join(base, 'other');
  await mkdir(target, { mode: 0o755 });
  const mode = (await stat(target)).mode;
  const dataDir = path.join(base, 'link');
  await symlink(target, dataDir);
  assert.throws(() => new ComposerCommandService({ dataDir }), { code: 'ERR_UNAVAILABLE' });
  assert.equal((await stat(target)).mode, mode);
  const content = JSON.stringify({ version: 1, drafts: [], staging: [], prepared: [], snapshots: [], events: [], counters: [] });
  const external = path.join(target, 'external.json');
  await writeFile(external, content, { flag: 'wx', mode: 0o600 });
  for (const [name, create] of [['symlink', symlink], ['hardlink', link]]) {
    const dir = path.join(base, name);
    await mkdir(dir, { mode: 0o700 });
    await create(external, path.join(dir, 'composer-state-v1.json'));
    assert.throws(() => new ComposerCommandService({ dataDir: dir }), { code: 'ERR_UNAVAILABLE' });
  }
  assert.equal(await readFile(external, 'utf8'), content);
});

test('colisão no arquivo temporário preserva o arquivo e reverte o estado em memória', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'composer-collision-'));
  const fixed = randomUUID();
  const service = new ComposerCommandService({ dataDir, id: () => fixed });
  const candidate = service.statePath + '.' + fixed + '.tmp';
  await writeFile(candidate, 'preexistente', { flag: 'wx', mode: 0o600 });
  const auth = { principal_id: randomUUID(), environment_id: randomUUID(), thread_id: randomUUID(), scopes: ['context.read'] };
  assert.throws(() => service.saveDraft(auth, { draft_id: randomUUID(), thread_id: auth.thread_id,
    text: 'pendente', revision: 0, references: [] }), { code: 'ERR_UNAVAILABLE' });
  assert.equal(await readFile(candidate, 'utf8'), 'preexistente');
  assert.deepEqual(service.state.drafts, []);
});
