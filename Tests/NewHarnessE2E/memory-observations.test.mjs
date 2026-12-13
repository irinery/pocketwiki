import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { link, mkdtemp, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyPartialBytes, verifyPartialFile } from './partial-evidence.mjs';
import { validateMemoryObservations } from './memory-observations.mjs';
import { recallCases, descriptorCases, captureCases, captureFileCases, captureReplayCases,
  capturePublicationDenials, resumeDenials, reconcileCases, writeCases } from './kernel-recall-proof.mjs';

function fixture(crossUID = false) {
  const projection = {pages:2, initial_notes:2, final_notes:3, applied:1, duplicates:2, scope_discarded:true, distinct_processes:true};
  return {
    checks:{
      '01-01':{hashes_verified:2, scopes:3},
      '01-02':{ack_lost:true, separate_processes:true, persisted_messages:1, accepted_keys_stable:true},
      '01-03':{mapped:true, cas_conflicts:1},
      '01-04':{traversal_denied:true, symlink_denied:true, historical_only:true},
      '01-05':{pages:3, as_of_seq:101, events_applied:1, final_notes:102}
    },
    additional:{ingest_collision_rejected:true, interrupted_intent_preserved:true, portable_export_redacted:true},
    projection:{...projection}, swift_replay:{...projection}, immutable_cross_uid:crossUID,
    committed_recall:{clients:['js','swift'], confirmed_after_restart:true, exact_sessions:true,
      publication_denials:[...capturePublicationDenials], cancellation_reserved:true, activation_checked:crossUID, cross_uid:crossUID},
    historical_delivery:{separate_user_data:true, question_bound:true, system_unchanged:true, redirects_denied:true,
      single_use:true, destination_bound:true, expires_after_handoff:true, middleware_requires_strict_output:true},
    guarded_snapshot: { clients:['js','swift'], boundary:101, pages:[50,50,1], replayed:3,
      applied:1, final_notes:102, fresh_pages:[50,50,2], exact_inventory:true },
    guarded_projection:{pages:2, boundary:2, applied:2, final_notes:3, revision:4, edited_note_revision:2,
      clients:['js','swift'], revoked_read_denied:true, separate_principals:true},
    authorized_writes:[...writeCases], kernel_project_read:[...recallCases], bound_descriptor:[...descriptorCases],
    journal_stage:[...captureCases], capture_files:[...captureFileCases], committed_replay:[...captureReplayCases],
    approved_export: { private_host:true, separate_approval:true, exact_bytes:true, personal_note:false,
      text_redacted:true, destination_bound:true, revoked_denied:true, files:1 },
    capture_resume:{owner_clients:['js','swift'], exclusive_writer:true, terminal_integrity:true,
        guarded_ack:true, owner_recall:true, denied:resumeDenials}, reconciliation_writer_reserved:true, reconciliation_denials:[...reconcileCases]
  };
}
const denied = fn => assert.throws(fn, {message:'observações de memória inválidas'});

test('aceita somente observações exatas no modo explícito', () => {
  for (const mode of [false, true]) {
    assert.doesNotThrow(() => validateMemoryObservations(fixture(mode), {crossUID:mode}));
    denied(() => validateMemoryObservations(fixture(mode), {crossUID:!mode}));
  }
  for (const mode of [undefined, null, 0, 1, 'true']) denied(() => validateMemoryObservations(fixture(), {crossUID:mode}));
  denied(() => validateMemoryObservations(fixture()));
  denied(() => validateMemoryObservations(fixture(), null));
  denied(() => validateMemoryObservations(fixture(), {crossUID:false, extra:true}));
});

test('recusa adulteração em cada cenário 01-01 a 01-05', () => {
  for (const [scenario, field, altered] of [
    ['01-01','hashes_verified',1], ['01-02','ack_lost',false], ['01-03','cas_conflicts',0],
    ['01-04','symlink_denied',false], ['01-05','as_of_seq',100]
  ]) {
    const obs = fixture(); obs.checks[scenario][field] = altered;
    denied(() => validateMemoryObservations(obs, {crossUID:false}));
    const extra = fixture(); extra.checks[scenario].unexpected = true;
    denied(() => validateMemoryObservations(extra, {crossUID:false}));
  }
});

test('recusa campos extras, alterações de evidência e listas incompletas ou reordenadas', () => {
  for (const key of ['authorized_writes','kernel_project_read','bound_descriptor','journal_stage',
    'capture_files','committed_replay','reconciliation_denials']) {
    const shortened = fixture(); shortened[key].pop();
    denied(() => validateMemoryObservations(shortened, {crossUID:false}));
    const reordered = fixture(); reordered[key].reverse();
    denied(() => validateMemoryObservations(reordered, {crossUID:false}));
  }
  for (const mutate of [
    x => {x.extra = true;}, x => {x.additional.extra = true;}, x => {x.projection.applied = 2;},
    x => {x.swift_replay.duplicates = 1;}, x => {x.committed_recall.publication_denials.pop();},
    x => {x.committed_recall.activation_checked = true;}, x => {x.historical_delivery.single_use = false;},
    x => {x.guarded_projection.edited_note_revision = 1;}, x => {x.reconciliation_writer_reserved = false;},
    x => {x.approved_export.personal_note = true;}, x => {x.approved_export.files = 2;},
    x => {x.approved_export.text_redacted = false;}, x => {x.approved_export.revoked_denied = false;},
    x => {x.approved_export.separate_approval = false;}, x => {x.approved_export.destination_bound = false;},
    x => {x.approved_export.exact_bytes = false;}, x => {delete x.approved_export;},
    x => {x.capture_resume.owner_clients.pop();}, x => {x.capture_resume.terminal_integrity = false;},
    x => {x.capture_resume.guarded_ack = false;}, x => {x.capture_resume.owner_recall = false;},
    x => {x.capture_resume.exclusive_writer = false;}, x => {delete x.capture_resume.exclusive_writer;},
    x => {x.guarded_snapshot.pages[2] = 2;}, x => {x.guarded_snapshot.applied = 2;},
    x => {x.guarded_snapshot.clients.pop();}, x => {x.guarded_snapshot.exact_inventory = false;},
    x => {x.guarded_projection.clients = ['swift','js'];}
  ]) {
    const obs = fixture(); mutate(obs); denied(() => validateMemoryObservations(obs, {crossUID:false}));
  }
});

test('audita os bytes da prova privada sem permitir promoção ou trocar o modo por dados do relatório', async () => {
  const identity = { pocketwiki_sha:'a'.repeat(40), pocketkernel_sha:'b'.repeat(40), middlewareauth_sha:'c'.repeat(40),
    fixture_sha256:'d'.repeat(64), matrix_sha256:'e'.repeat(64), schema_sha256:'f'.repeat(64) };
  const scenario = 'SERVICE-0013';
  const expected = { scenario, identity, crossUID:true };
  const report = { version:2, auth_mode:'host_local', scenario, identity, elapsed_ms:1100, seed:20261102,
    status:'partial', gate_passed:false, observations:fixture(true),
    missing:['production_binding_and_capture_authority', 'production_recall_lease',
      'product_client_replay', 'pinned_e2_and_swift_parity'] };
  const encode = patch => Buffer.from(JSON.stringify({ ...report, ...patch }, null, 2) + '\n');
  const bytes = encode({});
  const reject = { message:'prova parcial inválida' };
  const summary = { scenario, cross_uid:true, status:'partial', gate_passed:false,
    report_sha256:createHash('sha256').update(bytes).digest('hex') };
  assert.deepEqual(verifyPartialBytes(bytes, expected), summary);
  for (const patch of [{ version:1 }, { gate_passed:true }, { status:'passed' }, { seed:0 }, { auth_mode:'real' },
    { elapsed_ms:180001 }, { elapsed_ms:0 }, { elapsed_ms:1.5 }, { missing:[] }, { cases:[] }, { observations:fixture(false) },
    { identity:{...identity, fixture_sha256:'0'.repeat(64)} }, { scenario:'SERVICE-0016' }, { private:'do not echo' }]) {
    assert.throws(() => verifyPartialBytes(encode(patch), expected), reject);
  }
  for (const forged of [Buffer.alloc(16385), Buffer.from(bytes.toString().replace('{', '{"version":2,')),
    Buffer.concat([bytes, Buffer.from('\n')])]) assert.throws(() => verifyPartialBytes(forged, expected), reject);
  const dir = await mkdtemp(join(tmpdir(), 'nh-report-'));
  const file = join(dir, 'proof');
  await writeFile(file, bytes, { mode:0o600, flag:'wx' });
  assert.deepEqual(await verifyPartialFile(file, bytes, expected), summary);
  await assert.rejects(verifyPartialFile(file, encode({ elapsed_ms:1101 }), expected), reject);
  await symlink(file, join(dir, 'sym'));
  await assert.rejects(verifyPartialFile(join(dir, 'sym'), bytes, expected), reject);
  await link(file, join(dir, 'hard'));
  await assert.rejects(verifyPartialFile(file, bytes, expected), reject);
});

test('prova integrada vincula escopo, casos completos, prazo e nonce ao build hospedado', async () => {
  const {memoryArtifact, validateMemoryArtifact} = await import('./memory-proof.mjs');
  const report = { pocketwiki_sha:'a'.repeat(40), pocketkernel_sha:'b'.repeat(40), middlewareauth_sha:'c'.repeat(40),
    fixture_sha256:'d'.repeat(64), matrix_sha256:'e'.repeat(64), schema_sha256:'f'.repeat(64), auth_mode:'host_local', seed:20261102 };
  const nonce = '1'.repeat(32);
  const bytes = memoryArtifact(report, nonce, 61000, fixture(true));
  const verify = (data, row = {}, patch = {}) => validateMemoryArtifact(data, {
    id:'SERVICE-0013', surface:'service', status:'passed', memory_nonce:nonce,
    memory_proof_sha256:createHash('sha256').update(data).digest('hex'), ...row
  }, {...report,...patch});
  verify(bytes);
  for (const key of Object.keys(report)) assert.throws(() => verify(bytes, {}, {[key]:null}));
  for (const row of [{status:'skipped'}, {memory_nonce:'2'.repeat(32)}, {memory_proof_sha256:'0'.repeat(64)},
    {id:'SERVICE-0016'}, {surface:'web'}]) assert.throws(() => verify(bytes,row));
  for (const edit of [v => {delete v.cases['01-05'];}, v => {v.gate_passed = true;}, v => {v.elapsed_ms = 180001;},
    v => {v.observations.guarded_snapshot.applied = 2;}, v => {v.observations = fixture(false);},
    v => {v.observations.capture_resume.exclusive_writer = false;}, v => {v.observations.approved_export.personal_note = true;}]) {
    const changed = JSON.parse(bytes);
    edit(changed);
    assert.throws(() => verify(Buffer.from(JSON.stringify(changed) + '\n')));
  }
  assert.throws(() => verify(Buffer.from('{"version":1,' + bytes.toString().slice(1))));
  assert.throws(() => memoryArtifact(report, nonce, 1000, fixture(false)));
  assert.throws(() => verify(Buffer.from(JSON.stringify({version:2,status:'partial',observations:fixture(true)}))));
});

test('agregador exige o arquivo de memória verificado mesmo com linha passed e SHA recalculado', async () => {
  const {memoryArtifact} = await import('./memory-proof.mjs');
  const {aggregateReportFiles} = await import('./gate-aggregator.mjs');
  const target = { pocketwiki_sha:'a'.repeat(40), pocketkernel_sha:'b'.repeat(40), middlewareauth_sha:'c'.repeat(40),
    fixture_sha256:'d'.repeat(64), matrix_sha256:'e'.repeat(64), schema_sha256:'f'.repeat(64) };
  const dir = await mkdtemp(join(tmpdir(), 'nh-memory-gate-'));
  const nonce = '2'.repeat(32);
  const verify = async (name, bytes) => {
    const file = join(dir, name + '.json');
    const row = {id:'SERVICE-0013', surface:'service', status:'passed', artifact_paths:[name],
      memory_nonce:nonce, memory_proof_path:name, memory_proof_sha256:createHash('sha256').update(bytes).digest('hex')};
    await writeFile(join(dir,name), bytes, {mode:0o600, flag:'wx'});
    await writeFile(file, JSON.stringify({...target,version:'0.2.0',stage:'E2',seed:20261102,
      auth_mode:'host_local',exit_code:0,cases:[row]}), {mode:0o600, flag:'wx'});
    return aggregateReportFiles('E2', [file], target);
  };
  const valid = memoryArtifact(target, nonce, 50000, fixture(true));
  await assert.rejects(verify('valid', valid), /missing required scenario/);
  const changed = Buffer.from(valid.toString().replace('"personal_note":false','"personal_note":true'));
  await assert.rejects(verify('changed', changed), /invalid SERVICE-0013 artifact/);
  await assert.rejects(verify('partial',Buffer.from('{"status":"partial"}')), /invalid SERVICE-0013 artifact/);
});
