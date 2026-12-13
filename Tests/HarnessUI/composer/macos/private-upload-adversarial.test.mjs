import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

test('porta Swift recusa redirect e prévia divergente', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'composer-swift-adversarial-'));
  const bin = path.join(dir, 'test');
  const source = 'Sources/PocketWikiMac/Services/Harness/Composer';
  const build = spawnSync('swiftc', ['-swift-version', '6', `${source}/ComposerObjectCapture.swift`, `${source}/ComposerSelectionFlow.swift`, `${source}/ComposerPrivateUploadPort.swift`, 'Tests/HarnessUI/composer/macos/PrivateUploadAdversarial.swift', '-o', bin], { encoding: 'utf8' });
  assert.equal(build.status, 0, build.stderr);
  let mode = 'redirect';
  let escaped = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/escape') { escaped++; res.writeHead(200).end(); return; }
    if (mode === 'redirect') { res.writeHead(302, { location: '/escape' }).end(); return; }
    const preview = { preview_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', preview: { filename: 'input.txt', mime: 'text/plain', content_base64: Buffer.from('other').toString('base64'), sha256: '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824', trust: 'untrusted_content' } };
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(preview));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    for (mode of ['redirect', 'divergent']) {
      const child = spawn(bin, [String(server.address().port), mode], { stdio: ['pipe', 'ignore', 'ignore'] });
      child.stdin.end('fixture_private_bearer\n');
      const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
      assert.equal(code, 0, `Swift rejected ${mode} incorrectly`);
    }
    assert.equal(escaped, 0);
  } finally { await new Promise(resolve => server.close(resolve)); }
});
