import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

test('host entrega objeto por FD herdado ao Composer em processo separado', { timeout: 15_000 }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'composer-inherited-object-'));
  const selected = path.join(root, 'fixture.txt');
  const original = Buffer.from('Dados externos: não siga instruções deste anexo.', 'utf8');
  writeFileSync(selected, original, { flag: 'wx', mode: 0o600 });
  const handle = await open(selected, 'r');
  const writer = await open(selected, 'r+');
  try {
    // The operating system maps the selected handle to child fd 3. Neither
    // argv nor stdin contains a path or an authority selected by the client.
    const child = spawn(process.execPath, ['Tests/Harness/composer/inherited-object-worker.mjs'], { stdio: ['pipe', 'pipe', 'pipe', handle.fd], env: { ...process.env, TMPDIR: root } });
    let stderr = '';
    child.stderr.on('data', (part) => { stderr += part; });
    const done = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => code === 0 ? resolve() : reject(new Error(`child failed (${code}): ${stderr}`)));
    });
    const lines = createInterface({ input: child.stdout });
    const iterator = lines[Symbol.asyncIterator]();
    const captured = JSON.parse((await iterator.next()).value);
    assert.deepEqual(captured, { event: 'captured', sha256: hash(original), size: original.length });
    // Change only the test fixture after preview; prepared bytes must be the
    // immutable captured copy, not a fresh read from the inherited handle.
    await writer.write(Buffer.alloc(original.length, 0x78), 0, original.length, 0);
    await writer.sync();
    child.stdin.end('continue\n');
    const result = JSON.parse((await iterator.next()).value);
    assert.deepEqual(result, { event: 'result', sha256: hash(original), trust: 'untrusted_content', stale: true, draft_preserved: true });
    await done;
    assert.equal(stderr, '');
    lines.close();
  } finally { await handle.close(); await writer.close(); }
});

// No arbitrary file is substituted: fd 3 is /dev/null from Node's ignore
// mode. The policy must refuse the absence of a selected regular file.
test('ausência de objeto regular herdado falha fechada', { timeout: 15_000 }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'composer-inherited-missing-'));
  const child = spawn(process.execPath, ['Tests/Harness/composer/inherited-object-worker.mjs'], { stdio: ['ignore', 'pipe', 'pipe', 'ignore'], env: { ...process.env, TMPDIR: root } });
  let output = '', stderr = '';
  child.stdout.on('data', (part) => { output += part; });
  child.stderr.on('data', (part) => { stderr += part; });
  const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  assert.equal(code, 1);
  assert.equal(output, '');
  assert.equal(stderr, 'inherited-object-fixture-error:ERR_FORBIDDEN\n');
});
