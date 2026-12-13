import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import path from 'node:path';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const RECEIPT_FIELDS = ['receipt_id', 'command_id', 'principal_id', 'environment_id', 'thread_id', 'operation', 'command_sha256', 'state'];

// Test-only bridge to the PocketKernel ledger worker. The executable and fresh
// database path come from the test parent; no HTTP payload can select either.
export function startReceiptWorker({ executable, databasePath, identity, timeoutMs = 10_000 }) {
  if (!path.isAbsolute(executable) || !path.isAbsolute(databasePath) || !identity || ['principal_id', 'environment_id', 'thread_id'].some((key) => !UUID.test(identity[key] ?? ''))) {
    throw new TypeError('Invalid receipt worker configuration');
  }
  const child = spawn(executable, [
    '--db', databasePath,
    '--principal', identity.principal_id,
    '--environment', identity.environment_id,
    '--thread', identity.thread_id
  ], { stdio: ['pipe', 'pipe', 'ignore'] });
  const lines = createInterface({ input: child.stdout });
  let nextID = 0;
  const pending = new Map();
  let terminalError;
  let closing = false;
  const stopped = new Promise(resolve => {
    child.once('close', (code, signal) => {
      if (!closing || code !== 0 || signal !== null || pending.size) terminalError ??= new Error('Receipt worker stopped unexpectedly');
      for (const item of pending.values()) { clearTimeout(item.timer); item.reject(terminalError); }
      pending.clear();
      resolve();
    });
  });
  child.stdin.on('error', () => { terminalError ??= new Error('Receipt worker input unavailable'); });
  lines.on('line', (line) => {
    let response;
    try { response = JSON.parse(line); } catch { terminalError = new Error('Invalid receipt worker response'); }
    if (!response || !Number.isSafeInteger(response.id)) { terminalError ??= new Error('Invalid receipt worker response'); }
    const promise = response && pending.get(response.id);
    if (promise) {
      pending.delete(response.id);
      clearTimeout(promise.timer);
      promise.resolve(response);
      return;
    }
    terminalError ??= new Error('Unsolicited receipt worker response');
    for (const item of pending.values()) { clearTimeout(item.timer); item.reject(terminalError); }
    pending.clear();
  });
  child.once('error', () => { terminalError ??= new Error('Receipt worker unavailable'); });

  function rpc(op, fields) {
    if (terminalError || closing) return Promise.reject(terminalError ?? new Error('Receipt worker closing'));
    const id = ++nextID;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('Receipt worker timed out'));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ id, op, ...fields })}\n`, (error) => {
        if (!error) return;
        clearTimeout(timer);
        pending.delete(id);
        reject(error);
      });
    }).then((response) => {
      if (response.id !== id || typeof response.ok !== 'boolean') throw new Error('Invalid receipt worker response');
      if (!response.ok) throw new Error('Receipt worker did not authorize the request');
      if (Object.keys(response).sort().join(',') !== 'id,ok,receipt') throw new Error('Invalid receipt worker response');
      const receipt = response.receipt;
      if (!receipt || Object.keys(receipt).sort().join(',') !== [...RECEIPT_FIELDS].sort().join(',') || receipt.operation !== 'composer.prepare') throw new Error('Invalid receipt worker receipt');
      return receipt;
    });
  }

  return {
    acceptForTest(command) { return rpc('accept', { command }); },
    verifyAccepted(query) {
      if (!query || Object.keys(query).sort().join(',') !== 'command_id,environment_id,principal_id,thread_id' ||
        query.principal_id !== identity.principal_id || query.environment_id !== identity.environment_id || query.thread_id !== identity.thread_id || !UUID.test(query.command_id ?? '')) {
        return Promise.reject(new Error('Receipt query scope mismatch'));
      }
      return rpc('verify', query);
    },
    async close() {
      if (!closing) {
        closing = true;
        child.stdin.end();
      }
      const timer = setTimeout(() => {
        terminalError ??= new Error('Receipt worker did not close');
        child.kill('SIGKILL');
      }, timeoutMs);
      try { await stopped; } finally { clearTimeout(timer); }
      if (terminalError) throw terminalError;
    }
  };
}
