import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { validateComposerArtifact, validateComposerObservations } from './composer-proof.mjs';
import { runWithinDeadline } from './deadline-sync.mjs';

const page = 'ad1ed01a296f3f29c1d959184079de763e31680312f1aa4b7ae3b0c7bde034f2';
const quote = 'ea4ffee6aea86e0baff85d624c4eed0d0bda90ee91d65775834fe0528486fd1c';
const original = '59d1603df51c380b4ebe41250b0b08586015eae38a1f8f2d6d1791003595ece5';
const observations = [
  { type: 'composer-wiki-ledger', version: 1, cases: {
    '01-01': { execute_status: 200, resolve_status: 200, tampered_status: 403,
      manifest_sha256: '9015341600c9e9a8463ab63c7bb432f7c273f164c27e6d1b6e49d353c1a505d6',
      source_path_hashes: Array(2).fill('a47f7a4bdf58e53d5adcd111c4b150e8da5e465e91aeafaf4b7936be61e62548'), source_hashes: [page, quote],
      segment_hashes: [page, quote], segment_sizes: [982, 15] },
    '01-03': { budget_bytes: 1024, included_bytes: 1024, above_budget_bytes: 1025, above_budget_status: 422,
      above_budget_code: 'ERR_BUDGET', quote_start_byte: 15, quote_end_byte: 30, page_bytes: 982, quote_bytes: 15 }
  } },
  { type: 'composer-live-object-ledger', version: 1, cases: {
    '01-02': { stale_status: 409, stale_code: 'ERR_CONTEXT_STALE', original_sha256: original,
      changed_sha256: '6e20a1199bf58ddb8fadbe63725f1dd9de8440153af062ca56b70d99a22c306e',
      original_bytes: 59, changed_bytes: 59, reopened_revision: 1, commands_persisted: 1 },
    '01-04': { symlink_code: 'ERR_PATH_ESCAPE', forged_grant_code: 'ERR_FORBIDDEN', unauthorized_code: 'ERR_FORBIDDEN',
      unauthorized_http_status: 403, execute_status: 200, resolve_status: 200, segment_sha256: original, segment_trust: 'untrusted_content' }
  } },
  { type: 'composer-retention-projection-ledger', version: 1, cases: {
    '01-05': { page_sizes: [1, 1, 1], snapshot_revision: 3, boundary_seq: 3, event_seq: 4, event_count: 1,
      remaining_events: 0, projected_count: 3, projected_revisions: [1, 2, 1], execute_status: 200, replay_status: 200 },
    '01-06': { execute_status: 200, pin_status: 200, before_status: 200, after_status: 200, forbidden_status: 403,
      forbidden_code: 'ERR_FORBIDDEN', expired_status: 409, expired_code: 'ERR_CONTEXT_STALE',
      ttl_ms: 86400000, manifest_count: 1, segment_count: 1,
      segment_sha256: 'ef7fa53e539cb327ab80fec171d6dfd3edfadcaccded85b8e4f238212d8adfa0',
      segment_trust: 'untrusted_content', included_bytes: 32, excluded_bytes: 24,
      excluded_sha256: 'f6130bfbf5b22e9a7251c21f6a936695cb80e8bd97a6563db63933dee904baf3' }
  } }
];

test('observações sintéticas fixas validam os seis contratos e recusam alteração em qualquer campo', () => {
  validateComposerObservations(observations);
  for (const [index, item] of observations.entries()) {
    for (const [id, fields] of Object.entries(item.cases)) {
      for (const key of [...Object.keys(fields), 'foreign']) {
        const changed = structuredClone(observations);
        changed[index].cases[id][key] = null;
        assert.throws(() => validateComposerObservations(changed), /divergentes/);
      }
    }
  }
  assert.throws(() => validateComposerObservations(observations.slice(1)), /divergentes/);
});

test('prova sintética exige execução, identidade e bytes do mesmo relatório', () => {
  const identity = { pocketwiki_sha: 'a'.repeat(40), pocketkernel_sha: 'b'.repeat(40), middlewareauth_sha: 'c'.repeat(40),
    schema_sha256: 'd'.repeat(64), fixture_sha256: 'e'.repeat(64), matrix_sha256: 'f'.repeat(64) };
  const report = { ...identity, seed: 20261102, auth_mode: 'host_local' };
  const nonce = 'd'.repeat(32);
  const proof = { version: 1, id: 'SERVICE-0005', nonce, identity, auth_mode: report.auth_mode, seed: report.seed, observations };
  const bytes = Buffer.from(JSON.stringify(proof) + '\n');
  const result = { composer_nonce: nonce, composer_proof_sha256: createHash('sha256').update(bytes).digest('hex') };
  validateComposerArtifact(bytes, result, report);
  assert.throws(() => validateComposerArtifact(bytes.subarray(1), result, report), /digest/);
  assert.throws(() => validateComposerArtifact(bytes, { ...result, composer_nonce: 'e'.repeat(32) }, report), /identity/);
  for (const key of Object.keys(report)) {
    assert.throws(() => validateComposerArtifact(bytes, result, { ...report, [key]: null }), /identity/);
  }
});

test('canal do executor exige um único envio IPC e processo bem sucedido', async () => {
  const run = script => runWithinDeadline(process.execPath, ['-e', script], { oneIPCMessage: true }, Date.now() + 5000);
  const good = await run('process.send({a:1})');
  assert.equal(good.status, 0);
  assert.deepEqual(good.observation, { a: 1 });
  for (const script of ['', 'process.send(1);process.send(2)', 'process.send("a".repeat(16385))', 'process.send(1);process.exitCode=1']) {
    assert.notEqual((await run(script)).status, 0);
  }
});

test('IPC inválido encerra o produtor sem acumular os logs posteriores', async () => {
  const result = await runWithinDeadline(process.execPath, ['-e',
    'process.send(1); process.send(2); setInterval(() => process.stdout.write("X".repeat(8192)), 100)'],
    { oneIPCMessage: true, maxBuffer: 1024 }, Date.now() + 5000);
  assert.equal(result.status, null);
  assert.match(result.error.message, /invalid scenario IPC/);
  assert.ok(Buffer.byteLength(result.stdout) <= 1024);
});

test('encerramento com falha do processo de receipts invalida o resultado mesmo sem RPC pendente', async () => {
  const { startReceiptWorker } = await import('../Harness/composer/receipt-worker-client.mjs');
  const id = '11111111-1111-4111-8111-111111111111';
  const worker = startReceiptWorker({ executable: '/usr/bin/false', databasePath: '/unused',
    identity: { principal_id: id, thread_id: id, environment_id: id } });
  await assert.rejects(worker.close(), /Receipt worker/);
  await assert.rejects(worker.close(), /Receipt worker/);
});
