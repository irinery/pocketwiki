import test from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { runDiagnosticsR1Flow } from './r1-owner-flow.mjs';

const principal='11111111-1111-4111-8111-111111111111', environment='22222222-2222-4222-8222-222222222222';
const input={base_url:'http://127.0.0.1:1234/',bearer:'a'.repeat(32),other_bearer:'b'.repeat(32),environment_id:environment,principal_id:principal,other_principal_id:'33333333-3333-4333-8333-333333333333'};
const bridge={component_id:'bridge',state:'unavailable',code:'AUTH_INVALID'};
const ready={component_id:'runtime',state:'ready',code:'OK'};
const degraded={component_id:'runtime',state:'degraded',code:'DEGRADED'};
const snap='44444444-4444-4444-8444-444444444444';
const event={protocol_major:1,event_id:'55555555-5555-4555-8555-555555555555',environment_id:environment,seq:4,committed_at_ms:1,module:'diagnostics',delivery:'inline',payload:{entity_type:'ComponentHealth',entity_key:'"runtime"',change:'upsert',value:degraded}};
const json = (body,status=200) => new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json','cache-control':'no-store'}});
const queryPath='/v1/harness/query/diagnostics.snapshot';
const normalReport='77777777-7777-4777-8777-777777777777', omittedReport='88888888-8888-4888-8888-888888888888';
const commandID='99999999-9999-4999-8999-999999999999', receiptID='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const resultRef='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', effectID='cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const exportPath='/v1/harness/commands', receiptPath='/v1/harness/receipts/'+commandID, resultPath='/v1/harness/results/'+resultRef;
const closedError=(code,status)=>json({code,message:code,correlation_id:snap,retryable:false},status);
const report={protocol_major:1,protocol_minor:0,build_ref:'a'.repeat(40),components:[bridge,degraded],correlation_ids:[]};
function fixture(options={}) {
  let advanced=false,revoked=false,exported=false;const watchers=new Set();
  const frame = () => `id: 4\ndata: ${JSON.stringify(options.badEvent ?? event)}\n\n`;
  return async (url,request) => {
    if (request.headers.authorization === `Bearer ${input.other_bearer}` || revoked) {
      if ([queryPath,exportPath,receiptPath,resultPath].includes(url.pathname)) return closedError('ERR_FORBIDDEN',403);
      return new Response(null,{status:403});
    }
    if (url.pathname === queryPath) {
      const query=JSON.parse(request.body);
      assert.equal(request.method,'POST');
      assert.equal(request.headers['content-type'],'application/json');
      if (Object.hasOwn(query, 'run_id')) {
        assert.deepEqual(query,{environment_id:environment,include_logs:false,max_bytes:1024,
          run_id:'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'});
        return options.runResponse ? options.runResponse() : closedError('ERR_FORBIDDEN',403);
      }
      assert.deepEqual(query,{environment_id:environment,include_logs:query.include_logs,max_bytes:1024});
      const result={report_id:query.include_logs?omittedReport:normalReport,report,truncated:query.include_logs};
      if (options.badReport && query.include_logs) result.report={...report,components:[bridge,ready]};
      return json(result);
    }
    if (url.pathname === '/__fixture/diagnostics/approve') {
      const bytes=Buffer.from(JSON.stringify(report),'utf8');
      assert.equal(request.method,'POST');
      assert.equal(request.headers['content-type'],'application/json');
      assert.equal(request.body,JSON.stringify({report_id:omittedReport,sha256:createHash('sha256').update(bytes).digest('hex'),size_bytes:bytes.length}));
      return json({command_id:commandID,expected_revision:3});
    }
    if ([exportPath,receiptPath,resultPath].includes(url.pathname)) {
      const receipt={command_id:commandID,receipt_id:receiptID,environment_id:environment,revision:6,state:'succeeded',duplicate:false,result_ref:resultRef};
      const bytes=Buffer.from(JSON.stringify(report),'utf8');
      const sha256=createHash('sha256').update(bytes).digest('hex');
      if (url.pathname === exportPath) {
        const command=JSON.parse(request.body);
        assert.equal(request.method,'POST');
        assert.deepEqual(command,{protocol_major:1,command_id:commandID,environment_id:environment,
          expected_revision:command.expected_revision,operation:'diagnostics.export',input:{report_id:omittedReport,approval_preview_sha256:sha256}});
        if (command.expected_revision !== 3) return closedError('ERR_CONFLICT',409);
        const duplicate=exported;
        exported=true;
        return json({...receipt,duplicate}, duplicate?200:202);
      }
      assert.ok(exported);
      assert.equal(request.method,'GET');
      if (url.pathname === receiptPath) return json(receipt);
      return json({filename:`diagnostics-${effectID}.json`,sha256:options.badExport?'private-data':sha256,size_bytes:bytes.length});
    }
    if (url.pathname.endsWith('/advance')) {advanced=true;for(const c of watchers)c.enqueue(new TextEncoder().encode(frame()));return new Response(null,{status:204});}
    if (url.pathname.endsWith('/revoke')) {revoked=true;return new Response(null,{status:204});}
    if (url.pathname.includes('/streams/')) {
      let owner;
      const stream=new ReadableStream({start(c){owner=c;watchers.add(c);c.enqueue(new TextEncoder().encode(': ready\n\n'));if(advanced)c.enqueue(new TextEncoder().encode(frame()));},cancel(){watchers.delete(owner);}});
      return new Response(stream,{headers:{'content-type':'text/event-stream','cache-control':'no-store'}});
    }
    if (options.duplicateJSON) return new Response('{"module":"diagnostics","module":"diagnostics"}',{headers:{'content-type':'application/json','cache-control':'no-store'}});
    const cursor=url.searchParams.get('cursor');
    const current = cursor === 'old' ? false : advanced;
    return json({module:'diagnostics',data:{snapshot_id:snap,revision:current?3:1,as_of_seq:current?4:2,components:[cursor ? (current?degraded:ready) : bridge],...(cursor?{}:{next_cursor:advanced?'new':'old'})}});
  };
}
test('negativas de cursor estrangeiro e run preservam a sessão até revogação',async()=>{
  const fetchFixture = fixture();
  const requests = [];
  await runDiagnosticsR1Flow(input,async (url,request)=>{
    const response = await fetchFixture(url,request);
    requests.push({
      other:request.headers.authorization === `Bearer ${input.other_bearer}`,
      replay:url.pathname.includes('/streams/'),
      query:url.pathname === queryPath,
      run:url.pathname === queryPath && Object.hasOwn(JSON.parse(request.body), 'run_id'),
      approval:url.pathname === '/__fixture/diagnostics/approve',
      status:response.status,
    });
    return response;
  });
  const foreign = requests.findIndex(({other,status})=>other && status === 403);
  assert.ok(foreign > 0);
  assert.deepEqual(requests.filter(({query})=>query).map(({run,status})=>[run,status]),
    [[true,403],[false,200],[false,200],[false,200],[false,403]]);
  assert.equal(requests.filter(({query,status})=>query && status === 200).length,3);
  assert.equal(requests.filter(({approval,status})=>approval && status === 200).length,1);
  assert.equal(requests.filter(({status})=>status === 202).length,1);
  assert.equal(requests.filter(({status})=>status === 409).length,1);
  assert.equal(requests.filter(({other,status})=>other && status === 403).length,4);
  assert.equal(requests.filter(({other,status})=>!other && status === 403).length,7);
});
test('exige negativa tipada de run e rejeita relatório de ambiente como fallback',async()=>{
  for (const runResponse of [
    () => json({report_id:normalReport,report,truncated:false}),
    () => closedError('ERR_FORBIDDEN',401),
    () => closedError('ERR_SCOPE',403),
    () => json({code:'ERR_FORBIDDEN',message:'ERR_FORBIDDEN',correlation_id:snap,retryable:false,logs:['synthetic-canary']},403),
  ]) {
    const fetchFixture = fixture({runResponse});
    let queries = 0;
    await assert.rejects(runDiagnosticsR1Flow(input,async (url,request)=>{
      if (url.pathname === queryPath) queries++;
      return fetchFixture(url,request);
    }), {message:'diagnostics fixture rejected'});
    assert.equal(queries,1);
  }
});
test('rejeita JSON ambíguo, evento cruzado e origem remota',async()=>{
  await assert.rejects(runDiagnosticsR1Flow(input,fixture({duplicateJSON:true})));
  await assert.rejects(runDiagnosticsR1Flow(input,fixture({badReport:true})));
  await assert.rejects(runDiagnosticsR1Flow(input,fixture({badExport:true})));
  await assert.rejects(runDiagnosticsR1Flow(input,fixture({badEvent:{...event,environment_id:'66666666-6666-4666-8666-666666666666'}})));
  await assert.rejects(runDiagnosticsR1Flow({...input,base_url:'http://localhost:1234/'},fixture()));
});
