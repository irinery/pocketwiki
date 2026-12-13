import { spawn } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { fstatSync } from 'node:fs';
import path from 'node:path';
import { memoryNamespacePath } from '../../memory/store.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_BYTES = 16 * 1024 * 1024;
const SESSION_LIMIT = 500;
const TIMEOUT_MS = 5000;
const MAX_ACTIVE_RECALLS = 2;
const corruptSessions = channel('pocketwiki.memory.recall.corrupt-sessions');

let activeRecalls = 0;

function unavailable() {
  return Object.assign(new Error('Trusted memory reader is unavailable'), { code:'ERR_UNAVAILABLE', retryable:true });
}

function timedOut() {
  return Object.assign(new Error('Memory recall timed out'), { code:'ERR_TIMEOUT', retryable:true });
}

function validateGrant(grant) {
  if (!Number.isInteger(grant?.rootFd) || grant.rootFd < 3 || typeof grant.readerPath !== 'string' || !path.isAbsolute(grant.readerPath)) {
    throw unavailable();
  }
  if (grant.immutableReaderGid !== undefined &&
      (process.platform !== 'darwin' || process.geteuid() === 0 || grant.immutableReaderGid !== process.getegid())) throw unavailable();
}

// Detect descriptor reuse and observable root changes between helper calls.
// Descendant isolation still requires the host's lease.
function rootStamp({ rootFd, immutableReaderGid }) {
  try {
    const stat = fstatSync(rootFd, { bigint:true });
    const allowed = immutableReaderGid === undefined
      ? stat.uid === BigInt(process.geteuid()) && !(stat.mode & 0o022n)
      : stat.uid === 0n && stat.gid === BigInt(immutableReaderGid) && (stat.mode & 0o7777n) === 0o550n;
    if (stat.isDirectory() && allowed) {
      return [stat.dev, stat.ino, stat.uid, stat.gid, stat.mode, stat.nlink, stat.mtimeNs, stat.ctimeNs].join('/');
    }
  } catch {}
  throw unavailable();
}

function relativeNamespace(namespace) {
  return path.relative('/memory-root', memoryNamespacePath('/memory-root', namespace));
}

function runReader({ rootFd, readerPath }, args, { signal, maxBytes = MAX_BYTES, allowMissing = false }) {
  if (signal.aborted) return Promise.reject(timedOut());
  return new Promise((resolve, reject) => {
    const child = spawn(readerPath, args, { env:{}, stdio:['ignore', 'pipe', 'ignore', rootFd] });
    const chunks = [];
    let size = 0;
    let failure;
    const stop = (cause) => {
      failure ??= cause;
      chunks.length = 0;
      child.kill('SIGKILL');
    };
    const abort = () => stop(timedOut());
    signal.addEventListener('abort', abort, { once:true });
    child.stdout.on('data', (chunk) => {
      if (failure) return;
      size += chunk.length;
      if (size > maxBytes) stop(unavailable());
      else chunks.push(chunk);
    });
    child.stdout.on('error', () => stop(unavailable()));
    child.on('error', () => { failure ??= unavailable(); });
    child.on('close', (code) => {
      signal.removeEventListener('abort', abort);
      if (failure) reject(failure);
      else if (code === 0) resolve(Buffer.concat(chunks, size));
      else if (code === 12 && allowMissing && size === 0) resolve(null);
      else reject(unavailable());
    });
  });
}

function parseRecord(bytes) {
  try { return JSON.parse(new TextDecoder('utf-8', { fatal:true }).decode(bytes)); }
  catch { throw unavailable(); }
}

// The host must keep the descriptor and its subtree protection live throughout the call.
export async function readTrustedMemorySession({ rootFd, readerPath, namespace, sessionId, signal = AbortSignal.timeout(TIMEOUT_MS) }) {
  const grant = { rootFd, readerPath };
  validateGrant(grant);
  if (!UUID.test(sessionId || '')) throw unavailable();
  const filename = `${relativeNamespace(namespace)}/captures/session-${sessionId}.json`;
  const record = parseRecord(await runReader(grant, ['read', filename], { signal }));
  if (record?.id !== sessionId || !Array.isArray(record.messages)) throw unavailable();
  return record;
}

async function readNote(grant, namespace, relative, signal) {
  const bytes = await runReader(grant, ['read', `${relative}/.memory-notes.json`], { signal, allowMissing:true });
  if (!bytes) return { content:'', revision:0 };
  const stored = parseRecord(bytes);
  if (!stored?.notes || typeof stored.notes !== 'object' || Array.isArray(stored.notes)) throw unavailable();
  const key = JSON.stringify([namespace.environment_id, namespace.project_id || null, namespace.thread_id || null]);
  if (!Object.hasOwn(stored.notes, key)) return { content:'', revision:0 };
  const note = stored.notes[key];
  if (typeof note?.content !== 'string' || Buffer.byteLength(note.content) > 16 * 1024 ||
      !Number.isSafeInteger(note.revision) || note.revision < 1) throw unavailable();
  return { content:note.content, revision:note.revision };
}

async function* readSessions({ rootFd, readerPath, immutableReaderGid }, relative, signal, deadline) {
  if (signal.aborted) throw timedOut();
  const args = ['scan', relative];
  if (immutableReaderGid !== undefined) args.push(String(immutableReaderGid));
  const child = spawn(readerPath, args, { env:{}, stdio:['ignore', 'pipe', 'ignore', rootFd] });
  let spawnFailed = false;
  child.on('error', () => { spawnFailed = true; });
  const closed = new Promise((resolve) => child.once('close', resolve));
  const abort = () => child.kill('SIGKILL');
  signal.addEventListener('abort', abort, { once:true });
  const header = Buffer.allocUnsafe(40);
  let body;
  let id;
  let offset = 0;
  let count = 0;
  let corrupted = 0;
  try {
    for await (const incoming of child.stdout) {
      if (signal.aborted || performance.now() >= deadline) throw timedOut();
      for (let chunk = incoming; chunk.length;) {
        const target = body ?? header;
        const length = Math.min(target.length - offset, chunk.length);
        chunk.copy(target, offset, 0, length);
        chunk = chunk.subarray(length);
        offset += length;
        if (offset < target.length) continue;
        offset = 0;
        if (!body) {
          id = header.toString('latin1', 0, 36);
          const size = header.readUInt32BE(36);
          if (++count > SESSION_LIMIT || !UUID.test(id) || size > MAX_BYTES) throw unavailable();
          if (!size) { ++corrupted; continue; }
          body = Buffer.allocUnsafe(size);
        } else {
          let record;
          try { record = parseRecord(body); } catch { ++corrupted; }
          body = undefined;
          if (record?.id === id && Array.isArray(record.messages)) yield { source:'captured', record };
          else if (record !== undefined) ++corrupted;
        }
      }
    }
    const code = await closed;
    if (signal.aborted) throw timedOut();
    if (spawnFailed || body || offset) throw unavailable();
    if (code === 13 && count === 0) {
      throw Object.assign(new Error('Memory recovery authority is unavailable'), { code:'ERR_MEMORY_UNAVAILABLE' });
    }
    if (code !== 0 && (code !== 12 || count !== 0)) throw unavailable();
    if (corrupted) corruptSessions.publish({ count:corrupted });
  } finally {
    signal.removeEventListener('abort', abort);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  }
}

// The host must await and return the opaque result of useGrant({ rootFd, readerPath }) or deny access.
// It owns the lifetime of the original descriptor and the trusted helper binary.
// It must exclude concurrent writes (including service writers), renames and hardlink
// creation throughout the lease, exclude preexisting external aliases and mounts in
// the granted subtree, and observe the provided abort signal.
export async function withTrustedMemoryRecall(withGrant, request, { authorize, read }) {
  const controller = new AbortController();
  const { signal } = controller;
  const deadline = performance.now() + TIMEOUT_MS;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(timedOut());
    }, TIMEOUT_MS);
  });
  const execution = (async () => {
    await authorize();
    if (signal.aborted || performance.now() >= deadline) throw timedOut();
    if (!withGrant) throw Object.assign(new Error('Memory recall grant is unavailable'), { code:'ERR_MEMORY_UNAVAILABLE' });
    if (activeRecalls >= MAX_ACTIVE_RECALLS) throw unavailable();
    activeRecalls += 1;
    let accepting = true;
    let reading;
    let readError;
    let readSettled = false;
    let completed;
    const completion = Symbol();
    const useGrant = async (grant) => {
      const config = { rootFd:grant?.rootFd, readerPath:grant?.readerPath, immutableReaderGid:grant?.immutableReaderGid };
      validateGrant(config);
      if (config.immutableReaderGid !== undefined && (request.personal || !request.namespace.project_id)) throw unavailable();
      const stamp = rootStamp(config);
      const assertLive = () => {
        if (signal.aborted || performance.now() >= deadline) throw timedOut();
        if (rootStamp(config) !== stamp) throw unavailable();
      };
      const { namespace, personal } = request;
      const relative = relativeNamespace(namespace);
      const records = readSessions(config, relative, signal, deadline);
      try {
        let first = await records.next();
        assertLive();
        const note = personal ? await readNote(config, namespace, relative, signal) : undefined;
        if (personal) assertLive();
        let drained = first.done;
        const allRecords = async function* () {
          if (!first.done) yield first.value;
          first = undefined;
          yield* records;
          drained = true;
        };
        completed = await read(allRecords(), note, () => {
          if (signal.aborted || performance.now() >= deadline) throw timedOut();
        });
        assertLive();
        if (!drained) throw unavailable();
        return completion;
      } finally {
        await records.return();
      }
    };
    try {
      let result;
      try {
        result = await withGrant(Object.freeze({ ...request, signal }), (grant) => {
          if (!accepting || reading || signal.aborted) throw unavailable();
          reading = useGrant(grant).catch((cause) => { readError = cause; throw cause; })
            .finally(() => { readSettled = true; });
          return reading;
        });
      } catch (cause) {
        if (readError === cause) throw cause;
        throw unavailable();
      }
      if (signal.aborted || performance.now() >= deadline) throw timedOut();
      if (result !== completion || await reading !== completion) throw unavailable();
      await authorize();
      if (signal.aborted || performance.now() >= deadline) throw timedOut();
      return completed;
    } finally {
      accepting = false;
      if (reading) {
        if (!readSettled) controller.abort();
        await reading.catch(() => {});
      }
      activeRecalls -= 1;
    }
  })().finally(() => clearTimeout(timer));
  return Promise.race([execution, timeout]);
}
