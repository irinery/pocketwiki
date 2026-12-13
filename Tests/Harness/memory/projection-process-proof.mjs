import { isDeepStrictEqual } from 'node:util';
import { fork, spawn } from 'node:child_process';
import { mkdir, mkdtemp, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_FIXTURE_SEED } from '../runtime/fixture-identities.mjs';
import { memoryProofIdentities, memoryProofNamespace } from './service-proof-fixture.mjs';

const producer = fileURLToPath(new URL('./service-proof-worker.mjs', import.meta.url));
const consumer = fileURLToPath(new URL('./projection-worker.mjs', import.meta.url));
const MAX_FRAME = 4 * 1024 * 1024;
const TOTAL_MS = 30_000;
const OPERATION_MS = 5_000;
const ensure = value => { if (!value) throw new Error('memory projection proof failed'); };

// Local proof only; no result is an authorization decision by the Kernel.
export async function runMemoryProjectionProcessProof({ parent, seed = DEFAULT_FIXTURE_SEED, swiftBinary }) {
  if (typeof parent !== 'string' || !path.isAbsolute(parent) || !Number.isSafeInteger(seed) || seed < 0 ||
      (swiftBinary !== undefined && (typeof swiftBinary !== 'string' || !path.isAbsolute(swiftBinary)))) {
    throw new Error('invalid proof configuration');
  }
  const deadline = Date.now() + TOTAL_MS;
  const active = new Set();
  let expired = false;
  const controller = new AbortController();
  const stop = child => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); };
  const globalTimer = setTimeout(() => { expired = true; controller.abort(); for (const child of active) stop(child); }, TOTAL_MS);
  const bounded = operation => new Promise((resolve, reject) => {
    const abort = () => reject(new Error('proof deadline exceeded'));
    if (controller.signal.aborted) { abort(); return; }
    controller.signal.addEventListener('abort', abort, {once:true});
    Promise.resolve(operation).then(resolve, reject).finally(() => controller.signal.removeEventListener('abort', abort));
  });
  const timeout = () => {
    const remaining = deadline - Date.now();
    if (expired || remaining <= 0) throw new Error('proof deadline exceeded');
    return Math.min(OPERATION_MS, remaining);
  };
  let child, exit;
  try {
    const base = await bounded(realpath(parent));
    const home = await bounded(mkdtemp(path.join(base, 'memory-projection-')));
    const root = path.join(home, 'memory');
    await bounded(mkdir(root, {mode:0o700}));
    timeout();
    const env = {PATH:'/usr/bin:/bin', HOME:home, TMPDIR:home};
    const identities = memoryProofIdentities(seed);
    const ns = actor => memoryProofNamespace(identities[actor]);
    const producerPIDs = new Set();
    const invoke = request => new Promise((resolve, reject) => {
      let duration;
      try { duration = timeout(); } catch (error) { reject(error); return; }
      const process = fork(producer, [root, path.join(home, 'memory-reader'), String(seed)], {
        env, execArgv:[], detached:true, stdio:['ignore', 'ignore', 'ignore', 'ipc']
      });
      active.add(process);
      producerPIDs.add(process.pid);
      let response, received = false, settled = false;
      const finish = (error, result) => {
        if (settled) return;
        settled = true; clearTimeout(timer);
        if (error) { stop(process); reject(error); } else resolve(result);
      };
      const timer = setTimeout(() => finish(new Error('producer timeout')), duration);
      process.once('error', () => finish(new Error('producer failed')));
      process.on('message', value => {
        if (received) { finish(new Error('producer response invalid')); return; }
        received = true; response = value;
      });
      process.once('close', code => {
        active.delete(process);
        if (code !== 0 || !received || !response || Object.keys(response).join(',') !== 'result') {
          finish(new Error('producer rejected'));
        } else finish(null, response.result);
      });
      process.send(request, error => { if (error) finish(new Error('producer failed')); });
    });

    child = spawn(swiftBinary ?? process.execPath, swiftBinary ? [] : [consumer], {env, stdio:['pipe', 'pipe', 'ignore']});
    active.add(child);
    let pending, segments = [], length = 0, failed = false;
    const rejectPending = () => {
      failed = true;
      if (pending) { const current = pending; pending = undefined; current.reject(new Error('consumer failed')); }
    };
    exit = new Promise(resolve => child.once('close', (code, signal) => {
      active.delete(child); rejectPending(); resolve({code, signal});
    }));
    child.once('error', rejectPending);
    child.stdin.on('error', rejectPending);
    child.stdout.on('error', rejectPending);
    child.stdout.on('data', chunk => {
      let start = 0;
      while (start < chunk.length) {
        const end = chunk.indexOf(10, start), stopAt = end < 0 ? chunk.length : end;
        const part = chunk.subarray(start, stopAt);
        length += part.length;
        if (length > MAX_FRAME || !pending) { rejectPending(); stop(child); return; }
        segments.push(part);
        if (end < 0) return;
        let value;
        try { value = JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(Buffer.concat(segments, length))); }
        catch { rejectPending(); stop(child); return; }
        segments = []; length = 0;
        const current = pending; pending = undefined; current.resolve(value);
        start = end + 1;
      }
    });
    const request = value => new Promise((resolve, reject) => {
      let duration;
      try { duration = timeout(); } catch (error) { reject(error); return; }
      if (failed || pending || child.exitCode !== null || child.signalCode !== null) {
        reject(new Error('consumer unavailable')); return;
      }
      const raw = Buffer.from(JSON.stringify(value) + '\n');
      if (raw.length > MAX_FRAME) { reject(new Error('request too large')); return; }
      const timer = setTimeout(() => { rejectPending(); stop(child); }, duration);
      pending = {
        resolve: result => { clearTimeout(timer); resolve(result); },
        reject: error => { clearTimeout(timer); reject(error); }
      };
      child.stdin.write(raw, error => { if (error) { rejectPending(); stop(child); } });
    });
    const scope = {...identities.project};
    ensure(isDeepStrictEqual(await request({type:'init', scope}), {ok:true}));
    ensure(isDeepStrictEqual((await request({type:'read', scope})).state, {revision:0, seq:0, notes:[]}));
    for (const actor of ['a', 'a2']) {
      const out = await invoke({actor, method:'notePut', input:{namespace:ns(actor), content:`fixture-${actor}`, expected_revision:0}});
      ensure(out.revision === 1);
    }
    const first = await invoke({actor:'project', method:'snapshot', input:{namespace:ns('project'), page_size:1}});
    ensure(typeof first.next_cursor === 'string' && first.next_cursor.length > 0 && first.notes.length === 1);
    ensure(isDeepStrictEqual(await request({type:'begin', scope, page:first}), {ok:true}));
    const changed = await invoke({actor:'a3', method:'notePut', input:{namespace:ns('a3'), content:'fixture-a3', expected_revision:0}});
    ensure(changed.revision === 1);
    const events = await invoke({actor:'project', method:'eventsSince', input:{namespace:ns('project'), after_seq:first.as_of_seq}});
    ensure(events.length === 1);
    const batch = {type:'batch', scope, after_seq:first.as_of_seq, events};
    ensure(isDeepStrictEqual(await request(batch), {ok:true}));
    ensure(isDeepStrictEqual(await request(batch), {ok:true}));
    ensure(isDeepStrictEqual((await request({type:'read', scope})).state, {revision:0, seq:0, notes:[]}));
    const second = await invoke({actor:'project', method:'snapshot', input:{namespace:ns('project'), cursor:first.next_cursor}});
    ensure(second.next_cursor === undefined);
    ensure(isDeepStrictEqual(await request({type:'append', scope, cursor:first.next_cursor, page:second}), {ok:true}));
    const final = (await request({type:'read', scope})).state;
    ensure(final.seq === first.as_of_seq + 1 && final.notes.length === 3);
    ensure(isDeepStrictEqual(await request(batch), {ok:true}));
    ensure(isDeepStrictEqual((await request({type:'read', scope})).state, final));
    const fresh = await invoke({actor:'project', method:'snapshot', input:{namespace:ns('project')}});
    ensure(isDeepStrictEqual(new Map(final.notes.map(note => [note.namespace.thread_id, note])),
      new Map(fresh.notes.map(note => [note.namespace.thread_id, note]))));
    ensure(producerPIDs.size >= 2 && !producerPIDs.has(child.pid));
    const changedScope = {...scope, project_id:identities.b.project_id};
    ensure(isDeepStrictEqual(await request({type:'read', scope:changedScope}), {ok:false}));
    child.stdin.end();
    const completion = await exit;
    ensure(completion.code === 1);
    return {pages:2, initial_notes:2, final_notes:final.notes.length, applied:final.seq-first.as_of_seq,
      duplicates:2, scope_discarded:true, distinct_processes:true};
  } catch {
    throw new Error('memory projection proof failed');
  } finally {
    clearTimeout(globalTimer);
    if (child) { child.stdin.destroy(); stop(child); if (exit) await exit; }
    for (const process of active) stop(process);
  }
}
