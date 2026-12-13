import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MemoryHarnessService } from '../../../src/harness/memory/service.mjs';

const worker = fileURLToPath(new URL('./owner-export.mjs', import.meta.url));
const namespace = {environment_id:'11111111-1111-4111-8111-111111111111', project_id:'22222222-2222-4222-8222-222222222222',
  thread_id:'33333333-3333-4333-8333-333333333333', schema_version:2, note_revision:0};
const id = '44444444-4444-4444-8444-444444444444';
const timestamp = '2026-01-01T00:00:00.000Z';
const secret = 'private phrase token=synthetic-secret /Users/fixture/private';
const fixture = () => ({namespace:{...namespace}, session:{id, schema_version:1, created_at:timestamp, updated_at:timestamp,
  messages:[{role:'user', content:secret, created_at:timestamp, provider_id:'private-provider', model_id:'private-model'}],
  events:[{event:'user-prompt-submit', session_id:id, ingest_key:'private-key', sequence:1, created_at:timestamp,
    prompt:secret, provider_id:'private-provider', model_id:'private-model'}]}});
const run = input => spawnSync(process.execPath, [worker], {input, encoding:'utf8', timeout:5000,
  maxBuffer:2 * 1024 * 1024, env:{PATH:'/usr/bin:/bin'}});
const digest = value => createHash('sha256').update(value).digest('hex');

test('exporta só o formato portátil aprovado sem texto livre, notas ou metadados', () => {
  const result = run(JSON.stringify(fixture()));
  assert.equal(result.status, 0); assert.equal(result.stderr, '');
  const output = JSON.parse(result.stdout);
  assert.deepEqual(Object.keys(output).sort(), ['content', 'sha256']);
  assert.equal(output.sha256, digest(output.content));
  assert.doesNotMatch(result.stdout, /private phrase|synthetic-secret|Users\/fixture|private-provider|private-model|private-key/);
  const content = JSON.parse(output.content);
  assert.deepEqual(content, {schema_version:2, namespace:{environment_id:namespace.environment_id,
    project_id:namespace.project_id, thread_id:namespace.thread_id}, sessions:[{schema_version:1, id,
    created_at:timestamp, updated_at:timestamp, messages:[{role:'user',content:'[redacted]',created_at:timestamp}],
    events:[{event:'user-prompt-submit',session_id:id,ingest_key:digest('memory-export\0private-key'),prompt:'[redacted]',sequence:1}]}]});
  assert.equal(run(JSON.stringify(fixture())).stdout, result.stdout);
});

test('recusa input ambíguo, mutações, dados excedentes e escopo inválido sem eco', () => {
  const values = [];
  for (const mutate of [
    x => {x.note = {content:secret};}, x => {x.session.note = secret;},
    x => {x.namespace.project_id += '\n';}, x => {x.namespace.note_revision = 1;},
    x => {x.session.events[0].session_id = namespace.thread_id;},
    x => {x.session.events[0].prompt = 'different';}, x => {x.session.messages[0].content = 'different';},
    x => {x.session.events[0].sequence = 0;}, x => {x.session.events[0].provider_id = 'p'.repeat(121);},
    x => {x.session.events[0].ingest_key += '\n';},
    x => {x.session.created_at = '2026-02-30T00:00:00.000Z';},
    x => {x.session.events[0].extra = secret;}
  ]) { const input = fixture(); mutate(input); values.push(JSON.stringify(input)); }
  values.push('{"namespace":{},"namespace":{},"session":{}}', Buffer.alloc(2 * 1024 * 1024 + 1, 32));
  for (const input of values) {
    const result = run(input);
    assert.equal(result.status, 1); assert.equal(result.stdout, ''); assert.equal(result.stderr, '');
  }
});

test('a fachada real importa o pacote redigido na fixture isolada', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'owner-export-import-'));
  const workerResult = run(JSON.stringify(fixture()));
  assert.equal(workerResult.status, 0);
  const {content} = JSON.parse(workerResult.stdout);
  const service = new MemoryHarnessService({root, policy:() => true, association:() => true});
  const auth = {principal_id:'55555555-5555-4555-8555-555555555555', environment_id:namespace.environment_id,
    aggregate_id:namespace.project_id, thread_id:namespace.thread_id, scopes:['memory.write']};
  assert.deepEqual(await service.importNamespace(auth, {namespace, content}), {imported_count:1});
});
