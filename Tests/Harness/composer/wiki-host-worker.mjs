import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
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
  command: '66666666-6666-4666-8666-666666666666',
  aboveBudgetDraft: '55555555-5555-4555-8555-555555555557',
  aboveBudgetCommand: '66666666-6666-4666-8666-666666666667'
};
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const ledgerBridge = process.argv.includes('--parent-ledger-bridge');
const privateChannel = ledgerBridge ? createPrivateChannel() : null;
const input = JSON.parse(ledgerBridge ? await privateChannel.nextLine() : await readStdin());
let workerPhase = 'snapshot';

try {
  // This process receives a preloaded host snapshot over its private stdin.
  // It does not read wiki paths or accept a source URL from the request.
  const snapshot = input.snapshot;
  const wikiSource = createComposerWikiSource({ snapshotFor: async () => snapshot });
  const dataDir = mkdtempSync(path.join(tmpdir(), 'pocketwiki-composer-host-worker-'));
  let referenceNumber = 0;
  const service = new ComposerService({
    dataDir,
    wikiSource,
    ...(ledgerBridge ? { id: () => {
      referenceNumber += 1;
      if (referenceNumber === 1) return '88888888-8888-4888-8888-888888888888';
      if (referenceNumber === 3) return '99999999-9999-4999-8999-999999999999';
      return randomUUID();
    } } : {})
  });
  const identity = { principal_id: ids.principal, environment_id: ids.environment, thread_id: ids.thread, scopes: ['context.read'] };
  const page = await service.previewFile(identity, { root: '/ignored', relative_path: input.relativePath, kind: 'wiki' });
  const quote = await service.previewQuote(identity, {
    root: '/ignored', relative_path: input.relativePath,
    start_byte: input.startByte, end_byte: input.endByte
  });
  const text = 'Conferir fonte e citação.';
  const aboveBudgetText = `${text}a`;
  const pageBytes = Buffer.from(snapshot.files.find((file) => file.path === input.relativePath).content, 'utf8');
  const quoteBytes = pageBytes.subarray(input.startByte, input.endByte);
  const exactBudget = Buffer.byteLength(text, 'utf8') + pageBytes.byteLength + quoteBytes.byteLength;
  await service.saveDraft(identity, { draft_id: ids.draft, thread_id: ids.thread, text, references: [page.reference, quote.reference], revision: 0 });
  await service.saveDraft(identity, { draft_id: ids.aboveBudgetDraft, thread_id: ids.thread, text: aboveBudgetText, references: [page.reference, quote.reference], revision: 0 });

  workerPhase = 'host';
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
    // The fixture mode is not a Kernel ledger client. The process test mode
    // delegates only an exact identity/command lookup to its parent over pipes.
    verifyAccepted: ledgerBridge ? privateChannel.verifyAccepted : async () => accepted
  });
  const server = await startComposerHTTP({ gateway });
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const command = {
      protocol_major: 1, command_id: ids.command, environment_id: ids.environment,
      expected_revision: 0, operation: 'composer.prepare',
      input: { thread_id: ids.thread, draft_id: ids.draft, text, references: [page.reference, quote.reference], context_budget_bytes: ledgerBridge ? exactBudget : 65536 }
    };
    const aboveBudgetCommand = {
      ...command,
      command_id: ids.aboveBudgetCommand,
      expected_revision: 1,
      input: { ...command.input, draft_id: ids.aboveBudgetDraft, text: aboveBudgetText }
    };
    accepted = {
      receipt_id: '77777777-7777-4777-8777-777777777777', command_id: ids.command,
      principal_id: ids.principal, environment_id: ids.environment, thread_id: ids.thread,
      operation: command.operation, command_sha256: hash(Buffer.from(canonicalJSON(command))), state: 'accepted'
    };
    let tamperedExecuteStatus;
    if (ledgerBridge) {
      workerPhase = 'tampered_execute';
      const altered = { ...command, input: { ...command.input, text: `${text} alterado` } };
      const alteredResponse = await fetch(`${base}/v1/composer/execute`, {
        method: 'POST',
        headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
        body: JSON.stringify({ thread_id: ids.thread, command: altered })
      });
      const alteredWire = await alteredResponse.json();
      tamperedExecuteStatus = alteredResponse.status;
      if (alteredResponse.status !== 403) throw new Error(`altered_command_not_rejected_${alteredResponse.status}_${alteredWire?.code ?? 'unknown'}`);
    }
    const execute = await fetch(`${base}/v1/composer/execute`, {
      method: 'POST',
      headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
      body: JSON.stringify({ thread_id: ids.thread, command })
    });
    workerPhase = 'execute_result';
    const preparedWire = await execute.json();
    if (execute.status !== 200) throw new Error(`composer_execute_failed_${execute.status}_${preparedWire?.code ?? 'unknown'}`);
    const prepared = preparedWire.result;
    const resolve = await fetch(`${base}/v1/composer/resolve`, {
      method: 'POST',
      headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
      body: JSON.stringify({ thread_id: ids.thread, input: { prepared_id: prepared.prepared_id, manifest_sha256: prepared.manifest_sha256 } })
    });
    workerPhase = 'resolve_result';
    const resolvedWire = await resolve.json();
    if (resolve.status !== 200) throw new Error('composer_resolve_failed');
    const context = resolvedWire.context;
    let aboveBudgetStatus;
    let aboveBudgetCode;
    let draftPreserved;
    if (ledgerBridge) {
      workerPhase = 'above_budget';
      const before = service.getDraft(identity, ids.aboveBudgetDraft);
      const aboveBudgetResponse = await fetch(`${base}/v1/composer/execute`, {
        method: 'POST',
        headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
        body: JSON.stringify({ thread_id: ids.thread, command: aboveBudgetCommand })
      });
      const aboveBudgetWire = await aboveBudgetResponse.json();
      aboveBudgetStatus = aboveBudgetResponse.status;
      aboveBudgetCode = aboveBudgetWire.code;
      const reopenedService = new ComposerService({ dataDir, wikiSource });
      draftPreserved = JSON.stringify(reopenedService.getDraft(identity, ids.aboveBudgetDraft)) === JSON.stringify(before);
      if (aboveBudgetStatus !== 422 || aboveBudgetCode !== 'ERR_BUDGET' || !draftPreserved) throw new Error(`utf8_budget_boundary_failed_${aboveBudgetStatus}_${aboveBudgetCode ?? 'unknown'}_${draftPreserved}`);
    }
    const result = {
      execute_status: execute.status,
      ...(ledgerBridge ? { tampered_execute_status: tamperedExecuteStatus } : {}),
      resolve_status: resolve.status,
      ...(ledgerBridge ? { above_budget_status: aboveBudgetStatus, above_budget_code: aboveBudgetCode, draft_preserved: draftPreserved, exact_budget_bytes: exactBudget } : {}),
      included_bytes: prepared.included_bytes,
      manifest_sha256: prepared.manifest_sha256,
      manifest: context.manifest,
      source_paths: context.manifest.map((reference) => reference.relative_path),
      source_hashes: context.manifest.map((reference) => reference.sha256),
      segment_hashes: context.segments.map((segment) => hash(Buffer.from(segment.content_base64, 'base64'))),
      segment_sizes: context.segments.map((segment) => Buffer.from(segment.content_base64, 'base64').byteLength)
    };
    if (ledgerBridge) {
      process.stdout.write(`${JSON.stringify({ type: 'result', result })}\n`);
      privateChannel.close();
    } else {
      process.stdout.write(JSON.stringify(result));
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
} catch (error) {
  process.stderr.write(error instanceof Error && (error.message.startsWith('composer_execute_failed_') || error.message.startsWith('altered_command_not_rejected_') || error.message.startsWith('utf8_budget_boundary_failed_') || error.message === 'composer_resolve_failed') ? error.message : `composer_host_worker_failed_${workerPhase}`);
  privateChannel?.close();
  process.exitCode = 1;
}

async function readStdin() {
  let value = '';
  for await (const chunk of process.stdin) value += chunk;
  return value;
}

function createPrivateChannel() {
  const reader = createInterface({ input: process.stdin });
  const queued = [];
  const waiters = [];
  let requestID = 0;
  reader.on('line', (line) => {
    const waiter = waiters.shift();
    if (waiter) waiter(line);
    else queued.push(line);
  });
  const nextLine = () => queued.length ? Promise.resolve(queued.shift()) : new Promise((resolve) => waiters.push(resolve));
  return {
    nextLine,
    close: () => { reader.close(); process.stdin.pause(); },
    async verifyAccepted(query) {
      const request_id = ++requestID;
      process.stdout.write(`${JSON.stringify({ type: 'verify_request', request_id, ...query })}\n`);
      let frame;
      try { frame = JSON.parse(await nextLine()); } catch { throw new Error('private_receipt_response_invalid'); }
      const expected = frame?.ok === true
        ? ['ok', 'receipt', 'request_id', 'type']
        : ['ok', 'request_id', 'type'];
      if (frame?.type !== 'verify_response' || frame.request_id !== request_id || Object.keys(frame).sort().join(',') !== expected.sort().join(',')) {
        throw new Error('private_receipt_response_invalid');
      }
      if (!frame.ok) throw new Error('private_receipt_unavailable');
      return frame.receipt;
    }
  };
}
