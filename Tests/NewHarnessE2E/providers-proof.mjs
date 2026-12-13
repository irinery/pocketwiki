import { darwinBridgeSHA256 } from './dependency-pins.mjs';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { validateAgentPlatforms } from './agent-ci-proof.mjs';
import { DEFAULT_FIXTURE_SEED } from '../Harness/runtime/fixture-identities.mjs';

const fields = ['pocketwiki_sha', 'pocketkernel_sha', 'middlewareauth_sha', 'fixture_sha256', 'schema_sha256', 'matrix_sha256'];
const hex = (s, n) => typeof s === 'string' && s.length === n && /^[0-9a-f]+$/.test(s);
const cases = {
  '01-01':['mixed_catalog', 'macos_agent', 'linux_agent', 'middleware_inference'],
  '01-02':['absent', 'wrong_version', 'inference_after_failure'],
  '01-03':['in_flight_switch', 'next_prompt'],
  '01-04':['foreign_account', 'invalid_provider', 'selection_errors', 'restart'],
  '01-05':['js', 'swift', 'revocation']
};
const expected = {
  clients:['js','swift'], binary_sha256:darwinBridgeSHA256,
  restart:{ owner_restarted:true, lost_ack:true, duplicates:2, receipts:1, bindings:1, provider_events:2,
    replay_adapter_calls:0, same_result:true, old_bearer_denied:true, foreign_result_denied:true },
  http_failures:[503,409,422], account_switch:true, rejected_before_spawn:true, darwin_sealed_exec_denied:true,
  middleware_transport:'managed_unix', upstream:'lmstudio_loopback_fixture'
};

// The platform-specific fixture digests and job IDs are pinned alongside the
// exact Kernel revision and included in the cumulative fixture hash. Never
// accept an arbitrary job ID from the artifact or ask an offline rig for gh auth.
function readPlatforms(sha) {
  const bytes = readFileSync(new URL('../../docs/rfcs/new-harness/e2-provider-agents.json', import.meta.url));
  const value = validateAgentPlatforms(JSON.parse(bytes), sha);
  if (!bytes.equals(Buffer.from(JSON.stringify(value) + '\n'))) throw new Error('invalid hosted provider proof');
  return value;
}

export function providerArtifact(target, nonce, live) {
  if (!hex(nonce, 32) || !fields.every(k => hex(target?.[k], k.endsWith('_sha256') ? 64 : 40))) {
    throw new Error('invalid provider identity');
  }
  if (!isDeepStrictEqual(live, expected)) throw new Error('SERVICE-0003: observações locais divergentes');
  const identity = Object.fromEntries(fields.map(k => [k, target[k]]));
  const platforms = readPlatforms(identity.pocketkernel_sha);
  const proof = { version:1, id:'SERVICE-0003', nonce, identity, auth_mode:'host_local', seed:DEFAULT_FIXTURE_SEED,
    observations:{ cases, platforms, live:expected } };
  return Buffer.from(JSON.stringify(proof) + '\n');
}

export function validateProvidersArtifact(bytes, result, report) {
  if (!Buffer.isBuffer(bytes) || bytes.length > 32_768 || !hex(result?.providers_nonce, 32) ||
      createHash('sha256').update(bytes).digest('hex') !== result.providers_proof_sha256) {
    throw new Error('invalid provider artifact digest or nonce');
  }
  const proof = JSON.parse(bytes);
  if (report?.auth_mode !== 'host_local' || report.seed !== DEFAULT_FIXTURE_SEED || proof?.nonce !== result.providers_nonce) {
    throw new Error('invalid provider artifact identity');
  }
  if (!bytes.equals(providerArtifact(report, result.providers_nonce, proof?.observations?.live))) {
    throw new Error('SERVICE-0003: observações incompletas ou divergentes');
  }
}
