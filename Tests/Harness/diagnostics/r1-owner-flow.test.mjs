import test from 'node:test';
import assert from 'node:assert/strict';
import { runDiagnosticsR1Flow } from './r1-owner-flow.mjs';

const principal='11111111-1111-4111-8111-111111111111', environment='22222222-2222-4222-8222-222222222222';
const input={base_url:'http://127.0.0.1:1234/',bearer:'a'.repeat(32),other_bearer:'b'.repeat(32),environment_id:environment,principal_id:principal,other_principal_id:'33333333-3333-4333-8333-333333333333'};
const bridge={component_id:'bridge',state:'unavailable',code:'AUTH_INVALID'};
const ready={component_id:'runtime',state:'ready',code:'OK'};
const degraded={component_id:'runtime',state:'degraded',code:'DEGRADED'};
const snap='44444444-4444-4444-8444-444444444444';
const event={protocol_major:1,event_id:'55555555-5555-4555-8555-555555555555',environment_id:environment,seq:4,committed_at_ms:1,module:'diagnostics',delivery:'inline',payload:{entity_type:'ComponentHealth',entity_key:'"runtime"',change:'upsert',value:degraded}};
const json = body => new Response(JSON.stringify(body),{status:200,headers:{'content-type':'application/json','cache-control':'no-store'}});
function fixture(options={}) {
  let advanced=false,revoked=false;const watchers=new Set();
  const frame = () => `id: 4\ndata: ${JSON.stringify(options.badEvent ?? event)}\n\n`;
  return async (url,request) => {
    if (request.headers.authorization === `Bearer ${input.other_bearer}` || revoked) return new Response(null,{status:403});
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
      status:response.status,
    });
    return response;
  });
  const foreign = requests.findIndex(({other,status})=>other && status === 403);
  const denied = requests.findIndex(({other,status})=>!other && status === 403);
  assert.ok(foreign > 0 && denied > foreign);
  assert.equal(requests.slice(foreign+1,denied).filter(({status})=>status === 200).length,5);
  assert.deepEqual(requests.slice(denied),[
    {other:false,replay:false,status:403},
    {other:false,replay:true,status:403},
  ]);
});
test('rejeita JSON ambíguo, evento cruzado e origem remota',async()=>{
  await assert.rejects(runDiagnosticsR1Flow(input,fixture({duplicateJSON:true})));
  await assert.rejects(runDiagnosticsR1Flow(input,fixture({badEvent:{...event,environment_id:'66666666-6666-4666-8666-666666666666'}})));
  await assert.rejects(runDiagnosticsR1Flow({...input,base_url:'http://localhost:1234/'},fixture()));
});
