import assert from 'node:assert/strict';
import { constants, mkdtempSync, openSync, closeSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ComposerService } from '../../../src/harness/composer/index.mjs';
import { ComposerGateway, ComposerPolicy } from '../../../src/harness/composer/gateway.mjs';
import { LocalCredentialHost } from '../../../src/harness/local-host.mjs';

const identity = { principal_id: '11111111-1111-4111-8111-111111111111', environment_id: '33333333-3333-4333-8333-333333333333', thread_id: '44444444-4444-4444-8444-444444444444' };

test('gateway autenticado mantém leitura live indisponível e preserva o draft', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pocketwiki-live-root-gateway-'));
  writeFileSync(path.join(root, 'pagina.md'), 'conteúdo da fixture', { flag: 'wx' });
  const fd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    let bearer;
    const host = new LocalCredentialHost({ principalId: identity.principal_id, environmentId: identity.environment_id, audience: 'pocketwiki.context.v1', grantedScopes: ['context.read'], deliverBearer: async (delivery) => { bearer = delivery.bearer; } });
    await host.bootstrap(['context.read'], { threadId: identity.thread_id });
    const policy = new ComposerPolicy([{ ...identity, roots: [{ path: root, fd }] }]);
    const dataDir = path.join(root, 'store');
    const service = new ComposerService({ dataDir, secureReaderPath: '/usr/bin/false' });
    const gateway = new ComposerGateway({ service, credentialHost: host, policy });
    const draft = { draft_id: '55555555-5555-4555-8555-555555555555', thread_id: identity.thread_id, text: 'Pergunta preservada.', references: [], revision: 0 };
    await gateway.callLocal({ bearer, thread_id: identity.thread_id, operation: 'composer.draft.save', input: { draft } });
    const auth = { ...identity, scopes: ['context.read'] };
    const saved = service.getDraft(auth, draft.draft_id);
    const request = { bearer, thread_id: identity.thread_id, root, relative_path: 'pagina.md' };
    await assert.rejects(gateway.previewFile({ ...request, kind: 'wiki' }), { code: 'ERR_UNAVAILABLE' });
    await assert.rejects(gateway.previewQuote({ ...request, start_byte: 0, end_byte: 3 }), { code: 'ERR_UNAVAILABLE' });
    await assert.rejects(gateway.previewFile({ ...request, bearer: 'invalid', kind: 'wiki' }), { code: 'ERR_FORBIDDEN' });
    assert.deepEqual(new ComposerService({ dataDir }).getDraft(auth, draft.draft_id), saved);
  } finally {
    closeSync(fd);
  }
});
