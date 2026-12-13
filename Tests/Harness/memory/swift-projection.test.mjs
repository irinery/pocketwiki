import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { runMemoryProjectionProcessProof } from './projection-process-proof.mjs';

const binary = process.env.PK_MEMORY_PROJECTION_SWIFT;
const scope = { principal_id:'11111111-1111-4111-8111-111111111111',
  environment_id:'22222222-2222-4222-8222-222222222222', project_id:'33333333-3333-4333-8333-333333333333' };
const line = value => JSON.stringify(value) + '\n';
const invoke = input => spawnSync(binary, [], { input, encoding:'utf8', timeout:5000,
  maxBuffer:4 * 1024 * 1024, env:{PATH:'/usr/bin:/bin'} });

test('Swift processa a projeção de notas do produtor real', {skip:!binary}, async () => {
  assert.ok(path.isAbsolute(binary));
  assert.deepEqual(await runMemoryProjectionProcessProof({parent:os.tmpdir(), swiftBinary:binary}),
    {pages:2, initial_notes:2, final_notes:3, applied:1, duplicates:2, scope_discarded:true, distinct_processes:true});
});

test('Swift recusa JSON ambíguo, escopo estrangeiro e dados extras sem eco', {skip:!binary}, () => {
  for (const input of [
    '{"type":"init","\\u0074ype":"read"}\n',
    line({type:'init', scope}) + line({type:'read', scope:{...scope, project_id:'44444444-4444-4444-8444-444444444444'}}),
    line({type:'init', scope}) + line({type:'read', scope, secret:'fixture-secret'})
  ]) {
    const result = invoke(input);
    assert.equal(result.status, 1);
    assert.equal(result.stderr, '');
    assert.ok(result.stdout.endsWith(line({ok:false})));
    assert.doesNotMatch(result.stdout, /fixture-secret/);
  }
});

test('Swift preserva distinção Unicode em texto e recusa replay divergente', {skip:!binary}, () => {
  const namespace = {environment_id:scope.environment_id, project_id:scope.project_id,
    thread_id:'44444444-4444-4444-8444-444444444444', schema_version:2, note_revision:1};
  const note = {namespace, content:'e\u0301', revision:1};
  const page = {snapshot_id:'55555555-5555-4555-8555-555555555555', revision:0, as_of_seq:0, notes:[]};
  const event = {event_id:'66666666-6666-4666-8666-666666666666', sequence:1, entity_type:'MemoryNote',
    entity_key:JSON.stringify([scope.environment_id, scope.project_id, namespace.thread_id]), change:'upsert', value:note};
  const batch = {type:'batch', scope, after_seq:0, events:[event]};
  const divergent = {...batch, events:[{...event, value:{...note, content:'é'}}]};
  const result = invoke([ {type:'init', scope}, {type:'begin', scope, page}, batch,
    {type:'read', scope}, divergent ].map(line).join(''));
  assert.equal(result.status, 1); assert.equal(result.stderr, '');
  const frames = result.stdout.trimEnd().split('\n').map(JSON.parse);
  assert.equal(frames[3].state.notes[0].content, 'e\u0301');
  assert.deepEqual(frames[4], {ok:false});
});

test('Swift rejeita cursor trocado, boundary divergente e evento fora do escopo', {skip:!binary}, () => {
  const namespace = {environment_id:scope.environment_id, project_id:scope.project_id,
    thread_id:'44444444-4444-4444-8444-444444444444', schema_version:2, note_revision:1};
  const note = {namespace, content:'fixture', revision:1};
  const first = {snapshot_id:'55555555-5555-4555-8555-555555555555', revision:1,
    as_of_seq:1, notes:[note], next_cursor:'cursor'};
  const event = {event_id:'66666666-6666-4666-8666-666666666666', sequence:2,
    entity_type:'MemoryNote', entity_key:'wrong', change:'upsert', value:note};
  for (const operation of [
    {type:'append', scope, cursor:'other', page:{...first, notes:[], next_cursor:undefined}},
    {type:'append', scope, cursor:'cursor', page:{...first, revision:2, as_of_seq:2, notes:[], next_cursor:undefined}},
    {type:'batch', scope, after_seq:1, events:[event]}
  ]) {
    const result = invoke([{type:'init', scope}, {type:'begin', scope, page:first}, operation].map(line).join(''));
    assert.equal(result.status, 1); assert.equal(result.stderr, '');
    assert.deepEqual(result.stdout.trimEnd().split('\n').map(JSON.parse).at(-1), {ok:false});
  }
});

test('Swift segue limites do schema e compara cursor por bytes', {skip:!binary}, () => {
  const ns = {environment_id:scope.environment_id, project_id:scope.project_id,
    thread_id:null, schema_version:2, note_revision:1};
  const note = {namespace:ns, content:'\u0000'.repeat(16384), revision:1};
  const page = {snapshot_id:'55555555-5555-4555-8555-555555555555', revision:1,
    as_of_seq:1, notes:[note], next_cursor:'é'};
  const same = invoke([{type:'init', scope}, {type:'begin', scope, page},
    {type:'append', scope, cursor:'é', page:{...page, notes:[], next_cursor:undefined}},
    {type:'read', scope}, {type:'close'}].map(line).join(''));
  assert.equal(same.status, 0); assert.equal(same.stderr, '');
  assert.equal(JSON.parse(same.stdout.trimEnd().split('\n')[3]).state.notes[0].content, note.content);
  for (const request of [
    {type:'begin', scope, page:{...page, snapshot_id:page.snapshot_id+'\n'}},
    {type:'begin', scope, page:{...page, notes:[{...note, content:'a'.repeat(16385)}]}},
    {type:'append', scope, cursor:'e\u0301', page:{...page, notes:[], next_cursor:undefined}}
  ]) {
    const prefix = request.type === 'append' ? [{type:'init', scope}, {type:'begin', scope, page}] : [{type:'init', scope}];
    const result = invoke([...prefix, request].map(line).join(''));
    assert.equal(result.status, 1); assert.equal(result.stderr, '');
    assert.deepEqual(JSON.parse(result.stdout.trimEnd().split('\n').at(-1)), {ok:false});
  }
});
