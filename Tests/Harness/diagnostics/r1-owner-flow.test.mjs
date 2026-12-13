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
const report={protocol_major:1,protocol_minor:0,build_ref:'a'.repeat(40),components:[bridge,degraded],correlation_ids:[]};
function fixture(options={}) {
  let advanced=false,revoked=false;const watchers=new Set();
  const frame = () => `id: 4\ndata: ${JSON.stringify(options.badEvent ?? event)}\n\n`;
  return async (url,request) => {
    if (request.headers.authorization === `Bearer ${input.other_bearer}` || revoked) {
      if (url.pathname === queryPath) return json({code:'ERR_FORBIDDEN',message:'ERR_FORBIDDEN',correlation_id:snap,retryable:false},403);
      return new Response(null,{status:403});
    }
    if (url.pathname === queryPath) {
      const query=JSON.parse(request.body);
      assert.equal(request.method,'POST');
      assert.equal(request.headers['content-type'],'application/json');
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
      return new Response(null,{status:204});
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
test('cursor de outro principal preserva a sessão até a negativa da própria credencial',async()=>{
  const fetchFixture = fixture();
  const requests = [];
  await runDiagnosticsR1Flow(input,async (url,request)=>{
    const response = await fetchFixture(url,request);
    requests.push({
      other:request.headers.authorization === `Bearer ${input.other_bearer}`,
      replay:url.pathname.includes('/streams/'),
      query:url.pathname === queryPath,
      approval:url.pathname === '/__fixture/diagnostics/approve',
      status:response.status,
    });
    return response;
  });
  const foreign = requests.findIndex(({other,status})=>other && status === 403);
  const denied = requests.findIndex(({other,status})=>!other && status === 403);
  assert.ok(foreign > 0 && denied > foreign);
  const own = requests.slice(foreign+1,denied);
  assert.equal(own.filter(({status})=>status === 200).length,8);
  assert.equal(own.filter(({query,status})=>query && status === 200).length,3);
  assert.equal(own.filter(({approval,status})=>approval && status === 204).length,1);
  assert.deepEqual(requests.slice(denied),[
    {other:false,replay:false,query:true,approval:false,status:403},
    {other:false,replay:false,query:false,approval:false,status:403},
    {other:false,replay:true,query:false,approval:false,status:403},
  ]);
});
test('rejeita JSON ambíguo, evento cruzado e origem remota',async()=>{
  await assert.rejects(runDiagnosticsR1Flow(input,fixture({duplicateJSON:true})));
  await assert.rejects(runDiagnosticsR1Flow(input,fixture({badReport:true})));
  await assert.rejects(runDiagnosticsR1Flow(input,fixture({badEvent:{...event,environment_id:'66666666-6666-4666-8666-666666666666'}})));
  await assert.rejects(runDiagnosticsR1Flow({...input,base_url:'http://localhost:1234/'},fixture()));
});
