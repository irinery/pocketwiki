import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readDependencyPins } from './dependency-pins.mjs';
import { assertPinnedDependencies } from './gate-aggregator.mjs';

test('E2 uses its own tracked pins while E0 and E1 retain the historical pins', async () => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), 'nh-dependency-pins-'));
  const root = path.join(fixture, 'wiki');
  const registry = path.join(root, 'docs/rfcs/new-harness');
  await mkdir(registry, { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { stdio: 'ignore' });
  git('init');

  const historical = { pocketkernel: 'a'.repeat(40), middlewareauth: 'b'.repeat(40) };
  await writeFile(path.join(registry, 'nhtest-base-shas.md'),
    ['PocketKernel: `' + historical.pocketkernel + '`', 'MiddlewareAuth: `' + historical.middlewareauth + '`'].join('\n'), { flag: 'wx' });
  assert.deepEqual(await readDependencyPins(root, 'E0'), historical);
  assert.deepEqual(await readDependencyPins(root, 'E1'), historical);
  await assert.rejects(readDependencyPins(root, 'E2'), /registro de pins E2 ausente/);

  const pins = { pocketkernel: 'c'.repeat(40), middlewareauth: 'd'.repeat(40) };
  const manifest = path.join(registry, 'e2-dependency-pins.json');
  await writeFile(manifest, JSON.stringify(pins), { flag: 'wx' });
  await assert.rejects(readDependencyPins(root, 'E2'), /precisa estar versionado/);
  git('add', '--', path.relative(root, manifest));
  const resolved = await readDependencyPins(root, 'E2');
  assert.deepEqual(resolved, pins);
  assert.deepEqual(await readDependencyPins(root, 'E1'), historical);
  assert.doesNotThrow(() => assertPinnedDependencies({ pocketkernel_sha: pins.pocketkernel, middlewareauth_sha: pins.middlewareauth }, resolved));
  assert.throws(() => assertPinnedDependencies({ pocketkernel_sha: pins.pocketkernel, middlewareauth_sha: historical.middlewareauth }, resolved), /pin mismatch: MiddlewareAuth/);
});
