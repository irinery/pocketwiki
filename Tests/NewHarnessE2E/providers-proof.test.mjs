import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { providerArtifact, validateProvidersArtifact } from './providers-proof.mjs';
import { readDependencyPins } from './dependency-pins.mjs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { auditE2Group, aggregateReportFiles } from './gate-aggregator.mjs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const pins = await readDependencyPins(root, 'E2');
const identity = {
  pocketwiki_sha:'a'.repeat(40), pocketkernel_sha:pins.pocketkernel, middlewareauth_sha:pins.middlewareauth,
  fixture_sha256:'d'.repeat(64), schema_sha256:'e'.repeat(64), matrix_sha256:'f'.repeat(64)
};
const live = {
  clients:['js','swift'], binary_sha256:'2984245aefc3da494f3e6951a051bf60df4158b5d7ea0c7ebe81234ad5359ada',
  restart:{ owner_restarted:true, lost_ack:true, duplicates:2, receipts:1, bindings:1, provider_events:2,
    replay_adapter_calls:0, same_result:true, old_bearer_denied:true, foreign_result_denied:true },
  http_failures:[503,409,422], account_switch:true, rejected_before_spawn:true, darwin_sealed_exec_denied:true,
  middleware_transport:'managed_unix', upstream:'lmstudio_loopback_fixture'
};
const nonce = 'b'.repeat(32);
const report = { ...identity, auth_mode:'host_local', seed:20261102 };

test('providers require hosted macOS/Linux agents and current owner/client execution', () => {
  const bytes = providerArtifact(identity, nonce, live);
  const check = (raw, patch = {}) => validateProvidersArtifact(raw, {
    providers_nonce:nonce, providers_proof_sha256:createHash('sha256').update(raw).digest('hex'), ...patch
  }, report);
  check(bytes);
  assert.throws(() => check(bytes, { providers_nonce:'c'.repeat(32) }));
  assert.throws(() => check(bytes, { providers_proof_sha256:'c'.repeat(64) }));
  assert.throws(() => providerArtifact(identity, nonce, { ...live, clients:['js'] }));
  assert.throws(() => providerArtifact({ ...identity, pocketkernel_sha:'c'.repeat(40) }, nonce, live));
  for (const modify of [
    p => p.observations.platforms.darwin.job_id++,
    p => p.observations.platforms.linux.fixture_sha256 = '0'.repeat(64),
    p => p.observations.platforms.run_id++,
    p => p.observations.live.restart.receipts++,
    p => p.observations.live.restart.replay_adapter_calls++,
    p => p.observations.live.clients.pop(),
    p => p.observations.live.middleware_transport = 'loopback',
    p => { delete p.observations.live.middleware_transport; },
    p => p.observations.live.http_failures.pop(),
    p => p.observations.cases['01-05'].pop(),
    p => p.observations.extra = 'unexpected',
    p => p.identity.schema_sha256 = '0'.repeat(64)
  ]) {
    const proof = JSON.parse(bytes);
    modify(proof);
    assert.throws(() => check(Buffer.from(JSON.stringify(proof) + '\n')));
  }
});

test('provider-only audit rereads evidence and cannot satisfy the service group or E2', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nh-provider-audit-'));
  const file = join(dir, 'report.json');
  const proof = 'provider.json';
  const bytes = providerArtifact(identity, nonce, live);
  const row = {
    id: 'SERVICE-0003', surface: 'service', status: 'passed', artifact_paths: [proof],
    providers_nonce: nonce, providers_proof_path: proof,
    providers_proof_sha256: createHash('sha256').update(bytes).digest('hex')
  };
  await writeFile(join(dir, proof), bytes);
  await writeFile(file, JSON.stringify({ ...report, version: '0.2.0', stage: 'E2', exit_code: 0, cases: [row] }));
  const result = await auditE2Group('provider-only', [file], identity);
  assert.deepEqual(result.proof_sha256, {'SERVICE-0003':row.providers_proof_sha256});
  assert.deepEqual(result.verified_pairs, ['SERVICE-0003/service']);
  assert.equal(result.gate_passed, false);
  await assert.rejects(auditE2Group('service', [file], identity), /coverage mismatch/);
  await assert.rejects(aggregateReportFiles('E2', [file], identity), /missing required/);
  await writeFile(join(dir, proof), '{}');
  await assert.rejects(auditE2Group('provider-only', [file], identity), /digest/);
});
