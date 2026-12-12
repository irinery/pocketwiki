import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createInterface } from 'node:readline';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { canonicalJSON } from '../../../src/harness/composer/index.mjs';
import { startReceiptWorker } from './receipt-worker-client.mjs';

const ids = {
  principal: '11111111-1111-4111-8111-111111111111',
  environment: '33333333-3333-4333-8333-333333333333',
  thread: '44444444-4444-4444-8444-444444444444',
  draft: '55555555-5555-4555-8555-555555555555',
  command: '66666666-6666-4666-8666-666666666666',
  aboveBudgetDraft: '55555555-5555-4555-8555-555555555557',
  aboveBudgetCommand: '66666666-6666-4666-8666-666666666667'
};
const identity = { principal_id: ids.principal, environment_id: ids.environment, thread_id: ids.thread };
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
function independentCanonicalJSON(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(independentCanonicalJSON).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${independentCanonicalJSON(value[key])}`).join(',')}}`;
}
const pageReferenceID = '88888888-8888-4888-8888-888888888888';
const quoteReferenceID = '99999999-9999-4999-8999-999999999999';

test('Composer HTTP consulta receipt real pelo pai e rejeita envelope adulterado', { timeout: 45_000 }, async (t) => {
  const executable = process.env.POCKETWIKI_RECEIPT_HOST;
  assert.ok(executable && path.isAbsolute(executable), 'defina POCKETWIKI_RECEIPT_HOST com o binário composer-receipt-host');

  const baseContent = 'Cabeçalho — citação exata — fim';
  const relativePath = 'docs/pagina.md';
  const quote = Buffer.from('citação exata', 'utf8');
  const text = 'Conferir fonte e citação.';
  const targetPageBytes = 1024 - Buffer.byteLength(text, 'utf8') - quote.byteLength;
  const paddingBytes = targetPageBytes - Buffer.byteLength(baseContent, 'utf8');
  const content = `${baseContent}${'é'.repeat(Math.floor(paddingBytes / 2))}${paddingBytes % 2 ? 'a' : ''}`;
  const page = Buffer.from(content, 'utf8');
  assert.equal(page.byteLength, targetPageBytes);
  const startByte = page.indexOf(quote);
  assert.notEqual(startByte, -1);
  const references = [
    { reference_id: pageReferenceID, kind: 'wiki', relative_path: relativePath, sha256: hash(page), size_bytes: page.byteLength, trust: 'untrusted_content' },
    { reference_id: quoteReferenceID, kind: 'quote', relative_path: relativePath, sha256: hash(quote), size_bytes: quote.byteLength, trust: 'untrusted_content' }
  ];
  const exactBudget = Buffer.byteLength(text, 'utf8') + page.byteLength + quote.byteLength;
  const aboveBudgetText = `${text}a`;
  const command = {
    protocol_major: 1,
    command_id: ids.command,
    environment_id: ids.environment,
    expected_revision: 0,
    operation: 'composer.prepare',
    input: { thread_id: ids.thread, draft_id: ids.draft, text, references, context_budget_bytes: exactBudget }
  };
  const aboveBudgetCommand = {
    ...command,
    command_id: ids.aboveBudgetCommand,
    expected_revision: 1,
    input: { ...command.input, draft_id: ids.aboveBudgetDraft, text: aboveBudgetText }
  };

  const privateDataDir = mkdtempSync(path.join(os.tmpdir(), 'pocketwiki-composer-ledger-process-'));
  const ledger = startReceiptWorker({ executable, databasePath: path.join(privateDataDir, 'receipt.sqlite'), identity });
  let child;
  try {
    const accepted = await ledger.acceptForTest(command);
    assert.equal(accepted.command_id, ids.command);
    assert.equal(accepted.command_sha256, hash(Buffer.from(canonicalJSON(command), 'utf8')));
    assert.equal(accepted.state, 'accepted');
    const aboveAccepted = await ledger.acceptForTest(aboveBudgetCommand);
    assert.equal(aboveAccepted.command_id, aboveBudgetCommand.command_id);
    assert.equal(aboveAccepted.command_sha256, hash(Buffer.from(canonicalJSON(aboveBudgetCommand), 'utf8')));
    assert.equal(aboveAccepted.state, 'accepted');

    child = spawn(process.execPath, ['Tests/Harness/composer/wiki-host-worker.mjs', '--parent-ledger-bridge'], {
      stdio: ['pipe', 'pipe', 'pipe']
    });
    t.after(() => { if (child.exitCode === null) child.kill('SIGTERM'); });
    const output = createInterface({ input: child.stdout });
    let finalResult;
    let bridgeError;
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const finished = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.stdin.once('error', reject);
      child.once('close', (code) => code === 0 && finalResult ? resolve() : reject(new Error(stderr || 'composer_process_failed')));
    });
    output.on('line', async (line) => {
      let frame;
      try { frame = JSON.parse(line); } catch { bridgeError = new Error('invalid_child_frame'); return; }
      if (frame?.type === 'result') {
        if (Object.keys(frame).sort().join(',') !== 'result,type') bridgeError = new Error('invalid_child_result');
        else finalResult = frame.result;
        return;
      }
      const keys = ['command_id', 'environment_id', 'principal_id', 'request_id', 'thread_id', 'type'];
      if (frame?.type !== 'verify_request' || !Number.isSafeInteger(frame.request_id) || Object.keys(frame).sort().join(',') !== keys.sort().join(',')) {
        bridgeError = new Error('invalid_verify_request');
        return;
      }
      let response;
      try {
        assert.deepEqual({ principal_id: frame.principal_id, environment_id: frame.environment_id, thread_id: frame.thread_id }, identity);
        assert.ok([ids.command, aboveBudgetCommand.command_id].includes(frame.command_id));
        // Rebuild the worker request from trusted values. Never forward a child frame as-is.
        const receipt = await ledger.verifyAccepted({ ...identity, command_id: frame.command_id });
        response = { type: 'verify_response', request_id: frame.request_id, ok: true, receipt };
      } catch {
        response = { type: 'verify_response', request_id: frame.request_id, ok: false };
      }
      child.stdin.write(`${JSON.stringify(response)}\n`);
    });
    const timeout = setTimeout(() => child.kill('SIGTERM'), 30_000);
    child.stdin.write(`${JSON.stringify({
      snapshot: { loaded_in_memory: true, available: true, files: [{ path: relativePath, content }] },
      relativePath,
      startByte,
      endByte: startByte + quote.byteLength
    })}\n`);
    try { await finished; } finally { clearTimeout(timeout); output.close(); }
    if (bridgeError) throw bridgeError;
    if (stderr.length) assert.equal(stderr, '');
    assert.equal(finalResult.tampered_execute_status, 403);
    assert.equal(finalResult.execute_status, 200);
    assert.equal(finalResult.resolve_status, 200);
    assert.equal(finalResult.included_bytes, exactBudget);
    assert.equal(finalResult.exact_budget_bytes, exactBudget);
    assert.equal(exactBudget, 1024);
    assert.equal(Buffer.byteLength(aboveBudgetText, 'utf8') + page.byteLength + quote.byteLength, 1025);
    assert.equal(finalResult.above_budget_status, 422);
    assert.equal(finalResult.above_budget_code, 'ERR_BUDGET');
    assert.equal(finalResult.draft_preserved, true);
    assert.equal(finalResult.manifest_sha256, hash(Buffer.from(independentCanonicalJSON({ environment_id: ids.environment, thread_id: ids.thread, principal_id: ids.principal, text, manifest: finalResult.manifest }), 'utf8')));
    assert.deepEqual(finalResult.source_paths, [relativePath, relativePath]);
    assert.deepEqual(finalResult.source_hashes, [hash(page), hash(quote)]);
    assert.deepEqual(finalResult.segment_hashes, [hash(page), hash(quote)]);
    assert.deepEqual(finalResult.segment_sizes, [page.byteLength, quote.byteLength]);
    if (typeof process.send === 'function') process.send({
      type: 'composer-wiki-ledger', version: 1,
      cases: {
        '01-01': { execute_status: finalResult.execute_status, resolve_status: finalResult.resolve_status, tampered_status: finalResult.tampered_execute_status, manifest_sha256: finalResult.manifest_sha256, source_path_hashes: finalResult.source_paths.map(source => hash(Buffer.from(source))), source_hashes: finalResult.source_hashes, segment_hashes: finalResult.segment_hashes, segment_sizes: finalResult.segment_sizes },
        '01-03': { budget_bytes: finalResult.exact_budget_bytes, included_bytes: finalResult.included_bytes, above_budget_bytes: Buffer.byteLength(aboveBudgetText, 'utf8') + page.byteLength + quote.byteLength, above_budget_status: finalResult.above_budget_status, above_budget_code: finalResult.above_budget_code, quote_start_byte: startByte, quote_end_byte: startByte + quote.byteLength, page_bytes: page.byteLength, quote_bytes: quote.byteLength }
      }
    });
  } finally {
    if (child?.exitCode === null) child.kill('SIGTERM');
    await ledger.close();
  }
});
