import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

const observation = Object.freeze({
  type: 'workspaces-owner-ledger',
  version: 2,
  physical_roots: 3,
  missing_handles_denied: true,
  replacement_denied: true,
  commit_swap_denied: true,
  publication_swap_denied: true,
  registration_count: 3,
  settings_revision: 1,
  settings_ledger_revision: 4,
  logical_lease_count: 2,
  snapshot_pages: 4,
  snapshot_revision: 5,
  snapshot_as_of_seq: 5,
  replayed_seq: 6,
  applied_events: 1,
  root_revocation_denied: true,
  foreign_scope_denied: true,
  overlap_denied: true
});

// These values describe the scoped Unix owner proof. The physical checks
// cover project leases. Git worktrees have separate safety requirements.
export function validateWorkspaceOwnerObservation(value) {
  if (!isDeepStrictEqual(value, observation)) throw new Error('invalid workspace owner observation');
  return value;
}

function passedExactlyOnce(lines, testName) {
  const outcomes = lines.flatMap(line => {
    const match = /^--- (PASS|SKIP|FAIL): (\w+) \(\d+(?:\.\d+)?s\)$/.exec(line);
    return match?.[2] === testName ? [match[1]] : [];
  });
  return outcomes.length === 1 && outcomes[0] === 'PASS';
}

export function parseWorkspaceOwnerProof({ status, stdout, error } = {}) {
  if (status !== 0 || error || typeof stdout !== 'string' || Buffer.byteLength(stdout) > 65_536) {
    throw new Error('workspace owner test did not pass');
  }
  const lines = stdout.split(/\r?\n/);
  const reports = lines.filter((line) => line.includes('WORKSPACES_PROOF'));
  const frame = /^\s+workspace_service_owner_proof_test\.go:\d+: WORKSPACES_PROOF (\{[^\r\n]*\})$/.exec(reports[0] || '');
  if (reports.length !== 1 || !frame || !passedExactlyOnce(lines, 'TestWorkspaceServiceOwnerProof')) {
    throw new Error('missing or ambiguous workspace owner proof');
  }
  let parsed;
  try { parsed = JSON.parse(frame[1]); }
  catch { throw new Error('invalid workspace owner observation'); }
  if (JSON.stringify(parsed) !== frame[1]) throw new Error('noncanonical workspace owner observation');
  return validateWorkspaceOwnerObservation(parsed);
}

const binding = Object.freeze({
  type: 'workspace-binding', version: 1, revision: 6, settings_revision: 3, events: 7,
  inherited: true, foreign_denied: true, publication_denied: true, regrant_denied: true
});

// The binding proof uses a second, fresh ledger and its own revision sequence.
// Require the exact sanitized frame. Duplicate keys and additional fields fail.
export function parseWorkspaceProof(result) {
  const owner = parseWorkspaceOwnerProof(result);
  const lines = result.stdout.split(/\r?\n/);
  const frames = lines.filter(line => line.includes('BINDING_PROOF'));
  const match = /^\s+workspace_binding_owner_proof_test\.go:\d+: BINDING_PROOF (\{[^\r\n]*\})$/.exec(frames[0] || '');
  if (frames.length !== 1 || match?.[1] !== JSON.stringify(binding) ||
      !passedExactlyOnce(lines, 'TestWorkspaceBindingOwnerProof')) {
    throw new Error('missing or invalid workspace binding proof');
  }
  return { ...owner, provider_binding: binding };
}

const cases = {
  '01-01': ['git'],
  '01-02': ['git'],
  '01-03': ['git', 'owner'],
  '01-04': ['git', 'owner', 'provider_binding'],
  '01-05': ['r1']
};

const gitProof = Object.freeze({
  leases: 2, events: 2, failed: 1, succeeded: 2, held: 0, replay: true,
  overlap_denied: true, hooks: 0, recovered: true, inventory: 2
});

const r1Proof = nonce => ({
  proof: { nonce, pages: 3, projects: 2, leases: 1, buffered: 1, applied: 1,
    duplicates: 1, foreign_denied: 2, final_match: true },
  reopened: true
});

const hex = (value, length) => typeof value === 'string' && value.length === length && /^[a-f0-9]+$/.test(value);

function readExactMarker(lines, marker, name, pattern, expected) {
  const markers = lines.filter(line => line.includes(marker));
  if (markers.length !== 1 || !passedExactlyOnce(lines, name) ||
      pattern.exec(markers[0])?.[1] !== JSON.stringify(expected)) {
    throw new Error('missing or invalid workspace service marker');
  }
  // Return only the fixed fields proven by the exact frame, never raw logs.
  return structuredClone(expected);
}

export function parseWorkspaceServiceObservations(result, nonce) {
  if (!hex(nonce, 32)) throw new Error('invalid workspace service nonce');
  const { provider_binding, ...owner } = parseWorkspaceProof(result);
  const lines = result.stdout.split(/\r?\n/);
  const r1 = readExactMarker(lines, 'WORKSPACE_R1_PROOF', 'TestWorkspaceR1OwnerFlow',
    /^ +workspace_r1_client_test\.go:[1-9]\d*: WORKSPACE_R1_PROOF (\{[^\r\n]*\})$/, r1Proof(nonce));
  const git = readExactMarker(lines, 'GIT_PROOF', 'TestGuardedWorktreePreparation',
    /^ +worktree_candidate_test\.go:[1-9]\d*: GIT_PROOF (\{[^\r\n]*\})$/, gitProof);
  return { cases: structuredClone(cases), owner, provider_binding: structuredClone(provider_binding), r1, git };
}

export function validateWorkspacesArtifact(bytes, result, report) {
  const nonce = result?.workspaces_nonce;
  if (!Buffer.isBuffer(bytes) || bytes.length > 32_768 || !hex(nonce, 32) ||
      createHash('sha256').update(bytes).digest('hex') !== result.workspaces_proof_sha256) {
    throw new Error('invalid workspaces artifact digest or nonce');
  }
  let proof;
  try { proof = JSON.parse(bytes); } catch { throw new Error('invalid workspaces artifact JSON'); }

  const keys = ['pocketwiki_sha', 'pocketkernel_sha', 'middlewareauth_sha', 'schema_sha256', 'fixture_sha256', 'matrix_sha256'];
  const identity = Object.fromEntries(keys.map(key => [key, report?.[key]]));
  const envelope = { version: 1, id: 'SERVICE-0007', nonce, identity, auth_mode: 'host_local', seed: 20261102,
    observations: proof?.observations };
  if (!keys.every(key => hex(identity[key], key.endsWith('_sha256') ? 64 : 40)) ||
      report.auth_mode !== envelope.auth_mode || report.seed !== envelope.seed ||
      !isDeepStrictEqual(proof, envelope) || !bytes.equals(Buffer.from(JSON.stringify(proof) + '\n'))) {
    throw new Error('invalid workspaces artifact identity or encoding');
  }
  if (!isDeepStrictEqual(proof.observations, {
    cases, owner: observation, provider_binding: binding, r1: r1Proof(nonce), git: gitProof
  })) {
    throw new Error('SERVICE-0007: observações incompletas ou divergentes');
  }
}
