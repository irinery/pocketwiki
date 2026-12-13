import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import test from 'node:test';
import { LocalCredentialHost } from '../../../src/harness/local-host.mjs';
import { ComposerGateway, ComposerPolicy } from '../../../src/harness/composer/gateway.mjs';
import { ComposerObjectBroker } from '../../../src/harness/composer/object-broker.mjs';

const identity = { principal_id: '11111111-1111-4111-8111-111111111111', environment_id: '33333333-3333-4333-8333-333333333333', thread_id: '44444444-4444-4444-8444-444444444444' };
const input = new URL('./draft-corpus.json', import.meta.url);

async function setup(selectObject, stage) {
  let bearer;
  const host = new LocalCredentialHost({ principalId: identity.principal_id, environmentId: identity.environment_id, audience: 'pocketwiki.context.v1', grantedScopes: ['context.read'], deliverBearer: async (delivery) => { bearer = delivery.bearer; } });
  await host.bootstrap(['context.read'], { threadId: identity.thread_id });
  const policy = new ComposerPolicy([{ ...identity, roots: [] }]);
  const gateway = new ComposerGateway({ service: { stage }, credentialHost: host, policy });
  const broker = new ComposerObjectBroker({ credentialHost: host, gateway, policy, selectObject });
  return { host, bearer, broker };
}

test('broker recebe objeto selecionado pelo host autenticado e não aceita pathname', async () => {
  const handle = await open(input, 'r');
  try {
    const bytes = readFileSync(input);
    let calls = 0;
    let selectedIdentity;
    const { broker, bearer } = await setup(async (actor) => { selectedIdentity = actor; return { handle, filename: 'fonte.txt', mime: 'text/plain', max_bytes: bytes.length }; }, (actor, staged) => {
      calls++;
      assert.equal(actor.principal_id, identity.principal_id);
      assert.deepEqual(Buffer.from(staged.content_base64, 'base64'), bytes);
      return { reference: { reference_id: 'fixture' } };
    });
    await assert.rejects(broker.selectAndStage({ bearer, thread_id: identity.thread_id, path: '/untrusted' }), (e) => e.code === 'ERR_INVALID');
    await assert.rejects(broker.selectAndStage({ bearer: 'invalid', thread_id: identity.thread_id }), (e) => e.code === 'ERR_FORBIDDEN');
    const result = await broker.selectAndStage({ bearer, thread_id: identity.thread_id });
    assert.deepEqual(selectedIdentity, identity);
    assert.equal(result.preview.trust, 'untrusted_content');
    assert.deepEqual(Buffer.from(result.preview.content_base64, 'base64'), bytes);
    assert.equal(calls, 1);
  } finally { await handle.close(); }
});

test('revogação enquanto o seletor aguarda impede captura e staging', async () => {
  const handle = await open(input, 'r');
  try {
    const bytes = readFileSync(input);
    let finishSelection;
    let called = 0;
    const { broker, host, bearer } = await setup(() => new Promise((resolve) => { finishSelection = resolve; }), () => { called++; return { reference: {} }; });
    const pending = broker.selectAndStage({ bearer, thread_id: identity.thread_id });
    await host.revoke(bearer);
    finishSelection({ handle, filename: 'fonte.txt', mime: 'text/plain', max_bytes: bytes.length });
    await assert.rejects(pending, (e) => e.code === 'ERR_FORBIDDEN');
    assert.equal(called, 0);
  } finally { await handle.close(); }
});

test('revogação enquanto o staging aguarda impede publicar o preview', async () => {
  const handle = await open(input, 'r');
  try {
    const bytes = readFileSync(input);
    let releaseStage, enteredStage;
    const entered = new Promise((resolve) => { enteredStage = resolve; });
    const { broker, host, bearer } = await setup(async () => ({ handle, filename: 'fonte.txt', mime: 'text/plain', max_bytes: bytes.length }), () => new Promise((resolve) => { releaseStage = resolve; enteredStage(); }));
    const pending = broker.selectAndStage({ bearer, thread_id: identity.thread_id });
    await entered;
    await host.revoke(bearer);
    releaseStage({ reference: {} });
    await assert.rejects(pending, (e) => e.code === 'ERR_FORBIDDEN');
  } finally { await handle.close(); }
});
