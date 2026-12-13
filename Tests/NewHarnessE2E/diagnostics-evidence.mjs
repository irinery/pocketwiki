import { createHash } from 'node:crypto';
import { DEFAULT_FIXTURE_SEED as seed } from '../Harness/runtime/fixture-identities.mjs';
import { darwinBridgeSHA256 } from './dependency-pins.mjs';
import { validateDiagnosticsObservations } from './diagnostics-observations.mjs';
import { canonicalJSON } from './replay-proof.mjs';

const identityKeys = ['pocketwiki_sha', 'pocketkernel_sha', 'middlewareauth_sha', 'fixture_sha256', 'matrix_sha256', 'schema_sha256'];
const hex = (s, length) => typeof s === 'string' && s.length === length && /^[0-9a-f]+$/.test(s);
const scenario = 'SERVICE-0016';

// Bind each RFC case to the checked observations. V1 exercises omission;
// exporting negotiated logs is deliberately outside this evidence.
const case_proofs = {
  '01-01': ['bridge_status', 'bridge_bootstrap', 'replay'],
  '01-02': ['capability_status', 'major_error', 'negotiation', 'legacy_status'],
  '01-03': ['v1_isolation', 'byte_limit', 'unsupported_logs_excluded', 'requested_logs_marked_truncated'],
  '01-04': ['client_preview', 'snapshot_query', 'export_command', 'export_hash', 'export_size', 'guarded_export'],
  '01-05': ['r1_stream', 'r1_client', 'r1_inventory', 'recovered_export_after_restart', 'export_expiry_boundary_checked']
};

function checkedIdentity(target, nonce, elapsed_ms, observations) {
  if (!hex(nonce, 32) || !Number.isSafeInteger(elapsed_ms) || elapsed_ms < 1 || elapsed_ms > 180000 ||
      !identityKeys.every(key => hex(target?.[key], key.endsWith('_sha') ? 40 : 64))) {
    throw new Error('invalid diagnostics evidence binding');
  }
  const identity = Object.fromEntries(identityKeys.map(key => [key, target[key]]));
  validateDiagnosticsObservations(observations, {
    kernelSHA:identity.pocketkernel_sha, binarySHA256:darwinBridgeSHA256, immutableExecutable:true
  });
  return identity;
}

export function diagnosticsArtifact(target, nonce, elapsed_ms, observations) {
  const identity = checkedIdentity(target, nonce, elapsed_ms, observations);
  const proof = {version:3, scenario, status:'partial', gate_passed:false, auth_mode:'host_local',
    seed, identity, nonce, elapsed_ms, case_proofs, observations};
  return Buffer.from(canonicalJSON(proof) + '\n');
}

// The nonce and digest come from the producer before reopening the file.
// Never import a CaseResult, the older partial CLI output or a self-selected pin.
export function validateDiagnosticsArtifact(bytes, {identity, nonce, sha256}) {
  try {
    if (!Buffer.isBuffer(bytes) || bytes.length > 16384 || !hex(sha256, 64) ||
        createHash('sha256').update(bytes).digest('hex') !== sha256) throw new Error();
    const value = JSON.parse(bytes);
    if (!bytes.equals(diagnosticsArtifact(identity, nonce, value.elapsed_ms, value.observations))) throw new Error();
    return {scenario, status:'partial', gate_passed:false, cross_uid:true, report_sha256:sha256};
  } catch {
    throw new Error('invalid SERVICE-0016 artifact');
  }
}

// Separate v1 service evidence; the partial v3 format is never promoted.
export function diagnosticsServiceArtifact(target, nonce, elapsed_ms, observations) {
  const identity = checkedIdentity(target, nonce, elapsed_ms, observations);
  return Buffer.from(canonicalJSON({version:1, id:scenario, surface:'service', protocol:'1.0', nonce,
    identity, seed, auth_mode:'host_local', elapsed_ms, cases:case_proofs, observations}) + '\n');
}

export function validateDiagnosticsServiceArtifact(bytes, row, report) {
  try {
    if (!Buffer.isBuffer(bytes) || bytes.length > 32768 || row.id !== scenario ||
        row.surface !== 'service' || row.status !== 'passed' || report.auth_mode !== 'host_local' ||
        report.seed !== seed || !hex(row.diagnostics_proof_sha256, 64) ||
        createHash('sha256').update(bytes).digest('hex') !== row.diagnostics_proof_sha256) throw new Error();
    const proof = JSON.parse(bytes);
    if (!bytes.equals(diagnosticsServiceArtifact(report, row.diagnostics_nonce, proof.elapsed_ms, proof.observations))) throw new Error();
  } catch {
    throw new Error('invalid SERVICE-0016 artifact');
  }
}
