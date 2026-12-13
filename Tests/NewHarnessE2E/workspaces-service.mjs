import { runGoService } from './go-service.mjs';
import { parseWorkspaceServiceObservations } from './workspaces-proof.mjs';

const expected = {
  'harness/datastore': ['TestWorkspaceServiceOwnerProof', 'TestWorkspaceBindingOwnerProof', 'TestWorkspaceR1OwnerFlow'],
  'harness/workspaces': ['TestGuardedWorktreePreparation', 'TestPhysicalRootCandidate', 'TestSettingsBindingCandidate',
    'TestSettingsLedgerRejectsBaseBranchSchemaDivergence',
    ...['ascii_121', 'utf8_121', 'schema_4096', 'reset_rejects_ignored_patch']
      .map(name => 'TestSettingsLedgerRejectsBaseBranchSchemaDivergence/' + name),
    'TestSettingsLedgerBindingAuthorityAndConcurrentCAS', 'TestProjectPrepareBindingAuthorityAcrossReaders',
    ...['revocation_blocks_active_settings_before_new_lease', 'reset_keeps_historical_boundary_while_authorized',
      'regrant_cannot_revive_frozen_binding'].map(name => 'TestProjectPrepareBindingAuthorityAcrossReaders/' + name)],
  'harness/providers': ['TestProviderReplayLookupUsesIndex']
};

export function runWorkspacesService(options) {
  return runGoService(options, { id: 'SERVICE-0007', name: 'workspaces', expected, tag: 'nhworkspaces',
    nonceKey: 'PK_WORKSPACE_NONCE', proofKey: 'NH_WORKSPACES_PROOF', parse: parseWorkspaceServiceObservations });
}
