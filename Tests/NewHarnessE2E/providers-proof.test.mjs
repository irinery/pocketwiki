import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { providerArtifact, validateProvidersArtifact } from './providers-proof.mjs';
import { readDependencyPins } from './dependency-pins.mjs';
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
  upstream:'lmstudio_loopback_fixture'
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
