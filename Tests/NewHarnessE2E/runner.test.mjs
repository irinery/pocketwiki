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

test('diagnóstico regular exige o mesmo isolamento da coleta parcial', () => {
  const id = 'SERVICE-0016';
  assert.match(contract({id}).stderr, /--retain-workdir exige um --report-dir novo/);
  for (const options of [{stage:'E1'}, {surface:'macos'}, {retain:false}]) {
    assert.match(contract({id,...options}).stderr, /--only-service exige E2/);
  }
});

test('resumo do E2 publica apenas JUnit exato dos casos aprovados', async () => {
  const { verifiedJUnit } = await import('./gate-aggregator.mjs');
  const rows = [{key:'SERVICE-0016/service', status:'passed'}];
  const xml = '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<testsuite name="NH-TEST E2/service" tests="1" failures="0" errors="0" skipped="0">\n' +
    '  <testcase classname="NH-TEST.service" name="SERVICE-0016"></testcase>\n</testsuite>\n';
  assert.equal(verifiedJUnit(Buffer.from(xml), rows), xml);
  for (const bad of [xml.replace('skipped="0"', 'skipped="1"'), xml + 'sentinela',
    xml.replace('</testcase>', '<system-out>sentinela</system-out></testcase>')]) {
    assert.throws(() => verifiedJUnit(Buffer.from(bad), rows), /unexpected E2 JUnit/);
  }
  assert.throws(() => verifiedJUnit(Buffer.from(xml), [{...rows[0],status:'skipped'}]));
  assert.throws(() => verifiedJUnit(Buffer.from(xml), [{...rows[0],key:'SERVICE-0016/web'}]));
});

test('cópia do gate só inclui nomes públicos do rig', async () => {
  const { reviewPath } = await import('./e2-review.mjs');
  for (const name of ['e2-service-0016/diagnostics-service.json', 'e2-contract-00/contract-09.log',
    'e2-web/ui-0002-web/runtime-replay-trace.zip', 'e2-macos/e2-macos.junit.xml']) assert.ok(reviewPath(name));
  for (const name of ['e2-web/sentinela.log','e2-web/../legacy-web.log','e2-macos/host.log',
    'e2-web/ui-0002-web/arquivo-privado.png','e2-web/legacy-web.log\n','/tmp/e2-web/legacy-web.png']) assert.ok(!reviewPath(name));
});
