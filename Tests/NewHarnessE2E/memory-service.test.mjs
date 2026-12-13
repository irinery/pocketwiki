import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DEFAULT_FIXTURE_SEED } from '../Harness/runtime/fixture-identities.mjs';
import { runMemoryServiceProof } from './memory-service.mjs';

test('SERVICE-0013 exercises the real memory service across process boundaries and stays partial', { timeout:65_000 }, async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'pocketwiki-service-0013-'));
  const proof = await runMemoryServiceProof({ workDir:path.join(workspace, 'fixture') });
  assert.deepEqual(proof, { scenario:'SERVICE-0013', status:'partial', seed:DEFAULT_FIXTURE_SEED,
    checks:{ '01-01':{ hashes_verified:2, scopes:3 },
      '01-02':{ ack_lost:true, separate_processes:true, persisted_messages:1, accepted_keys_stable:true },
      '01-03':{ mapped:true, cas_conflicts:1 }, '01-04':{ traversal_denied:true, symlink_denied:true, historical_only:true },
      '01-05':{ pages:3, as_of_seq:101, events_applied:1, final_notes:102 } },
    additional:{ ingest_collision_rejected:true, interrupted_intent_preserved:true, portable_export_redacted:true },
    missing:['kernel_authorization_and_association', 'production_recall_lease', 'authorized_recovery', 'export_approval',
      'product_client_replay', 'pinned_e2_and_swift_parity'] });
});

test('SERVICE-0013 rejects symlinked parents and existing locations without exposing paths', async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'pocketwiki-service-0013-negative-'));
  const existing = path.join(workspace, 'existing');
  const alias = path.join(workspace, 'alias');
  await mkdir(existing, { mode:0o700 });
  const sentinel = path.join(existing, 'sentinel');
  await writeFile(sentinel, 'proof fixture', { flag:'wx' });
  await symlink(existing, alias);
  const hidden = { code:'ERR_MEMORY_PROOF_FIXTURE', message:'ERR_MEMORY_PROOF_FIXTURE' };
  await assert.rejects(runMemoryServiceProof({ workDir:existing }), hidden);
  await assert.rejects(runMemoryServiceProof({ workDir:path.join(alias, 'fixture') }), hidden);
  await assert.rejects(runMemoryServiceProof({ workDir:path.join(workspace, 'expired'), deadline:Date.now() }), {
    code:'ERR_MEMORY_PROOF_TIMEOUT', message:'ERR_MEMORY_PROOF_TIMEOUT'
  });
  assert.deepEqual((await readdir(workspace)).sort(), ['alias', 'existing']);
  assert.deepEqual(await readdir(existing), ['sentinel']);
  assert.equal(await readFile(sentinel, 'utf8'), 'proof fixture');
});
