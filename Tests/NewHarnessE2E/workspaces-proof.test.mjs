import assert from 'node:assert/strict';
import test from 'node:test';
import { parseWorkspaceOwnerProof, parseWorkspaceProof } from './workspaces-proof.mjs';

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

test('requires a separate successful proof of grant checks through publication and replay', () => {
  const binding = {
    type: 'workspace-binding', version: 1, revision: 6, settings_revision: 3, events: 7,
    inherited: true, foreign_denied: true, publication_denied: true, regrant_denied: true
  };
  const owner = [line(observation), passed].join('\n');
  const marker = '    workspace_binding_owner_proof_test.go:300: BINDING_PROOF ' + JSON.stringify(binding);
  const pass = '--- PASS: TestWorkspaceBindingOwnerProof (0.55s)';
  const parse = (...lines) => parseWorkspaceProof({ status: 0, stdout: lines.join('\n') });
  assert.deepEqual(parse(owner, marker, pass), { ...observation, provider_binding: binding });
  for (const lines of [[owner], [marker, pass], [owner, marker], [owner, pass], [owner, marker, marker, pass],
    [owner, marker, pass, pass], [owner, marker, pass.replace('PASS', 'SKIP')]]) assert.throws(() => parse(...lines));
  for (const changed of [marker.replace('binding_owner', 'service_owner'), marker.replace('{', '{"events":7,'),
    marker.replace('{', '{"secret":"private",'), marker.replace('"revision":6', '"revision":3'),
    ...['inherited', 'foreign_denied', 'publication_denied', 'regrant_denied'].map(field =>
      marker.replace('"' + field + '":true', '"' + field + '":false'))]) {
    assert.throws(() => parse(owner, changed, pass));
  }
});
