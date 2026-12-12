import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { ComposerService } from '../../../../src/harness/composer/index.mjs';
import { ComposerGateway, ComposerPolicy } from '../../../../src/harness/composer/gateway.mjs';
import { startComposerHTTP } from '../../../../src/harness/composer/http.mjs';
import { LocalCredentialHost } from '../../../../src/harness/local-host.mjs';
import { spawn } from 'node:child_process';

const principal = '11111111-1111-4111-8111-111111111111';
const environment = '33333333-3333-4333-8333-333333333333';
const thread = '44444444-4444-4444-8444-444444444444';

test('Swift porta privada usa gateway autenticado real', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'composer-swift-http-'));
  const bin = path.join(dir, 'integration');
  const source = 'Sources/PocketWikiMac/Services/Harness/Composer';
  const build = spawnSync('swiftc', ['-swift-version', '6', `${source}/ComposerObjectCapture.swift`, `${source}/ComposerSelectionFlow.swift`, `${source}/ComposerPrivateUploadPort.swift`, 'Tests/HarnessUI/composer/macos/PrivateUploadIntegration.swift', '-o', bin], { encoding: 'utf8' });
  assert.equal(build.status, 0, build.stderr);
  const file = path.join(dir, 'input.txt');
  await writeFile(file, 'conteúdo selecionado');
  let bearer;
  const credentialHost = new LocalCredentialHost({ principalId: principal, environmentId: environment, audience: 'pocketwiki.context.v1', grantedScopes: ['context.read'], deliverBearer: async d => { bearer = d.bearer; } });
  await credentialHost.bootstrap(['context.read'], { threadId: thread });
  const service = new ComposerService({ dataDir: path.join(dir, 'store') });
  const gateway = new ComposerGateway({ service, credentialHost, policy: new ComposerPolicy([{ principal_id: principal, environment_id: environment, thread_id: thread, roots: [] }]) });
  const server = await startComposerHTTP({ gateway, experimentalUploadForTests: true });
  try {
    const child = spawn(bin, [String(server.address().port), thread, file], { stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.end(`${bearer}\n`);
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
    assert.equal(code, 0, "Swift integration failed");
    assert.ok(output.includes("private upload integration passed"), "Swift integration did not report success");
    assert.equal(service.state.staging.length, 1);
    assert.equal(Buffer.from(service.state.staging[0].content_base64, 'base64').toString(), 'conteúdo selecionado');
  } finally { await new Promise(resolve => server.close(resolve)); }
});
