import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ComposerService, canonicalJSON } from '../../../src/harness/composer/index.mjs';
import { ComposerGateway, ComposerPolicy } from '../../../src/harness/composer/gateway.mjs';
import { startComposerHTTP } from '../../../src/harness/composer/http.mjs';
import { createComposerWikiSource } from '../../../src/harness/composer/wiki-source.mjs';
import { LocalCredentialHost } from '../../../src/harness/local-host.mjs';

const ids = {
  principal: '11111111-1111-4111-8111-111111111111',
  environment: '33333333-3333-4333-8333-333333333333',
  thread: '44444444-4444-4444-8444-444444444444',
  draft: '55555555-5555-4555-8555-555555555555',
  command: '66666666-6666-4666-8666-666666666666'
};
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const input = JSON.parse(await readStdin());

try {
  // This process receives a preloaded host snapshot over its private stdin.
  // It does not read wiki paths or accept a source URL from the request.
  const snapshot = input.snapshot;
  const wikiSource = createComposerWikiSource({ snapshotFor: async () => snapshot });
  const dataDir = mkdtempSync(path.join(tmpdir(), 'pocketwiki-composer-host-worker-'));
  const service = new ComposerService({ dataDir, wikiSource });
  const identity = { principal_id: ids.principal, environment_id: ids.environment, thread_id: ids.thread, scopes: ['context.read'] };
  const page = await service.previewFile(identity, { root: '/ignored', relative_path: input.relativePath, kind: 'wiki' });
  const quote = await service.previewQuote(identity, {
    root: '/ignored', relative_path: input.relativePath,
    start_byte: input.startByte, end_byte: input.endByte
  });
  const text = 'Conferir fonte e citação.';
  await service.saveDraft(identity, { draft_id: ids.draft, thread_id: ids.thread, text, references: [page.reference, quote.reference], revision: 0 });

  let bearer;
  const credentialHost = new LocalCredentialHost({
    principalId: ids.principal,
    environmentId: ids.environment,
    audience: 'pocketwiki.context.v1',
    grantedScopes: ['context.read'],
    deliverBearer: async (delivery) => { bearer = delivery.bearer; }
  });
  await credentialHost.bootstrap(['context.read'], { threadId: ids.thread });
  let accepted;
  const gateway = new ComposerGateway({
    service,
    credentialHost,
    policy: new ComposerPolicy([{ principal_id: ids.principal, environment_id: ids.environment, thread_id: ids.thread, roots: [] }]),
    // Explicit verification seam fixture. It is not a Kernel ledger/outbox client.
    verifyAccepted: async () => accepted
  });
  const server = await startComposerHTTP({ gateway });
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const command = {
      protocol_major: 1, command_id: ids.command, environment_id: ids.environment,
      expected_revision: 0, operation: 'composer.prepare',
      input: { thread_id: ids.thread, draft_id: ids.draft, text, references: [page.reference, quote.reference], context_budget_bytes: 65536 }
    };
    accepted = {
      receipt_id: '77777777-7777-4777-8777-777777777777', command_id: ids.command,
      principal_id: ids.principal, environment_id: ids.environment, thread_id: ids.thread,
      operation: command.operation, command_sha256: hash(Buffer.from(canonicalJSON(command))), state: 'accepted'
    };
    const execute = await fetch(`${base}/v1/composer/execute`, {
      method: 'POST',
      headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
      body: JSON.stringify({ thread_id: ids.thread, command })
    });
    const preparedWire = await execute.json();
    if (execute.status !== 200) throw new Error('composer_execute_failed');
    const prepared = preparedWire.result;
    const resolve = await fetch(`${base}/v1/composer/resolve`, {
      method: 'POST',
      headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
      body: JSON.stringify({ thread_id: ids.thread, input: { prepared_id: prepared.prepared_id, manifest_sha256: prepared.manifest_sha256 } })
    });
    const resolvedWire = await resolve.json();
    if (resolve.status !== 200) throw new Error('composer_resolve_failed');
    const context = resolvedWire.context;
    process.stdout.write(JSON.stringify({
      execute_status: execute.status,
      resolve_status: resolve.status,
      included_bytes: prepared.included_bytes,
      manifest_sha256: prepared.manifest_sha256,
      source_paths: context.manifest.map((reference) => reference.relative_path),
      source_hashes: context.manifest.map((reference) => reference.sha256),
      segment_hashes: context.segments.map((segment) => hash(Buffer.from(segment.content_base64, 'base64'))),
      segment_sizes: context.segments.map((segment) => Buffer.from(segment.content_base64, 'base64').byteLength)
    }));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
} catch (error) {
  process.stderr.write(error instanceof Error && ['composer_execute_failed', 'composer_resolve_failed'].includes(error.message) ? error.message : 'composer_host_worker_failed');
  process.exitCode = 1;
}

async function readStdin() {
  let value = '';
  for await (const chunk of process.stdin) value += chunk;
  return value;
}
