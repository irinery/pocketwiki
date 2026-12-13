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

const queryRequest = {includeLogs:true,maxBytes:1024};
const queryReport = {
  report_id:'77777777-7777-4777-8777-777777777777',
  report:{
    protocol_major:1,
    protocol_minor:0,
    build_ref:'a'.repeat(40),
    components:[{component_id:'runtime',state:'ready',code:'OK'}],
    correlation_ids:[],
  },
  truncated:true,
};
const queryHeaders = {'content-type':'application/json','cache-control':'no-store'};
const queryResponse = (value, status = 200) => new Response(JSON.stringify(value), {status,headers:queryHeaders});
const safeQueryError = error => error.message === 'invalid diagnostics response';

test('consulta a prévia de diagnóstico com o escopo autenticado e JSON congelado', async () => {
  let calls = 0;
  const transport = new DiagnosticsR1Transport({...auth,fetchImpl:async (url, options) => {
    calls++;
    assert.equal(url.toString(), 'http://127.0.0.1:1234/v1/harness/query/diagnostics.snapshot');
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'error');
    assert.equal(options.cache, 'no-store');
    assert.deepEqual(options.headers, {
      authorization:`Bearer ${auth.bearer}`, accept:'application/json','content-type':'application/json',
    });
    assert.deepEqual(JSON.parse(options.body), {environment_id:environment,include_logs:true,max_bytes:1024});
    return queryResponse(queryReport);
  }});
  assert.deepEqual(await transport.querySnapshot(queryRequest), queryReport);
  for (const options of [
    {includeLogs:true},
    {maxBytes:1024},
    {...queryRequest,maxBytes:1023},
    {...queryRequest,maxBytes:1048577},
    {...queryRequest,runId:null},
    {...queryRequest,runId:'synthetic-private-value'},
  ]) await assert.rejects(transport.querySnapshot(options), {name:'TypeError',message:'invalid diagnostics request'});
  assert.equal(calls, 1);
});

test('recusa campos livres, versões, duplicatas e relatórios acima do orçamento', async () => {
  for (const result of [
    {...queryReport,output:'synthetic-private-value'},
    {...queryReport,truncated:false},
    {...queryReport,report_id:'not-a-uuid'},
    {...queryReport,report:{...queryReport.report,logs:['synthetic-private-value']}},
    {...queryReport,report:{...queryReport.report,protocol_major:2}},
    {...queryReport,report:{...queryReport.report,protocol_minor:1}},
    {...queryReport,report:{...queryReport.report,components:[...queryReport.report.components,...queryReport.report.components]}},
    {...queryReport,report:{...queryReport.report,components:[{component_id:'runtime',state:'ready',code:'synthetic-private-value'}]}},
    {...queryReport,report:{...queryReport.report,components:[{...queryReport.report.components[0],last_event_seq:null}]}},
    {...queryReport,report:{...queryReport.report,correlation_ids:['synthetic-private-value']}},
    {...queryReport,report:{...queryReport.report,components:Array.from({length:15}, (_, n) => ({
      component_id:`component-00000000-0000-4000-8000-${String(n).padStart(12,'0')}`,state:'ready',code:'OK',
    }))}},
  ]) {
    const transport = new DiagnosticsR1Transport({...auth,fetchImpl:async () => queryResponse(result)});
    await assert.rejects(transport.querySnapshot(queryRequest), safeQueryError);
  }
  const canonical = JSON.stringify(queryReport);
  for (const [body, headers] of [
    [canonical.replace('"protocol_minor":0','"protocol_minor":0,"protocol_minor":0'),queryHeaders],
    [canonical+' {}',queryHeaders],
    [canonical+' '.repeat(2048),queryHeaders],
    [Uint8Array.of(0xff),queryHeaders],
    [canonical,{'content-type':'application/json'}],
    [canonical,{'content-type':'text/plain','cache-control':'no-store'}],
  ]) {
    const transport = new DiagnosticsR1Transport({...auth,fetchImpl:async () => new Response(body,{headers})});
    await assert.rejects(transport.querySnapshot(queryRequest), safeQueryError);
  }
});

test('redige erros de query e preserva sessão após negativa de escopo de run', async () => {
  const canary = 'synthetic-private-value';
  const error = {code:'ERR_FORBIDDEN',message:canary,correlation_id:queryReport.report_id,retryable:false};
  const runId = queryReport.report_id;
  let revoked = 0;
  const transport = new DiagnosticsR1Transport({...auth,onRevoked:() => revoked++,
    fetchImpl:async () => queryResponse(error,403)});
  const denied = error => error.status === 403 && error.code === 'ERR_FORBIDDEN' && !String(error).includes(canary) && error.cause === undefined;
  await assert.rejects(transport.querySnapshot({...queryRequest,runId}), denied);
  assert.equal(revoked,0);
  await assert.rejects(transport.querySnapshot(queryRequest), denied);
  assert.equal(revoked,1);
  const fallback = new DiagnosticsR1Transport({...auth,fetchImpl:async () => queryResponse(queryReport)});
  await assert.rejects(fallback.querySnapshot({...queryRequest,runId}), safeQueryError);
  for (const [body,status] of [
    [{...error,log:canary},403],
    [{...error,code:'ERR_REPORT_LIMIT'},403],
    [{...error,message:canary.repeat(100)},403],
    [error,302],
  ]) {
    const rejected = new DiagnosticsR1Transport({...auth,fetchImpl:async () => queryResponse(body,status)});
    await assert.rejects(rejected.querySnapshot(queryRequest), safeQueryError);
  }
  const network = new DiagnosticsR1Transport({...auth,fetchImpl:async () => { throw new Error(canary); }});
  await assert.rejects(network.querySnapshot(queryRequest), safeQueryError);
});

test('cancela a leitura da prévia sem divulgar a causa do cancelamento', async () => {
  const abort = new AbortController();
  let cancelled = false;
  let reading;
  const started = new Promise(resolve => { reading = resolve; });
  const stream = new ReadableStream({
    pull() { reading(); },
    cancel() { cancelled = true; },
  });
  const transport = new DiagnosticsR1Transport({...auth,fetchImpl:async () => new Response(stream,{headers:queryHeaders})});
  const pending = transport.querySnapshot({...queryRequest,signal:abort.signal});
  await started;
  abort.abort(new Error('synthetic-private-value'));
  await assert.rejects(pending, safeQueryError);
  assert.equal(cancelled,true);
});

test('descarta a sessão de ambiente em 403 quebrado ou 401 sem JSON', async () => {
  const canary = 'synthetic-private-value';
  for (const [status,body,headers] of [
    [403, `{"message":"${canary}",`, queryHeaders],
    [401, canary, {'content-type':'text/plain'}],
  ]) {
    let revoked = 0;
    const transport = new DiagnosticsR1Transport({...auth,onRevoked:() => revoked++,
      fetchImpl:async () => new Response(body,{status,headers})});
    await assert.rejects(transport.querySnapshot(queryRequest), safeQueryError);
    assert.equal(revoked,1);
    await assert.rejects(transport.querySnapshot({...queryRequest,runId:queryReport.report_id}), safeQueryError);
    assert.equal(revoked,status === 401 ? 2 : 1);
  }
});

test('aceita até 100 correlações UUID do contrato congelado', async () => {
  const correlation_ids = Array.from({length:100}, (_, n) => `00000000-0000-4000-8000-${String(n).padStart(12,'0')}`);
  const options = {...queryRequest,maxBytes:8192};
  const transport = new DiagnosticsR1Transport({...auth,fetchImpl:async () =>
    queryResponse({...queryReport,report:{...queryReport.report,correlation_ids}})});
  assert.deepEqual((await transport.querySnapshot(options)).report.correlation_ids,correlation_ids);
  correlation_ids.push(queryReport.report_id);
  await assert.rejects(transport.querySnapshot(options), safeQueryError);
});
