import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { constants, openSync, closeSync, mkdtempSync, readFileSync } from 'node:fs';
import { MemoryHarnessService } from '../../../src/harness/memory/service.mjs';
import { fileURLToPath } from 'node:url';
import { runMemoryProjectionProcessProof } from './projection-process-proof.mjs';

const worker = fileURLToPath(new URL('./projection-worker.mjs', import.meta.url));
const scope = {
  principal_id:'11111111-1111-4111-8111-111111111111',
  environment_id:'22222222-2222-4222-8222-222222222222',
  project_id:'33333333-3333-4333-8333-333333333333'
};
const line = value => JSON.stringify(value) + '\n';
const run = input => spawnSync(process.execPath, [worker], {
  input, encoding:'utf8', maxBuffer:4 * 1024 * 1024, timeout:5000, env:{PATH:'/usr/bin:/bin'}
});

test('store real e consumidor em processos distintos reconstroem snapshot com mutação', async () => {
  const proof = await runMemoryProjectionProcessProof({parent:os.tmpdir()});
  assert.deepEqual(proof, {pages:2, initial_notes:2, final_notes:3, applied:1,
    duplicates:2, scope_discarded:true, distinct_processes:true});
});

test('troca de escopo descarta sessão e nunca processa instruções posteriores', () => {
  for (const changed of [
    {...scope, project_id:'44444444-4444-4444-8444-444444444444'},
    {...scope, thread_id:null}
  ]) {
    const result = run(line({type:'init', scope}) + line({type:'read', scope:changed}) + line({type:'read', scope}));
    assert.equal(result.status, 1);
    assert.equal(result.stderr, '');
    assert.equal(result.stdout, line({ok:true}) + line({ok:false}));
  }
});

test('rejeita chaves JSON duplicadas e comandos desconhecidos sem eco', () => {
  for (const input of ['{"type":"init","type":"read"}\n', line({type:'shell', scope, command:'synthetic-secret'})]) {
    const result = run(input);
    assert.equal(result.status, 1);
    assert.equal(result.stderr, '');
    assert.equal(result.stdout, line({ok:false}));
  }
});


// Node 22 emits its own experimental notice when the notes lock first
// loads SQLite. No worker output, arbitrary PID or extra bytes are allowed.
function assertNotesStderr(result) {
  if (result.stderr.length === 0) return;
  const warning = Buffer.from(`(node:${result.pid}) ExperimentalWarning: SQLite is an experimental feature and might change at any time\n(Use \`node --trace-warnings ...\` to show where the warning was created)\n`);
  assert.ok(process.versions.node.startsWith('22.') && result.stderr.equals(warning), 'unexpected notes worker stderr');
}

test('leitor de notas aceita apenas grant de projeto e o diretório no descritor', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'memory-notes-reader-'));
  const other = mkdtempSync(path.join(os.tmpdir(), 'memory-notes-other-'));
  const service = new MemoryHarnessService({root, policy:() => true, association:() => true});
  for (const thread of ['44444444-4444-4444-8444-444444444444', '55555555-5555-4555-8555-555555555555']) {
    const namespace = {environment_id:scope.environment_id, project_id:scope.project_id,
      thread_id:thread, schema_version:2, note_revision:0};
    const identity = {principal_id:scope.principal_id, environment_id:scope.environment_id,
      aggregate_id:scope.project_id, thread_id:thread, scopes:['memory.write']};
    await service.notePut(identity, {namespace, content:'fixture', expected_revision:0});
  }
  const notesPath = path.join(root, 'v2', scope.environment_id, 'projects', scope.project_id, '.memory-notes.json');
  const before = readFileSync(notesPath);
  const fd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  const script = fileURLToPath(new URL('./kernel-notes-worker.mjs', import.meta.url));
  const invoke = (input, cwd = root) => spawnSync(process.execPath, [script], {
    cwd, env:{PATH:'/usr/bin:/bin'}, stdio:['pipe','pipe','pipe',fd],
    input, timeout:5000, maxBuffer:4 * 1024 * 1024
  });
  try {
    const first = invoke(JSON.stringify({grant:scope, operation:'snapshot', page_size:1}));
    assert.equal(first.status, 0); assertNotesStderr(first);
    const page = JSON.parse(first.stdout); assert.ok(page.next_cursor);
    const second = invoke(JSON.stringify({grant:scope, operation:'snapshot', cursor:page.next_cursor}));
    assert.equal(second.status, 0); assertNotesStderr(second); assert.equal(JSON.parse(second.stdout).snapshot_id, page.snapshot_id);
    const events = invoke(JSON.stringify({grant:scope, operation:'eventsSince', after_seq:0}));
    assert.equal(events.status, 0); assertNotesStderr(events); assert.equal(JSON.parse(events.stdout).length, 2);
    for (const [input, cwd] of [
      [JSON.stringify({grant:scope, operation:'snapshot', page_size:2}), root],
      [JSON.stringify({grant:{...scope, thread_id:'44444444-4444-4444-8444-444444444444'}, operation:'snapshot', page_size:1}), root],
      ['{"grant":{},"grant":{},"operation":"snapshot","page_size":1}', root],
      [JSON.stringify({grant:scope, operation:'snapshot', page_size:1}), other]
    ]) {
      const denied = invoke(input, cwd);
      assert.equal(denied.status, 1); assert.equal(denied.stdout.length, 0); assert.equal(denied.stderr.length, 0);
    }
    assert.deepEqual(readFileSync(notesPath), before);
  } finally { closeSync(fd); }
});
