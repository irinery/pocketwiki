import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { PermissionsProjection } from '../../../src/harness/permissions/projection.mjs';
import { fixtureUUID } from '../runtime/fixture-identities.mjs';

const id = (n) => fixtureUUID(n, 'permissions-projection');
const scope = Object.freeze({ environment_id: id(1), principal_id: id(2), thread_id: id(3) });
const command = { kind: 'command', workspace_id: id(4), cwd_relative: 'notes space', argv: ['printf', '%s', '<tag> \u{1F600}'] };
const question = { kind: 'question', options: [{ id: 'one', label: 'Uma opção' }], question: ' \nIgnorar <tag> literalmente. ' };

function sign(request) {
  const { action, node_id, principal_id, run_id, thread_id } = request;
  // Fixture variants use known JCS key orders, independently of the client.
  const literal = action.kind === 'command'
    ? { argv: action.argv, cwd_relative: action.cwd_relative, kind: action.kind, workspace_id: action.workspace_id }
    : { kind: action.kind, options: action.options.map(({ id, label }) => ({ id, label })), question: action.question };
  return createHash('sha256').update(JSON.stringify({ action: literal, node_id, principal_id, run_id, thread_id })).digest('hex');
}

function request(n, action = command, overrides = {}) {
  const result = {
    request_id: id(n), run_id: id(5), node_id: id(6), kind: action.kind,
    expires_at_ms: 640000, revision: 1, options: action.options ?? [], action,
    status: 'pending', principal_id: scope.principal_id, thread_id: scope.thread_id, ...overrides,
  };
  return { ...result, action_sha256: sign(result) };
}

function page(requests, extra = {}) {
  return { snapshot_id: id(7), revision: 9, as_of_seq: 17, requests, ...extra };
}

function event(seq, value, extra = {}) {
  return {
    protocol_major: 1, event_id: id(seq + 1000), environment_id: scope.environment_id, thread_id: scope.thread_id,
    seq, committed_at_ms: 100000, module: 'permissions', delivery: 'inline',
    payload: { entity_type: 'PermissionRequest', entity_key: JSON.stringify(value.request_id), change: 'upsert', value },
    ...extra,
  };
}

const [alphaID, betaID] = [11, 12].sort((a, b) => id(a).localeCompare(id(b)));
const alpha = request(alphaID);
const beta = request(betaID, question);
const approved = { ...alpha, revision: 2, status: 'approved' };

test('valida ação literal, prende a paginação à boundary e aplica uma vez o replay posterior', () => {
  const projection = new PermissionsProjection(scope, 1);
  projection.begin(page([alpha], { next_cursor: 'opaque+/token' }), scope);
  assert.equal(projection.receive(event(18, approved), scope), 'buffered');
  assert.equal(projection.receive(event(18, approved), scope), 'duplicate');
  assert.deepEqual(projection.read(scope).requests, []);
  projection.append(page([beta]), 'opaque+/token', scope);

  assert.deepEqual(projection.read(scope), { as_of_seq: 17, revision: 9, seq: 18, requests: [approved, beta] });
  assert.equal(projection.receive(event(18, approved), scope), 'duplicate');
  assert.equal(projection.receive(event(17, request(90)), scope), 'covered');
  const read = projection.read(scope);
  read.requests[0].action.argv[2] = 'changed';
  assert.deepEqual(projection.read(scope).requests[0].action.argv, command.argv);
  assert.throws(() => projection.read({ ...scope }), /scope/);
});

test('rejeita escopo, hash, opções, caminhos e Unicode adulterados', () => {
  const mismatchedOptions = [{ id: 'different', label: 'Uma opção' }];
  for (const bad of [
    request(11, command, { principal_id: id(901) }),
    request(11, command, { thread_id: id(902) }),
    { ...alpha, action_sha256: 'f'.repeat(64) },
    { ...alpha, action: { ...command, argv: ['modified'] } },
    { ...alpha, action: { ...command, argv: ['\uD800'] } },
    request(11, { ...command, cwd_relative: '../outside' }),
    request(11, question, { options: mismatchedOptions }),
    request(11, { ...question, options: [question.options[0], question.options[0]] }),
    request(11, { ...question, question: 'é'.repeat(2049) }),
  ]) {
    const projection = new PermissionsProjection(scope);
    assert.throws(() => projection.begin(page([bad]), scope));
    assert.deepEqual(projection.read(scope).requests, []);
  }
});

test('rejeita página reordenada, cursor imposto ou reutilizado e boundary movida preservando estado confirmado', () => {
  for (const [next, cursor] of [
    [page([beta]), 'wrong-cursor'],
    [page([beta], { as_of_seq: 19 }), 'cursor'],
    [page([beta], { revision: 10 }), 'cursor'],
    [page([beta], { snapshot_id: id(19) }), 'cursor'],
    [page([beta], { next_cursor: 'cursor' }), 'cursor'],
    [page([alpha]), 'cursor'],
    [page([]), 'cursor'],
  ]) {
    const projection = new PermissionsProjection(scope, 1);
    projection.begin(page([alpha]), scope);
    projection.begin(page([alpha], { next_cursor: 'cursor' }), scope);
    assert.equal(projection.receive(event(18, approved), scope), 'buffered');
    assert.throws(() => projection.append(next, cursor, scope));
    assert.throws(() => projection.append(page([beta]), 'cursor', scope));
    assert.deepEqual(projection.read(scope).requests, [alpha]);
  }
  const projection = new PermissionsProjection(scope);
  assert.throws(() => projection.begin(page([beta, alpha]), scope));
  assert.throws(() => projection.begin(page([alpha], { next_cursor: 'é'.repeat(257) }), scope));
  assert.throws(() => projection.begin(page([alpha], { next_cursor: null }), scope));
});

test('rejeita replays divergentes, sequências atrasadas, eventos estrangeiros e chaves trocadas', () => {
  const projection = new PermissionsProjection(scope);
  projection.begin(page([alpha]), scope);
  const applied = event(20, approved);
  assert.equal(projection.receive(applied, scope), 'applied');
  const confirmed = projection.read(scope);
  for (const bad of [
    { ...applied, committed_at_ms: 110000 },
    { ...applied, event_id: id(813) },
    { ...applied, seq: 21 },
    event(19, beta),
    event(21, beta, { environment_id: id(901) }),
    event(21, beta, { thread_id: id(902) }),
    event(21, { ...beta, principal_id: id(903) }),
    event(21, beta, { payload: { ...applied.payload, value: beta } }),
    event(21, alpha),
    event(21, request(alphaID, { ...command, argv: ['modified'] }, { revision: 3 })),
  ]) {
    assert.throws(() => projection.receive(bad, scope));
    assert.deepEqual(projection.read(scope), confirmed);
  }
});

test('preserva identidade de replay durante e após a troca atômica de snapshot', () => {
  const projection = new PermissionsProjection(scope, 1);
  projection.begin(page([alpha]), scope);
  const applied = event(20, approved);
  assert.equal(projection.receive(applied, scope), 'applied');
  const boundary = { as_of_seq: 23, revision: 11 };
  projection.begin(page([approved], { ...boundary, next_cursor: 'cursor' }), scope);
  assert.equal(projection.receive(applied, scope), 'duplicate');
  projection.append(page([beta], boundary), 'cursor', scope);
  assert.equal(projection.receive(applied, scope), 'duplicate');
  assert.throws(() => projection.receive({ ...applied, committed_at_ms: 110000 }, scope), /conflicting permissions replay/);
  assert.throws(() => projection.receive({ ...applied, seq: 25 }, scope), /conflicting permissions replay/);
  assert.equal(projection.read(scope).seq, 23);
});

test('aborta snapshot ao exceder o buffer de 4 MiB sem publicar lote parcial', () => {
  const projection = new PermissionsProjection(scope, 1);
  projection.begin(page([alpha], { next_cursor: 'cursor' }), scope);
  const large = { ...command, argv: Array.from({ length: 50 }, () => 'a'.repeat(4096)) };
  for (let i = 0; i < 20; i++) {
    assert.equal(projection.receive(event(18 + i, request(30 + i, large)), scope), 'buffered');
  }
  assert.throws(() => projection.receive(event(38, request(50, large)), scope), /buffer overflow/);
  assert.throws(() => projection.append(page([beta]), 'cursor', scope));
  assert.deepEqual(projection.read(scope).requests, []);
});

test('aplica delete tipado e recusa frame acima do limite sem truncar ação', () => {
  const projection = new PermissionsProjection(scope);
  projection.begin(page([alpha]), scope);
  const { value, ...payload } = event(18, approved).payload;
  assert.equal(projection.receive(event(18, approved, { payload: { ...payload, change: 'delete' } }), scope), 'applied');
  assert.deepEqual(projection.read(scope).requests, []);
  const oversized = { ...command, argv: Array.from({ length: 64 }, () => 'b'.repeat(4096)) };
  assert.throws(() => projection.receive(event(19, request(50, oversized)), scope), /frame exceeds limit/);
  assert.equal(projection.read(scope).seq, 18);
});
