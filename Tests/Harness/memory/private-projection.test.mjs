import test from 'node:test';
import assert from 'node:assert/strict';
import { PrivateMemoryProjection } from '../../../src/harness/memory/private-projection.mjs';

const id = digit => String(digit).repeat(8) + '-1111-4111-8111-111111111111';
const [principal, env, project, thread, thread2, snap, eventID] = [1, 2, 3, 4, 5, 6, 7].map(id);
const auth = () => ({ principal_id:principal, environment_id:env, project_id:project });
const note = (thread_id, content = 'fixture') => ({
  namespace:{ environment_id:env, project_id:project, thread_id, schema_version:2, note_revision:1 },
  content, revision:1
});
const page = (notes, more = {}) => ({ snapshot_id:snap, revision:1, as_of_seq:1, notes, ...more });
const event = () => ({
  event_id:eventID, sequence:2, entity_type:'MemoryNote', entity_key:JSON.stringify([env, project, thread2]),
  change:'upsert', value:note(thread2, 'new')
});

test('reconstitui atomicamente e aplica o evento uma vez após perda de cache', () => {
  const a = auth(), p = new PrivateMemoryProjection(a), batch = { after_seq:1, events:[event()] };
  p.begin(page([note(thread)], { next_cursor:'cursor' }), a);
  p.applyBatch(batch, a);
  p.applyBatch(batch, a);
  assert.deepEqual(p.read(a).notes, []);
  p.append(page([]), 'cursor', a);
  const final = p.read(a);
  assert.equal(final.seq, 2);
  assert.equal(final.notes.length, 2);
  p.applyBatch(batch, a);
  assert.deepEqual(p.read(a), final);
});

test('recusa troca de escopo, snapshot, cursor e replay divergente', () => {
  const a = auth(), p = new PrivateMemoryProjection(a);
  p.begin(page([note(thread)]), a);
  const before = p.read(a);
  assert.throws(() => p.read({ ...a }));
  for (const [patch, cursor] of [
    [{ revision:2 }, 'cursor'], [{ snapshot_id:id(8) }, 'cursor'], [{}, 'other'],
    [{ notes:[note(thread2)], next_cursor:'cursor' }, 'cursor']
  ]) {
    p.begin(page([note(thread)], { next_cursor:'cursor' }), a);
    assert.throws(() => p.append(page([], patch), cursor, a));
    assert.deepEqual(p.read(a), before);
  }
  for (const change of [
    { ...event(), entity_key:'wrong' }, { ...event(), extra:1 },
    { ...event(), value:{ ...note(thread2), namespace:{ ...note(thread2).namespace, project_id:thread } } }
  ]) {
    assert.throws(() => p.applyBatch({ after_seq:1, events:[change] }, a));
    assert.deepEqual(p.read(a), before);
  }
  p.applyBatch({ after_seq:1, events:[event()] }, a);
  assert.throws(() => p.applyBatch({ after_seq:1, events:[{ ...event(), value:note(thread2, 'different') }] }, a));
});

test('aceita lacuna filtrada por thread e recusa revisão regressiva', () => {
  const a = { ...auth(), thread_id:thread2 }, p = new PrivateMemoryProjection(a);
  p.begin(page([]), a);
  const gap = { ...event(), sequence:5 };
  p.applyBatch({ after_seq:1, events:[gap] }, a);
  assert.equal(p.read(a).seq, 5);
  const sameID = { ...event(), sequence:6 };
  assert.throws(() => p.applyBatch({ after_seq:5, events:[sameID] }, a));
  const lower = { ...event(), event_id:id(8), sequence:6 };
  assert.throws(() => p.applyBatch({ after_seq:5, events:[lower] }, a));
  assert.throws(() => p.begin(page([note(thread2)]), a));
  const projectScope = auth(), projectClient = new PrivateMemoryProjection(projectScope);
  projectClient.begin(page([]), projectScope);
  assert.throws(() => projectClient.applyBatch({ after_seq:1, events:[gap] }, projectScope));
});
