import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ComposerService } from '../../../src/harness/composer/index.mjs';
import { ComposerGateway, ComposerPolicy } from '../../../src/harness/composer/gateway.mjs';
import { ComposerObjectBroker } from '../../../src/harness/composer/object-broker.mjs';
import { LocalCredentialHost } from '../../../src/harness/local-host.mjs';

const identity = { principal_id: '11111111-1111-4111-8111-111111111111', environment_id: '33333333-3333-4333-8333-333333333333', thread_id: '44444444-4444-4444-8444-444444444444' };

test('seleção privada só persiste os bytes exibidos após confirmação', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'composer-native-preview-'));
  const file = path.join(root, 'selected.txt');
  const bytes = Buffer.from('Conteúdo escolhido: café');
  writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
  const handle = await open(file, 'r+');
  try {
    let bearer;
    const host = new LocalCredentialHost({ principalId: identity.principal_id, environmentId: identity.environment_id, audience: 'pocketwiki.context.v1', grantedScopes: ['context.read'], deliverBearer: async (delivery) => { bearer = delivery.bearer; } });
    await host.bootstrap(['context.read'], { threadId: identity.thread_id });
    const policy = new ComposerPolicy([{ ...identity, roots: [] }]);
    const dataDir = path.join(root, 'store');
    const service = new ComposerService({ dataDir });
    const gateway = new ComposerGateway({ service, credentialHost: host, policy });
    const broker = new ComposerObjectBroker({ credentialHost: host, gateway, policy, selectObject: async (actor) => {
      assert.deepEqual(actor, identity);
      return { handle, filename: 'selected.txt', mime: 'text/plain', max_bytes: bytes.length };
    } });
    const request = { bearer, thread_id: identity.thread_id };
    const { preview_id, preview } = await broker.selectAndPreview(request);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    assert.deepEqual(preview, { filename: 'selected.txt', mime: 'text/plain', content_base64: bytes.toString('base64'), sha256, trust: 'untrusted_content' });
    assert.equal(new ComposerService({ dataDir }).state.staging.length, 0);
    await handle.write(Buffer.alloc(bytes.length, 0x78), 0, bytes.length, 0);
    await assert.rejects(gateway.confirmUpload({ ...request, input: { preview_id, sha256: '0'.repeat(64) } }), (error) => error.code === 'ERR_CONTEXT_STALE');
    assert.equal(new ComposerService({ dataDir }).state.staging.length, 0);
    const result = await gateway.confirmUpload({ ...request, input: { preview_id, sha256 } });
    const saved = new ComposerService({ dataDir }).state.staging.find((item) => item.reference.reference_id === result.reference.reference_id);
    assert.equal(saved.reference.sha256, sha256);
    assert.equal(saved.content_base64, bytes.toString('base64'));
    await assert.rejects(gateway.confirmUpload({ ...request, input: { preview_id, sha256 } }), (error) => error.code === 'ERR_CONTEXT_STALE');
  } finally { await handle.close(); }
});
