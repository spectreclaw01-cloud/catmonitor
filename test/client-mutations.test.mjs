import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import vm from 'node:vm';
import { createCatmonitorService } from '../lib/catmonitor-service.mjs';
import { emptyState, StateError } from '../lib/catmonitor-store.mjs';

// Execute the actual browser mutation function, without initializing the DOM or
// making network requests. The server and persistence path are real modules.
const clientSource = readFileSync(new URL('../catmonitor.js', import.meta.url), 'utf8');
const start = clientSource.indexOf('async function mutate(');
const end = clientSource.indexOf('\nfunction renderNotice(', start);
assert.ok(start >= 0 && end > start, 'Locate the browser mutation implementation');
const mutationSource = clientSource.slice(start, end);
const now = Date.parse('2026-10-01T12:00:00Z');
const deviceRef = 'a'.repeat(24);

async function fixture({ loseFirstResponse = false } = {}) {
  let stored = emptyState(now);
  stored.telemetry.devices = [{ ref: deviceRef, provider: 'petlibro', name: 'Example feeder' }];
  stored.telemetry.observations = [{
    id: 'example-desiccant', deviceRef, type: 'desiccant_status',
    at: new Date(now).toISOString(), values: { remainingDays: 0, expired: true },
  }];
  const store = {
    configured: true,
    read: async () => ({ state: structuredClone(stored), etag: String(stored.revision) }),
    write: async (value, etag) => {
      if (etag !== String(stored.revision)) throw new StateError('REVISION_CONFLICT', 'Conflict', 409);
      stored = { ...structuredClone(value), revision: value.revision + 1 };
      return { state: structuredClone(stored), etag: String(stored.revision) };
    },
  };
  const service = createCatmonitorService({ store, now: () => now, env: {} });
  const monitor = { data: await service.read(), saving: false, requestIds: new Map() };
  const requests = [];
  const context = vm.createContext({
    monitor, crypto: { randomUUID },
    request: async (path, body) => {
      assert.equal(path, '/api/catmonitor');
      requests.push(structuredClone(body));
      const result = await service.mutate(body);
      if (loseFirstResponse && requests.length === 1) throw new Error('Simulated lost response after commit');
      return result;
    },
    adopt: data => { monitor.data = data; },
  });
  const mutate = new vm.Script(`(${mutationSource})`).runInContext(context);
  const toggle = alertsMuted => mutate('save_settings', {
    settings: { maintenance: { byDeviceRef: { [deviceRef]: { desiccant_replace: { alertsMuted } } } } },
  });
  return { service, monitor, requests, toggle };
}

test('the browser can silence, enable, then silence the same reminder without reusing a completed request', async () => {
  const f = await fixture();
  for (const [index, muted] of [true, false, true].entries()) {
    await f.toggle(muted);
    const data = await f.service.read();
    assert.equal(data.settings.maintenance.byDeviceRef[deviceRef].desiccant_replace.alertsMuted, muted);
    assert.equal(data.alerts.some(alert => alert.type === 'desiccant_replace'), !muted);
    assert.equal(data.revision, index + 1);
    assert.equal(f.monitor.requestIds.size, 0);
  }
  assert.equal(new Set(f.requests.map(request => request.requestId)).size, 3);
});

test('the browser retains a request ID after a lost response and clears it after a confirmed retry', async () => {
  const f = await fixture({ loseFirstResponse: true });
  await assert.rejects(() => f.toggle(true), /lost response after commit/);
  assert.equal(f.monitor.requestIds.size, 1);
  assert.equal(f.monitor.saving, false);
  assert.equal(f.monitor.data.revision, 0);
  assert.equal((await f.service.read()).revision, 1);

  await f.toggle(true);
  assert.equal(f.requests[1].requestId, f.requests[0].requestId);
  assert.equal(f.monitor.data.revision, 1);
  assert.equal(f.monitor.data.settings.maintenance.byDeviceRef[deviceRef].desiccant_replace.alertsMuted, true);
  assert.equal(f.monitor.requestIds.size, 0);
  assert.equal((await f.service.read()).revision, 1);
});
