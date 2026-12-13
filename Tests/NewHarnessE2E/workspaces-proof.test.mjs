import assert from 'node:assert/strict';
import test from 'node:test';
import { parseWorkspaceOwnerProof } from './workspaces-proof.mjs';

const observation = {
  applied_events: 1, foreign_scope_denied: true, logical_lease_count: 2, overlap_denied: true,
  registration_count: 3, replayed_seq: 6, root_revocation_denied: true, settings_ledger_revision: 4,
  settings_revision: 1, snapshot_as_of_seq: 5, snapshot_pages: 4, snapshot_revision: 5,
  type: 'workspaces-owner-ledger', version: 2, physical_roots: 3, missing_handles_denied: true,
  replacement_denied: true, commit_swap_denied: true, publication_swap_denied: true
};
const line = (value) => `    workspace_service_owner_proof_test.go:500: WORKSPACES_PROOF ${JSON.stringify(value)}`;
const passed = '--- PASS: TestWorkspaceServiceOwnerProof (0.07s)';

test('reads a complete workspace owner observation from a successful test', () => {
  assert.deepEqual(parseWorkspaceOwnerProof({ status: 0, stdout: `${line(observation)}\n${passed}\nPASS\n` }), observation);
});

test('rejects skipped, failed, duplicate, malformed and overclaiming workspace evidence', () => {
  for (const patch of [{ version: 1 }, { physical_roots: 2 }, { missing_handles_denied: false }, { replacement_denied: false },
    { commit_swap_denied: false }, { publication_swap_denied: false }, { absolute_path: 'private' }]) {
    assert.throws(() => parseWorkspaceOwnerProof({ status: 0, stdout: `${line({ ...observation, ...patch })}\n${passed}` }));
  }
  for (const output of [
    { status: 0, stdout: `--- SKIP: TestWorkspaceServiceOwnerProof (0.00s)\n${line(observation)}` },
    { status: 1, stdout: `${line(observation)}\n${passed}` },
    { status: 0, stdout: `${line(observation)}\n${line(observation)}\n${passed}` },
    { status: 0, stdout: `${line({ ...observation, logical_lease_count: 0 })}\n${passed}` },
    { status: 0, stdout: `${line({ ...observation, service_0007: true })}\n${passed}` },
    { status: 0, stdout: `${line(observation).slice(0, -1)}\n${passed}` }
  ]) assert.throws(() => parseWorkspaceOwnerProof(output));
});
