import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MemoryHarnessService } from '../../../src/harness/memory/service.mjs';
import { memoryNamespacePath, rankMemoryRecall } from '../../../src/memory/store.mjs';
import { withTrustedMemoryRecall } from '../../../src/harness/memory/trusted-session-reader.mjs';
import { fixtureRecallGrant } from './recall-grant-fixture.mjs';

const id = (group, n) => `${group}0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const namespace = { environment_id:id(1, 1), project_id:id(2, 1), thread_id:id(3, 1) };
const auth = {
  principal_id:id(5, 1), environment_id:namespace.environment_id, aggregate_id:namespace.project_id,
  thread_id:namespace.thread_id, scopes:['context.read', 'memory.personal.read']
};
const input = { ...namespace, question:'postgres beta', include_personal_note:false };
const authorized = { policy:async () => true, association:async () => true };

const tempRoot = () => mkdtemp(path.join(tmpdir(), 'pocketwiki-memory-grant-'));
const record = (n, content) => ({ schema_version:1, id:id(4, n), messages:[{ role:'user', content }] });
const sessionFile = (n) => `session-${id(4, n)}.json`;
const writeJSON = (file, value) => writeFile(file, JSON.stringify(value), { mode:0o600, flag:'wx' });

async function seedSession(root, scope, n, content) {
  const directory = memoryNamespacePath(root, scope);
  const captures = path.join(directory, 'captures');
  await mkdir(captures, { recursive:true, mode:0o700 });
  await writeJSON(path.join(captures, sessionFile(n)), record(n, content));
  return directory;
}

test('recall uses only the host grant and returns deterministic provenance and authorized notes', async () => {
  const root = await tempRoot();
  const grantRoot = await tempRoot();
  await seedSession(grantRoot, namespace, 2, 'postgres');
  const directory = await seedSession(grantRoot, namespace, 1, 'postgres beta scoped');
  await seedSession(grantRoot, { ...namespace, project_id:id(2, 2) }, 3, 'postgres beta other project');
  await seedSession(grantRoot, { environment_id:namespace.environment_id, thread_id:namespace.thread_id }, 4, 'postgres beta thread');
  await writeJSON(path.join(grantRoot, sessionFile(5)), record(5, 'postgres beta unassigned legacy'));
  await writeJSON(path.join(directory, '.memory-notes.json'), { notes:{
    [JSON.stringify([namespace.environment_id, namespace.project_id, namespace.thread_id])]:{ revision:2, content:'note scoped' },
    [JSON.stringify([namespace.environment_id, namespace.project_id, id(3, 2)])]:{ revision:3, content:'note other thread' }
  } });

  const scopes = [];
  const grant = fixtureRecallGrant(grantRoot).withRecallGrant;
  const service = new MemoryHarnessService({ root, ...authorized, withRecallGrant:({ signal, ...scope }, read) => {
    assert.equal(signal.aborted, false);
    scopes.push(scope);
    return grant(scope, read);
  } });
  const history = await service.recallScoped(auth, input);
  assert.deepEqual(await service.recallScoped(auth, input), history);
  assert.deepEqual(history.hits.map((hit) => hit.session_id), [id(4, 1), id(4, 2)]);
  const [first] = history.hits;
  assert.deepEqual({ ...first, message_id:undefined }, {
    session_id:id(4, 1), message_id:undefined, snippet:'[user] postgres beta scoped', source:'history',
    sha256:createHash('sha256').update('[user] postgres beta scoped').digest('hex'),
    environment_id:namespace.environment_id, project_id:namespace.project_id, trust:'historical'
  });
  assert.match(first.message_id, /^[a-f0-9-]{36}$/);
  assert.equal(history.note_revision, 0);
  assert.equal(scopes.length, 2);
  assert.deepEqual(scopes[0], { principal_id:auth.principal_id, namespace, scope:'context.read', personal:false });

  const withNote = await service.recallScoped(auth, { ...input, include_personal_note:true });
  assert.equal(withNote.note_revision, 2);
  assert.equal(withNote.hits[0].source, 'note');
  assert.equal(withNote.hits[0].snippet, 'note scoped');
  assert.doesNotMatch(withNote.context, /other thread|other project|unassigned legacy/);
  assert.equal(scopes.at(-1).personal, true);

  const { project_id, ...threadInput } = input;
  const thread = await service.recallScoped(auth, threadInput);
  assert.deepEqual(thread.hits.map((hit) => hit.session_id), [id(4, 4)]);
  assert.deepEqual(await readdir(root), []);
});

test('denied authorization never reaches the host and missing grants fail closed', async () => {
  const root = await tempRoot();
  await seedSession(root, namespace, 1, 'postgres beta pathname');
  const unavailable = new MemoryHarnessService({ root, ...authorized });
  await assert.rejects(unavailable.recallScoped(auth, input), { code:'ERR_MEMORY_UNAVAILABLE' });
  const withRecallGrant = () => assert.fail('Host grant must not be called without authorization');
  const policyDenied = new MemoryHarnessService({ root, ...authorized, policy:async () => false, withRecallGrant });
  await assert.rejects(policyDenied.recallScoped(auth, input), { code:'ERR_FORBIDDEN' });
  const associationDenied = new MemoryHarnessService({ root, ...authorized, association:async () => false, withRecallGrant });
  await assert.rejects(associationDenied.recallScoped(auth, input), { code:'ERR_FORBIDDEN' });
  const noPersonal = new MemoryHarnessService({ root, ...authorized, withRecallGrant });
  await assert.rejects(noPersonal.recallScoped({ ...auth, scopes:['context.read'] }, { ...input, include_personal_note:true }), { code:'ERR_SCOPE' });
  const declined = new MemoryHarnessService({ root, ...authorized, withRecallGrant:async () => undefined });
  await assert.rejects(declined.recallScoped(auth, input), { code:'ERR_UNAVAILABLE' });
});

test('empty scopes stay empty and pending intents prevent any recall', async () => {
  const root = await tempRoot();
  const service = new MemoryHarnessService({ root, ...authorized, ...fixtureRecallGrant(root) });
  assert.deepEqual(await service.recallScoped(auth, input), { hits:[], context:'', note_revision:0 });
  assert.deepEqual(await readdir(root), []);

  const directory = await seedSession(root, namespace, 1, 'postgres beta pending commit');
  const journal = path.join(directory, '.capture-intent.json');
  await writeFile(journal, 'synthetic intent', { mode:0o600, flag:'wx' });
  await assert.rejects(service.recallScoped(auth, input), { code:'ERR_MEMORY_UNAVAILABLE' });
  assert.equal(await readFile(journal, 'utf8'), 'synthetic intent');
  assert.deepEqual((await readdir(directory)).sort(), ['.capture-intent.json', 'captures']);
  for (const [index, kind] of ['note', 'import'].entries()) {
    const project_id = id(2, index + 2);
    const scope = { ...namespace, project_id };
    const folder = await seedSession(root, scope, 1, 'postgres beta pending commit');
    const pending = path.join(folder, `.${kind}-intent.json`);
    await writeFile(pending, 'synthetic intent', { mode:0o600, flag:'wx' });
    await assert.rejects(service.recallScoped({ ...auth, aggregate_id:project_id }, { ...input, ...scope }),
      { code:'ERR_MEMORY_UNAVAILABLE' });
    assert.equal(await readFile(pending, 'utf8'), 'synthetic intent');
  }
});

test('malformed session data is reported without suppressing valid history', async () => {
  const root = await tempRoot();
  const directory = await seedSession(root, namespace, 1, 'postgres beta intact');
  const captures = path.join(directory, 'captures');
  await writeFile(path.join(captures, sessionFile(2)), '{', { mode:0o600, flag:'wx' });
  await writeJSON(path.join(captures, sessionFile(3)), record(4, 'postgres beta mismatched'));
  const diagnostics = [];
  const receive = (diagnostic) => diagnostics.push(diagnostic);
  const corruption = channel('pocketwiki.memory.recall.corrupt-sessions');
  corruption.subscribe(receive);
  try {
    const service = new MemoryHarnessService({ root, ...authorized, ...fixtureRecallGrant(root) });
    const result = await service.recallScoped(auth, input);
    assert.deepEqual(result.hits.map((hit) => hit.session_id), [id(4, 1)]);
    assert.deepEqual(diagnostics, [{ count:2 }]);
  } finally { corruption.unsubscribe(receive); }
});

test('policy and association are checked again before releasing recall results', async () => {
  const root = await tempRoot();
  await seedSession(root, namespace, 1, 'postgres beta revoked');
  const grant = fixtureRecallGrant(root).withRecallGrant;
  for (const revoke of ['policy', 'association']) {
    let granted = true;
    const seen = [];
    const service = new MemoryHarnessService({ root,
      policy:async (identity, { namespace:scope }) => {
        assert.equal(identity.principal_id, auth.principal_id);
        assert.equal(Reflect.set(scope, 'project_id', id(2, 2)), false);
        seen.push('policy');
        return granted || revoke !== 'policy';
      },
      association:async () => { seen.push('association'); return granted || revoke !== 'association'; },
      withRecallGrant:(request, read) => {
        seen.push('grant');
        granted = false;
        return grant(request, read);
      }
    });
    await assert.rejects(service.recallScoped(auth, input), { code:'ERR_FORBIDDEN' });
    const expected = ['policy', 'association', 'grant', 'policy'];
    if (revoke === 'association') expected.push('association');
    assert.deepEqual(seen, expected);
  }
});

test('the host receives an opaque completion and revocation while releasing a lease blocks publication', async () => {
  const root = await tempRoot();
  await seedSession(root, namespace, 1, 'postgres beta private');
  const grant = fixtureRecallGrant(root).withRecallGrant;
  let associated = true;
  let completion;
  const service = new MemoryHarnessService({ root, ...authorized, association:async () => associated,
    withRecallGrant:async (request, read) => {
      completion = await grant(request, read);
      associated = false;
      return completion;
    }
  });
  await assert.rejects(service.recallScoped(auth, input), { code:'ERR_FORBIDDEN' });
  assert.equal(typeof completion, 'symbol');
});

test('recall caps host leases across service instances', async () => {
  const root = await tempRoot();
  const { promise:release, resolve:unblock } = Promise.withResolvers();
  const { promise:bothStarted, resolve:markStarted } = Promise.withResolvers();
  let active = 0;
  const withRecallGrant = async () => {
    if (++active === 2) markStarted();
    await release;
  };
  const first = new MemoryHarnessService({ root, ...authorized, withRecallGrant });
  const second = new MemoryHarnessService({ root, ...authorized, withRecallGrant });
  const pending = [first.recallScoped(auth, input), second.recallScoped(auth, input)];
  try {
    await bothStarted;
    await assert.rejects(second.recallScoped(auth, input), { code:'ERR_UNAVAILABLE', retryable:true });
    assert.equal(active, 2);
  } finally {
    unblock();
    const results = await Promise.allSettled(pending);
    assert.ok(results.every((result) => result.status === 'rejected' && result.reason.code === 'ERR_UNAVAILABLE'));
  }
});

test('timed-out recalls cancel cooperative host leases and leave capacity available', async () => {
  const root = await tempRoot();
  const { promise:aborted, resolve:markAborted } = Promise.withResolvers();
  let count = 0;
  const slow = new MemoryHarnessService({ root, ...authorized, withRecallGrant:async ({ signal }) => {
    await new Promise((resolve) => signal.addEventListener('abort', resolve, { once:true }));
    if (++count === 2) markAborted();
  } });
  const calls = await Promise.allSettled([slow.recallScoped(auth, input), slow.recallScoped(auth, input)]);
  assert.ok(calls.every((result) => result.status === 'rejected' && result.reason.code === 'ERR_TIMEOUT'));
  await aborted;
  const working = new MemoryHarnessService({ root, ...authorized, ...fixtureRecallGrant(root) });
  assert.deepEqual(await working.recallScoped(auth, input), { hits:[], context:'', note_revision:0 });
});

test('legacy ranking still prefers local records and includes the legacy note', async () => {
  const result = await rankMemoryRecall('postgres beta', [
    { source:'captured', record:record(1, 'postgres beta captured') },
    { source:'local', record:record(1, 'postgres beta local') }
  ], { maxCharacters:5_000, limit:3, unicodeScalars:false, note:'legacy note' });
  assert.deepEqual(result.hits, [{ source:'local', id:id(4, 1), score:2, snippet:'[user] postgres beta local' }]);
  assert.match(result.context, /^Fonte: MEMORY\.md\nlegacy note\n/);
});

test('recall refuses to publish when the granted directory changes during ranking', async () => {
  const root = await tempRoot();
  await seedSession(root, namespace, 1, 'postgres');
  let consumed = false;
  await assert.rejects(withTrustedMemoryRecall(fixtureRecallGrant(root).withRecallGrant, { namespace }, {
    authorize:async () => {},
    read:async (records) => {
      assert.equal((await Array.fromAsync(records)).length, 1);
      consumed = true;
      await mkdir(path.join(root, 'changed'), { mode:0o700 });
      return 'stale';
    }
  }), { code:'ERR_UNAVAILABLE' });
  assert.equal(consumed, true);
});

test('recall refuses a partial consumer before the final scan status', async () => {
  const root = await tempRoot();
  await seedSession(root, namespace, 1, 'postgres');
  let consumed = false;
  await assert.rejects(withTrustedMemoryRecall(fixtureRecallGrant(root).withRecallGrant, { namespace }, {
    authorize:async () => {},
    read:async (records) => {
      consumed = !(await records.next()).done;
      return 'partial';
    }
  }), { code:'ERR_UNAVAILABLE' });
  assert.equal(consumed, true);
});
