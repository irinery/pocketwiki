import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { constants, openSync, closeSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { memoryProofIdentities } from './service-proof-fixture.mjs';
import { DEFAULT_FIXTURE_SEED } from '../runtime/fixture-identities.mjs';

test('o writer de memória recusa outra árvore e campos além do grant sem ecoar a entrada', () => {
  const script = fileURLToPath(new URL('./kernel-write-worker.mjs',import.meta.url));
  const held = mkdtempSync(path.join(tmpdir(), 'memory-held-'));
  const other = mkdtempSync(path.join(tmpdir(), 'memory-other-'));
  const fd = openSync(held,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
  const grant = memoryProofIdentities(DEFAULT_FIXTURE_SEED).a;
  const note = {operation:'memory.note.put', grant, content:'synthetic-private-content', expected_revision:0};
  const reject = (cwd, request) => {
    const result = spawnSync(process.execPath,[script], {
      cwd, env:{}, input:JSON.stringify(request), stdio:['pipe','pipe','pipe',fd], timeout:5000, maxBuffer:1024
    });
    assert.equal(result.status,1);
    assert.ok(result.stdout.length === 0 && !result.stderr.includes(note.content));
    assert.deepEqual(readdirSync(cwd),[]);
  };
  try {
    reject(other,note);
    reject(held,{...note, grant:{...grant, scopes:['execute']}});
    reject(held,{...note,namespace:{project_id:grant.project_id}});
    reject(held,{...note, content:'x'.repeat(16385)});
    reject(held,{operation:'memory.map_legacy',grant,session_id:'../other'});
    reject(held,{...note,operation:'memory.import'});
  } finally { closeSync(fd); }
});
