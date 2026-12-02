import test from 'node:test';
import assert from 'node:assert/strict';
import { createStateStore, emptyState } from '../lib/catmonitor-store.mjs';
import { validateProfile, validateWeight, validateMaintenanceEvent, validateSettings, date } from '../lib/catmonitor-validation.mjs';

const now = Date.parse('2026-10-01T12:00:00Z');
function fakeBlob(initial = null) {
  let data = initial, version = initial === null ? 0 : 1;
  const calls = [];
  const etag = () => `"${version.toString(16).padStart(32, '0')}"`;
  // The SDK subclasses Error without assigning .name, so use the real class
  // identity rather than relying on a synthetic .name-only not-found error.
  class BlobNotFoundError extends Error {}
  return {
    calls, BlobNotFoundError,
    get contents() { return data; },
    replace(value) { data = value; version++; },
    async head(path) {
      calls.push({ method: 'head', path });
      if (data === null) throw new BlobNotFoundError('The requested blob does not exist');
      return { etag: etag() };
    },
    async get(path, options) {
      calls.push({ method: 'get', path, options });
      return data === null ? null : { statusCode: 200, stream: new Response(data).body, blob: { etag: `W/${etag()}` } };
    },
    async put(path, value, options) {
      calls.push({ method: 'put', path, options });
      if ((options.ifMatch && (data === null || options.ifMatch !== etag())) || (data !== null && !options.allowOverwrite)) {
        const error = new Error('Precondition failed: ETag mismatch.');
        error.name = 'BlobPreconditionFailedError';
        throw error;
      }
      data = value; version++;
      return { etag: etag() };
    }
  };
}
test('private uncached reads use strong metadata ETags despite weak content ETags', async () => {
  const blob = fakeBlob();
  const store = createStateStore({ blob, now: () => now });
  const initial = await store.read();
  assert.equal(initial.state.revision, 0);
  assert.equal(initial.etag, null);
  const saved = await store.write(initial.state, initial.etag);
  assert.equal(saved.state.revision, 1);
  const left = await store.read(), right = await store.read();
  assert.equal(left.etag, saved.etag);
  assert.match(left.etag, /^"[a-f0-9]{32}"$/);
  await store.write({ ...left.state, profiles: [{ id: 'cat', name: 'Example' }] }, left.etag);
  await assert.rejects(() => store.write(right.state, right.etag), e => e.code === 'REVISION_CONFLICT');
  assert.equal((await store.read()).state.profiles[0].name, 'Example');
  for (const call of blob.calls) {
    if (call.method !== 'head') assert.equal(call.options.access, 'private');
    if (call.method === 'get') {
      assert.equal(call.options.useCache, false);
      assert.deepEqual(call.options.headers, { 'accept-encoding': 'identity' });
    }
  }
  const puts = blob.calls.filter(call => call.method === 'put');
  assert.equal(puts[0].options.allowOverwrite, false);
  assert.equal(puts[0].options.ifMatch, undefined);
  assert.equal(puts[1].options.allowOverwrite, true);
  assert.equal(puts[1].options.ifMatch, saved.etag);
});
test('two initial readers cannot overwrite a household created between their saves', async () => {
  const blob = fakeBlob();
  const store = createStateStore({ blob, now: () => now });
  const left = await store.read(), right = await store.read();
  await store.write({ ...left.state, profiles: [{ id: 'cat', name: 'First saved cat' }] }, left.etag);
  await assert.rejects(() => store.write(right.state, right.etag), e => e.code === 'REVISION_CONFLICT');
  assert.equal((await store.read()).state.profiles[0].name, 'First saved cat');
});
test('a changed metadata ETag retries the body instead of pairing an old body with a new write token', async () => {
  const oldState = { ...emptyState(now), revision: 1, profiles: [{ id: 'old', name: 'Before' }] };
  const newerState = { ...oldState, revision: 2, profiles: [{ id: 'new', name: 'Concurrent owner save' }] };
  const blob = fakeBlob(JSON.stringify(oldState));
  const get = blob.get.bind(blob);
  let reads = 0;
  blob.get = async (...args) => {
    const item = await get(...args);
    if (++reads === 1) blob.replace(JSON.stringify(newerState));
    return item;
  };
  const store = createStateStore({ blob, now: () => now });
  const snapshot = await store.read();
  assert.equal(reads, 2);
  assert.deepEqual(snapshot.state.profiles, newerState.profiles);
  assert.equal(snapshot.etag, '"00000000000000000000000000000002"');
  await store.write({ ...snapshot.state, measurements: [{ id: 'reading' }] }, snapshot.etag);
  assert.deepEqual(JSON.parse(blob.contents).profiles, newerState.profiles);
});
test('continuously changing snapshots fail after bounded reads without writing', async () => {
  const blob = fakeBlob(JSON.stringify(emptyState(now)));
  const get = blob.get.bind(blob);
  let reads = 0;
  blob.get = async (...args) => {
    const item = await get(...args);
    reads++;
    blob.replace(JSON.stringify({ ...emptyState(now), revision: reads }));
    return item;
  };
  await assert.rejects(() => createStateStore({ blob }).read(), e => e.code === 'REVISION_CONFLICT' && e.status === 409);
  assert.equal(reads, 3);
  assert.equal(blob.calls.some(call => call.method === 'put'), false);
});
test('disappearance during a read does not silently turn an existing household into an empty one', async () => {
  const blob = fakeBlob(JSON.stringify({ ...emptyState(now), revision: 1 }));
  const get = blob.get.bind(blob);
  blob.get = async (...args) => { const item = await get(...args); blob.replace(null); return item; };
  await assert.rejects(() => createStateStore({ blob }).read(), e => e.code === 'REVISION_CONFLICT');
  assert.equal(blob.calls.some(call => call.method === 'put'), false);
});
test('missing or weak metadata and write ETags fail closed rather than becoming create-only saves', async () => {
  for (const etag of [undefined, '', 'W/"example"', 'unquoted']) {
    const blob = fakeBlob(JSON.stringify(emptyState(now)));
    blob.head = async () => ({ etag });
    const store = createStateStore({ blob });
    await assert.rejects(() => store.read(), e => e.code === 'STORAGE_UNAVAILABLE');
    await assert.rejects(() => store.write(emptyState(now), etag), e => e.code === 'STORAGE_UNAVAILABLE');
    assert.equal(blob.calls.length, 0);
  }
});
test('a metadata transport failure is not treated as a missing household', async () => {
  const blob = fakeBlob();
  blob.head = async () => { throw new Error('Temporary metadata service failure'); };
  await assert.rejects(() => createStateStore({ blob }).read(), e => e.code === 'STORAGE_UNAVAILABLE');
  assert.equal(blob.calls.length, 0);
});
test('missing storage never pretends a save is durable',async()=>{const store=createStateStore({env:{}});assert.equal(store.configured,false);await assert.rejects(()=>store.read(),e=>e.code==='STORAGE_NOT_CONFIGURED');await assert.rejects(()=>store.write(emptyState(now),null),e=>e.code==='STORAGE_NOT_CONFIGURED');});
test('corrupt saved data does not become a fresh empty household', async () => {
  const blob = fakeBlob('{broken');
  await assert.rejects(() => createStateStore({ blob }).read(), e => e.code === 'STORAGE_UNAVAILABLE');
  assert.equal(blob.contents, '{broken');
  assert.equal(blob.calls.some(call => call.method === 'put'), false);
});
test('profile accepts body dimensions separately from calorie calibration',()=>{const p=validateProfile({id:'example-cat',name:'Example',bcs:6,body:{chestCm:40,abdomenCm:45,bodyLengthCm:42,hindlimbCm:16},health:{urinaryHistory:true,notes:'Owner-entered history'},displayUnits:{weight:'lb',length:'in'}},now);assert.equal(p.body.chestCm,40);assert.equal(p.targetWeightKg,undefined);assert.equal(p.veterinarian,undefined);assert.equal(p.health.urinaryHistory,true);});
test('credentials and prototype fields are not accepted as profile data',()=>{assert.throws(()=>validateProfile({name:'Example',password:'not-a-real-secret'},now));assert.throws(()=>validateProfile(JSON.parse('{"name":"Example","__proto__":{"polluted":true}}'),now));assert.equal({}.polluted,undefined);});
test('dated weights must refer to a saved profile and cannot be future dated',()=>{const base={id:'reading1',catId:'cat1',weightKg:6.2,measuredAt:'2026-10-01T11:00:00Z',source:'manual'};const reading=validateWeight(base,[{id:'cat1'}],now);assert.equal(reading.id,'reading1');assert.throws(()=>validateWeight(base,[],now));assert.throws(()=>validateWeight({...base,measuredAt:'2026-10-02T11:00:00Z'},[{id:'cat1'}],now));assert.throws(()=>validateWeight({...base,source:'vendor_profile'},[{id:'cat1'}],now));});
test('impossible calendar dates are rejected while valid ISO dates and timezone offsets retain their instant',()=>{
  for(const value of ['2026-02-30','2026-02-29','2026-04-31','10/01/2026','2026-10-01T24:00:00Z','2026-10-01T10:00:00']) assert.throws(()=>date(value,'Measurement date',now));
  assert.equal(date('2024-02-29','Measurement date',now),'2024-02-29T00:00:00.000Z');
  assert.equal(date('2026-10-01T07:00:00-05:00','Measurement date',now),'2026-10-01T12:00:00.000Z');
  assert.equal(date('2026-10-01T14:00:00+02:00','Measurement date',now),'2026-10-01T12:00:00.000Z');
  assert.equal(date('2026-10-01T11:59:59.123Z','Measurement date',now),'2026-10-01T11:59:59.123Z');
});
test('maintenance logs retain retry identity and do not imply device motion',()=>{const ref='a'.repeat(24);const event=validateMaintenanceEvent({id:'event1',deviceRef:ref,type:'food_refill',at:'2026-10-01T11:00:00Z',details:{remainingGrams:800,wasLow:true}},[{ref}],now);assert.equal(event.id,'event1');assert.equal(event.details.remainingGrams,800);assert.throws(()=>validateMaintenanceEvent({...event,deviceRef:'b'.repeat(24)},[{ref}],now));});
test('notification preferences and forecast ranges reject invalid inputs',()=>{assert.equal(validateSettings({notifications:{emailEnabled:false,leadHours:24,deliveryMode:'chatgpt-gmail'}}).notifications.emailEnabled,false);assert.throws(()=>validateSettings({notifications:{leadHours:-1}}));assert.throws(()=>validateSettings({timezone:'Not/A_Zone'}));assert.throws(()=>validateSettings({maintenance:{byDeviceRef:{['a'.repeat(24)]:{food_refill:{capacityGrams:500,remainingGrams:900}}}}}));});
