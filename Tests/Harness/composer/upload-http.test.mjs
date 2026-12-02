import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ComposerService } from '../../../src/harness/composer/index.mjs';
import { ComposerGateway, ComposerPolicy } from '../../../src/harness/composer/gateway.mjs';
import { startComposerHTTP } from '../../../src/harness/composer/http.mjs';
import { LocalCredentialHost } from '../../../src/harness/local-host.mjs';

const principal = '11111111-1111-4111-8111-111111111111';
const environment = '33333333-3333-4333-8333-333333333333';
const thread = '44444444-4444-4444-8444-444444444444';

test('upload autenticado mostra os bytes persistidos e só entrega referência após confirmação', async (t) => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'composer-upload-http-'));
  const service = new ComposerService({ dataDir });
  let bearer;
  const credentialHost = new LocalCredentialHost({ principalId: principal, environmentId: environment,
    audience: 'pocketwiki.context.v1', grantedScopes: ['context.read'], deliverBearer: async (delivery) => { bearer = delivery.bearer; } });
  await credentialHost.bootstrap(['context.read'], { threadId: thread });
  const policy = new ComposerPolicy([{ principal_id: principal, environment_id: environment, thread_id: thread, roots: [] }]);
  const gateway = new ComposerGateway({ service, credentialHost, policy });
  const disabled = await startComposerHTTP({ gateway });
  t.after(() => new Promise((resolve) => disabled.close(resolve)));
  const disabledResponse = await fetch(`http://127.0.0.1:${disabled.address().port}/v1/composer/upload/preview`, {
    method: 'POST', headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
    body: JSON.stringify({ thread_id: thread, input: {} })
  });
  assert.equal(disabledResponse.status, 400);
  const server = await startComposerHTTP({ gateway, experimentalUploadForTests: true });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const post = (route, input, token = bearer) => fetch(`http://127.0.0.1:${server.address().port}/v1/composer/upload/${route}`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ thread_id: thread, input })
  });
  const bytes = Buffer.from('Conteúdo selecionado: café 🐈');
  const content_base64 = bytes.toString('base64');
  const expectedHash = createHash('sha256').update(bytes).digest('hex');
  const response = await post('preview', { filename: 'nota.txt', mime: 'text/plain', content_base64 });
  assert.equal(response.status, 200);
  const { preview_id, preview, reference } = await response.json();
  assert.equal(reference, undefined);
  assert.equal(new ComposerService({ dataDir }).state.staging.length, 0);
  assert.deepEqual(preview, { filename: 'nota.txt', mime: 'text/plain', content_base64, sha256: expectedHash, trust: 'untrusted_content' });
  assert.equal((await post('confirm', { preview_id, sha256: expectedHash }, 'invalid')).status, 403);
  assert.equal((await post('confirm', { preview_id, sha256: '0'.repeat(64) })).status, 409);
  const confirmed = await post('confirm', { preview_id, sha256: expectedHash });
  assert.equal(confirmed.status, 200);
  const result = await confirmed.json();
  assert.equal(result.reference.sha256, expectedHash);
  assert.equal(result.reference.trust, 'untrusted_content');
  assert.equal((await post('confirm', { preview_id, sha256: expectedHash })).status, 409);
  const restarted = new ComposerService({ dataDir });
  const saved = restarted.state.staging.find((item) => item.reference.reference_id === result.reference.reference_id);
  assert.equal(saved.content_base64, content_base64);
  const first = await (await post('preview', { filename: 'first.txt', mime: 'text/plain', content_base64 })).json();
  const second = await (await post('preview', { filename: 'second.txt', mime: 'text/plain', content_base64 })).json();
  assert.equal((await post('confirm', { preview_id: first.preview_id, sha256: expectedHash })).status, 409);
  assert.equal((await post('confirm', { preview_id: second.preview_id, sha256: expectedHash })).status, 200);
  assert.equal((await post('preview', { filename: '../invalid', mime: 'text/plain', content_base64 })).status, 400);
  assert.equal((await post('preview', { filename: 'x', mime: 'text/plain', content_base64, path: '/tmp/x' })).status, 400);
  const clock = Date.now;
  const expired = await (await post('preview', { filename: 'expired.txt', mime: 'text/plain', content_base64 })).json();
  try {
    Date.now = () => clock() + 600_001;
    assert.equal((await post('confirm', { preview_id: expired.preview_id, sha256: expectedHash })).status, 409);
  } finally { Date.now = clock; }
  const pending = await (await post('preview', { filename: 'revoked.txt', mime: 'text/plain', content_base64 })).json();
  const oldBearer = bearer;
  assert.equal(await credentialHost.revoke(oldBearer), true);
  assert.equal((await post('confirm', { preview_id: pending.preview_id, sha256: expectedHash }, oldBearer)).status, 403);
  await credentialHost.bootstrap(['context.read'], { threadId: thread });
  assert.equal((await post('confirm', { preview_id: pending.preview_id, sha256: expectedHash })).status, 409);

});
