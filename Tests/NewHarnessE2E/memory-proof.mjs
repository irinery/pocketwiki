import { createHash } from 'node:crypto';
import { DEFAULT_FIXTURE_SEED as seed } from '../Harness/runtime/fixture-identities.mjs';
import { validateMemoryObservations } from './memory-observations.mjs';
import { canonicalJSON } from './replay-proof.mjs';

const fields = ['pocketwiki_sha','pocketkernel_sha','middlewareauth_sha','schema_sha256','fixture_sha256','matrix_sha256'];
const hex = (value, length) => typeof value === 'string' && value.length === length && /^[a-f0-9]+$/.test(value);
const cases = {
  '01-01':['kernel_project_read','bound_descriptor','committed_recall'],
  '01-02':['journal_stage','capture_files','committed_replay','capture_resume','reconciliation_denials'],
  '01-03':['authorized_writes','guarded_projection'],
  '01-04':['historical_delivery','approved_export'],
  '01-05':['guarded_snapshot','projection','swift_replay']
};

export function memoryArtifact(target, nonce, elapsed_ms, observations) {
  if (!hex(nonce, 32) || !fields.every(key => hex(target?.[key], key.endsWith('_sha') ? 40 : 64)) ||
      !Number.isSafeInteger(elapsed_ms) || elapsed_ms < 1 || elapsed_ms > 180000) throw new Error('invalid memory proof');
  validateMemoryObservations(observations, {crossUID:true});
  const identity = Object.fromEntries(fields.map(key => [key,target[key]]));
  return Buffer.from(canonicalJSON({version:1, id:'SERVICE-0013', surface:'service', nonce, identity, seed,
    auth_mode:'host_local', elapsed_ms, cases, observations}) + '\n');
}

export function validateMemoryArtifact(bytes, row, report) {
  try {
    if (!Buffer.isBuffer(bytes) || bytes.length > 32768 || row.id !== 'SERVICE-0013' ||
        row.surface !== 'service' || row.status !== 'passed' || report.auth_mode !== 'host_local' ||
        report.seed !== seed || createHash('sha256').update(bytes).digest('hex') !== row.memory_proof_sha256) throw new Error();
    const proof = JSON.parse(bytes);
    if (!bytes.equals(memoryArtifact(report, row.memory_nonce, proof.elapsed_ms, proof.observations))) throw new Error();
  } catch {
    throw new Error('invalid SERVICE-0013 artifact');
  }
}
