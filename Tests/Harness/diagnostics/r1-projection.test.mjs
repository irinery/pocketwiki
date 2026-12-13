import test from 'node:test';
import assert from 'node:assert/strict';
import { DiagnosticsR1Projection } from '../../../src/harness/diagnostics/r1-projection.mjs';

const auth = () => ({principal_id:'11111111-1111-4111-8111-111111111111',environment_id:'22222222-2222-4222-8222-222222222222'});
const snap = '33333333-3333-4333-8333-333333333333', cursor = 'cursor-1';
const runtime = {component_id:'runtime',state:'ready',code:'OK'};
const bridge = {component_id:'bridge',state:'unavailable',code:'AUTH_INVALID'};
const page = (components, more={}) => ({module:'diagnostics',data:{snapshot_id:snap,revision:3,as_of_seq:8,components,...more}});
const event = () => ({protocol_major:1,event_id:'44444444-4444-4444-8444-444444444444',environment_id:auth().environment_id,seq:10,committed_at_ms:1,module:'diagnostics',delivery:'inline',payload:{entity_type:'ComponentHealth',entity_key:'"runtime"',change:'upsert',value:{component_id:'runtime',state:'degraded',code:'DEGRADED'}}});

test('R1 preserva snapshot durante paginação e deduplica evento posterior', () => {
  const scope=auth(), p=new DiagnosticsR1Projection(scope);
  p.begin(page([runtime],{next_cursor:cursor}),scope);
  const batch={after_seq:8,scanned_seq:10,events:[event()]};
  p.applyBatch(batch,scope); p.applyBatch(batch,scope);
  assert.deepEqual(p.read(scope).components,[]);
  p.append(page([bridge]),cursor,scope);
  assert.deepEqual(p.read(scope),{revision:3,seq:10,components:[bridge,{component_id:'runtime',state:'degraded',code:'DEGRADED'}]});
  p.applyBatch(batch,scope);assert.equal(p.read(scope).seq,10);
});

test('recusa envelopes R1 divergentes sem mudar cache confirmado', () => {
  const scope=auth(),p=new DiagnosticsR1Projection(scope);p.begin(page([runtime]),scope);const before=p.read(scope);
  for(const bad of [
    {...event(),environment_id:'55555555-5555-4555-8555-555555555555'},
    {...event(),thread_id:'55555555-5555-4555-8555-555555555555'},
    {...event(),delivery:'reference',payload:undefined,payload_ref:'55555555-5555-4555-8555-555555555555'},
    {...event(),payload:{entity_type:'ComponentHealth',entity_key:'"runtime"',change:'delete'}},
    {...event(),payload:{...event().payload,entity_key:'"bridge"'}},
    {...event(),payload:{...event().payload,value:{...runtime,code:'secret'}}},
    {...event(),extra:'secret'}
  ]) {assert.throws(()=>p.applyBatch({after_seq:8,scanned_seq:10,events:[bad]},scope));assert.deepEqual(p.read(scope),before);}
  assert.throws(()=>p.begin({...page([runtime]),extra:true},scope));
  assert.throws(()=>p.begin({...page([runtime]),module:'permissions'},scope));
  assert.throws(()=>p.begin(page([runtime],{next_cursor:null}),scope));
  assert.throws(()=>p.read({...scope}));assert.deepEqual(p.read(scope),before);
});

test('descarte da sessão bloqueia leitura, páginas e replay de forma irreversível', () => {
  const scope = auth(), p = new DiagnosticsR1Projection(scope);
  const first = page([runtime], {next_cursor:cursor});
  const second = page([bridge]);
  const batch = {after_seq:8,scanned_seq:10,events:[event()]};
  p.begin(page([bridge]),scope);
  p.begin(first,scope);
  p.applyBatch(batch,scope);
  assert.throws(() => p.discard({...scope}), {message:'scope changed'});
  assert.deepEqual(p.read(scope).components,[bridge]);

  p.discard(scope);
  p.discard(scope);
  for (const operation of [
    () => p.read(scope),
    () => p.begin(first,scope),
    () => p.append(second,cursor,scope),
    () => p.applyBatch(batch,scope),
  ]) assert.throws(operation,{message:'diagnostics session discarded'});

  const next = auth(), replacement = new DiagnosticsR1Projection(next);
  replacement.begin(page([runtime]),next);
  assert.deepEqual(replacement.read(next).components,[runtime]);
  assert.throws(() => p.read(next),{message:'diagnostics session discarded'});
});

test('um único evento SSE filtrado pode vir após mais de uma varredura sem expor o cursor interno', () => {
  const scope = auth(), p = new DiagnosticsR1Projection(scope);
  p.begin(page([bridge], {next_cursor:cursor}), scope);
  const delayed = {...event(), seq:1009};
  p.applyStreamEvent(8, delayed, scope);
  p.applyStreamEvent(8, delayed, scope);
  assert.equal(p.read(scope).seq, 0);
  p.append(page([runtime]), cursor, scope);
  assert.equal(p.read(scope).seq, 1009);
  assert.equal(p.read(scope).components[1].state, 'degraded');
  p.applyStreamEvent(8, delayed, scope);
  const before = p.read(scope);
  assert.throws(() => p.applyStreamEvent(9, delayed, scope));
  assert.throws(() => p.applyStreamEvent(8, {...delayed, event_id:snap}, scope));
  assert.throws(() => p.applyStreamEvent(1009, {...delayed, seq:1010}, scope));
  assert.throws(() => p.applyBatch({after_seq:1009,scanned_seq:1110,events:[]}, scope));
  assert.deepEqual(p.read(scope), before);
  p.discard(scope);
  assert.throws(() => p.applyStreamEvent(8, delayed, scope), /session discarded/);
});
