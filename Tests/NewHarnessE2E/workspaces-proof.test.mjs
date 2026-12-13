import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { parseWorkspaceOwnerProof, parseWorkspaceProof, parseWorkspaceServiceObservations, validateWorkspacesArtifact } from './workspaces-proof.mjs';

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

const nonce = '1abc'.repeat(8);
const bindingProof = {
  type: 'workspace-binding', version: 1, revision: 6, settings_revision: 3, events: 7,
  inherited: true, foreign_denied: true, publication_denied: true, regrant_denied: true
};
const r1Proof = {
  proof: { nonce, pages: 3, projects: 2, leases: 1, buffered: 1, applied: 1,
    duplicates: 1, foreign_denied: 2, final_match: true },
  reopened: true
};
const gitProof = {
  leases: 2, events: 2, failed: 1, succeeded: 2, held: 0, replay: true,
  overlap_denied: true, hooks: 0, recovered: true, inventory: 2
};
const cases = {
  '01-01': ['git'], '01-02': ['git'], '01-03': ['git', 'owner'],
  '01-04': ['git', 'owner', 'provider_binding'], '01-05': ['r1']
};

function marker(source, label, value) {
  return '    ' + source + '_test.go:42: ' + label + ' ' + JSON.stringify(value);
}

const bindingLine = marker('workspace_binding_owner_proof', 'BINDING_PROOF', bindingProof);
const bindingPass = '--- PASS: TestWorkspaceBindingOwnerProof (0.05s)';
const r1Line = marker('workspace_r1_client', 'WORKSPACE_R1_PROOF', r1Proof);
const r1Pass = '--- PASS: TestWorkspaceR1OwnerFlow (0.04s)';
const gitLine = marker('worktree_candidate', 'GIT_PROOF', gitProof);
const gitPass = '--- PASS: TestGuardedWorktreePreparation (0.03s)';
const ownerAndBinding = [line(observation), passed, bindingLine, bindingPass];
const fullLog = [...ownerAndBinding, r1Line, r1Pass, gitLine, gitPass];
const parse = (lines, stamp = nonce, status = 0) =>
  parseWorkspaceServiceObservations({ status, stdout: lines.join('\n') }, stamp);

test('SERVICE-0007 exige quatro observações e o mapa completo 01-01 a 01-05', () => {
  const expected = { cases, owner: observation, provider_binding: bindingProof, r1: r1Proof, git: gitProof };
  const result = parse(fullLog);
  assert.deepEqual(result, expected);
  assert.deepEqual(parseWorkspaceServiceObservations({ status: 0, stdout: fullLog.join('\r\n') }, nonce), expected);

  result.cases['01-05'].push('git');
  result.git.recovered = false;
  result.r1.proof.nonce = '0'.repeat(32);
  assert.deepEqual(parse(fullLog), expected, 'caller mutation must not change expected evidence');
  for (let i = 0; i < fullLog.length; i++) {
    assert.throws(() => parse(fullLog.filter((_line, index) => index !== i)));
  }
  for (const bad of ['', 'f'.repeat(31), 'f'.repeat(33), 'F'.repeat(32), nonce + '\n', 'f'.repeat(32), null]) {
    assert.throws(() => parse(fullLog, bad));
  }
  assert.throws(() => parse(fullLog, nonce, 1));
  assert.throws(() => parseWorkspaceServiceObservations({ status: 0, stdout: fullLog.join('\n'),
    error: new Error('ETIMEDOUT') }, nonce));
  for (const pass of [passed, bindingPass, r1Pass, gitPass]) {
    assert.throws(() => parse([...fullLog, pass.replace('PASS', 'FAIL')]));
  }
  assert.throws(() => parse([...fullLog, 'x'.repeat(65_537)]));
});

test('recusa marcadores duplicados, fonte errada, resultados conflitantes e bytes não canônicos', () => {
  for (const [frame, outcome] of [[r1Line, r1Pass], [gitLine, gitPass]]) {
    for (const changed of [
      frame.replace('_test.go:', '_other_test.go:'), frame.replace(':42:', ':0:'),
      frame.replace('{', '{ '), frame.replace(/:true/, ':true,"token":"private"'),
      frame.replace(/("([a-z_]+)":\d+)/, '$1,$1'), frame.slice(0, -1),
      frame.replace(/:true/, ':false'),
    ]) {
      assert.throws(() => parse(fullLog.map(value => value === frame ? changed : value)), error =>
        error instanceof Error && !error.message.includes('private'));
    }
    for (const extra of [
      frame, 'other package said ' + frame, outcome,
      outcome.replace('PASS', 'FAIL'), outcome.replace('PASS', 'SKIP'),
    ]) assert.throws(() => parse([...fullLog, extra]));
    for (const changed of [outcome.replace('PASS', 'SKIP'), outcome.replace('PASS', 'FAIL')]) {
      assert.throws(() => parse(fullLog.map(value => value === outcome ? changed : value)));
    }
  }

  for (const [source, label, frame, value] of [
    ['workspace_r1_client', 'WORKSPACE_R1_PROOF', r1Line, r1Proof],
    ['worktree_candidate', 'GIT_PROOF', gitLine, gitProof],
  ]) {
    for (const key of Object.keys(value)) {
      const changed = marker(source, label, { ...value, [key]: null });
      assert.throws(() => parse(fullLog.map(line => line === frame ? changed : line)));
    }
  }
  for (const key of Object.keys(r1Proof.proof)) {
    const changed = marker('workspace_r1_client', 'WORKSPACE_R1_PROOF', { ...r1Proof, proof: { ...r1Proof.proof, [key]: null } });
    assert.throws(() => parse(fullLog.map(line => line === r1Line ? changed : line)));
  }
});

test('valida o artefato SERVICE-0007 vinculado por nonce, identidade, digest e bytes exatos', () => {
  const identity = {
    pocketwiki_sha: 'a'.repeat(40), pocketkernel_sha: 'b'.repeat(40), middlewareauth_sha: 'c'.repeat(40),
    schema_sha256: 'd'.repeat(64), fixture_sha256: 'e'.repeat(64), matrix_sha256: 'f'.repeat(64)
  };
  const report = { ...identity, seed: 20261102, auth_mode: 'host_local' };
  const proof = { version: 1, id: 'SERVICE-0007', nonce, identity, auth_mode: report.auth_mode, seed: report.seed,
    observations: parse(fullLog) };
  const original = JSON.stringify(proof) + '\n';
  const valid = Buffer.from(original);
  function verify(bytes, evidence = {}, runReport = report) {
    validateWorkspacesArtifact(bytes, {
      workspaces_nonce: nonce, workspaces_proof_path: 'service/workspaces-service.json',
      workspaces_proof_sha256: createHash('sha256').update(bytes).digest('hex'), ...evidence
    }, runReport);
  }
  verify(valid);
  assert.throws(() => verify(valid, { workspaces_proof_sha256: '0'.repeat(64) }), /digest/);
  assert.throws(() => verify(valid, { workspaces_nonce: nonce + '\n' }), /nonce/);
  assert.throws(() => verify(valid, { workspaces_nonce: '0'.repeat(32) }), /identity/);
  for (const field of Object.keys(identity)) {
    assert.throws(() => verify(valid, {}, { ...report, [field]: null }), /identity/);
    assert.throws(() => verify(valid, {}, { ...report, [field]: '1'.repeat(report[field].length) }), /identity/);
  }
  for (const changed of [{ ...report, auth_mode: 'remote' }, { ...report, seed: 20261103 }, null]) {
    assert.throws(() => verify(valid, {}, changed), /identity/);
  }
  for (const bytes of [
    Buffer.from(original + '\n'), Buffer.from(original.trim()), Buffer.from(original + '{}'),
    Buffer.from(original.replace('"version":1', '"version":9,"version":1')),
    Buffer.from(original.replace('"leases":2', '"leases":0,"leases":2')),
    Buffer.from(' '.repeat(32_769)),
    Buffer.concat([valid.subarray(0, -1), Buffer.from([0xff, 0x0a])]),
    new Uint8Array(valid),
  ]) assert.throws(() => verify(bytes));

  for (const edit of [
    p => { p.id = 'SERVICE-0006'; },
    p => { p.auth_mode = 'remote'; },
    p => { p.identity.extra = 'private'; },
    p => { p.observations.extra = 'private'; },
    p => { delete p.observations.cases['01-05']; },
    p => { p.observations.cases['01-05'] = ['git']; },
    p => { p.observations.cases['01-06'] = ['r1']; },
    p => { p.observations.owner.physical_roots--; },
    p => { p.observations.provider_binding.regrant_denied = false; },
    p => { p.observations.r1.proof.nonce = '0'.repeat(32); },
    p => { p.observations.r1.reopened = false; },
    p => { p.observations.r1.proof.leases = 0; },
    p => { p.observations.r1.proof.final_match = false; },
    p => { p.observations.git.recovered = false; },
    p => { p.observations.git.inventory--; },
    p => { delete p.observations.git; },
  ]) {
    const changed = structuredClone(proof);
    edit(changed);
    assert.throws(() => verify(Buffer.from(JSON.stringify(changed) + '\n')), error =>
      error instanceof Error && !error.message.includes('private'));
  }
});
