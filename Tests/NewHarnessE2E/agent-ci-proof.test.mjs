import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyAgentRun, verifyAgentPlatforms, validateAgentPlatforms } from './agent-ci-proof.mjs';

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

const darwinStep = 'Root-provisioned synthetic agent with two accounts on Darwin';
const mixedLine = '    codex_integration_test.go:3: MIXED_PROVIDER_PROOF status=authenticated absent=unavailable version=unavailable inference=1 agent_spawns=0 bindings=3 receipts=3';
const darwinTests = ['TestRigDarwinFixtureIdentity', 'TestRigRejectsMutablePath','TestOtherPlatformsFailClosed'];
const platformLog = log + '\n' + mixedLine;
const darwinLog = platformLog + '\n' + darwinTests.map(name => `--- PASS: ${name} (0.01s)`).join('\n');
function platformFixture() {
  const jobs = [job,
    { ...job, id:457, name:'Go tests (macos-latest)', steps:[] },
    { ...job, id:458, name:'cross-uid', steps:[] },
    { ...job, id:459, name:'cross-uid-darwin', steps:[{name:darwinStep,conclusion:'success'}] }];
  const response = { 'runs/123':JSON.stringify(run), 'runs/123/attempts/2/jobs':JSON.stringify({jobs,total_count:jobs.length}),
    'jobs/456/logs':platformLog, 'jobs/459/logs':darwinLog };
  return {jobs,response};
}
function verifyBoth(f=platformFixture()) {return verifyAgentPlatforms(123,sha,key=>f.response[key]);}
test('accepts only both platforms on the same completed four-job attempt',()=>{
  const value=verifyBoth();assert.equal(value.run_attempt,2);assert.deepEqual(value.linux,{job_id:456,fixture_sha256:'b'.repeat(64)});assert.deepEqual(value.darwin,{job_id:459,fixture_sha256:'b'.repeat(64)});
  assert.deepEqual(value.mixed,{authenticated:true,absent_unavailable:true,mismatch_unavailable:true,inference:1,agent_spawns:0,bindings:3,receipts:3});
  assert.deepEqual(validateAgentPlatforms(value,sha),value);
  for(const name of ['Go tests (macos-latest)','cross-uid','cross-uid-darwin']) {
    const f=platformFixture();f.jobs.splice(f.jobs.findIndex(j=>j.name===name),1);f.response['runs/123/attempts/2/jobs']=JSON.stringify({jobs:f.jobs,total_count:f.jobs.length});assert.throws(()=>verifyBoth(f));
  }
  for(const patch of [{head_sha:'d'.repeat(40)},{run_attempt:1},{conclusion:'failure'}]) {
    const f=platformFixture();Object.assign(f.jobs[3],patch);f.response['runs/123/attempts/2/jobs']=JSON.stringify({jobs:f.jobs,total_count:4});assert.throws(()=>verifyBoth(f));
  }
});
test('rejects altered, missing, duplicate, skipped and forged platform observations',()=>{
  for(const output of ['',darwinLog.replace(mixedLine, mixedLine.slice(mixedLine.indexOf('MIXED_PROVIDER_PROOF'))),darwinLog.replace('TestRigDarwinFixtureIdentity','Other'),darwinLog.replace('PASS: TestRigRejectsMutablePath','SKIP: TestRigRejectsMutablePath'),darwinLog+'\n'+mixedLine,darwinLog.replace('agent_spawns=0','agent_spawns=1'),darwinLog.replace('MIXED_PROVIDER_PROOF','prefix MIXED_PROVIDER_PROOF'),darwinLog.replace('CODEX_AGENT_PROOF','OTHER_PROOF'),darwinLog.replace('Synthetic agent SHA256','Different SHA256')]) {const f=platformFixture();f.response['jobs/459/logs']=output;assert.throws(()=>verifyBoth(f));}
  const valid=verifyBoth();for(const invalid of [{...valid,pocketkernel_sha:'a'.repeat(40)},{...valid,extra:true},{...valid,run_attempt:0},{...valid,linux:{...valid.linux,extra:true}},{...valid,mixed:{...valid.mixed,agent_spawns:1}},{...valid,observations:{...valid.observations,bindings:3}}]) assert.throws(()=>validateAgentPlatforms(invalid,sha));
});
