import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemoryHarnessService } from '../../../src/harness/memory/service.mjs';
import { LocalCredentialHost } from '../../../src/harness/local-host.mjs';
import { extraNoteActors, memoryProofIdentities, memoryProofNamespace } from './service-proof-fixture.mjs';
import { installCrashBarrier } from './crash-barrier.mjs';

const [root, readerPath, fixtureSeed] = process.argv.slice(2);
const methods = new Set(['captureScoped', 'recallScoped', 'mapLegacy', 'notePut', 'snapshot', 'eventsSince', 'exportNamespace', 'importNamespace']);
const expectedErrors = new Set(['ERR_CONFLICT', 'ERR_FORBIDDEN', 'ERR_INVALID', 'ERR_MEMORY_UNAVAILABLE', 'ERR_SCOPE']);
const scopes = ['context.read', 'memory.write', 'memory.personal.read'];
const audience = 'pocketwiki.context.v1';

function prepareReader() {
  const source = fileURLToPath(new URL('../../../src/harness/memory/trusted-session-reader.c', import.meta.url));
  return new Promise((resolve, reject) => {
    const compiler = spawn('/usr/bin/cc', ['-std=c11', '-Wall', '-Wextra', '-Werror', source, '-o', readerPath], { stdio:'ignore' });
    compiler.once('error', reject);
    compiler.once('close', code => {
      if (code === 0) resolve(true);
      else reject(new Error('ERR_MEMORY_PROOF_COMPILER'));
    });
  });
}

async function execute({ actor, method, input, interrupt }, identities = memoryProofIdentities(Number(fixtureSeed))) {
  if (method === 'prepareReader') return prepareReader();
  if (method === 'seedNotes' && actor === 'project' && input === undefined) {
    // Reuse the process, never the credential or the policy of a different
    // thread. Each note goes through the same service and durable CAS.
    for (const name of extraNoteActors) {
      const result = await execute({ actor:name, method:'notePut',
        input:{ namespace:memoryProofNamespace(identities[name]), content:name, expected_revision:0 }
      }, identities);
      if (result?.revision !== 1) throw new Error('Invalid seed revision');
    }
    return extraNoteActors.length;
  }
  if (!methods.has(method) || !Object.hasOwn(identities, actor)) throw new Error('Invalid proof request');
  const { principal_id, environment_id, project_id, thread_id } = identities[actor];
  if (interrupt && actor === 'interrupted' && method === 'captureScoped') {
    installCrashBarrier(path.join(root, 'v2', environment_id, 'projects', project_id, '.capture-intent.json'));
  }
  const matches = (identity, namespace) => identity.principal_id === principal_id &&
    namespace.environment_id === environment_id && namespace.project_id === project_id && namespace.thread_id === thread_id;
  let bearer;
  const host = new LocalCredentialHost({ principalId:principal_id, environmentId:environment_id, audience,
    grantedScopes:scopes, deliverBearer:async delivery => { bearer = delivery.bearer; } });
  await host.bootstrap(scopes, { threadId:thread_id, aggregateId:project_id });
  const auth = scope => host.authenticate(bearer, { audience, scope, principalId:principal_id, environmentId:environment_id,
    threadId:thread_id, aggregateId:project_id });
  const service = new MemoryHarnessService({ root,
    policy:async (identity, { namespace, scope }) => matches(identity, namespace) && auth(scope).scopes.includes(scope),
    association:async (identity, namespace) => matches(identity, namespace),
    // The controller runs recalls only after the writers exit. This isolated
    // fixture owns the entire tree for the duration of the descriptor lease.
    withRecallGrant:async (request, useGrant) => {
      if (!matches(request, request.namespace) || request.signal.aborted) throw new Error('Recall denied');
      const directory = await open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try { return await useGrant({ rootFd:directory.fd, readerPath }); }
      finally { await directory.close(); }
    }
  });
  return service[method](auth(), input);
}

const home = process.env.HOME;
if (!process.connected || !home || !path.isAbsolute(home) || process.env.TMPDIR !== home ||
    readerPath !== path.join(home, 'memory-reader') || !['memory', 'portable-memory'].some(name => root === path.join(home, name))) {
  throw new Error('ERR_MEMORY_PROOF_WORKER');
}

let closing = false;
function disconnect() {
  closing = true;
  if (process.connected) process.disconnect();
}

// The controller creates a private process group for each worker and its
// reader. If the controller disappears first, this worker retires the group.
process.once('disconnect', () => {
  if (!closing) {
    try { process.kill(-process.pid, 'SIGKILL'); }
    catch { process.exit(1); }
  }
});

process.once('message', async request => {
  let response;
  try {
    const result = await execute(request);
    if (request.dropAck && request.method === 'captureScoped') {
      // The store commit and journal removal completed. Close the transport
      // without ever sending the result to the controller.
      process.exitCode = 73;
      disconnect();
      return;
    }
    response = { result };
  } catch (cause) { response = { code:expectedErrors.has(cause.code) ? cause.code : 'ERR_PROOF_WORKER' }; }
  process.send(response, error => { if (!error) disconnect(); });
});
