import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { MemoryHarnessService } from '../../../src/harness/memory/service.mjs';

const principal = '50000000-0000-4000-8000-000000000001';
const environment = '10000000-0000-4000-8000-000000000001';
const project = '20000000-0000-4000-8000-000000000001';
const thread = '30000000-0000-4000-8000-000000000001';
const accepted_keys = ['synthetic', 'second'];
const worker = fileURLToPath(new URL('./owner-capture.mjs', import.meta.url));

function fixture() {
  return {
    auth:{ principal_id:principal, environment_id:environment, aggregate_id:project, thread_id:thread, scopes:['memory.write'] },
    command:{
      protocol_major:1, command_id:'60000000-0000-4000-8000-000000000001', environment_id:environment, expected_revision:0,
      operation:'memory.capture_scoped',
      input:{
        namespace:{ environment_id:environment, project_id:project, thread_id:thread, schema_version:2, note_revision:0 },
        events:[
          { event:'user-prompt-submit', session_id:'40000000-0000-4000-8000-000000000001', ingest_key:'synthetic', prompt:'synthetic <first> prompt' },
          { event:'user-prompt-submit', session_id:'40000000-0000-4000-8000-000000000002', ingest_key:'second', prompt:'another synthetic prompt' },
        ],
      },
    },
  };
}

test('porta recebe o input original e as claims estáveis sem precisar de root', async () => {
  const {auth,command} = fixture();
  const original = structuredClone(command.input);
  Object.defineProperty(auth, 'bearer', { enumerable:true, get() { throw new Error('unrelated secret'); } });
  auth.private = 'synthetic';
  let checkAssociation = false;
  const calls = [];
  const service = new MemoryHarnessService({
    async policy(actor, authorization) {
      calls.push('policy');
      assert.equal(authorization.scope, 'memory.write');
      assert.deepEqual(actor.scopes, ['memory.write']);
      await Promise.resolve();
      checkAssociation = true;
      return true;
    },
    association(actor, scope) {
      calls.push('association');
      assert.equal(checkAssociation, true);
      assert.equal(actor.aggregate_id, project);
      assert.equal(scope.thread_id, thread);
      return true;
    },
    async submitCapture(actor, input) {
      calls.push('submit');
      assert.ok(!Object.hasOwn(actor, 'bearer') && !Object.hasOwn(actor, 'private'));
      assert.deepEqual(input, original);
      assert.equal(actor.principal_id, principal);
      assert.ok(Object.isFrozen(actor) && Object.isFrozen(actor.scopes));
      assert.ok(Object.isFrozen(input.namespace) && Object.isFrozen(input.events) && Object.isFrozen(input.events[0]));
      return {accepted_keys};
    },
  });
  const result = service.captureScoped(auth, command.input);
  auth.principal_id = 'other';
  auth.scopes.length = 0;
  command.input.namespace.thread_id = 'other';
  command.input.events[0].prompt = 'changed';
  assert.deepEqual(await result, {accepted_keys});
  assert.deepEqual(calls, ['policy', 'association', 'submit']);
});

test('escopo, validação e recusas do owner nunca caem no store local', async () => {
  const {auth,command} = fixture();
  let calls = 0;
  const configured = submitCapture => new MemoryHarnessService({
    policy:() => true, association:() => true, submitCapture,
  });
  const service = configured(() => { calls++; return {accepted_keys}; });
  await assert.rejects(service.captureScoped({...auth,aggregate_id:thread}, command.input), {code:'ERR_SCOPE'});
  await assert.rejects(service.captureScoped({...auth,scopes:[]}, command.input), {code:'ERR_SCOPE'});
  await assert.rejects(service.captureScoped(auth, {...command.input, command_id:command.command_id}), {code:'ERR_INVALID'});
  await assert.rejects(service.captureScoped({...auth,principal_id:[principal]}, command.input), {code:'ERR_FORBIDDEN'});
  for (const key of ['project_id', 'thread_id']) {
    const namespace = {...command.input.namespace};
    delete namespace[key];
    await assert.rejects(service.captureScoped(auth, {...command.input, namespace}), {code:'ERR_INVALID'});
  }
  const sparse = command.input.events.slice(0, 1);
  sparse.length = 2;
  const custom = command.input.events.slice();
  custom[Symbol.iterator] = () => assert.fail('custom iterator must not run');
  for (const events of [sparse, custom]) await assert.rejects(service.captureScoped(auth, {...command.input, events}), {code:'ERR_INVALID'});
  const invalidEvent = {...command.input.events[0], ingest_key:['coerced']};
  await assert.rejects(service.captureScoped(auth, {...command.input, events:[invalidEvent]}), {code:'ERR_INVALID'});
  const denied = new MemoryHarnessService({
    policy:() => true, association:() => false, submitCapture:() => { calls++; return {accepted_keys}; },
  });
  await assert.rejects(denied.captureScoped(auth, command.input), {code:'ERR_FORBIDDEN'});
  assert.equal(calls, 0);
  const canary = 'private path or credential';
  for (const submit of [
    () => ({accepted_keys:[...accepted_keys].reverse()}),
    () => ({accepted_keys:['synthetic']}),
    () => ({accepted_keys, private:canary}),
    () => ({get accepted_keys() { throw new Error(canary); }}),
    () => { throw new Error(canary); },
  ]) await assert.rejects(configured(submit).captureScoped(auth, command.input), {
    code:'ERR_UNAVAILABLE', message:'Memory capture owner is unavailable',
  });
});

async function withWorker(run) {
  const child = spawn(process.execPath, [worker], {env:{}, stdio:['pipe', 'pipe', 'pipe']});
  const exited = once(child, 'close');
  const lines = createInterface({input:child.stdout, crlfDelay:Infinity});
  let stderrBytes = 0;
  child.stderr.on('data', chunk => { stderrBytes += chunk.length; });
  const timeout = setTimeout(() => child.kill(), 5000);
  try {
    return await run(child, lines[Symbol.asyncIterator](), async expected => {
      assert.deepEqual(await exited, [expected, null]);
      assert.equal(stderrBytes, 0);
    });
  } finally {
    clearTimeout(timeout);
    child.kill();
    await exited;
  }
}

test('worker encaminha só o comando original e espera o ACK do host para emitir PASS', async () => {
  const {command} = fixture();
  for (const keys of [accepted_keys, ['custom', 'custom']]) {
    const capture = structuredClone(command);
    capture.input.events.forEach((event, index) => { event.ingest_key = keys[index]; });
    await withWorker(async (child, lines, expectExit) => {
      child.stdin.write(JSON.stringify({principal_id:principal, command:capture}).replace('<first>', '\\u003cfirst\\u003e') + '\n');
      assert.deepEqual(await lines.next(), {value:JSON.stringify(capture),done:false});
      child.stdin.end(JSON.stringify({accepted_keys:keys}) + '\n');
      assert.deepEqual(await lines.next(), {value:'PASS',done:false});
      assert.deepEqual(await lines.next(), {value:undefined,done:true});
      await expectExit(0);
    });
  }
});

test('worker recusa frame ambíguo, grande e ACK divergente sem eco', async () => {
  const {command} = fixture();
  const first = JSON.stringify({principal_id:principal, command});
  for (const invalid of [
    first.replace('{', '{"principal_id":"private",'),
    first,
    '{"command":"' + 'x'.repeat(1 << 20) + '"}\n',
  ]) await withWorker(async (child, lines, expectExit) => {
    child.stdin.end(invalid.startsWith('{"principal_id":"private"') ? invalid + '\n' : invalid);
    assert.deepEqual(await lines.next(), {value:undefined,done:true});
    await expectExit(1);
  });
  for (const ack of [
    '{"accepted_keys":["second","synthetic"]}\n',
    '{"accepted_keys":["synthetic","second"],"debug":"private"}\n',
    '{"accepted_keys":["synthetic","second"]}\n{}\n',
  ]) await withWorker(async (child, lines, expectExit) => {
    child.stdin.write(first + '\n');
    assert.deepEqual(await lines.next(), {value:JSON.stringify(command),done:false});
    child.stdin.end(ack);
    assert.deepEqual(await lines.next(), {value:undefined,done:true});
    await expectExit(1);
  });
});
