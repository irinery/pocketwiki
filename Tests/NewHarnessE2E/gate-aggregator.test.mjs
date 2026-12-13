import test from 'node:test';
import { replayProofSHA256, canonicalJSON } from './replay-proof.mjs';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { appendFile, chmod, link, mkdtemp, mkdir, open, readFile, realpath, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import matrix from '../../docs/rfcs/new-harness/matriz-verificacao.json' with { type: 'json' };
import { auditE2Group, aggregateReportFiles, aggregateReports, targetIdentity, assertSameIdentity, assertPinnedDependencies, fixtureDigest, readVerifiedServiceProof } from './gate-aggregator.mjs';

const sha1 = 'a'.repeat(40);
const sha256 = 'b'.repeat(64);
const identity = {
  version: '0.2.0', stage: 'E0',
  pocketwiki_sha: sha1, pocketkernel_sha: 'c'.repeat(40), middlewareauth_sha: 'd'.repeat(40),
  schema_sha256: sha256, fixture_sha256: 'c'.repeat(64), matrix_sha256: 'd'.repeat(64),
  seed: 20261102, auth_mode: 'host_local', exit_code: 0
};
function reports() {
  return [
    { ...identity, cases: [{ id: 'CONTRACT-00', surface: 'service', status: 'passed', artifact_paths: ['service/junit.xml'] }] },
    { ...identity, cases: [{ id: 'LEGACY-00', surface: 'web', status: 'passed', artifact_paths: ['web/trace.zip'] }] },
    { ...identity, cases: [{ id: 'LEGACY-00', surface: 'macos', status: 'passed', artifact_paths: ['macos/junit.xml'] }] }
  ];
}

test('E0 aggregator emits gate_passed only for the complete required matrix', () => {
  const result = aggregateReports('E0', reports(), matrix);
  assert.equal(result.gate_passed, true);
  assert.equal(result.cases.length, 3);
});

test('aggregator rejects a missing surface pair', () => {
  assert.throws(() => aggregateReports('E0', reports().slice(0, 2), matrix), /missing required/);
});

test('aggregator rejects failed, skipped, duplicate and unexpected cases', () => {
  for (const status of ['failed', 'skipped']) {
    const input = reports(); input[0].cases[0].status = status;
    assert.throws(() => aggregateReports('E0', input, matrix), /not passed/);
  }
  const input = reports(); input.push(structuredClone(input[0]));
  assert.throws(() => aggregateReports('E0', input, matrix), /duplicate/);
  const unexpected = reports(); unexpected[0].cases[0].surface = 'macos';
  assert.throws(() => aggregateReports('E0', unexpected, matrix), /unexpected/);
});

test('aggregator rejects divergent SHAs, hashes and forbidden authentication modes', () => {
  const shaMismatch = reports(); shaMismatch[1].pocketkernel_sha = 'f'.repeat(40);
  assert.throws(() => aggregateReports('E0', shaMismatch, matrix), /divergent pocketkernel_sha/);
  const digestMismatch = reports(); digestMismatch[2].fixture_sha256 = 'f'.repeat(64);
  assert.throws(() => aggregateReports('E0', digestMismatch, matrix), /divergent fixture_sha256/);
  const auth = reports(); auth[2].auth_mode = 'fixture';
  assert.throws(() => aggregateReports('E0', auth, matrix), /divergent auth_mode/);
  const seed = reports(); seed[2].seed += 1;
  assert.throws(() => aggregateReports('E0', seed, matrix), /divergent seed/);
  const invalidSeed = reports(); invalidSeed[2].seed = Number.MAX_SAFE_INTEGER + 1;
  assert.throws(() => aggregateReports('E0', invalidSeed, matrix), /invalid or missing seed/);
  const forbiddenAuth = reports(); forbiddenAuth[2].auth_mode = 'real';
  assert.throws(() => aggregateReports('E0', forbiddenAuth, matrix), /divergent auth_mode/);
});

test('aggregator rejects a non-zero shard exit and unsafe artifacts', () => {
  const failed = reports(); failed[0].exit_code = 2;
  assert.throws(() => aggregateReports('E0', failed, matrix), /exit_code/);
  const unsafe = reports(); unsafe[0].cases[0].artifact_paths = ['/tmp/junit.xml'];
  assert.throws(() => aggregateReports('E0', unsafe, matrix), /safe relative/);
  const traversal = reports(); traversal[0].cases[0].artifact_paths = ['service/../secret.log'];
  assert.throws(() => aggregateReports('E0', traversal, matrix), /safe relative/);
  const emptyArtifacts = reports(); emptyArtifacts[0].cases[0].artifact_paths = [];
  assert.throws(() => aggregateReports('E0', emptyArtifacts, matrix), /safe relative/);
  const invalidPair = reports(); invalidPair[0].cases[0].id = '';
  assert.throws(() => aggregateReports('E0', invalidPair, matrix), /invalid case identity/);
});

test('file aggregator requires real artifacts contained in each report directory', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'nh-gate-aggregator-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = [];
  for (const [index, report] of reports().entries()) {
    const directory = path.join(root, 'shard-' + index);
    await mkdir(path.join(directory, 'artifacts'), { recursive: true });
    report.cases[0].artifact_paths = ['artifacts/result.txt'];
    await writeFile(path.join(directory, 'artifacts/result.txt'), 'redacted evidence\n');
    const reportPath = path.join(directory, 'report.json');
    await writeFile(reportPath, JSON.stringify(report));
    files.push(reportPath);
  }
  assert.equal((await aggregateReportFiles('E0', files, identity)).gate_passed, true);
  await assert.rejects(() => aggregateReportFiles('E0', files), /target build identity/);
  for (const field of ['pocketwiki_sha', 'pocketkernel_sha', 'middlewareauth_sha', 'schema_sha256', 'fixture_sha256', 'matrix_sha256']) {
    const target = { ...identity, [field]: 'f'.repeat(identity[field].length) };
    await assert.rejects(() => aggregateReportFiles('E0', files, target), new RegExp('target build mismatch: ' + field));
  }


  const missing = path.join(path.dirname(files[0]), 'missing.json');
  const missingReport = reports()[0];
  missingReport.cases[0].artifact_paths = ['artifacts/missing.txt'];
  await writeFile(missing, JSON.stringify(missingReport));
  await assert.rejects(() => aggregateReportFiles('E0', [missing, ...files.slice(1)], identity), /artifact does not exist/);

  const outside = path.join(root, 'outside.txt');
  await writeFile(outside, 'must not be accepted');
  const linked = path.join(path.dirname(files[0]), 'artifacts', 'outside.txt');
  await symlink(outside, linked);
  const linkedReport = reports()[0];
  linkedReport.cases[0].artifact_paths = ['artifacts/outside.txt'];
  const linkedPath = path.join(path.dirname(files[0]), 'linked.json');
  await writeFile(linkedPath, JSON.stringify(linkedReport));
  await assert.rejects(() => aggregateReportFiles('E0', [linkedPath, ...files.slice(1)], identity), /artifact must be a regular file inside/);
});

test('target identity hashes real checkout files and rejects wrong or dirty checkouts', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'nh-target-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repos = ['wiki', 'kernel', 'middleware'].map((name) => path.join(root, name));
  for (const repo of repos) {
    await mkdir(repo);
    execFileSync('git', ['init', '-q', repo]);
    await writeFile(path.join(repo, 'tracked'), path.basename(repo));
  }
  const files = [
    'src/harness/contracts/corpus-v1.json', 'src/harness/contracts/operation-registry.json',
    'Tests/Harness/nh00-acceptance-regressions.json', 'docs/rfcs/new-harness/manifest.json',
    'src/harness/contracts/harness-v1.schema.json', 'docs/rfcs/new-harness/matriz-verificacao.json'
  ];
  for (const file of files) {
    await mkdir(path.dirname(path.join(repos[0], file)), { recursive: true });
    await writeFile(path.join(repos[0], file), file);
  }
  await writeFile(path.join(repos[0], 'docs/rfcs/new-harness/fixture-hashes-v1.json'), JSON.stringify({ version: 1, stages: { E0: files.slice(0, 4), E1: ['src/harness/contracts/harness-v1.schema.json'] } }));
  for (const repo of repos) {
    execFileSync('git', ['-C', repo, 'add', '.']);
    execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture']);
  }
  const sha = execFileSync('git', ['-C', repos[0], 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const actual = await targetIdentity(...repos, sha, 'E0');
  assert.equal(actual.pocketwiki_sha, sha);
  assert.match(actual.fixture_sha256, /^[a-f0-9]{64}$/);
  // A clean checkout can contain untracked files; these must not become fixtures.
  await writeFile(path.join(repos[0], 'untracked-fixture'), 'unversioned');
  execFileSync('git', ['-C', repos[0], 'rm', '--cached', files[0]]);
  execFileSync('git', ['-C', repos[0], '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'remove fixture']);
  const untrackedSHA = execFileSync('git', ['-C', repos[0], 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  await assert.rejects(() => targetIdentity(...repos, untrackedSHA, 'E0'), /must be tracked/);
  execFileSync('git', ['-C', repos[0], 'reset', '--hard', sha]);
  await rm(path.join(repos[0], 'untracked-fixture'));
  await assert.rejects(() => targetIdentity(...repos, sha), /stage must/);
  assert.equal(actual.fixture_sha256, await fixtureDigest(repos[0], 'E0'));
  assert.equal((await targetIdentity(...repos, sha, 'E1')).fixture_sha256, await fixtureDigest(repos[0], 'E1'));
  assert.notEqual(actual.fixture_sha256, (await targetIdentity(...repos, sha, 'E1')).fixture_sha256);
  execFileSync('git', ['-C', repos[0], 'update-index', '--skip-worktree', files[0]]);
  await writeFile(path.join(repos[0], files[0]), 'hidden change');
  await assert.rejects(() => targetIdentity(...repos, sha, 'E0'), /skip-worktree/);
  execFileSync('git', ['-C', repos[0], 'update-index', '--no-skip-worktree', files[0]]);
  execFileSync('git', ['-C', repos[0], 'restore', '--', files[0]]);
  execFileSync('git', ['-C', repos[0], 'update-index', '--assume-unchanged', files[0]]);
  await assert.rejects(() => targetIdentity(...repos, sha, 'E0'), /assume-unchanged/);
  execFileSync('git', ['-C', repos[0], 'update-index', '--no-assume-unchanged', files[0]]);
  await assert.rejects(() => targetIdentity(...repos, 'f'.repeat(40), 'E0'), /target SHA differs/);
  await writeFile(path.join(repos[0], files[0]), 'changed');
  await assert.rejects(() => targetIdentity(...repos, sha, 'E0'), /modified tracked files/);
  execFileSync('git', ['-C', repos[0], 'add', '.']);
  execFileSync('git', ['-C', repos[0], '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'changed during execution']);
  const changedSHA = execFileSync('git', ['-C', repos[0], 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  await assert.rejects(() => targetIdentity(...repos, sha, 'E0'), /target SHA differs/);
  const changed = await targetIdentity(...repos, changedSHA, 'E0');
  assert.throws(() => assertSameIdentity(actual, changed), /target build mismatch/);

});


test('E1 requires all six cumulative pairs and validates replay artifact bindings', async t => {
  const input = reports().map(report => ({ ...report, stage: 'E1' }));
  input[0].cases.push({ id: 'SERVICE-0002', surface: 'service', status: 'passed', artifact_paths: ['service/runtime.log'] });
  input[1].cases.push({ id: 'UI-0002', surface: 'web', status: 'passed', artifact_paths: ['web/runtime.log'] });
  input[2].cases.push({ id: 'UI-0002', surface: 'macos', status: 'passed', artifact_paths: ['macos/runtime.log'] });
  assert.throws(() => aggregateReports('E1', input, matrix), /invalid integrated replay/);
  for (const [index, surface] of [[1, 'web'], [2, 'macos']]) {
    const nonce = 'a'.repeat(32), state = seq => ({ revision: 1, lastSeq: seq, receipts: {}, effects: {} });
    const digest = data => replayProofSHA256(Buffer.from(canonicalJSON(data)));
    const envelope = seq => ({ protocol_major: 1, event_id: '00000000-0000-4000-8000-000000000001', environment_id: '00000000-0000-4000-8000-000000000002', thread_id: '00000000-0000-4000-8000-000000000002', seq, committed_at_ms: 1, module: 'runtime', delivery: 'inline', payload: { entity_type: 'RuntimeEvent', entity_key: JSON.stringify('00000000-0000-4000-8000-000000000001'), change: 'upsert', value: { event_id: '00000000-0000-4000-8000-000000000001', thread_id: '00000000-0000-4000-8000-000000000002', seq, kind: 'intent_committed' } } });
    const frame = (seq, before, after) => ({ seq, snapshot_id: '00000000-0000-4000-8000-000000000003', before_cursor: before, after_cursor: after, before_state: state(before), after_state: state(after), before: digest(state(before)), after: digest(state(after)), event_id: '00000000-0000-4000-8000-000000000001', event: envelope(seq), event_sha256: digest(envelope(seq)) });
    const snapshot = { thread_id: '00000000-0000-4000-8000-000000000002', envelope: { module: 'runtime', data: { snapshot_id: '00000000-0000-4000-8000-000000000003', revision: 1, as_of_seq: 9, receipts: [], effects: [] } } };
    const proof = { version: 1, level: 'integration', surface, nonce, boundary: 9, snapshot, snapshot_sha256: digest(snapshot), frames: [frame(8, 9, 9), frame(9, 9, 9), frame(10, 9, 10), frame(10, 10, 10)] };
    Object.assign(input[index].cases[1], { replay_proof: proof, replay_nonce: nonce, replay_proof_sha256: replayProofSHA256(Buffer.from(JSON.stringify(proof))), replay_proof_path: surface + '/proof.json', replay_host_path: surface + '/result.json', replay_identity_path: surface + '/identity.json' });
    input[index].cases[1].artifact_paths.push(surface + '/proof.json', surface + '/result.json', surface + '/identity.json');
  }
  assert.equal(aggregateReports('E1', input, matrix).gate_passed, true);
  // E2 is cumulative: a successful E1 shard or five of six E2 services cannot close it.
  const e2 = structuredClone(input).map(report => ({ ...report, stage: 'E2' }));
  const services = ['SERVICE-0003', 'SERVICE-0005', 'SERVICE-0006', 'SERVICE-0007', 'SERVICE-0013', 'SERVICE-0016'];
  for (const id of services) e2[0].cases.push({ id, surface: 'service', status: 'passed', artifact_paths: ['service/' + id + '.log'] });
  // Synthetic passed rows and arbitrary logs cannot stand in for the service.
  assert.throws(() => aggregateReports('E2', e2, matrix), /service evidence verifier unavailable/);
  for (const id of services) {
    const missingService = structuredClone(e2);
    missingService[0].cases = missingService[0].cases.filter(item => item.id !== id);
    assert.throws(() => aggregateReports('E2', missingService, matrix), {
      code:'MISSING_PAIRS', missing:[id + '/service'], message:/missing required/
    });
    for (const status of ['failed', 'skipped']) {
      const incomplete = structuredClone(e2);
      incomplete[0].cases.find(item => item.id === id).status = status;
      assert.throws(() => aggregateReports('E2', incomplete, matrix), /not passed/);
    }
  }
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nh-replay-proof-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const paths = [];
  for (const [index, report] of input.entries()) {
    for (const item of report.cases) for (const artifact of item.artifact_paths) {
      const target = path.join(dir, artifact); await mkdir(path.dirname(target), { recursive: true });
      let content = 'fixture';
      if (artifact === item.replay_proof_path) content = JSON.stringify(item.replay_proof);
      if (artifact === item.replay_host_path) content = JSON.stringify({ surface: item.surface, cases: ['02-01', '02-02', '02-03', '02-04'].map(id => ({ id, status: 'passed', ...(id === '02-01' ? { replay_nonce: item.replay_nonce, replay_proof_sha256: item.replay_proof_sha256 } : {}) })) });
      if (artifact === item.replay_identity_path) { const hostIdentity = Object.fromEntries(['pocketwiki_sha', 'pocketkernel_sha', 'middlewareauth_sha', 'schema_sha256', 'seed', 'auth_mode'].map(field => [field, report[field]])); content = JSON.stringify({ ...hostIdentity, after: hostIdentity }); }
      await writeFile(target, content);
    }
    // Equivalent JSON in a different property order still matches the exact hashed artifact.
    for (const item of report.cases) if (item.replay_proof) item.replay_proof = Object.fromEntries(Object.entries(item.replay_proof).reverse());
    const reportPath = path.join(dir, `shard-${index}.json`); await writeFile(reportPath, JSON.stringify(report)); paths.push(reportPath);
  }
  assert.equal((await aggregateReportFiles('E1', paths, identity)).gate_passed, true);
  const e2Paths = [];
  for (const [index, report] of e2.entries()) {
    for (const item of report.cases) for (const artifact of item.artifact_paths) {
      const target = path.join(dir, artifact);
      await mkdir(path.dirname(target), { recursive: true });
      // Existing E1 proofs stay intact; these files only fake E2 service evidence.
      if (item.id.startsWith('SERVICE-00') && item.id !== 'SERVICE-0002') await writeFile(target, 'passed\n');
    }
    const file = path.join(dir, `e2-shard-${index}.json`);
    await writeFile(file, JSON.stringify(report)); e2Paths.push(file);
  }
  await assert.rejects(() => aggregateReportFiles('E2', e2Paths, identity), /service evidence verifier unavailable/);

  for (const surface of ['web', 'macos']) {
    const file = path.join(dir, surface, 'result.json');
    const valid = JSON.parse(await readFile(file, 'utf8'));
    for (const mutate of [
      host => { host.cases[1].status = 'failed'; },
      host => { host.cases.pop(); },
      host => { host.cases[1] = { ...host.cases[0] }; },
      host => { host.invalidated = true; },
      host => { host.cases[2].invalidated = true; },
      host => { host.surface = surface === 'web' ? 'macos' : 'web'; }
    ]) {
      const host = structuredClone(valid); mutate(host); await writeFile(file, JSON.stringify(host));
      await assert.rejects(() => aggregateReportFiles('E1', paths, identity), /replay host artifact mismatch/);
    }
    await writeFile(file, JSON.stringify(valid));
  }
  for (const surface of ['web', 'macos']) {
    const file = path.join(dir, surface, 'identity.json');
    const valid = JSON.parse(await readFile(file, 'utf8'));
    for (const field of ['pocketwiki_sha', 'pocketkernel_sha', 'middlewareauth_sha', 'schema_sha256', 'seed', 'auth_mode']) {
      for (const phase of ['before', 'after', 'missing']) {
        const bad = structuredClone(valid);
        if (phase === 'before') bad[field] = field === 'seed' ? 42 : 'different';
        else if (phase === 'after') bad.after[field] = field === 'seed' ? 42 : 'different';
        else delete bad[field];
        await writeFile(file, JSON.stringify(bad));
        await assert.rejects(() => aggregateReportFiles('E1', paths, identity), /UI host identity mismatch/);
      }
    }
    await rm(file);
    await assert.rejects(() => aggregateReportFiles('E1', paths, identity));
    await writeFile(file, JSON.stringify(valid));
  }
  await writeFile(path.join(dir, 'web/proof.json'), '{}');
  await assert.rejects(() => aggregateReportFiles('E1', paths, identity), /replay proof artifact mismatch/);

  const badBoundary = structuredClone(input); badBoundary[1].cases[1].replay_proof.boundary = 8;
  assert.throws(() => aggregateReports('E1', badBoundary, matrix), /invalid (integrated replay|UI snapshot)/);
  const badLevel = structuredClone(input); badLevel[1].cases[1].replay_proof.level = 'unit';
  assert.throws(() => aggregateReports('E1', badLevel, matrix), /invalid integrated replay/);
  const missing = structuredClone(input); missing[2].cases.pop();
  assert.throws(() => aggregateReports('E1', missing, matrix), /missing required.*UI-0002\/macos/);
  const duplicate = structuredClone(input); duplicate[0].cases.push(structuredClone(duplicate[0].cases[1]));
  assert.throws(() => aggregateReports('E1', duplicate, matrix), /duplicate/);
  const stale = structuredClone(input); stale[0].pocketkernel_sha = 'e'.repeat(40);
  assert.throws(() => aggregateReports('E1', stale, matrix), /divergent pocketkernel_sha/);
});


test('active dependency pins are mandatory and exact', () => {
  const pins = 'PocketKernel: `' + identity.pocketkernel_sha + '`\nMiddlewareAuth: `' + identity.middlewareauth_sha + '`';
  assert.doesNotThrow(() => assertPinnedDependencies(identity, pins));
  assert.throws(() => assertPinnedDependencies({ ...identity, pocketkernel_sha: 'f'.repeat(40) }, pins), /pin mismatch/);
  assert.throws(() => assertPinnedDependencies(identity, ''), /pin mismatch/);
});

test('isolated E2 audit requires exact coverage and the current checkout before returning a summary', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nh-e2-audit-'));
  const file = path.join(dir, 'contract.json');
  await mkdir(path.join(dir, 'service'));
  await writeFile(path.join(dir, 'service/junit.xml'), '<testsuite/>');
  const contract = { ...reports()[0], stage: 'E2' };
  await writeFile(file, JSON.stringify(contract));
  await assert.rejects(auditE2Group('all', [file], identity), /unknown E2 group/);
  await assert.rejects(auditE2Group('service', [file], identity), /coverage mismatch/);
  await assert.rejects(auditE2Group('ui', [file], identity), /coverage mismatch/);
  await assert.rejects(auditE2Group('service', [file], { ...identity, pocketwiki_sha: 'f'.repeat(40) }), /target build mismatch/);
  await assert.rejects(auditE2Group('service', [file, file], identity), /duplicate/);
  await writeFile(file, JSON.stringify({ ...contract, cases: undefined, status: 'partial', gate_passed: false }));
  await assert.rejects(auditE2Group('service', [file], identity), /cases must be an array/);
});

test('service proof reader bounds input and rejects links and non-files', async () => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'nh-service-proof-')));
  const file = path.join(dir, 'proof');
  await writeFile(file, Buffer.alloc(32_768, 65), {mode:0o600});
  assert.equal((await readVerifiedServiceProof(file, {requirePrivate:true})).length, 32_768);
  const publicFile = path.join(dir, 'public');
  await writeFile(publicFile, 'synthetic');
  await chmod(publicFile, 0o644);
  await assert.rejects(readVerifiedServiceProof(publicFile, {requirePrivate:true}), /invalid service artifact file/);
  const alias = path.join(dir, 'alias');
  await symlink(file, alias);
  await assert.rejects(readVerifiedServiceProof(alias), /invalid service artifact file/);
  const parentAlias = path.join(dir, 'parent-alias');
  await symlink(dir, parentAlias);
  await assert.rejects(readVerifiedServiceProof(path.join(parentAlias, 'proof')), /invalid service artifact file/);
  const hard = path.join(dir, 'hard');
  await link(file, hard);
  await assert.rejects(readVerifiedServiceProof(file), /invalid service artifact file/);
  await assert.rejects(readVerifiedServiceProof(hard), /invalid service artifact file/);
  await assert.rejects(readVerifiedServiceProof(dir), /invalid service artifact file/);
  const oversized = path.join(dir, 'oversized');
  await writeFile(oversized, Buffer.alloc(32_769, 65));
  await assert.rejects(readVerifiedServiceProof(oversized), /invalid service artifact file/);
});

test('service proof reader rejects growth and replacement during its read', async t => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'nh-service-proof-race-')));
  const file = path.join(dir, 'proof');
  await writeFile(file, 'synthetic original', {mode:0o600});
  const probe = await open(file, 'r');
  const prototype = Object.getPrototypeOf(probe);
  const originalRead = prototype.read;
  await probe.close();
  for (const mutation of [
    async () => appendFile(file, Buffer.alloc(32_768)),
    async () => { await writeFile(file, 'synthetic modified'); await utimes(file, 1, 1); },
    async () => {
      const replacement = path.join(dir, 'replacement');
      await writeFile(replacement, 'synthetic original');
      await rename(replacement, file);
    }
  ]) {
    let changed = false;
    const mocked = t.mock.method(prototype, 'read', async function (...args) {
      const result = await originalRead.apply(this, args);
      if (!changed && result.bytesRead > 0) { changed = true; await mutation(); }
      return result;
    });
    try {
      await assert.rejects(readVerifiedServiceProof(file), /invalid service artifact file/);
      assert.equal(changed, true);
    } finally { mocked.mock.restore(); }
    await writeFile(file, 'synthetic original');
  }
});
