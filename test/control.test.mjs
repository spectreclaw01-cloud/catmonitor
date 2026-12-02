import test from 'node:test';
import assert from 'node:assert/strict';
import { createHandler } from '../api/control.mjs';
import { legacyReadRedirect } from '../lib/read-route.mjs';

const ref = '1234567890abcdef12345678';
const requestId = 'bd5612a3-8bde-47f6-a4ea-b10166a2291d';
const headers = { host: 'pet.test', origin: 'https://pet.test', 'content-type': 'application/json', 'x-pet-action': '1', 'sec-fetch-site': 'same-origin' };
const action = () => ({ provider: 'airpet', device: 0, deviceRef: ref, action: 'clean', params: {}, requestId, confirmed: true });
const response = () => ({ statusCode: 200, headers: {}, setHeader(k,v){this.headers[k]=v;}, status(code){this.statusCode=code;return this;}, json(body){this.body=body;return this;} });

test('control reads never dispatch actions, and live state is an explicit read option', async () => {
  const reads = []; let actions = 0;
  const handler = createHandler({ loadProvider: async () => ({ getCapabilities: async (...args) => { reads.push(args); return { actions: [] }; }, performAction: async () => { actions++; } }) });
  for (const suffix of ['', '&live=1']) { const res=response(); await handler({method:'GET',url:'/api/control?provider=airpet&device=0'+suffix,headers:{}},res); assert.equal(res.statusCode,200); }
  assert.deepEqual(reads, [[0,{live:false}],[0,{live:true}]]); assert.equal(actions,0);
});

test('summary and detail reads dispatch through the shared function without loading action handlers', async () => {
  const calls=[];
  const handler=createHandler({loadProvider:async()=>{throw new Error('Unexpected control load');},loadReadProvider:async provider=>({default:async(req,res)=>{calls.push([provider,new URL(req.url,'https://test').searchParams.get('view')]);return res.status(200).json({authenticated:true});}})});
  for (const [provider,view] of [['airpet','summary'],['petlibro','plans']]) {
    const res=response();await handler({method:'GET',url:`/api/control?provider=${provider}&view=${view}&device=0`,headers:{}},res);assert.equal(res.statusCode,200);assert.equal(res.body.authenticated,true);
  }
  assert.deepEqual(calls,[['airpet','summary'],['petlibro','plans']]);
});

test('legacy data routes preserve queries and redirect only GET requests into the shared function', async () => {
  const redirect=legacyReadRedirect('petlibro');const res=response();res.end=()=>res;
  await redirect({method:'GET',url:'/api/check?view=history&device=1&offset=5'},res);
  assert.equal(res.statusCode,307);const destination=new URL(res.headers.Location,'https://test');assert.equal(destination.pathname,'/api/control');assert.equal(destination.searchParams.get('provider'),'petlibro');assert.equal(destination.searchParams.get('offset'),'5');assert.equal(destination.searchParams.get('view'),'history');
  const blocked=response();await redirect({method:'POST',url:'/api/check'},blocked);assert.equal(blocked.statusCode,405);assert.equal(blocked.headers.Location,undefined);
});

test('cross-origin, unconfirmed, non-JSON and malformed actions are rejected before loading a provider', async () => {
  let loaded = 0; const handler=createHandler({loadProvider:async()=>{loaded++;throw new Error('Must not load');}});
  const cases = [
    {headers:{...headers,origin:'https://elsewhere.test'}},
    {headers:{...headers,'content-type':'text/plain'}},
    {headers:{...headers,'x-pet-action':''}},
    {headers:{...headers,'sec-fetch-site':'same-site'}},
    {body:{...action(),confirmed:false}},
    {body:{...action(),provider:'__proto__'}},
    {body:{...action(),device:-1}},
    {body:{...action(),requestId:'bad'}},
    {body:{...action(),url:'https://unrelated.test'}}
  ];
  for(const patch of cases){const res=response();await handler({method:'POST',url:'/api/control',headers,body:action(),...patch},res);assert.ok(res.statusCode>=400);}
  assert.equal(loaded,0);
});

test('duplicate action IDs coalesce within a process and changed payloads cannot reuse an ID', async () => {
  let sent=0; let release; const gate=new Promise(resolve=>{release=resolve;});
  const handler=createHandler({loadProvider:async()=>({performAction:async()=>{sent++;await gate;return {ok:true,outcome:'accepted',message:'Command accepted'};}})});
  const a=response(),b=response(); const req={method:'POST',url:'/api/control',headers,body:action()};
  const first=handler(req,a),second=handler(req,b); await new Promise(resolve=>setImmediate(resolve)); assert.equal(sent,1); release(); await Promise.all([first,second]); assert.deepEqual(a.body,b.body);
  const changed=response();await handler({...req,body:{...action(),action:'level'}},changed);assert.equal(changed.statusCode,409);assert.equal(sent,1);
});

test('uncertain command results are returned without retries or false completion', async () => {
  let sent=0;const handler=createHandler({loadProvider:async()=>({performAction:async()=>{sent++;return {ok:false,outcome:'uncertain',message:'Check the device before trying again.'};}})});
  const res=response();await handler({method:'POST',url:'/api/control',headers,body:action()},res);assert.equal(sent,1);assert.equal(res.statusCode,202);assert.equal(res.body.outcome,'uncertain');assert.equal(res.body.ok,false);
});
