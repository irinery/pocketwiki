import { isDeepStrictEqual } from 'node:util';

const observation = Object.freeze({
  type: 'workspaces-owner-ledger',
  version: 1,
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

// These values describe the scoped Unix owner proof. The candidate prepares
// logical leases only, so this observation cannot satisfy SERVICE-0007.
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
