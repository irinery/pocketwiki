import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import matrix from '../../docs/rfcs/new-harness/matriz-verificacao.json' with { type: 'json' };
import { aggregateReports } from './gate-aggregator.mjs';

const runner = fileURLToPath(new URL('./runner.mjs', import.meta.url));
const existingDirectory = fileURLToPath(new URL('.', import.meta.url));

function contract({ stage = 'E2', surface = 'service', retain = true, id = 'CONTRACT-00', evidence = false } = {}) {
  const args = [runner, '--stage', stage, '--surface', surface, '--report-dir', existingDirectory,
    '--only-service', id];
  if (evidence) args.push('--evidence-only');
  if (retain) args.push('--retain-workdir');
  return spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 5000 });
}

test('memória isolada aceita apenas a seleção E2 retida', () => {
  const id = 'SERVICE-0013';
  assert.match(contract({id}).stderr, /--retain-workdir exige um --report-dir novo/);
  assert.match(contract({id,stage:'E1'}).stderr, /--only-service exige E2/);
});

test('CONTRACT-00 isolado passa pelo parser e exige diretório novo', () => {
  // An existing directory stops preflight before any build or lane.
  const result = contract();
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--retain-workdir exige um --report-dir novo/);
});

test('seleção isolada mantém os guardas de etapa, superfície e retenção', () => {
  for (const options of [{ stage: 'E1' }, { surface: 'web' }, { retain: false }]) {
    const result = contract(options);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /--only-service exige E2, superfície service e --retain-workdir/);
  }
});

test('shard isolado não autoriza o gate cumulativo E2', () => {
  const sha = 'a'.repeat(40), digest = 'b'.repeat(64);
  const report = {
    version: '0.2.0', stage: 'E2', pocketwiki_sha: sha, pocketkernel_sha: sha, middlewareauth_sha: sha,
    schema_sha256: digest, fixture_sha256: digest, matrix_sha256: digest, seed: 20261102,
    auth_mode: 'host_local', exit_code: 0,
    cases: [{ id: 'CONTRACT-00', surface: 'service', status: 'passed', artifact_paths: ['e2-contract-00/junit.xml'] }]
  };
  assert.throws(() => aggregateReports('E2', [report], matrix), /missing required scenario\/surface pairs/);
});

test('evidência de diagnóstico exige seleção isolada E2 com retenção', () => {
  const run = options => contract({id:'SERVICE-0016', evidence:true, ...options});
  assert.match(run({}).stderr, /--retain-workdir exige um --report-dir novo/);
  for (const bad of [{stage:'E1'}, {surface:'web'}, {retain:false}]) {
    assert.match(run(bad).stderr, /--only-service exige E2/);
  }
  assert.match(run({id:'SERVICE-0013'}).stderr, /--evidence-only exige --only-service SERVICE-0016/);
});
