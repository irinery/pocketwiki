import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ComposerGateway, ComposerPolicy } from '../../../src/harness/composer/gateway.mjs';
import { startComposerHTTP } from '../../../src/harness/composer/http.mjs';
import { ComposerService, canonicalJSON } from '../../../src/harness/composer/index.mjs';
import { ComposerObjectBroker } from '../../../src/harness/composer/object-broker.mjs';
import { ComposerProjection } from '../../../src/harness/composer/projection.mjs';
import { LocalCredentialHost } from '../../../src/harness/local-host.mjs';
import { startReceiptWorker } from './receipt-worker-client.mjs';

const identity = {
  principal_id: '11111111-1111-4111-8111-111111111111',
  environment_id: '33333333-3333-4333-8333-333333333333',
  thread_id: '44444444-4444-4444-8444-444444444444'
};
const otherIdentity = { ...identity, principal_id: '22222222-2222-4222-8222-222222222222' };
const audience = 'pocketwiki.context.v1';
const scopes = ['context.read'];
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
let snapshotObservation;

async function credentialFor(actor) {
  let bearer;
  const host = new LocalCredentialHost({
    principalId: actor.principal_id, environmentId: actor.environment_id, audience,
    grantedScopes: scopes, deliverBearer: async (delivery) => { bearer = delivery.bearer; }
  });
  await host.bootstrap(scopes, { threadId: actor.thread_id });
  return { host, bearer };
}

async function startHarness(t) {
  const executable = process.env.POCKETWIKI_RECEIPT_HOST;
  assert.ok(executable && path.isAbsolute(executable), 'defina POCKETWIKI_RECEIPT_HOST para o worker de teste');
  const root = mkdtempSync(path.join(os.tmpdir(), 'pocketwiki-composer-integration-'));
  const ledger = startReceiptWorker({ executable, databasePath: path.join(root, 'receipt.sqlite'), identity });
  t.after(() => ledger.close());
  const credentials = await credentialFor(identity);
  const other = await credentialFor(otherIdentity);
  const credentialHost = {
    authenticate(token, options) {
      try { return credentials.host.authenticate(token, options); }
      catch { return other.host.authenticate(token, options); }
    }
  };
  const policy = new ComposerPolicy([identity, otherIdentity].map((actor) => ({ ...actor, roots: [] })));
  let instant = 1_800_000_000_000;
  const storeOptions = { dataDir: path.join(root, 'composer'), now: () => instant };
  const service = new ComposerService(storeOptions);
  const gatewayFor = (store) => new ComposerGateway({ service: store, credentialHost, policy, verifyAccepted: ledger.verifyAccepted });
  const gateway = gatewayFor(service);
  const listen = async (instance) => {
    const server = await startComposerHTTP({ gateway: instance });
    t.after(() => new Promise((resolve) => server.close(resolve)));
    return (route, payload, token = credentials.bearer) => fetchJSON(server, `/v1/composer/${route}`, token, {
      method: 'POST', body: JSON.stringify({ thread_id: identity.thread_id, ...payload })
    });
  };
  const post = await listen(gateway);
  const save = (draft) => gateway.callLocal({
    bearer: credentials.bearer, thread_id: identity.thread_id, operation: 'composer.draft.save', input: { draft }
  });
  return {
    root, ledger, credentials, other, policy, gateway, save, post, credentialHost,
    now: storeOptions.now, setTime: (next) => { instant = next; },
    reopen: () => listen(gatewayFor(new ComposerService(storeOptions)))
  };
}

async function fetchJSON(server, route, token, init = {}) {
  const response = await fetch(`http://127.0.0.1:${server.address().port}${route}`, {
    ...init, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
  });
  return { status: response.status, body: await response.json() };
}

function makeDraft(text, references = []) {
  return { draft_id: randomUUID(), thread_id: identity.thread_id, text, references, revision: 0 };
}

function prepareCommand(draft, references = draft.references) {
  return {
    protocol_major: 1, command_id: randomUUID(), environment_id: identity.environment_id, expected_revision: 0,
    operation: 'composer.prepare', input: {
      thread_id: identity.thread_id, draft_id: draft.draft_id, text: draft.text, references, context_budget_bytes: 1024
    }
  };
}

test('01-05: snapshot autenticado mantém a boundary durante mutação e replay de receipt real via HTTP', { timeout: 30_000 }, async (t) => {
  const h = await startHarness(t);
  const drafts = ['primeiro', 'segundo', 'terceiro'].map((text) => makeDraft(text));
  drafts.sort((a, b) => a.draft_id.localeCompare(b.draft_id));
  for (const draft of drafts) await h.save(draft);

  const auth = { bearer: h.credentials.bearer, thread_id: identity.thread_id };
  const snapshot = (options) => h.gateway.snapshot({ ...auth, ...options });
  const eventsSince = (after_seq) => h.gateway.eventsSince({ ...auth, after_seq });

  const projection = new ComposerProjection(identity);
  const first = await snapshot({ page_size: 1 });
  projection.begin(first);
  assert.deepEqual(projection.drafts, []);
  await assert.rejects(h.gateway.snapshot({ ...auth, bearer: h.other.bearer, cursor: first.next_cursor }), { code: 'ERR_CURSOR_EXPIRED' });

  const edited = { ...drafts[1], revision: 1, text: 'edição após a primeira página' };
  assert.deepEqual(await h.save(edited), {
    draft_id: edited.draft_id, revision: 2
  });
  const command = prepareCommand(edited);
  await h.ledger.acceptForTest(command);
  const execution = await h.post('execute', { command });
  assert.equal(execution.status, 200);
  assert.equal(execution.body.duplicate, false);

  const [events, replay] = await Promise.all([
    eventsSince(first.as_of_seq), h.post('execute', { command })
  ]);
  assert.deepEqual(replay, { status: 200, body: { duplicate: true, result: execution.body.result } });
  assert.equal(events.length, 1);
  assert.equal(events[0].seq, first.as_of_seq + 1);
  assert.deepEqual(events[0].payload.value, { ...edited, revision: 2 });
  projection.apply(events[0]);
  projection.apply(events[0]);

  const second = await snapshot({ cursor: first.next_cursor });
  assert.deepEqual(await snapshot({ cursor: first.next_cursor, page_size: 1 }), second);
  await assert.rejects(snapshot({ cursor: first.next_cursor, page_size: 2 }), { code: 'ERR_INVALID' });
  assert.deepEqual(second.drafts, [{ ...drafts[1], revision: 1 }]);
  projection.finish(second);
  assert.deepEqual(projection.drafts, []);

  const third = await snapshot({ cursor: second.next_cursor });
  for (const page of [second, third]) {
    assert.equal(page.snapshot_id, first.snapshot_id);
    assert.equal(page.revision, first.revision);
    assert.equal(page.as_of_seq, first.as_of_seq);
  }
  assert.equal(third.next_cursor, undefined);
  projection.finish(third);
  projection.apply(events[0]);
  assert.deepEqual(projection.drafts, [{ ...drafts[0], revision: 1 }, { ...edited, revision: 2 }, { ...drafts[2], revision: 1 }]);
  const remainingEvents = await eventsSince(events[0].seq);
  assert.deepEqual(remainingEvents, []);
  snapshotObservation = { page_sizes: [first.drafts.length, second.drafts.length, third.drafts.length],
    snapshot_revision: first.revision, boundary_seq: first.as_of_seq, event_seq: events[0].seq,
    event_count: events.length, remaining_events: remainingEvents.length, projected_count: projection.drafts.length,
    projected_revisions: projection.drafts.map(draft => draft.revision), execute_status: execution.status, replay_status: replay.status };

});

test('01-06: anexo real e receipt real sobrevivem ao TTL com pin e delegação correta', { timeout: 30_000 }, async (t) => {
  const h = await startHarness(t);
  const broker = new ComposerObjectBroker({
    credentialHost: h.credentialHost, gateway: h.gateway, policy: h.policy, selectObject: async () => selected
  });
  let selected;
  const stageFile = async (filename, bytes) => {
    const filepath = path.join(h.root, filename);
    writeFileSync(filepath, bytes, { flag: 'wx', mode: 0o600 });
    const handle = await open(filepath, 'r+');
    t.after(() => handle.close());
    selected = { handle, filename, mime: 'text/plain', max_bytes: bytes.length };
    const { reference } = await broker.selectAndStage({ bearer: h.credentials.bearer, thread_id: identity.thread_id });
    return { reference, handle };
  };
  const bytes = Buffer.from('Anexo selecionado: café e 🐈.');
  const excludedBytes = Buffer.from('Anexo que ficou de fora.');
  const included = await stageFile('anexo.txt', bytes);
  const excluded = await stageFile('excluido.txt', excludedBytes);
  const draft = makeDraft('Use o primeiro anexo.', [included.reference, excluded.reference]);
  await h.save(draft);
  const command = prepareCommand(draft, [included.reference]);
  const receipt = await h.ledger.acceptForTest(command);
  assert.equal(receipt.command_sha256, hash(Buffer.from(canonicalJSON(command))));
  const executed = await h.post('execute', { command });
  assert.equal(executed.status, 200);
  const prepared = executed.body.result;
  assert.deepEqual(prepared.manifest, [included.reference]);
  assert.equal(prepared.expires_at_ms - h.now(), 86_400_000);

  const resolveInput = { prepared_id: prepared.prepared_id, manifest_sha256: prepared.manifest_sha256 };
  const pinInput = { prepared_id: prepared.prepared_id, command_id: command.command_id, retain: true };
  const pin = await h.post('pin', { input: pinInput });
  assert.deepEqual(pin, { status: 200, body: { retained: true } });
  assert.deepEqual(await h.post('pin', { input: pinInput }), { status: 200, body: { retained: true } });
  const before = await h.post('resolve', { input: resolveInput });
  assert.equal(before.status, 200);

  await included.handle.write(Buffer.alloc(bytes.length, 0x78), 0, bytes.length, 0);
  await included.handle.sync();
  h.setTime(prepared.expires_at_ms + 1);
  const post = await h.reopen();
  const after = await post('resolve', { input: resolveInput });
  assert.deepEqual(after, before);
  const { context } = after.body;
  assert.equal(context.manifest_sha256, hash(Buffer.from(canonicalJSON({ ...identity, text: draft.text, manifest: [included.reference] }))));
  assert.deepEqual(context.manifest, [included.reference]);
  assert.deepEqual(context.segments, [{
    reference_id: included.reference.reference_id, kind: 'file', mime: 'text/plain',
    content_base64: bytes.toString('base64'), sha256: hash(bytes), trust: 'untrusted_content'
  }]);

  const forbidden = await post('resolve', { input: resolveInput }, h.other.bearer);
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.body.code, 'ERR_FORBIDDEN');
  const unrelated = { ...pinInput, command_id: randomUUID(), retain: false };
  assert.deepEqual(await post('pin', { input: unrelated }), { status: 200, body: { retained: false } });
  assert.deepEqual(await post('resolve', { input: resolveInput }), before);

  const unpin = { ...pinInput, retain: false };
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.deepEqual(await post('pin', { input: unpin }), { status: 200, body: { retained: false } });
  }
  const expired = await post('resolve', { input: resolveInput });
  assert.equal(expired.status, 409);
  assert.equal(expired.body.code, 'ERR_CONTEXT_STALE');
  if (typeof process.send === 'function' && snapshotObservation) process.send({
    type: 'composer-retention-projection-ledger', version: 1,
    cases: {
      '01-05': snapshotObservation,
      '01-06': { execute_status: executed.status, pin_status: pin.status, before_status: before.status, after_status: after.status,
        forbidden_status: forbidden.status, forbidden_code: forbidden.body.code, expired_status: expired.status, expired_code: expired.body.code,
        ttl_ms: prepared.expires_at_ms - 1_800_000_000_000, manifest_count: context.manifest.length,
        segment_count: context.segments.length, segment_sha256: context.segments[0].sha256, segment_trust: context.segments[0].trust,
        included_bytes: bytes.length, excluded_bytes: excludedBytes.length, excluded_sha256: hash(excludedBytes) }
    }
  });
});
