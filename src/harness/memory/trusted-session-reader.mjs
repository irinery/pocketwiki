import { spawn } from 'node:child_process';
import path from 'node:path';
import { memoryNamespacePath } from '../../memory/store.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_BYTES = 16 * 1024 * 1024;

// This is a host-side port, not an authorization boundary. The host must own
// and isolate the entire subtree for the full call and keep the FD alive.
export async function readTrustedMemorySession({ rootFd, readerPath, namespace, sessionId }) {
  if (!Number.isInteger(rootFd) || rootFd < 3 || typeof readerPath !== 'string' || !path.isAbsolute(readerPath) || !UUID.test(sessionId || '')) {
    throw Object.assign(new Error('Trusted memory reader is unavailable'), { code:'ERR_UNAVAILABLE' });
  }
  const relative = path.relative('/memory-root', memoryNamespacePath('/memory-root', namespace));
  const filename = `${relative}/captures/session-${sessionId}.json`;
  const bytes = await new Promise((resolve, reject) => {
    const child = spawn(readerPath, [filename], { stdio:['ignore', 'pipe', 'ignore', rootFd] });
    let size = 0, settled = false;
    const chunks = [];
    const fail = () => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      child.stdout.destroy();
      reject(Object.assign(new Error('Trusted memory reader is unavailable'), { code:'ERR_UNAVAILABLE' }));
    };
    const timer = setTimeout(() => { child.kill(); fail(); }, 5000);
    child.stdout.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BYTES) { child.kill(); fail(); return; }
      chunks.push(chunk);
    });
    child.on('error', () => { clearTimeout(timer); fail(); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (settled) return;
      if (code !== 0) return fail();
      settled = true;
      resolve(Buffer.concat(chunks));
    });
  });
  let record;
  try { record = JSON.parse(new TextDecoder('utf-8', { fatal:true }).decode(bytes)); }
  catch { throw Object.assign(new Error('Invalid memory session'), { code:'ERR_UNAVAILABLE' }); }
  if (record?.id !== sessionId || !Array.isArray(record.messages)) {
    throw Object.assign(new Error('Invalid memory session'), { code:'ERR_UNAVAILABLE' });
  }
  return record;
}
