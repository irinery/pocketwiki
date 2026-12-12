import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { LocalCredentialHost } from '../../../src/harness/local-host.mjs';
import { ComposerGateway, ComposerPolicy } from '../../../src/harness/composer/gateway.mjs';
import { canonicalJSON, digest } from '../../../src/harness/composer/service.mjs';

async function setup(service = {}) {
  const principal_id = randomUUID(), environment_id = randomUUID(), thread_id = randomUUID();
  const identity = { principal_id, environment_id, thread_id };
  let bearer;
  const host = new LocalCredentialHost({
    principalId: principal_id, environmentId: environment_id, audience: 'pocketwiki.context.v1',
    grantedScopes: ['context.read'], deliverBearer: async delivery => { bearer = delivery.bearer; }
  });
  await host.bootstrap(['context.read'], { threadId: thread_id });
  const command = { protocol_major: 1, command_id: randomUUID(), environment_id, expected_revision: 0, operation: 'composer.prepare',
    input: { thread_id, draft_id: randomUUID(), text: 'texto', references: [], context_budget_bytes: 1024 } };
  const receipt = { ...identity, receipt_id: randomUUID(), command_id: command.command_id, operation: command.operation,
    command_sha256: digest(Buffer.from(canonicalJSON(command))), state: 'accepted' };
  const pending = Promise.withResolvers();
  let signal;
  const gateway = new ComposerGateway({
    credentialHost: host, policy: new ComposerPolicy([{ ...identity, roots: [] }]), service,
    verifyAccepted: (_, options) => { signal = options.signal; return pending.promise; }
  });
  return { gateway, request: { bearer, thread_id, command }, accept: () => pending.resolve(receipt),
    revoke: () => host.revoke(bearer), signal: () => signal };
}

test('revogação durante a consulta do receipt impede executar o comando', async () => {
  let calls = 0;
  const f = await setup({ executeCommand() { calls++; } });
  const operation = f.gateway.executeAccepted(f.request);
  await f.revoke();
  f.accept();
  await assert.rejects(operation, { code: 'ERR_FORBIDDEN' });
  assert.equal(calls, 0);
});

test('receipt atrasado recebe cancelamento e não inicia a mutação depois do prazo', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const f = await setup({ executeCommand() { calls++; } });
  const operation = f.gateway.executeAccepted(f.request);
  t.mock.timers.tick(30_000);
  await assert.rejects(operation, { code: 'ERR_TIMEOUT' });
  assert.equal(f.signal().aborted, true);
  f.accept();
  await Promise.resolve();
  assert.equal(calls, 0);
});

test('a intenção submetida permanece estável durante a consulta do receipt', async () => {
  const f = await setup({ executeCommand: (_, command) => command.input.text });
  const operation = f.gateway.executeAccepted(f.request);
  f.request.command.input.text = 'alterado';
  f.accept();
  assert.equal(await operation, 'texto');
});

test('revogação durante resolução impede a publicação do conteúdo', async () => {
  const pending = Promise.withResolvers();
  const f = await setup({ resolve: () => pending.promise });
  const operation = f.gateway.callLocal({ ...f.request, operation: 'composer.resolve',
    input: { prepared_id: randomUUID(), manifest_sha256: 'a'.repeat(64) } });
  await f.revoke();
  pending.resolve({ context: {} });
  await assert.rejects(operation, { code: 'ERR_FORBIDDEN' });
});

test('revogação durante confirmação da prévia impede a publicação da referência', async () => {
  const pending = Promise.withResolvers();
  const f = await setup({ stage: () => pending.promise });
  const { preview_id, preview } = await f.gateway.previewUpload({ ...f.request,
    input: { filename: 'arquivo.txt', mime: 'text/plain', content_base64: Buffer.from('arquivo').toString('base64') } });
  const operation = f.gateway.confirmUpload({ ...f.request, input: { preview_id, sha256: preview.sha256 } });
  await f.revoke();
  pending.resolve({ reference: {} });
  await assert.rejects(operation, { code: 'ERR_FORBIDDEN' });
});

for (const method of ['previewFile', 'previewQuote', 'readQuote', 'snapshot', 'eventsSince']) {
  test(method + ' revalida a credencial antes de publicar', async () => {
    const pending = Promise.withResolvers();
    const f = await setup({ [method]: () => pending.promise });
    const operation = f.gateway[method](f.request);
    await f.revoke();
    pending.resolve({});
    await assert.rejects(operation, { code: 'ERR_FORBIDDEN' });
  });
}
