import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

test('host Node subprocess prepara snapshot pré-carregado sem expor bearer nem abrir paths', { timeout: 90_000 }, async (t) => {
  const swiftOutputDir = mkdtempSync(path.join(os.tmpdir(), 'pocketwiki-composer-swift-snapshot-'));
  const swiftBinary = path.join(swiftOutputDir, 'composer-wiki-source-test');
  execFileSync('swiftc', [
    'Sources/PocketWikiMac/Services/Harness/Composer/ComposerDraftStore.swift',
    'Sources/PocketWikiMac/Services/Harness/Composer/ComposerWikiSourceSnapshot.swift',
    'Tests/Harness/composer/swift-wiki-source-test.swift',
    '-o', swiftBinary
  ], { timeout: 60_000, stdio: 'pipe' });
  const snapshot = JSON.parse(execFileSync(swiftBinary, [], { encoding: 'utf8', timeout: 15_000 }));
  const relativePath = snapshot.files[0].path;
  const page = Buffer.from(snapshot.files[0].content, 'utf8');
  const marker = Buffer.from('citação exata', 'utf8');
  const startByte = page.indexOf(marker);
  assert.notEqual(startByte, -1);
  const quote = page.subarray(startByte, startByte + marker.byteLength);
  const child = spawn(process.execPath, ['Tests/Harness/composer/wiki-host-worker.mjs'], { stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => { if (child.exitCode === null) child.kill('SIGTERM'); });
  let output = '';
  let errors = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { errors += chunk; });
  const exited = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.stdin.once('error', reject);
    child.once('close', (code) => code === 0 ? resolve() : reject(new Error(errors || `host worker exit ${code}`)));
  });
  child.stdin.end(JSON.stringify({ snapshot, relativePath, startByte, endByte: startByte + marker.byteLength }));
  const timeout = setTimeout(() => child.kill('SIGTERM'), 30_000);
  try { await exited; } finally { clearTimeout(timeout); }
  const result = JSON.parse(output);
  assert.equal(result.execute_status, 200);
  assert.equal(result.resolve_status, 200);
  assert.equal(result.included_bytes, Buffer.byteLength('Conferir fonte e citação.') + page.byteLength + quote.byteLength);
  assert.deepEqual(result.source_paths, [relativePath, relativePath]);
  assert.deepEqual(result.source_hashes, [hash(page), hash(quote)]);
  assert.deepEqual(result.segment_hashes, [hash(page), hash(quote)]);
  assert.deepEqual(result.segment_sizes, [page.byteLength, quote.byteLength]);
  assert.equal(Object.hasOwn(result, 'bearer'), false);
});
