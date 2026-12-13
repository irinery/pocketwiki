import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, mkdtemp, open, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { LocalCredentialHost } from '../../../src/harness/local-host.mjs';
import { MemoryHarnessService } from '../../../src/harness/memory/service.mjs';
import { memoryNamespacePath } from '../../../src/memory/store.mjs';
import { fixtureReaderBinary } from './recall-grant-fixture.mjs';

const id = (group, index) => `${group}0000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
const environmentId = id(1, 1);
const projects = ['alpha', 'beta'].map((name, index) => ({
  name, principal_id:id(5, index + 1),
  namespace:{ environment_id:environmentId, project_id:id(2, index + 1), thread_id:id(3, index + 1) }
}));
const audience = 'pocketwiki.context.v1';
const question = 'postgres ledger';
const rankedSessions = [2, 3, 1];

function recallInput(namespace) {
  return { ...namespace, question, include_personal_note:false };
}

async function credential(project, threadId = project.namespace.thread_id) {
  const { project_id:aggregateId } = project.namespace;
  let bearer;
  const host = new LocalCredentialHost({ principalId:project.principal_id, environmentId, audience,
    grantedScopes:['context.read'], deliverBearer:async (entry) => { bearer = entry.bearer; } });
  await host.bootstrap(['context.read'], { aggregateId, threadId });
  return () => host.authenticate(bearer, { audience, scope:'context.read', aggregateId, threadId });
}

async function verifyProjects(writerRoot, readerPath) {
  const [alpha, beta] = projects;
  const credentials = await Promise.all(projects.map((project) => credential(project)));
  const credentialsByPrincipal = new Map(projects.map((project, index) => [project.principal_id, credentials[index]]));
  const grants = [];
  const service = new MemoryHarnessService({ root:writerRoot,
    policy:async (identity, { namespace, scope }) => {
      const current = credentialsByPrincipal.get(identity.principal_id)?.();
      return scope === 'context.read' && current?.aggregate_id === namespace.project_id;
    },
    association:async (identity, namespace) => projects.some((project) => project.principal_id === identity.principal_id &&
      project.namespace.project_id === namespace.project_id && project.namespace.thread_id === namespace.thread_id),
    withRecallGrant:async ({ namespace, principal_id }, useGrant) => {
      grants.push([principal_id, namespace.project_id]);
      const completion = await useGrant({ rootFd:3, readerPath });
      assert.equal(typeof completion, 'symbol');
      return completion;
    }
  });

  for (const [index, project] of projects.entries()) {
    const auth = credentials[index]();
    const input = recallInput(project.namespace);
    const result = await service.recallScoped(auth, input);
    assert.deepEqual(await service.recallScoped(auth, input), result);
    assert.deepEqual(result.hits.map((hit) => hit.session_id), rankedSessions.map((session) => id(4, session)));
    for (const [hitIndex, hit] of result.hits.entries()) {
      const snippet = `[user] postgres ledger ${project.name} histórico ${rankedSessions[hitIndex]}`;
      assert.equal(hit.snippet, snippet);
      assert.equal(hit.sha256, createHash('sha256').update(snippet).digest('hex'));
      assert.equal(hit.source, 'history');
      assert.equal(hit.trust, 'historical');
      assert.equal(hit.project_id, project.namespace.project_id);
      assert.equal(hit.environment_id, project.namespace.environment_id);
    }
    const otherProject = projects[1 - index];
    assert.equal(result.context.includes(otherProject.name), false);
    assert.equal(result.context.includes('unassigned'), false);
    await assert.rejects(service.recallScoped(auth, recallInput(otherProject.namespace)), { code:'ERR_SCOPE' });
    await assert.rejects(service.recallScoped(auth, recallInput({ ...project.namespace, environment_id:id(1, 2) })),
      { code:'ERR_FORBIDDEN' });
  }
  const mismatchedThread = await credential(alpha, beta.namespace.thread_id);
  await assert.rejects(service.recallScoped(mismatchedThread(), recallInput({
    ...alpha.namespace, thread_id:beta.namespace.thread_id
  })), { code:'ERR_FORBIDDEN' });
  assert.deepEqual(grants, projects.flatMap((project) => Array.from({ length:2 },
    () => [project.principal_id, project.namespace.project_id])));
  assert.deepEqual(await readdir(writerRoot), []);
}

const fixtureEntry = '--verify-inherited-grant';
if (process.argv[2] === fixtureEntry) {
  await verifyProjects(process.argv[3], process.argv[4]);
} else {
  test('separate process recalls two projects through an inherited descriptor with stable provenance', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'pocketwiki-memory-projects-'));
    const grantRoot = path.join(root, 'granted');
    const writerRoot = path.join(root, 'writer');
    await mkdir(writerRoot, { mode:0o700 });
    for (const project of projects) {
      const captures = path.join(memoryNamespacePath(grantRoot, project.namespace), 'captures');
      await mkdir(captures, { recursive:true, mode:0o700 });
      for (const index of [3, 2, 1]) {
        const sessionId = id(4, index);
        const record = { schema_version:1, id:sessionId, updated_at:index > 1 ? '2026-02-02T00:00:00Z' : '2026-02-01T00:00:00Z',
          messages:[{ role:'user', content:`postgres ledger ${project.name} histórico ${index}` }] };
        await writeFile(path.join(captures, `session-${sessionId}.json`), JSON.stringify(record), { mode:0o600, flag:'wx' });
      }
    }
    const unassigned = { schema_version:1, id:id(4, 4), messages:[{ role:'user', content:'postgres ledger unassigned' }] };
    await writeFile(path.join(grantRoot, `session-${unassigned.id}.json`), JSON.stringify(unassigned), { mode:0o600, flag:'wx' });
    const readerPath = await fixtureReaderBinary();
    // Only the parent provisions the synthetic root. The child receives FD 3,
    // the helper executable and a separate, empty path for the writer.
    const handle = await open(grantRoot, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const exitCode = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [fileURLToPath(import.meta.url), fixtureEntry, writerRoot, readerPath], {
          stdio:['ignore', 'ignore', 'inherit', handle.fd]
        });
        child.once('error', reject);
        child.once('close', resolve);
      });
      assert.equal(exitCode, 0);
    } finally { await handle.close(); }
  });
}
