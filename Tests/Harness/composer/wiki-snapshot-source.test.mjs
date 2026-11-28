import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ComposerError, ComposerService, canonicalJSON } from '../../../src/harness/composer/index.mjs';
import { ComposerGateway, ComposerPolicy } from '../../../src/harness/composer/gateway.mjs';
import { startComposerHTTP } from '../../../src/harness/composer/http.mjs';
import { createComposerWikiSource } from '../../../src/harness/composer/wiki-source.mjs';

const ids = {
  principal: '11111111-1111-4111-8111-111111111111',
  environment: '33333333-3333-4333-8333-333333333333',
  thread: '44444444-4444-4444-8444-444444444444',
  draft: '55555555-5555-4555-8555-555555555555',
  command: '66666666-6666-4666-8666-666666666666'
};
const identity = { principal_id: ids.principal, environment_id: ids.environment, thread_id: ids.thread, scopes: ['context.read'] };
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
function independentCanonicalJSON(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(independentCanonicalJSON).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${independentCanonicalJSON(value[key])}`).join(',')}}`;
}

async function startHost(t, service) {
  const { LocalCredentialHost } = await import('../../../src/harness/local-host.mjs');
  let bearer;
  const credentialHost = new LocalCredentialHost({ principalId: ids.principal, environmentId: ids.environment, audience: 'pocketwiki.context.v1', grantedScopes: ['context.read'], deliverBearer: async (delivery) => { bearer = delivery.bearer; } });
  await credentialHost.bootstrap(['context.read'], { threadId: ids.thread });
  let accepted;
  // The receipt verifier is only a seam fixture; it does not consult Kernel ledger/outbox.
  const gateway = new ComposerGateway({
    service,
    credentialHost,
    policy: new ComposerPolicy([{ principal_id: ids.principal, environment_id: ids.environment, thread_id: ids.thread, roots: [] }]),
    verifyAccepted: async () => accepted
  });
  const server = await startComposerHTTP({ gateway });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (route, body) => fetch(`${base}/v1/composer/${route}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
    body: JSON.stringify({ thread_id: ids.thread, ...body })
  });
  return {
    gateway,
    local: (operation, input) => gateway.callLocal({ bearer, thread_id: ids.thread, operation, input }),
    prepare: async (input, commandID = ids.command) => {
      const command = { protocol_major: 1, command_id: commandID, environment_id: ids.environment, expected_revision: 0, operation: 'composer.prepare', input };
      accepted = { receipt_id: '77777777-7777-4777-8777-777777777777', command_id: commandID, principal_id: ids.principal, environment_id: ids.environment, thread_id: ids.thread, operation: command.operation, command_sha256: hash(Buffer.from(canonicalJSON(command))), state: 'accepted' };
      return post('execute', { command });
    },
    resolve: (prepared) => post('resolve', { input: { prepared_id: prepared.prepared_id, manifest_sha256: prepared.manifest_sha256 } })
  };
}

test('Composer wiki snapshot port prepara página e citação sem leitura por path', async (t) => {
  // Model the already-loaded PocketWikiServedSource payload; the Composer port
  // receives bytes from this cache and must never reopen its relative path.
  const relativePath = 'SKILL/wiki-reference/pocket-stack-rotas-insomnia.md';
  const page = await readFile(path.resolve(relativePath));
  const marker = Buffer.from('PocketWiki', 'utf8');
  const startByte = page.indexOf(marker);
  assert.notEqual(startByte, -1);
  const quote = page.subarray(startByte, startByte + marker.byteLength);
  const snapshot = { loaded_in_memory: true, rootName: 'wiki', source: 'servidor remoto', available: true, files: [{ path: relativePath, content: page.toString('utf8') }] };
  const wikiSource = createComposerWikiSource({ snapshotFor: async (auth) => {
    assert.equal(auth.principal_id, ids.principal);
    assert.equal(auth.environment_id, ids.environment);
    assert.equal(auth.thread_id, ids.thread);
    return snapshot;
  } });
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'pocketwiki-composer-wiki-snapshot-'));
  const service = new ComposerService({ dataDir, wikiSource });
  const pageReference = (await service.previewFile(identity, { root: '/ignored-by-snapshot-port', relative_path: relativePath, kind: 'wiki' })).reference;
  const quoteReference = (await service.previewQuote(identity, { root: '/ignored-by-snapshot-port', relative_path: relativePath, start_byte: startByte, end_byte: startByte + marker.byteLength })).reference;
  const text = 'Confira a fonte e este trecho.';
  await service.saveDraft(identity, { draft_id: ids.draft, thread_id: ids.thread, text, references: [pageReference, quoteReference], revision: 0 });
  const http = await startHost(t, service);
  const preparedResponse = await http.prepare({ thread_id: ids.thread, draft_id: ids.draft, text, references: [pageReference, quoteReference], context_budget_bytes: 65536 });
  assert.equal(preparedResponse.status, 200);
  const preparedWire = await preparedResponse.json();
  const prepared = preparedWire.result;
  const resolveResponse = await http.resolve(prepared);
  assert.equal(resolveResponse.status, 200);
  const context = (await resolveResponse.json()).context;
  assert.deepEqual(prepared.manifest, [pageReference, quoteReference]);
  assert.deepEqual(context.manifest, prepared.manifest);
  assert.equal(prepared.included_bytes, Buffer.byteLength(text) + page.byteLength + quote.byteLength);
  assert.equal(prepared.manifest_sha256, context.manifest_sha256);
  assert.deepEqual(Buffer.from(context.segments[0].content_base64, 'base64'), page);
  assert.deepEqual(Buffer.from(context.segments[1].content_base64, 'base64'), quote);
  assert.equal(context.manifest[1].relative_path, relativePath);
  assert.equal(context.manifest[1].sha256, hash(quote));
  const manifestData = { environment_id: ids.environment, thread_id: ids.thread, principal_id: ids.principal, text, manifest: [pageReference, quoteReference] };
  assert.equal(prepared.manifest_sha256, hash(Buffer.from(independentCanonicalJSON(manifestData), 'utf8')));
  snapshot.files[0].content = 'substituted wiki page';
  await assert.rejects(service.prepare(identity, { thread_id: ids.thread, draft_id: ids.draft, text, references: [pageReference, quoteReference], context_budget_bytes: 65536 }), (error) => error instanceof ComposerError && error.code === 'ERR_CONTEXT_STALE');
  const savedQuote = await service.readQuote(identity, quoteReference.reference_id);
  assert.equal(savedQuote.source_available, false);
  assert.deepEqual(Buffer.from(savedQuote.content_base64, 'base64'), quote);
});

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

test('Composer snapshot adapter mantém staging local de anexos', async (t) => {
  const wikiSource = createComposerWikiSource({ snapshotFor: async () => { throw new Error('snapshot should not be read for staged content'); } });
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'pocketwiki-composer-staged-'));
  const service = new ComposerService({ dataDir, wikiSource });
  const http = await startHost(t, service);
  const bytes = Buffer.from('anexo local', 'utf8');
  const staged = await http.local('composer.stage', { thread_id: ids.thread, filename: 'nota.txt', mime: 'text/plain', content_base64: bytes.toString('base64') });
  const text = 'Resuma o anexo.';
  await http.local('composer.draft.save', { draft: { draft_id: ids.draft, thread_id: ids.thread, text, references: [staged.reference], revision: 0 } });
  const preparedResponse = await http.prepare({ thread_id: ids.thread, draft_id: ids.draft, text, references: [staged.reference], context_budget_bytes: 1024 });
  assert.equal(preparedResponse.status, 200);
  const prepared = (await preparedResponse.json()).result;
  const resolvedResponse = await http.resolve(prepared);
  assert.equal(resolvedResponse.status, 200);
  const context = (await resolvedResponse.json()).context;
  assert.deepEqual(Buffer.from(context.segments[0].content_base64, 'base64'), bytes);
});

test('SERVICE-0005 01-03: UTF-8 no budget exato e acima preserva o draft persistido', async (t) => {
  const wikiSource = createComposerWikiSource({ snapshotFor: async () => { throw new Error('staged attachments must not call wiki snapshot'); } });
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'pocketwiki-composer-utf8-budget-'));
  const service = new ComposerService({ dataDir, wikiSource });
  const http = await startHost(t, service);
  const atBudget = `${'é'.repeat(511)}a`;
  const exactBytes = Buffer.from(atBudget, 'utf8');
  assert.equal(exactBytes.byteLength, 1023);
  const exactStage = await http.local('composer.stage', { thread_id: ids.thread, filename: 'exato.txt', mime: 'text/plain', content_base64: exactBytes.toString('base64') });
  const text = 'Q';
  await http.local('composer.draft.save', { draft: { draft_id: ids.draft, thread_id: ids.thread, text, references: [exactStage.reference], revision: 0 } });
  const preparedResponse = await http.prepare({ thread_id: ids.thread, draft_id: ids.draft, text, references: [exactStage.reference], context_budget_bytes: 1024 });
  assert.equal(preparedResponse.status, 200);
  const prepared = (await preparedResponse.json()).result;
  const resolvedResponse = await http.resolve(prepared);
  assert.equal(resolvedResponse.status, 200);
  const context = (await resolvedResponse.json()).context;
  const exactSegment = Buffer.from(context.segments[0].content_base64, 'base64');
  assert.equal(prepared.included_bytes, 1024);
  assert.deepEqual(exactSegment, exactBytes);
  assert.equal(exactSegment.toString('utf8'), atBudget);

  const aboveBytes = Buffer.from(`${atBudget}é`, 'utf8');
  assert.equal(aboveBytes.byteLength, 1025);
  const aboveStage = await http.local('composer.stage', { thread_id: ids.thread, filename: 'acima.txt', mime: 'text/plain', content_base64: aboveBytes.toString('base64') });
  const aboveDraftID = '55555555-5555-4555-8555-555555555557';
  const aboveCommandID = '66666666-6666-4666-8666-666666666663';
  const draft = { draft_id: aboveDraftID, thread_id: ids.thread, text, references: [aboveStage.reference], revision: 0 };
  await http.local('composer.draft.save', { draft });
  const before = new ComposerService({ dataDir, wikiSource }).getDraft(identity, aboveDraftID);
  const rejected = await http.prepare({ thread_id: ids.thread, draft_id: aboveDraftID, text, references: [aboveStage.reference], context_budget_bytes: 1024 }, aboveCommandID);
  assert.equal(rejected.status, 422);
  assert.equal((await rejected.json()).code, 'ERR_BUDGET');
  const after = new ComposerService({ dataDir, wikiSource }).getDraft(identity, aboveDraftID);
  assert.deepEqual(after, before);
  assert.deepEqual(after.references, [aboveStage.reference]);
});

test('Composer wiki snapshot port falha fechado sem marcador de cache do host', async () => {
  const wikiSource = createComposerWikiSource({ snapshotFor: async () => ({ source: 'servidor deste Mac', available: true, files: [{ path: 'pagina.md', content: 'texto' }] }) });
  await assert.rejects(wikiSource.readFile(identity, 'pagina.md'), (error) => error instanceof ComposerError && error.code === 'ERR_UNAVAILABLE');
});
