import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DiagnosticsService, previewBytes, previewSHA256 } from '../../../src/harness/diagnostics/service.mjs';
const env = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const input = { environment_id: env, include_logs: false, max_bytes: 1024 };
const identity = { principal_id:id, environment_id:env, scopes:['read'] };
function service(extra = {}) { return new DiagnosticsService({ buildRef: 'a'.repeat(40), authorize: async () => true,
  probe: async () => ({components: [{component_id:'runtime',state:'ready',code:'OK'}, {component_id:'bridge',state:'unavailable',code:'AUTH_INVALID'}], correlation_ids: []}),
  reports: {save: async () => {}}, ...extra }); }
const rejects = (promise, code) => assert.rejects(promise, e => e.code === code);
test('runtime and authentication health are independent', async () => {
 const {report} = await service().snapshot(identity, input); assert.deepEqual(report.components.map(c => c.state), ['ready', 'unavailable']);
});
test('major mismatch and absent auth/storage fail closed', async () => {
 await rejects(service().snapshot(identity, input, 2), 'ERR_INCOMPATIBLE');
 await rejects(service({authorize: undefined}).snapshot(identity, input), 'ERR_UNAVAILABLE');
 await rejects(service({authorize: async () => false}).snapshot(identity, input), 'ERR_FORBIDDEN');
 await rejects(service({reports: undefined}).snapshot(identity, input), 'ERR_UNAVAILABLE');
 await rejects(service().export({}, {report_id:id, approval_preview_sha256:'a'.repeat(64)}, {}), 'ERR_UNAVAILABLE');
});
test('report is bounded and never includes arbitrary probe data or logs', async () => {
 const secret = 'bearer-secret prompt-secret challenge-secret /Users/private/secret';
 const result = await service({probe: async () => ({components:[{component_id:'runtime',state:'ready',code:'OK', log:secret}], correlation_ids:Array(100).fill(id), logs:[secret], unknown:secret})}).snapshot(identity, {...input, include_logs:true});
 const data = previewBytes(result.report); assert.ok(data.length <= input.max_bytes); assert.equal(result.truncated, true);
 assert.equal(data.includes(secret), false); assert.match(previewSHA256(result.report), /^[0-9a-f]{64}$/);
});
test('validation happens before I/O and unknown components fail closed', async () => {
 let called = false; const svc = service({authorize: async () => {called=true; return true;}});
 await rejects(svc.snapshot(identity, {...input, max_bytes: 0}), 'ERR_REPORT_LIMIT'); assert.equal(called, false);
 await rejects(service({probe:async()=>({components:[{component_id:'secret', state:'ready',code:'OK'}],correlation_ids:[]})}).snapshot(identity,input),'ERR_COMPONENT_UNAVAILABLE');
});
test('authorization precedes every source read and failed writes do not return a report', async () => {
 let reads = 0;
 const probe = async () => { reads++; return {components: [], correlation_ids: []}; };
 await rejects(service({authorize: async () => false, probe}).snapshot(identity, input), 'ERR_FORBIDDEN');
 assert.equal(reads, 0);
 await rejects(service({authorize: async () => { throw new Error('token-secret'); }, probe}).snapshot(identity, input), 'ERR_UNAVAILABLE');
 assert.equal(reads, 0);
 await rejects(service({probe, reports:{save:async () => {throw new Error('private path');}}}).snapshot(identity, input), 'ERR_UNAVAILABLE');
 assert.equal(reads, 1);
});
test('save receives only the sanitized report and preview hash tracks exact bytes', async () => {
 let persisted;
 const svc = service({reports:{save:async value => { persisted = structuredClone(value); }}, probe:async () => ({
  components:[{component_id:'runtime',state:'ready',code:'OK',prompt:'private prompt'}], correlation_ids:[], logs:['private token']
 })});
 const result = await svc.snapshot(identity, input);
 assert.deepEqual(persisted.report, result.report);
 assert.equal(JSON.stringify(persisted.report).includes('private'), false);
 assert.notEqual(previewSHA256(result.report), previewSHA256({...result.report, protocol_minor:1}));
});

test('reauthorization blocks persistence after a revoked probe and publication after a revoked save', async () => {
  for (const revokedDuring of ['probe', 'save']) {
    let allowed = true;
    const calls = [];
    const svc = service({
      authorize:async (_identity, environmentId, runId, scope) => {
        assert.deepEqual([environmentId, runId, scope], [env, id, 'read']);
        calls.push('authorize');
        return allowed;
      },
      probe:async () => {
        calls.push('probe');
        if (revokedDuring === 'probe') allowed = false;
        return { components:[], correlation_ids:[] };
      },
      reports:{ save:async () => {
        calls.push('save');
        allowed = false;
      } }
    });
    await rejects(svc.snapshot(identity, { ...input, run_id:id }), 'ERR_FORBIDDEN');
    assert.deepEqual(calls, revokedDuring === 'probe'
      ? ['authorize', 'probe', 'authorize']
      : ['authorize', 'probe', 'authorize', 'save', 'authorize']);
  }
});

test('the deadline covers a hanging authorization, probe and store and aborts each port', async (t) => {
  t.mock.timers.enable({ apis:['setTimeout'] });
  for (const port of ['authorize', 'probe', 'save']) {
    const entered = Promise.withResolvers();
    const hanging = (signal) => new Promise((resolve) => {
      entered.resolve(signal);
      signal.addEventListener('abort', resolve, { once:true });
    });
    const svc = service({
      ...(port === 'authorize' ? { authorize:(_identity, _environment, _run, _scope, { signal }) => hanging(signal) } : {}),
      ...(port === 'probe' ? { probe:({ signal }) => hanging(signal) } : {}),
      ...(port === 'save' ? { reports:{ save:(_value, { signal }) => hanging(signal) } } : {})
    });
    const result = rejects(svc.snapshot(identity, input), 'ERR_TIMEOUT');
    const signal = await entered.promise;
    assert.equal(signal.aborted, false);
    t.mock.timers.tick(5000);
    await result;
    assert.equal(signal.aborted, true);
  }
});

test('deadline is cumulative even when each completed port resolves within five seconds', async () => {
  let elapsed = 0;
  let saved = false;
  const svc = service({
    now:() => elapsed,
    authorize:async () => { elapsed += 2000; return true; },
    probe:async () => { elapsed += 1000; return { components:[], correlation_ids:[] }; },
    reports:{ save:async () => { saved = true; } }
  });
  await rejects(svc.snapshot(identity, input), 'ERR_TIMEOUT');
  assert.equal(saved, false);
});

test('request fields and identity claims stay pinned across awaits and reports have independent copies', async () => {
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const request = { ...input, run_id:id };
  const actor = { ...identity, scopes:['read'], metadata:{ region:'initial' } };
  const component = { component_id:'runtime', state:'ready', code:'OK' };
  let persisted;
  let authorizations = 0;
  const svc = service({
    authorize:async (auth, environmentId, runId) => {
      assert.deepEqual(auth, { ...identity, metadata:{ region:'initial' } });
      assert.deepEqual([environmentId, runId], [env, id]);
      auth.scopes.push('execute');
      auth.metadata.region = 'adapter-mutated';
      if (++authorizations === 1) { entered.resolve(); await resume.promise; }
      return true;
    },
    probe:async ({ environment_id, run_id }) => {
      assert.deepEqual([environment_id, run_id], [env, id]);
      return { components:[component], correlation_ids:[id] };
    },
    reports:{ save:async (value) => {
      persisted = value;
      assert.deepEqual(value.identity, { principal_id:id, environment_id:env });
      assert.equal(value.run_id, id);
      component.code = 'DEGRADED';
      assert.throws(() => { value.report.components[0].state = 'unavailable'; }, TypeError);
      assert.throws(() => value.report.correlation_ids.push(env), TypeError);
    } }
  });
  const result = svc.snapshot(actor, request);
  await entered.promise;
  request.environment_id = id;
  request.run_id = env;
  request.include_logs = true;
  request.max_bytes = 0;
  actor.principal_id = env;
  actor.scopes.push('submit');
  actor.metadata.region = 'caller-mutated';
  resume.resolve();

  const { report, truncated } = await result;
  assert.equal(authorizations, 3);
  assert.equal(truncated, false);
  assert.deepEqual(report.components, [{ component_id:'runtime', state:'ready', code:'OK' }]);
  report.correlation_ids.length = 0;
  assert.deepEqual(persisted.report.correlation_ids, [id]);
});

test('rejects malformed inputs and identity before calling any port', async () => {
  const svc = service({ authorize:async () => assert.fail('unexpected authorization') });
  for (const request of [
    { ...input, environment_id:[env] }, { ...input, run_id:null }, { ...input, max_bytes:1.25 },
    { ...input, include_logs:0 }, { ...input, get run_id() { assert.fail('unexpected input getter'); } },
    Object.create(input), { ...input, extra:true }
  ]) await rejects(svc.snapshot(identity, request), 'ERR_INVALID');
  for (const actor of [{}, { ...identity, environment_id:id }, { ...identity, scopes:['context.read'] },
    { ...identity, get principal_id() { assert.fail('unexpected identity getter'); } }]) {
    await rejects(svc.snapshot(actor, input), 'ERR_FORBIDDEN');
  }
  await rejects(svc.snapshot(identity, { ...input, max_bytes:1_048_577 }), 'ERR_REPORT_LIMIT');
  await rejects(svc.snapshot(identity, input, '1'), 'ERR_INVALID');
});

test('invalid probe data and known port errors are made generic without leaking details', async () => {
  const privateContext = 'private path or token';
  for (const component of [
    { component_id:'bridge', state:'ready', code:'AUTH_INVALID' },
    { component_id:'bridge', state:'ready', code:'unknown' },
    { component_id:'bridge', state:'unavailable', code:'UNAVAILABLE', last_event_seq:null },
    { component_id:'bridge', state:'unavailable', code:'UNAVAILABLE', last_event_seq:2 ** 53 }
  ]) {
    await rejects(service({ probe:async () => ({ components:[component], correlation_ids:[] }) })
      .snapshot(identity, input), 'ERR_COMPONENT_UNAVAILABLE');
  }

  for (const [code, expected] of [
    ['ERR_TIMEOUT', 'ERR_TIMEOUT'], ['ERR_INCOMPATIBLE', 'ERR_INCOMPATIBLE'],
    ['ERR_FORBIDDEN', 'ERR_FORBIDDEN'], ['ERR_UNAVAILABLE', 'ERR_UNAVAILABLE'], ['custom', 'ERR_COMPONENT_UNAVAILABLE']
  ]) {
    const svc = service({ probe:async () => { throw Object.assign(new Error(privateContext), { code }); } });
    await assert.rejects(svc.snapshot(identity, input), (error) => {
      assert.equal(error.message, expected);
      assert.match(error.correlation_id, /^[0-9a-f-]{36}$/);
      return error.code === expected;
    });
  }
});

test('projected health accepts Kernel IDs, stops at collection limits and preserves preview bytes', async () => {
  const component = { component_id:`component-${id}`, state:'degraded', code:'DEGRADED', last_event_seq:7 };
  const components = Array.from({ length:101 }, (_, index) => ({
    ...component, component_id:`component-bbbbbbbb-bbbb-4bbb-8bbb-${String(index).padStart(12, '0')}`
  }));
  const correlationIds = Array(101).fill(id);
  for (const values of [components, correlationIds]) {
    Object.defineProperty(values, 100, { get:() => assert.fail('read beyond the report limit') });
  }
  const full = await service({ probe:async () => ({ components, correlation_ids:correlationIds }) })
    .snapshot(identity, { ...input, max_bytes:1_048_576 });
  assert.equal(full.truncated, true);
  assert.equal(full.report.components.length, 100);
  assert.equal(full.report.correlation_ids.length, 100);
  const { report } = await service({ probe:async () => ({ components:[component], correlation_ids:[id] }) }).snapshot(identity, input);
  const j = `{"protocol_major":1,"protocol_minor":0,"build_ref":"${'a'.repeat(40)}","components":[{"component_id":"component-${id}","state":"degraded","code":"DEGRADED","last_event_seq":7}],"correlation_ids":["${id}"]}`;
  assert.deepEqual(previewBytes(report), Buffer.from(j));
});
