import test from 'node:test';
import assert from 'node:assert/strict';
import { DiagnosticsR1Transport } from '../../../src/harness/diagnostics/r1-transport.mjs';

const environment='22222222-2222-4222-8222-222222222222';
const event={protocol_major:1,event_id:'55555555-5555-4555-8555-555555555555',environment_id:environment,seq:4,committed_at_ms:1,module:'diagnostics',delivery:'inline',payload:{entity_type:'ComponentHealth',entity_key:'"runtime"',change:'upsert',value:{component_id:'runtime',state:'degraded',code:'DEGRADED'}}};
const auth={baseURL:'http://127.0.0.1:1234/',bearer:'a'.repeat(32),environmentId:environment};
const response = bytes => new Response(new ReadableStream({start(c){for(const part of bytes)c.enqueue(new TextEncoder().encode(part));c.close();}}),{headers:{'content-type':'text/event-stream','cache-control':'no-store'}});

test('abre antes dos dados, ignora heartbeat e valida frame SSE',async()=>{
 let called=false;
 const transport=new DiagnosticsR1Transport({...auth,fetchImpl:async(url,options)=>{called=true;assert.equal(url.searchParams.get('after_seq'),'2');assert.equal(options.headers.authorization,`Bearer ${auth.bearer}`);return response([': ready\n\n: heartbeat\n\n','id: 4\ndata: ',JSON.stringify(event),'\n\n']);}});
 const stream=await transport.openStream({afterSeq:2});assert.ok(called);assert.deepEqual(await stream.next(),event);await stream.close();
});

test('recusa id divergente, JSON duplicado, sequência antiga e excesso de frame',async()=>{
 for(const body of [
   `id: 3\ndata: ${JSON.stringify(event)}\n\n`,
   `id: 4\ndata: ${JSON.stringify({...event,seq:2})}\n\n`,
   'id: 4\ndata: {"seq":4,"seq":4}\n\n',
   `id: 4\ndata: ${'x'.repeat(256*1024)}\n\n`,
 ]) {
   const transport=new DiagnosticsR1Transport({...auth,fetchImpl:async()=>response([body])});
   const stream=await transport.openStream({afterSeq:2});await assert.rejects(stream.next());
 }
});

test('interrompe leitura sem dados e revoga somente credencial própria',async()=>{
 let discarded=0;
 const denied=new DiagnosticsR1Transport({...auth,onRevoked:()=>discarded++,fetchImpl:async()=>new Response(null,{status:403})});
 await assert.rejects(denied.snapshot({pageSize:1}),error=>error.status===403);assert.equal(discarded,1);
 const signal=new AbortController();let cancelled=false;
 const t=new DiagnosticsR1Transport({...auth,fetchImpl:async()=>new Response(new ReadableStream({cancel(){cancelled=true;}}),{headers:{'content-type':'text/event-stream','cache-control':'no-store'}})});
 const stream=await t.openStream({afterSeq:2,signal:signal.signal});const pending=stream.next();signal.abort();await assert.rejects(pending);assert.equal(cancelled,true);
});

test('renova inatividade por heartbeat e trata vários frames no mesmo chunk',async()=>{
  let streamController, interval;
  const t=new DiagnosticsR1Transport({...auth,timeoutMS:80,fetchImpl:async()=>new Response(new ReadableStream({
    start(c){streamController=c;let n=0;interval=setInterval(()=>{n++;c.enqueue(new TextEncoder().encode(': heartbeat\n\n'));if(n===4){clearInterval(interval);c.enqueue(new TextEncoder().encode(`id: 4\ndata: ${JSON.stringify(event)}\n\n`));}},35);},
    cancel(){clearInterval(interval);}
  }),{headers:{'content-type':'text/event-stream','cache-control':'no-store'}})});
  const stream=await t.openStream({afterSeq:2});assert.deepEqual(await stream.next(),event);await stream.close();
  assert.ok(streamController);
  const many=': heartbeat\n\n'.repeat(25000)+`id: 4\ndata: ${JSON.stringify(event)}\n\n`;
  const multi=new DiagnosticsR1Transport({...auth,fetchImpl:async()=>response([many])});
  const next=await multi.openStream({afterSeq:2});assert.deepEqual(await next.next(),event);await next.close();
});

test('rejeita status diferente de 200, snapshot cacheável e JSON inválido sem eco',async()=>{
  const t=new DiagnosticsR1Transport({...auth,fetchImpl:async()=>new Response(null,{status:206})});
  await assert.rejects(t.openStream({afterSeq:2}));
  const cacheable=new DiagnosticsR1Transport({...auth,fetchImpl:async()=>new Response('{}',{headers:{'content-type':'application/json'}})});
  await assert.rejects(cacheable.snapshot(),/invalid diagnostics response/);
  const broken=new DiagnosticsR1Transport({...auth,fetchImpl:async()=>new Response('{"secret":"synthetic-secret-do-not-echo",',{headers:{'content-type':'application/json','cache-control':'no-store'}})});
  await assert.rejects(broken.snapshot(),error=>error.message==='invalid diagnostics response' && !error.message.includes('synthetic-secret-do-not-echo'));
  const badFrame=new DiagnosticsR1Transport({...auth,fetchImpl:async()=>response(['id: 4\ndata: {"secret":"synthetic-secret-do-not-echo",}\n\n'])});
  const stream=await badFrame.openStream({afterSeq:2});
  await assert.rejects(stream.next(),error=>error.message==='invalid diagnostics stream' && !error.message.includes('synthetic-secret-do-not-echo'));
});

test('aborta abertura e cancelamento que não cooperam',async()=>{
  const never=new Promise(()=>{});
  const t=new DiagnosticsR1Transport({...auth,timeoutMS:20,fetchImpl:()=>never});
  await assert.rejects(t.openStream({afterSeq:2}));
  const signal=new AbortController();
  const streamTransport=new DiagnosticsR1Transport({...auth,fetchImpl:async()=>new Response(new ReadableStream({cancel(){return never;}}),{headers:{'content-type':'text/event-stream','cache-control':'no-store'}})});
  const stream=await streamTransport.openStream({afterSeq:2,signal:signal.signal});
  const pending=stream.next();signal.abort();await assert.rejects(pending);await stream.close();
});


test('limita inatividade sem heartbeats e libera o stream',async()=>{
  let cancelled=false;
  const t=new DiagnosticsR1Transport({...auth,timeoutMS:25,fetchImpl:async()=>new Response(new ReadableStream({cancel(){cancelled=true;}}),{headers:{'content-type':'text/event-stream','cache-control':'no-store'}})});
  const stream=await t.openStream({afterSeq:2});await assert.rejects(stream.next());assert.equal(cancelled,true);
});
