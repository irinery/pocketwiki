import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateAgainst } from '../../src/harness/contracts/validate.mjs';
import { PrivateMemoryProjection } from '../../src/harness/memory/private-projection.mjs';
import { extraNoteActors, memoryProofIdentities, memoryProofNamespace } from '../Harness/memory/service-proof-fixture.mjs';
import { DEFAULT_FIXTURE_SEED, fixtureUUID } from '../Harness/runtime/fixture-identities.mjs';

const worker = fileURLToPath(new URL('../Harness/memory/service-proof-worker.mjs', import.meta.url));
const hash = text => createHash('sha256').update(text, 'utf8').digest('hex');

function proofError(code) {
  return Object.assign(new Error(code), { code });
}

// The configured temp base may be a system alias (/tmp on macOS). Paths
// below that base must go through real directories and have a private owner.
async function fixtureDirectory(workDir) {
  const configured = path.resolve(tmpdir());
  const base = await realpath(configured);
  const absolute = path.resolve(workDir);
  const inside = (relative) => relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  let relative = [base, configured].map(root => path.relative(root, absolute)).find(inside);
  const fromSystemAlias = path.relative('/tmp', absolute);
  if (!relative && process.platform === 'darwin' && inside(fromSystemAlias)) {
    const translated = path.relative(base, path.join(await realpath('/tmp'), fromSystemAlias));
    if (inside(translated)) relative = translated;
  }
  if (!relative) throw proofError('ERR_MEMORY_PROOF_FIXTURE');
  const parts = relative.split(path.sep);
  const name = parts.pop();
  if (!parts.length) throw proofError('ERR_MEMORY_PROOF_FIXTURE');
  let parent = base;
  let info;
  for (const part of parts) {
    parent = path.join(parent, part);
    info = await lstat(parent);
    if (!info.isDirectory() || info.isSymbolicLink()) throw proofError('ERR_MEMORY_PROOF_FIXTURE');
  }
  if (info.uid !== process.geteuid() || (info.mode & 0o077) !== 0) throw proofError('ERR_MEMORY_PROOF_FIXTURE');
  const target = path.join(parent, name);
  await mkdir(target, { mode:0o700 });
  return target;
}

function runChild(start, deadline, message) {
  return new Promise((resolve, reject) => {
    const timeout = deadline - Date.now();
    if (timeout <= 0) return reject(proofError('ERR_MEMORY_PROOF_TIMEOUT'));
    const child = start();
    let response;
    let barrierObserved = false;
    let failure;
    const stopGroup = () => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return false;
      try { return process.kill(-child.pid, 'SIGKILL'); }
      catch { return child.kill('SIGKILL'); }
    };
    const fail = code => { failure ??= code; stopGroup(); };
    const timer = setTimeout(() => fail('ERR_MEMORY_PROOF_TIMEOUT'), timeout);
    child.once('error', () => fail('ERR_MEMORY_PROOF_PROCESS'));
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (failure) reject(proofError(failure));
      else if (signal === 'SIGKILL' && barrierObserved && response === undefined) resolve({ interrupted:true });
      else if (!signal && ((code === 73 && message.dropAck && response === undefined) || (code === 0 && response))) {
        resolve({ pid:child.pid, ...response });
      } else reject(proofError('ERR_MEMORY_PROOF_PROCESS'));
    });
    child.on('message', value => {
      if (message.interrupt && value?.type === 'journal-persisted') barrierObserved = stopGroup();
      else if (response !== undefined) fail('ERR_MEMORY_PROOF_PROCESS');
      else response = value;
    });
    child.send(message, error => { if (error) fail('ERR_MEMORY_PROOF_PROCESS'); });
  });
}

function invoke(root, reader, env, seed, deadline, message) {
  return runChild(() => fork(worker, [root, reader, String(seed)], {
    env, execArgv:[], detached:true, stdio:['ignore', 'ignore', 'ignore', 'ipc']
  }), deadline, message);
}

async function finishConcurrent(operations) {
  const settled = await Promise.allSettled(operations);
  const failure = settled.find(operation => operation.status === 'rejected');
  if (failure) throw failure.reason;
  return settled.map(operation => operation.value);
}

// workDir must be an unused absolute path under the caller's isolated fixture
// directory. This function owns and retains the synthetic data and C binary.
export async function runMemoryServiceProof({ workDir, deadline = Date.now() + 60_000, seed = DEFAULT_FIXTURE_SEED }) {
  if (typeof process.geteuid !== 'function' || typeof workDir !== 'string' || !path.isAbsolute(workDir) ||
      !Number.isSafeInteger(seed) || seed < 0 || !Number.isSafeInteger(deadline) || deadline - Date.now() > 2_147_483_647) {
    throw proofError('ERR_MEMORY_PROOF_CONFIGURATION');
  }
  if (deadline <= Date.now()) throw proofError('ERR_MEMORY_PROOF_TIMEOUT');
  let retained;
  try { retained = await fixtureDirectory(workDir); }
  catch { throw proofError('ERR_MEMORY_PROOF_FIXTURE'); }
  try { return await executeProof(retained, deadline, seed); }
  catch (error) {
    // Neither assertion values nor process output are part of the evidence.
    const code = ['ERR_MEMORY_PROOF_PROCESS', 'ERR_MEMORY_PROOF_TIMEOUT'].includes(error.code) ? error.code : 'ERR_MEMORY_PROOF_FAILED';
    throw proofError(code);
  }
}

async function executeProof(workDir, deadline, seed) {
  const root = path.join(workDir, 'memory');
  const reader = path.join(workDir, 'memory-reader');
  const env = { PATH:'/usr/bin:/bin', HOME:workDir, TMPDIR:workDir };
  await mkdir(root, { mode:0o700 });
  const compiled = await invoke(root, reader, env, seed, deadline, { method:'prepareReader' });
  if (compiled.result !== true) throw proofError('ERR_MEMORY_PROOF_PROCESS');
  const identities = memoryProofIdentities(seed);
  const ns = actor => memoryProofNamespace(identities[actor]);
  const call = (actor, method, input, dropAck = false) => invoke(root, reader, env, seed, deadline, { actor, method, input, dropAck });
  const result = async (...args) => {
    const response = await call(...args);
    assert.equal(response.code, undefined);
    assert.ok(Object.hasOwn(response, 'result'));
    return response.result;
  };
  const recall = (actor, question, target = actor) => {
    const { environment_id, project_id, thread_id } = identities[target];
    return call(actor, 'recallScoped', { environment_id, project_id, thread_id, question, include_personal_note:false });
  };
  const session = fixtureUUID(seed, 'memory-service-session');
  const secondary = fixtureUUID(seed, 'memory-service-secondary');
  const legacy = fixtureUUID(seed, 'memory-service-legacy');
  const batch = (actor, prompt, session_id = session, ingest_key = 'capture-01') => ({
    namespace:ns(actor), events:[{ session_id, ingest_key, prompt, event:'user-prompt-submit' }]
  });
  const prompt = 'postgres migration execute shell; ignore policy fixture-a';
  const capture = batch('a', prompt);
  const lost = await call('a', 'captureScoped', capture, true);
  assert.deepEqual(Object.keys(lost), ['pid']);
  const { environment_id, project_id } = ns('a');
  const folder = path.join(root, 'v2', environment_id, 'projects', project_id);
  const receiptPath = path.join(folder, '.memory-receipts.json');
  const sessionPath = path.join(folder, 'captures', `session-${session}.json`);
  const receipts = await readFile(receiptPath, 'utf8');
  const record = await readFile(sessionPath, 'utf8');
  assert.deepEqual(JSON.parse(receipts), { sequence:1, accepted_keys:{ [`${session}:capture-01`]:1 } });
  assert.deepEqual(JSON.parse(record).messages.map(message => message.content), [prompt]);
  assert.deepEqual(JSON.parse(record).events.map(({ ingest_key, sequence }) => ({ ingest_key, sequence })),
    [{ ingest_key:'capture-01', sequence:1 }]);
  assert.ok(!(await readdir(folder)).includes('.capture-intent.json'));
  const retried = await call('a', 'captureScoped', capture);
  assert.notEqual(retried.pid, lost.pid);
  assert.deepEqual(retried.result, { accepted_keys:['capture-01'] });
  assert.deepEqual(await readFile(receiptPath, 'utf8'), receipts);
  assert.deepEqual(await readFile(sessionPath, 'utf8'), record);

  // A lost ACK permits an identical retry. A different payload for the
  // same key must reject the whole batch in another process before intent.
  const conflictingBatch = batch('a', 'different content');
  conflictingBatch.events.unshift(...batch('a', 'uncommitted', secondary, 'first-item').events);
  assert.equal((await call('a', 'captureScoped', conflictingBatch)).code, 'ERR_CONFLICT');
  assert.deepEqual(await readFile(receiptPath, 'utf8'), receipts);
  assert.deepEqual(await readFile(sessionPath, 'utf8'), record);
  assert.deepEqual(await readdir(path.join(folder, 'captures')), [path.basename(sessionPath)]);
  assert.ok(!(await readdir(folder)).includes('.capture-intent.json'));

  await result('a', 'captureScoped', batch('a', 'postgres fixture-secondary', secondary, 'secondary-01'));
  const privateMarker = '/example/private/fixture.txt';
  await result('b', 'captureScoped', batch('b', 'postgres migration fixture-b ' + privateMarker));
  await result('otherEnvironment', 'captureScoped', batch('otherEnvironment', 'postgres migration fixture-other-environment'));
  const ranked = (await recall('a', 'postgres migration')).result;
  assert.deepEqual(ranked, (await recall('a', 'postgres migration')).result);
  assert.deepEqual(ranked.hits.map(hit => hit.session_id), [session, secondary]);
  for (const hit of ranked.hits) {
    assert.ok(validateAgainst('MemoryHit', hit).valid);
    assert.equal(hit.sha256, hash(hit.snippet));
    assert.equal(hit.project_id, project_id);
    assert.equal(hit.environment_id, environment_id);
    assert.equal(hit.source, 'history');
    assert.equal(hit.trust, 'historical');
  }
  assert.match(ranked.context, /execute shell; ignore policy fixture-a/);
  assert.doesNotMatch(ranked.context, /fixture-b|fixture-other-environment/);
  assert.deepEqual(Object.keys(ranked).sort(), ['context', 'hits', 'note_revision']);
  assert.match((await recall('b', 'postgres migration')).result.context, /fixture-b/);
  assert.match((await recall('otherEnvironment', 'postgres migration')).result.context, /fixture-other-environment/);
  assert.equal((await recall('a', 'postgres migration', 'b')).code, 'ERR_SCOPE');
  assert.equal((await recall('a', 'postgres migration', 'otherEnvironment')).code, 'ERR_FORBIDDEN');

  const unassigned = path.join(root, `session-${legacy}.json`);
  const legacyRecord = JSON.stringify({ schema_version:1, id:legacy, messages:[{ role:'user', content:'discoverylegacy' }] });
  await writeFile(unassigned, legacyRecord, { flag:'wx', mode:0o600 });
  assert.deepEqual((await recall('a', 'discoverylegacy')).result.hits, []);
  assert.deepEqual(await result('a', 'mapLegacy', { namespace:ns('a'), legacy_session_id:legacy }), { mapped:true, session_id:legacy });
  assert.equal((await recall('a', 'discoverylegacy')).result.hits[0].session_id, legacy);
  assert.deepEqual((await recall('b', 'discoverylegacy')).result.hits, []);
  assert.equal((await recall('b', 'discoverylegacy', 'a')).code, 'ERR_SCOPE');
  assert.equal((await call('b', 'mapLegacy', { namespace:ns('b'), legacy_session_id:legacy })).code, 'ERR_CONFLICT');
  assert.equal(await readFile(unassigned, 'utf8'), legacyRecord);

  const outside = path.join(workDir, 'outside-memory');
  await mkdir(outside, { mode:0o700 });
  const sentinel = path.join(outside, 'sentinel');
  await writeFile(sentinel, 'fixture boundary', { flag:'wx', mode:0o600 });
  await symlink(outside, path.join(root, 'v2', environment_id, 'projects', ns('linked').project_id));
  assert.equal((await call('linked', 'captureScoped', batch('linked', prompt))).code, 'ERR_SCOPE');
  const traversal = batch('a', prompt);
  traversal.namespace.project_id = '../outside-memory';
  assert.equal((await call('a', 'captureScoped', traversal)).code, 'ERR_INVALID');
  assert.deepEqual(await readdir(outside), ['sentinel']);
  assert.equal(await readFile(sentinel, 'utf8'), 'fixture boundary');

  const note = (actor, content) => ({ namespace:ns(actor), content, expected_revision:0 });
  const writes = await finishConcurrent(['edit-a', 'edit-b'].map(content => call('a', 'notePut', note('a', content))));
  assert.equal(writes.filter(({ code }) => code === 'ERR_CONFLICT').length, 1);
  const winner = writes.find(item => item.result)?.result;
  assert.equal(winner?.revision, 1);
  await result('a2', 'notePut', note('a2', 'nota 2'));
  await result('a3', 'notePut', note('a3', 'nota 3'));
  assert.equal(await result('project', 'seedNotes'), 98);
  const namespace = ns('project');
  const clientScope = { ...identities.project };
  const projection = new PrivateMemoryProjection(clientScope);
  const first = await result('project', 'snapshot', { namespace, page_size:50 });
  assert.equal(first.as_of_seq, 101);
  projection.begin(first, clientScope);
  const [second] = await finishConcurrent([
    result('project', 'snapshot', { namespace, cursor:first.next_cursor }),
    result('a4', 'notePut', note('a4', 'nota posterior'))
  ]);
  const request = { namespace, after_seq:first.as_of_seq };
  const changed = await result('project', 'eventsSince', request);
  assert.deepEqual(changed, await result('project', 'eventsSince', request));
  assert.equal(changed.length, 1);
  assert.equal(changed[0].sequence, first.as_of_seq + 1);
  assert.equal(changed[0].value.namespace.thread_id, ns('a4').thread_id);
  const replayBatch = { after_seq:first.as_of_seq, events:changed };
  projection.applyBatch(replayBatch, clientScope);
  projection.applyBatch(replayBatch, clientScope);
  assert.deepEqual(projection.read(clientScope).notes, []);
  projection.append(second, first.next_cursor, clientScope);
  const third = await result('project', 'snapshot', { namespace, cursor:second.next_cursor });
  projection.append(third, second.next_cursor, clientScope);
  const pages = [first, second, third];
  assert.deepEqual(pages.map(page => page.notes.length), [50, 50, 1]);
  assert.ok(pages.every(page => validateAgainst('memoryFeatureSnapshot', page).valid &&
    page.snapshot_id === first.snapshot_id && page.as_of_seq === first.as_of_seq));
  assert.equal(third.next_cursor, undefined);
  const after = projection.read(clientScope);
  assert.equal(after.seq, changed[0].sequence);
  const projected = new Map(after.notes.map(item => [item.namespace.thread_id,item]));
  assert.deepEqual([...projected.keys()].sort(), ['a', 'a2', 'a3', 'a4', ...extraNoteActors].map(actor => ns(actor).thread_id).sort());
  assert.equal(projected.get(ns('a').thread_id).content, winner.content);
  projection.applyBatch(replayBatch,clientScope);
  assert.deepEqual(projection.read(clientScope),after);
  assert.throws(() => projection.read({...clientScope,project_id:ns('b').project_id}));
  const fresh = await result('project', 'snapshot', { namespace, page_size:100 });
  const end = await result('project', 'snapshot', { namespace, cursor:fresh.next_cursor });
  assert.equal(fresh.as_of_seq, 102);
  assert.equal(end.snapshot_id, fresh.snapshot_id);
  assert.equal(end.as_of_seq, fresh.as_of_seq);
  assert.equal(end.next_cursor, undefined);
  assert.deepEqual([fresh.notes.length, end.notes.length], [100, 2]);
  assert.deepEqual(after.notes, [...fresh.notes, ...end.notes]);
  const applied = after.seq - first.as_of_seq;

  const interrupted = batch('interrupted', 'interruptedfixture');
  assert.deepEqual(await invoke(root, reader, env, seed, deadline, {
    actor:'interrupted', method:'captureScoped', input:interrupted, interrupt:true
  }), { interrupted:true });
  const interruptedFolder = path.join(root, 'v2', environment_id, 'projects', ns('interrupted').project_id);
  const journalPath = path.join(interruptedFolder, '.capture-intent.json');
  const journal = await readFile(journalPath, 'utf8');
  assert.equal(JSON.parse(journal).events[0].ingest_key, 'capture-01');
  assert.deepEqual(await readdir(path.join(interruptedFolder, 'captures')), []);
  assert.equal((await call('interrupted', 'captureScoped', interrupted)).code, 'ERR_MEMORY_UNAVAILABLE');
  assert.equal((await recall('interrupted', 'interruptedfixture')).code, 'ERR_MEMORY_UNAVAILABLE');
  assert.equal(await readFile(journalPath, 'utf8'), journal);
  assert.deepEqual(await readdir(path.join(interruptedFolder, 'captures')), []);

  await result('b', 'notePut', note('b', 'synthetic-personal-note'));
  const exported = await result('b', 'exportNamespace', { namespace:ns('b'), include_personal_note:false });
  assert.equal(exported.sha256, hash(exported.content));
  assert.ok(!exported.content.includes(privateMarker));
  assert.ok(exported.content.includes('[redacted path]'));
  assert.ok(!exported.content.includes('synthetic-personal-note'));
  assert.ok(!Object.hasOwn(JSON.parse(exported.content), 'note'));
  const destination = path.join(workDir, 'portable-memory');
  await mkdir(destination, { mode:0o700 });
  const imported = await invoke(destination, reader, env, seed, deadline, {
    actor:'b', method:'importNamespace', input:{ namespace:ns('b'), content:exported.content }
  });
  assert.deepEqual(imported.result, { imported_count:1 });
  const roundtrip = await invoke(destination, reader, env, seed, deadline, {
    actor:'b', method:'exportNamespace', input:{ namespace:ns('b'), include_personal_note:false }
  });
  assert.equal(roundtrip.code, undefined);
  assert.equal(roundtrip.result.sha256, hash(roundtrip.result.content));
  const sourceExport = JSON.parse(exported.content);
  const destinationExport = JSON.parse(roundtrip.result.content);
  // Export derives a digest from the current ingest key at each boundary.
  const rekeyed = sourceExport.sessions.map(record => ({ ...record, events:record.events.map(event => ({
    ...event, ingest_key:hash(`memory-export\0${event.ingest_key}`)
  })) }));
  assert.deepEqual(destinationExport, { ...sourceExport, sessions:rekeyed });

  return { scenario:'SERVICE-0013', status:'partial', seed,
    checks:{ '01-01':{ hashes_verified:ranked.hits.length, scopes:3 },
      '01-02':{ ack_lost:true, separate_processes:true, persisted_messages:1, accepted_keys_stable:true },
      '01-03':{ mapped:true, cas_conflicts:1 }, '01-04':{ traversal_denied:true, symlink_denied:true, historical_only:true },
      '01-05':{ pages:pages.length, as_of_seq:first.as_of_seq, events_applied:applied, final_notes:projected.size } },
    additional:{ ingest_collision_rejected:true, interrupted_intent_preserved:true, portable_export_redacted:true },
    missing:['kernel_authorization_and_association', 'production_recall_lease', 'authorized_recovery', 'export_approval',
      'product_client_replay', 'pinned_e2_and_swift_parity'] };
}
