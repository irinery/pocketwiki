import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WorkspacesProjection } from '../../../src/harness/workspaces/projection.mjs';
import { fixtureUUID } from '../runtime/fixture-identities.mjs';

const id = (n) => fixtureUUID(n, 'workspaces-projection');
const scope = Object.freeze({ environment_id: id(1), principal_id: id(2) });
const initial = { permission_mode: 'supervised', base_branch: 'main', origin: 'builtin' };
const current = { permission_mode: 'edits', base_branch: 'fixture-base', origin: 'environment' };
const snapshotID = id(3);

function project(n) {
  return { project_id: id(n), environment_id: scope.environment_id, root_relative: `workspace-${n}`, title: `Projeto ${n}` };
}

const projects = [project(4), project(5)].sort((a, b) => a.project_id.localeCompare(b.project_id));
const [alpha, beta] = projects;
const lease = {
  lease_id: id(6), workspace_id: id(7), thread_id: id(8), state: 'active',
  mode: 'project', relative_location: alpha.root_relative,
};

function page(extra = {}) {
  return { snapshot_id: snapshotID, revision: 2, as_of_seq: 5, projects: [], leases: [], settings: initial, ...extra };
}

function stream(seq, payload, extra = {}) {
  return {
    protocol_major: 1, environment_id: scope.environment_id, event_id: id(10000 + seq),
    seq, committed_at_ms: 1000, module: 'workspaces', delivery: 'inline', payload, ...extra,
  };
}

function settings(seq, value = current, key = [scope.environment_id, null]) {
  return stream(seq, { entity_type: 'WorkspaceSettings', entity_key: JSON.stringify(key), change: 'upsert', value });
}

function projectEvent(seq, value, key = value.project_id) {
  return stream(seq, { entity_type: 'ProjectRecord', entity_key: JSON.stringify(key), change: 'upsert', value });
}

test('carrega coleções na ordem R1 e publica tudo de uma vez com o replay de settings', () => {
  const projection = new WorkspacesProjection(scope, 1);
  projection.begin(page({ leases: [lease], next_cursor: 'one' }), scope);
  projection.append(page({ projects: [alpha], next_cursor: 'two' }), 'one', scope);
  assert.equal(projection.receive(settings(7), scope), 'buffered');
  assert.equal(projection.receive(settings(7), scope), 'duplicate');
  assert.deepEqual(projection.read(scope), { as_of_seq: 0, revision: 0, seq: 0, settings: null, projects: [], leases: [] });
  projection.append(page({ projects: [beta] }), 'two', scope);
  assert.deepEqual(projection.read(scope), { as_of_seq: 5, revision: 2, seq: 7, settings: current, projects, leases: [lease] });
  assert.equal(projection.receive(settings(7), scope), 'duplicate');
  assert.equal(projection.receive(settings(5), scope), 'covered');
  const copy = projection.read(scope);
  copy.settings.base_branch = 'changed';
  copy.projects[0].title = 'changed';
  assert.deepEqual(projection.read(scope).settings, current);
  assert.deepEqual(projection.read(scope).projects, projects);
});

test('rejeita snapshots fora do escopo, paths inseguros e identificadores inválidos', () => {
  for (const bad of [
    page({ projects: [{ ...alpha, environment_id: id(99) }] }),
    page({ projects: [{ ...alpha, project_id: alpha.project_id.toUpperCase() }] }),
    page({ projects: [{ ...alpha, root_relative: '../other' }] }),
    page({ projects: [{ ...alpha, title: '\uD800' }] }),
    page({ leases: [{ ...lease, relative_location: '/external' }] }),
    page({ settings: { ...initial, origin: 'project' } }),
    page({ projects: [alpha], next_cursor: 'é'.repeat(257) }),
    page({ next_cursor: null }),
    page({ next_cursor: 'no-progress' }),
  ]) {
    const projection = new WorkspacesProjection(scope);
    assert.throws(() => projection.begin(bad, scope));
    assert.deepEqual(projection.read(scope).projects, []);
  }
  const projection = new WorkspacesProjection(scope, 1);
  assert.throws(() => projection.begin(page({ projects: [alpha], leases: [lease] }), scope));
  assert.throws(() => projection.read({ ...scope }), /scope/);
  assert.throws(() => new WorkspacesProjection({ ...scope, project_id: id(99) }), /scope/);
});

test('aborta a paginação inválida, preservando o snapshot anterior e descartando eventos pendentes', () => {
  for (const [next, cursor] of [
    [page({ projects: [beta] }), 'incorrect'],
    [page({ projects: [beta], as_of_seq: 6 }), 'cursor'],
    [page({ projects: [beta], revision: 3 }), 'cursor'],
    [page({ projects: [beta], snapshot_id: id(99) }), 'cursor'],
    [page({ projects: [beta], next_cursor: 'cursor' }), 'cursor'],
    [page({ projects: [alpha] }), 'cursor'],
    [page({ leases: [lease] }), 'cursor'],
    [page({ projects: [beta], settings: current }), 'cursor'],
    [page(), 'cursor'],
  ]) {
    const projection = new WorkspacesProjection(scope, 1);
    projection.begin(page({ projects: [alpha] }), scope);
    const confirmed = projection.read(scope);
    projection.begin(page({ projects: [alpha], next_cursor: 'cursor' }), scope);
    assert.equal(projection.receive(settings(7), scope), 'buffered');
    assert.throws(() => projection.append(next, cursor, scope));
    assert.throws(() => projection.append(page({ projects: [beta] }), 'cursor', scope));
    assert.deepEqual(projection.read(scope), confirmed);
  }
});

test('valida chaves e escopo dos eventos e mantém settings de outros projetos fora do singleton', () => {
  const projection = new WorkspacesProjection(scope);
  projection.begin(page({ projects }), scope);
  assert.equal(projection.receive(settings(6, { ...current, origin: 'project' }, [scope.environment_id, alpha.project_id]), scope), 'applied');
  assert.deepEqual(projection.read(scope).settings, initial);
  assert.equal(projection.receive(settings(7), scope), 'applied');
  const confirmed = projection.read(scope);
  for (const bad of [
    { ...settings(8), environment_id: id(99) },
    { ...settings(8), thread_id: id(99) },
    { ...settings(8), module: 'providers' },
    { ...settings(8), committed_at_ms: -1 },
    settings(8, current, [id(99), null]),
    settings(8, current, [scope.environment_id]),
    settings(8, { ...current, origin: 'project' }),
    projectEvent(8, beta, alpha.project_id),
    projectEvent(8, { ...beta, environment_id: id(99) }),
    stream(8, undefined, { delivery: 'reference', payload_ref: id(99) }),
  ]) {
    assert.throws(() => projection.receive(bad, scope));
    assert.deepEqual(projection.read(scope), confirmed);
  }
  const deletion = stream(8, { entity_type: 'ProjectRecord', entity_key: JSON.stringify(alpha.project_id), change: 'delete' });
  assert.equal(projection.receive(deletion, scope), 'applied');
  assert.deepEqual(projection.read(scope).projects, [beta]);
  assert.equal(projection.receive(deletion, scope), 'duplicate');
  const unknownDefault = stream(9, { entity_type: 'WorkspaceSettings', entity_key: JSON.stringify([scope.environment_id, null]), change: 'delete' });
  assert.throws(() => projection.receive(unknownDefault, scope), /resnapshot/);
  assert.deepEqual(projection.read(scope).settings, current);
});

test('rejeita replay divergente por ID e sequência mesmo depois de novo snapshot', () => {
  const projection = new WorkspacesProjection(scope);
  projection.begin(page({ projects }), scope);
  const applied = settings(7);
  assert.equal(projection.receive(applied, scope), 'applied');
  assert.throws(() => projection.begin(page({ projects }), scope));
  assert.throws(() => projection.receive(settings(6), scope), /order/);
  projection.begin(page({ projects, settings: current, revision: 3, as_of_seq: 7 }), scope);
  assert.equal(projection.receive(applied, scope), 'duplicate');
  assert.throws(() => projection.receive(settings(7, { ...current, base_branch: 'tampered' }), scope), /conflicting workspaces replay/);
  assert.throws(() => projection.receive({ ...applied, seq: 8 }, scope), /conflicting workspaces replay/);
  assert.throws(() => projection.receive({ ...applied, event_id: id(88) }, scope), /conflicting workspaces sequence/);
  assert.deepEqual(projection.read(scope).settings, current);
});

test('aborta o snapshot ao exceder os 4 MiB de eventos pendentes', () => {
  const projection = new WorkspacesProjection(scope, 1);
  projection.begin(page({ projects: [alpha], next_cursor: 'cursor' }), scope);
  const large = { ...project(90), root_relative: 'a'.repeat(4096), title: 'b'.repeat(4096) };
  let buffered = 0;
  for (let seq = 6; seq < 600; seq++) {
    const frame = projectEvent(seq, large);
    try {
      assert.equal(projection.receive(frame, scope), 'buffered');
      buffered++;
    } catch (error) {
      assert.match(error.message, /buffer overflow/);
      break;
    }
  }
  assert.ok(buffered < 594 && buffered > 400);
  assert.throws(() => projection.append(page({ projects: [beta] }), 'cursor', scope));
  assert.deepEqual(projection.read(scope).projects, []);
});
