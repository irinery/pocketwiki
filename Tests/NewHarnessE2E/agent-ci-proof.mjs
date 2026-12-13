// Supplemental Linux evidence. Only the Darwin provider probe exercises the
// Wiki clients. Neither observation can be submitted as a gate report.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { readDependencyPins } from './dependency-pins.mjs';

const repo = 'irinery/pocketkernel';
const step = 'Sealed synthetic agent with two accounts in an offline namespace';
const expected = {
  type: 'codex-agent-fixture', version: 1, attested_accounts: 2, bindings: 2, receipts: 2,
  switched_in_flight: true, in_flight_binding_preserved: true, next_prompt_uses_new_binding: true,
  tampered_binding_spawns: 0, invalid_provider_spawns: 0, foreign_account_spawns: 0,
  unapproved_version_spawns: 0, mismatched_version_probes: 1, mismatched_version_agent_spawns: 0
};

function github(resource, log = false) {
  // Raw log bytes go only to the strict parser, never to the terminal.
  return execFileSync('gh', ['api', '--hostname', 'github.com', ...(log ? ['--allow-escape-sequences'] : []),
    'repos/' + repo + '/actions/' + resource], {
    timeout: 15_000, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']
  });
}

export function verifyAgentRun(runId, sha, api = github) {
  if (!Number.isSafeInteger(runId) || runId <= 0 || !/^[a-f0-9]{40}$/.test(sha)) throw new Error('invalid CI identity');
  const run = JSON.parse(api('runs/' + runId));
  if (run.id !== runId || run.head_sha !== sha || run.path !== '.github/workflows/runtime-e1.yml' ||
      run.head_repository?.full_name !== repo || run.event !== 'workflow_dispatch' ||
      run.status !== 'completed' || run.conclusion !== 'success' ||
      !Number.isSafeInteger(run.run_attempt) || run.run_attempt <= 0) throw new Error('unverified CI run');
  const { jobs, total_count } = JSON.parse(api('runs/' + runId + '/attempts/' + run.run_attempt + '/jobs'));
  if (!Array.isArray(jobs) || jobs.length !== total_count) throw new Error('incomplete CI jobs');
  const linux = jobs.filter(j => j.name === 'Go tests (ubuntu-latest)');
  const job = linux[0];
  const checks = job?.steps?.filter(s => s.name === step);
  if (linux.length !== 1 || !Number.isSafeInteger(job.id) || job.id < 1 || job.run_id !== runId ||
      job.run_attempt !== run.run_attempt || job.head_sha !== sha || job.conclusion !== 'success' ||
      checks?.length !== 1 || checks[0].conclusion !== 'success') throw new Error('unverified agent job');
  const raw = api('jobs/' + job.id + '/logs', true);
  const lines = raw.split(/\r?\n/).map(line => line.replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d+Z /, ''));
  for (const name of ['TestAgentFixtureSelectionBindingAndExecution', 'TestRigAttestorRejectsAmbiguousAndForgedIdentity']) {
    const outcomes = lines.filter(line => /^--- (PASS|SKIP|FAIL): (\w+) /.exec(line)?.[2] === name);
    if (outcomes.length !== 1 || !outcomes[0].startsWith('--- PASS: ')) throw new Error('missing agent test');
  }
  const hashes = lines.filter(line => line.startsWith('Synthetic agent SHA256 '));
  const digest = /^Synthetic agent SHA256 ([a-f0-9]{64})$/.exec(hashes[0])?.[1];
  const reports = lines.filter(line => line.includes('CODEX_AGENT_PROOF'));
  const frame = /^\s+codex_integration_test\.go:\d+: CODEX_AGENT_PROOF (\{.*\})$/.exec(reports[0])?.[1];
  if (!digest || hashes.length !== 1 || reports.length !== 1 || !frame) throw new Error('ambiguous agent evidence');
  const value = JSON.parse(frame);
  if (JSON.stringify(value) !== frame || !isDeepStrictEqual(value, expected)) throw new Error('invalid agent evidence');
  return { scenario: 'SERVICE-0003', status: 'partial', gate_passed: false, pocketkernel_sha: sha,
    run_id: runId, job_id: job.id, fixture_sha256: digest, observations: value };
}

const mixedExpected = { authenticated:true, absent_unavailable:true, mismatch_unavailable:true,
  inference:1, agent_spawns:0, bindings:3, receipts:3 };
const mixedMarker = 'MIXED_PROVIDER_PROOF status=authenticated absent=unavailable version=unavailable inference=1 agent_spawns=0 bindings=3 receipts=3';
const darwinStep = 'Root-provisioned synthetic agent with two accounts on Darwin';
const exactKeys = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const positive = value => Number.isSafeInteger(value) && value > 0;
const sha256 = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

// Validates the already-verified summary, never raw CI data.
export function validateAgentPlatforms(value, sha) {
  if (typeof sha !== 'string' || !/^[a-f0-9]{40}$/.test(sha) ||
      !exactKeys(value, ['version','pocketkernel_sha','run_id','run_attempt','linux','darwin','observations','mixed']) ||
      value.version !== 1 || value.pocketkernel_sha !== sha || !positive(value.run_id) || !positive(value.run_attempt) ||
      !exactKeys(value.linux, ['job_id','fixture_sha256']) || !exactKeys(value.darwin, ['job_id','fixture_sha256']) ||
      !positive(value.linux.job_id) || !positive(value.darwin.job_id) || value.linux.job_id === value.darwin.job_id ||
      !sha256(value.linux.fixture_sha256) || !sha256(value.darwin.fixture_sha256) ||
      !isDeepStrictEqual(value.observations, expected) || !isDeepStrictEqual(value.mixed, mixedExpected)) throw new Error('invalid platform evidence');
  return value;
}

function platformEvidence(raw, darwin) {
  if (typeof raw !== 'string') throw new Error('missing platform log');
  const lines = raw.split(/\r?\n/).map(line => line.replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d+Z /, ''));
  const tests = ['TestAgentFixtureSelectionBindingAndExecution','TestRigAttestorRejectsAmbiguousAndForgedIdentity',
    ...(darwin ? ['TestRigDarwinFixtureIdentity','TestRigRejectsMutablePath','TestOtherPlatformsFailClosed'] : [])];
  for (const name of tests) {
    const outcomes = lines.filter(line => /^--- (PASS|SKIP|FAIL): (\w+) /.exec(line)?.[2] === name);
    if (outcomes.length !== 1 || !outcomes[0].startsWith('--- PASS: ')) throw new Error('missing platform test');
  }
  const hashes = lines.filter(line => line.startsWith('Synthetic agent SHA256 '));
  const digest = /^Synthetic agent SHA256 ([a-f0-9]{64})$/.exec(hashes[0])?.[1];
  const reports = lines.filter(line => line.includes('CODEX_AGENT_PROOF'));
  const frame = /^\s+codex_integration_test\.go:\d+: CODEX_AGENT_PROOF (\{.*\})$/.exec(reports[0])?.[1];
  const mixed = lines.filter(line => line.includes('MIXED_PROVIDER_PROOF'));
  if (!digest || hashes.length !== 1 || reports.length !== 1 || !frame || mixed.length !== 1 ||
      /^\s+codex_integration_test\.go:\d+: (MIXED_PROVIDER_PROOF .*)$/.exec(mixed[0])?.[1] !== mixedMarker) throw new Error('ambiguous platform evidence');
  const value = JSON.parse(frame);
  if (JSON.stringify(value) !== frame || !isDeepStrictEqual(value, expected)) throw new Error('invalid platform observation');
  return {digest, value};
}

export function verifyAgentPlatforms(runId, sha, api = github) {
  if (!positive(runId) || typeof sha !== 'string' || !/^[a-f0-9]{40}$/.test(sha)) throw new Error('invalid CI identity');
  const run = JSON.parse(api('runs/' + runId));
  if (run.id !== runId || run.head_sha !== sha || run.path !== '.github/workflows/runtime-e1.yml' ||
      run.head_repository?.full_name !== repo || run.event !== 'workflow_dispatch' || run.status !== 'completed' ||
      run.conclusion !== 'success' || !positive(run.run_attempt)) throw new Error('unverified CI run');
  const {jobs, total_count} = JSON.parse(api('runs/' + runId + '/attempts/' + run.run_attempt + '/jobs'));
  if (!Array.isArray(jobs) || jobs.length !== total_count) throw new Error('incomplete CI jobs');
  const names = ['Go tests (ubuntu-latest)','Go tests (macos-latest)','cross-uid','cross-uid-darwin'];
  const selected = names.map(name => {
    const matches = jobs.filter(job => job.name === name);
    const job = matches[0];
    if (matches.length !== 1 || !positive(job.id) || job.run_id !== runId || job.run_attempt !== run.run_attempt ||
        job.head_sha !== sha || job.conclusion !== 'success') throw new Error('unverified platform job');
    return job;
  });
  if (new Set(selected.map(job => job.id)).size !== selected.length) throw new Error('duplicate platform job');
  for (const [job, name] of [[selected[0],step],[selected[3],darwinStep]]) {
    const matches = job.steps?.filter(item => item.name === name);
    if (matches?.length !== 1 || matches[0].conclusion !== 'success') throw new Error('unverified platform step');
  }
  const linux = platformEvidence(api('jobs/' + selected[0].id + '/logs', true), false);
  const darwin = platformEvidence(api('jobs/' + selected[3].id + '/logs', true), true);
  return validateAgentPlatforms({version:1,pocketkernel_sha:sha,run_id:runId,run_attempt:run.run_attempt,
    linux:{job_id:selected[0].id,fixture_sha256:linux.digest},darwin:{job_id:selected[3].id,fixture_sha256:darwin.digest},
    observations:linux.value,mixed:{...mixedExpected}}, sha);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const { pocketkernel } = await readDependencyPins(fileURLToPath(new URL('../../', import.meta.url)), 'E2');
    const both = process.argv[2] === '--both';
    const id = both ? process.argv[3] : process.argv[2];
    if (process.argv.length !== (both ? 4 : 3) || !/^[1-9]\d*$/.test(id ?? '')) throw new Error();
    console.log(JSON.stringify(both ? verifyAgentPlatforms(Number(id), pocketkernel) : verifyAgentRun(Number(id), pocketkernel)));
  } catch {
    console.error('Prova do agente indisponível ou incompatível com o pin E2 e o job de agente.');
    process.exitCode = 1;
  }
}
