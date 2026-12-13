import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyAgentRun } from './agent-ci-proof.mjs';

const sha = 'c'.repeat(40);
const run = { id: 123, head_sha: sha, path: '.github/workflows/runtime-e1.yml', event: 'workflow_dispatch',
  head_repository: { full_name: 'irinery/pocketkernel' }, status: 'completed', conclusion: 'success', run_attempt: 2 };
const job = { id: 456, run_id: 123, head_sha: sha, run_attempt: 2, name: 'Go tests (ubuntu-latest)', conclusion: 'success',
  steps: [{ name: 'Sealed synthetic agent with two accounts in an offline namespace', conclusion: 'success' }] };
const counts = { type: 'codex-agent-fixture', version: 1, attested_accounts: 2, bindings: 2, receipts: 2,
  switched_in_flight: true, in_flight_binding_preserved: true, next_prompt_uses_new_binding: true,
  tampered_binding_spawns: 0, invalid_provider_spawns: 0, foreign_account_spawns: 0,
  unapproved_version_spawns: 0, mismatched_version_probes: 1, mismatched_version_agent_spawns: 0 };
const log = ['Synthetic agent SHA256 ' + 'b'.repeat(64), '    codex_integration_test.go:2: CODEX_AGENT_PROOF ' + JSON.stringify(counts),
  '--- PASS: TestAgentFixtureSelectionBindingAndExecution (0.02s)', '--- PASS: TestRigAttestorRejectsAmbiguousAndForgedIdentity (0.00s)']
  .map(line => '2026-12-13T03:00:00.1234567Z ' + line).join('\n');
function verify({ runPatch, jobPatch, output = log } = {}) {
  const responses = { 'runs/123': JSON.stringify({ ...run, ...runPatch }),
    'runs/123/attempts/2/jobs': JSON.stringify({ jobs: [{ ...job, ...jobPatch }], total_count: 1 }), 'jobs/456/logs': output };
  return verifyAgentRun(123, sha, key => responses[key]);
}
test('requires the pinned manual run and matching successful Linux job and step', () => {
  assert.deepEqual(verify().observations, counts);
  assert.equal(verify().gate_passed, false);
  for (const runPatch of [{ head_sha: 'b'.repeat(40) }, { head_repository: {} }, { conclusion: 'failure' },
    { event: 'pull_request' }, { path: 'other' }, { run_attempt: 1 }]) assert.throws(() => verify({ runPatch }));
  for (const jobPatch of [{ run_id: 124 }, { head_sha: 'd'.repeat(40) }, { run_attempt: 1 }, { steps: [] },
    { steps: [{ ...job.steps[0], conclusion: 'skipped' }] }]) assert.throws(() => verify({ jobPatch }));
});
test('rejects duplicate, missing, skipped or overclaiming agent evidence', () => {
  for (const output of ['', log + '\n' + log, log.replace('PASS', 'SKIP'), log.replace('Synthetic', 'Other'),
    log.replace('"bindings":2', '"bindings":1,"bindings":2'), log.replace('"bindings":2', '"bindings":2,"raw":"private"'),
    log.replace('"invalid_provider_spawns":0', '"invalid_provider_spawns":1')]) assert.throws(() => verify({ output }));
});
