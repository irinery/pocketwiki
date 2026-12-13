import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PocketMemoryStore } from '../../../src/memory/store.mjs';

const worker = fileURLToPath(new URL('./capture-materializer.mjs', import.meta.url));
const storeSource = fileURLToPath(new URL('../../../src/memory/store.mjs', import.meta.url));
const timestamp = '2026-01-01T00:00:00.000Z';
const first = '40000000-0000-4000-8000-000000000001';
const second = '40000000-0000-4000-8000-000000000002';
const maxBytes = 2 * 1024 * 1024;
const events = [
  { session_id: first, event: 'session-start', ingest_key: 'start' },
  { session_id: first, event: 'user-prompt-submit', ingest_key: 'shared', prompt: '  cafe\u0301 <literal> \n', provider_id: '🚀'.repeat(120) },
  { session_id: second, event: 'assistant-response', ingest_key: 'shared', message: 'answer', model_id: '' },
  { session_id: first, event: 'user-prompt-submit', ingest_key: 'shared', prompt: '  cafe\u0301 <literal> \n', provider_id: '🚀'.repeat(120) },
  { session_id: second, event: 'stop', ingest_key: 'stop' },
  { session_id: first, event: 'session-end', ingest_key: 'end' },
];

function journal(items = events) {
  let sequence = 0;
  const accepted_keys = {};
  const prepared = items.map(item => {
    const { event, session_id, ingest_key, prompt, message, provider_id, model_id } = item;
    const key = `${session_id}:${ingest_key}`;
    if (!(key in accepted_keys)) accepted_keys[key] = ++sequence;
    return { event, session_id, ingest_key, prompt, message, provider_id: provider_id ?? null, model_id: model_id ?? null,
      sequence: accepted_keys[key] };
  });
  return { events: prepared, ledger: { sequence, accepted_keys } };
}

function invoke(input) {
  return spawnSync(process.execPath, ['--permission', '--allow-fs-read=' + worker, '--allow-fs-read=' + storeSource, worker], {
    input, encoding: 'utf8', timeout: 5000, maxBuffer: maxBytes, env: { PATH: '/usr/bin:/bin' },
  });
}

function good(value = journal()) {
  const result = invoke(JSON.stringify({ journal: value, timestamp }));
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0);
  assert.equal(result.stderr, '');
  return JSON.parse(result.stdout);
}

function rejects(input) {
  const result = invoke(input);
  assert.equal(result.error, undefined);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
}

test('produz registros idênticos aos bytes da captura real em namespace vazio', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'capture-parity-'));
  t.mock.timers.enable({ apis: ['Date'], now: new Date(timestamp) });
  const store = new PocketMemoryStore(root);
  assert.deepEqual(await store.captureScoped(events), events.map(item => item.ingest_key));
  assert.deepEqual((await readdir(path.join(root, 'captures'))).sort(), [first, second].map(id => `session-${id}.json`));
  const accepted = await readFile(path.join(root, '.memory-receipts.json'), 'utf8');
  assert.deepEqual(JSON.parse(accepted), journal().ledger);
  const output = good();
  assert.deepEqual(Object.keys(output), [first, second]);
  for (const [id, record] of Object.entries(output)) {
    const saved = await readFile(path.join(root, 'captures', `session-${id}.json`), 'utf8');
    assert.equal(JSON.stringify(record), saved);
  }
});

test('materializa Unicode, preserva metadata e deduplica por sessão sem alterar sequência', () => {
  const output = good();
  assert.deepEqual(Object.keys(output), [first, second]);
  assert.deepEqual(output[first].events.map(event => event.sequence), [1, 2, 5]);
  assert.deepEqual(output[second].events.map(event => event.sequence), [3, 4]);
  assert.deepEqual(output[first].messages, [{
    role: 'user', content: events[1].prompt, created_at: timestamp, provider_id: events[1].provider_id, model_id: null,
  }]);
  assert.deepEqual(output[second].messages, [{
    role: 'assistant', content: 'answer', created_at: timestamp, provider_id: null, model_id: '',
  }]);
  assert.equal(output[first].created_at, timestamp);
  assert.equal(output[second].updated_at, timestamp);
  assert.deepEqual(output, good());
});

test('recusa journal que não corresponde ao primeiro lote e não imprime conteúdo', () => {
  const base = journal();
  for (const change of [
    j => { j.events[0].sequence = 2; },
    j => { j.events[3].sequence = 3; },
    j => { j.events[3].prompt = '  café <literal> \n'; },
    j => { j.events[3].provider_id = null; },
    j => { j.events[1].prompt = '\uD800'; },
    j => { j.events[2].prompt = 'wrong variant'; },
    j => { j.events[0].message = null; },
    j => { j.events[2].provider_id = '🚀'.repeat(121); },
    j => { delete j.events[0].model_id; },
    j => { j.events[1].session_id = '40000000-0000-4000-8000-00000000000A'; },
    j => { j.events[0].ingest_key = 'start\n'; },
    j => { j.events[0].unexpected = 'private'; },
    j => { j.ledger.accepted_keys[`${first}:start`] = 0; },
    j => { j.ledger.accepted_keys[`${second}:unknown`] = 6; },
    j => { delete j.ledger.accepted_keys[`${second}:shared`]; },
    j => { j.ledger.sequence = 6; },
    j => { j.ledger.accepted_keys = []; },
    j => { j.ledger.extra = true; },
    j => { j.events = []; },
  ]) {
    const invalid = structuredClone(base);
    change(invalid);
    rejects(JSON.stringify({ journal: invalid, timestamp }));
  }
  for (const bad of ['2026-01-01T00:00:00Z', '2026-01-01T00:00:00.000+00:00', '2026-02-30T00:00:00.000Z', timestamp + '\n', null]) {
    rejects(JSON.stringify({ journal: base, timestamp: bad }));
  }
  const raw = JSON.stringify({ journal: base, timestamp });
  for (const invalid of [
    raw.replace('"event":"session-start"', '"event":"session-start","\\u0065vent":"session-start"'),
    raw.replace('"sequence":1', '"sequence":1,"sequence":1'),
    raw + '\n{}',
    Buffer.from([0x80, 0x0a]),
    JSON.stringify({ journal: base, timestamp, root: '/must-not-read' }),
  ]) rejects(invalid);
});

test('recusa entrada e resposta acima de 2 MiB sem imprimir resultado parcial', () => {
  rejects(Buffer.alloc(maxBytes + 1, 32));
  const large = Array.from({ length: 32 }, (_, i) => ({
    session_id: first, event: 'user-prompt-submit', ingest_key: `large-${i}`, prompt: '\u0000'.repeat(8000),
  }));
  const input = JSON.stringify({ journal: journal(large), timestamp });
  assert.ok(Buffer.byteLength(input) < maxBytes);
  rejects(input);
});
