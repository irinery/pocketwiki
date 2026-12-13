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

if (import.meta.main) {
  try {
    const { pocketkernel } = await readDependencyPins(fileURLToPath(new URL('../../', import.meta.url)), 'E2');
    if (process.argv.length !== 3 || !/^[1-9]\d*$/.test(process.argv[2])) throw new Error();
    console.log(JSON.stringify(verifyAgentRun(Number(process.argv[2]), pocketkernel)));
  } catch {
    console.error('Prova Linux indisponível ou incompatível com o pin E2 e o job de agente.');
    process.exitCode = 1;
  }
}
