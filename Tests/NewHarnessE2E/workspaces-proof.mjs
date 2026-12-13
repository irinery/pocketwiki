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

export function parseWorkspaceOwnerProof({ status, stdout } = {}) {
  if (status !== 0 || typeof stdout !== 'string' || Buffer.byteLength(stdout) > 65_536) {
    throw new Error('workspace owner test did not pass');
  }
  const lines = stdout.split(/\r?\n/);
  const reports = lines.filter((line) => line.includes('WORKSPACES_PROOF'));
  const passed = lines.filter((line) => /^--- PASS: TestWorkspaceServiceOwnerProof \(\d+(?:\.\d+)?s\)$/.test(line));
  const frame = /^\s+workspace_service_owner_proof_test\.go:\d+: WORKSPACES_PROOF (\{[^\r\n]*\})$/.exec(reports[0] || '');
  if (passed.length !== 1 || reports.length !== 1 || !frame) throw new Error('missing or ambiguous workspace owner proof');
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
  const passed = lines.filter(line => /^--- PASS: TestWorkspaceBindingOwnerProof \(\d+(?:\.\d+)?s\)$/.test(line));
  const match = /^\s+workspace_binding_owner_proof_test\.go:\d+: BINDING_PROOF (\{[^\r\n]*\})$/.exec(frames[0] || '');
  if (frames.length !== 1 || passed.length !== 1 || match?.[1] !== JSON.stringify(binding)) {
    throw new Error('missing or invalid workspace binding proof');
  }
  return { ...owner, provider_binding: binding };
}
