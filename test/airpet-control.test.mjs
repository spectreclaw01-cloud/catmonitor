import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CMD_ALL_STATE, CMD_OPERATION, encodeVarint, decodeFields, buildRispFrame, parseRispFrame,
  encodeOperation, encodeImMessage, decodeImMessage, parseWorkState, mqttConnectPacket,
  mqttSubscribePacket, mqttPublishPacket, mqttPacket, parseMqttPublish, commandPlan, restActionPlan, executeRestPlan,
  withExclusiveLiveSession, deadlineFetcher
} from '../lib/airpet-control.mjs';

// Fixed protocol vectors independently generated with the primary Python reference.
// All identifiers and credentials below are synthetic. These tests never create an IM session.
const STATE_REQUEST = 'db09080210fd0728013801f6';
const CLEAN_REQUEST = 'db0b080210fb072004280138018b08011001de';
const IDLE_REPLY = 'db0b080210fd072004280238015c1001185a27';
const ZERO_REPLY = 'db09080210fd07280238014b';
// Synthetic IM fixture rebuilt from protobuf fields; no captured correlation or group IDs.
const SYNTHETIC_GID = '9999999999999999999';
const IM_CLEAN = '0a1473796e7468657469632d6369642d3030303030311213393939393939393939393939393939393939391880d095ffbc312204313233342a04353637383a550a06637573746f6d124b0a2e747970652e676f6f676c65617069732e636f6d2f676f6f676c652e70726f746f6275662e427974657356616c756512190a1708021213db0b080210fb072004280138018b08011001de4205312e302e31';
const RECEIPT = '0a0d73796e7468657469632d6369643a6e0a077265636569707412630a38747970652e676f6f676c65617069732e636f6d2f726f73612e696d2e70726f746f6275662e526563656970744e6f74696669636174696f6e12270a0f726563656970742f73756363657373121473656e64206d6573736167652073756363657373';

test('state query and clean RISP serialization match independent known frames', () => {
  assert.equal(buildRispFrame(CMD_ALL_STATE, 1).toString('hex'), STATE_REQUEST);
  assert.equal(encodeOperation(1, 1).toString('hex'), '08011001');
  assert.equal(encodeOperation(3, 2).toString('hex'), '08031002');
  assert.equal(buildRispFrame(CMD_OPERATION, 1, encodeOperation(1, 1)).toString('hex'), CLEAN_REQUEST);
  assert.throws(() => encodeOperation(2, 1), /Unsupported operation/);
  assert.throws(() => encodeOperation(7, 1), /Unsupported operation/);
  assert.throws(() => encodeOperation(1, 4), /Unsupported operation/);
  assert.throws(() => buildRispFrame(CMD_ALL_STATE, 0), /sequence/);
});

test('IM wrapper matches the Python vector including BytesValue nesting and large GID', () => {
  const encoded = encodeImMessage({ frame: Buffer.from(CLEAN_REQUEST, 'hex'), fromUid: '1234', toUid: '5678',
    cid: 'synthetic-cid-000001', gid: SYNTHETIC_GID, createdAtMs: 1700000000000 });
  assert.equal(encoded.toString('hex'), IM_CLEAN);
  assert.equal(decodeFields(encoded).get(2)[0].toString(), SYNTHETIC_GID);
  const decoded = decodeImMessage(encoded);
  assert.equal(decoded.cid, 'synthetic-cid-000001');
  assert.equal(decoded.fromUid, '1234');
  assert.equal(decoded.toUid, '5678');
  assert.equal(decoded.frame.command, CMD_OPERATION);
  assert.equal(decoded.frame.sequence, 1);
  assert.equal(decoded.frame.crcOk, true);
  assert.equal(decoded.frame.body.toString('hex'), '08011001');
});

test('device replies include zero-body idle state and detect corrupt or truncated CRC data', () => {
  const reply = parseRispFrame(Buffer.from(IDLE_REPLY, 'hex'));
  assert.equal(reply.attribute, 2);
  assert.equal(reply.crcOk, true);
  const idle = parseWorkState(reply.body, '2026-12-02T00:00:00.000Z');
  assert.equal(idle.workMode, 0);
  assert.equal(idle.workState, 1);
  assert.equal(idle.cause, 90);
  assert.equal(idle.status, 'idle');
  assert.equal(idle.label, 'Standby');
  assert.equal(idle.verified, true);
  const zero = parseRispFrame(Buffer.from(ZERO_REPLY, 'hex'));
  assert.equal(zero.body.length, 0);
  assert.equal(zero.crcOk, true);
  assert.equal(parseWorkState(zero.body).status, 'unknown');
  assert.equal(parseWorkState(zero.body).verified, false);
  assert.throws(() => commandPlan('clean', parseWorkState(zero.body)), { code: 'STATE_UNAVAILABLE' });
  const unknownOnly = parseWorkState(Buffer.from('f80101', 'hex'));
  assert.equal(unknownOnly.verified, false);
  assert.equal(unknownOnly.label, 'State unavailable');
  assert.equal(parseWorkState(Buffer.from('08631001', 'hex')).verified, false);
  const corrupt = Buffer.from(IDLE_REPLY, 'hex'); corrupt[corrupt.length - 1] ^= 1;
  assert.equal(parseRispFrame(corrupt).crcOk, false);
  assert.throws(() => parseRispFrame(corrupt.subarray(0, corrupt.length - 1)), /body length/);
});

test('receipt decoding identifies server delivery separately from a device frame', () => {
  const decoded = decodeImMessage(Buffer.from(RECEIPT, 'hex'));
  assert.equal(decoded.cid, 'synthetic-cid');
  assert.equal(decoded.receipt.status, 'receipt/success');
  assert.equal(decoded.frame, null);
});

test('MQTT 3.1.1 framing matches fixed packets, handles QoS 1 and marks retained messages', () => {
  assert.equal(mqttConnectPacket('client', 'user', 'pass').toString('hex'),
    '101e00044d51545404c200140006636c69656e74000475736572000470617373');
  assert.equal(mqttSubscribePacket(1, 't/s').toString('hex'), '820800010003742f7301');
  assert.equal(mqttPublishPacket('t/p', Buffer.from([2, 3])).toString('hex'), '30070003742f700203');
  assert.equal(mqttPacket(0x30, Buffer.alloc(128)).subarray(0, 3).toString('hex'), '308001');
  const incoming = parseMqttPublish(2, Buffer.from('0003742f73002a0801', 'hex'));
  assert.equal(incoming.topic, 't/s');
  assert.equal(incoming.qos, 1);
  assert.equal(incoming.packetId, 42);
  assert.equal(incoming.retained, false);
  assert.equal(incoming.payload.toString('hex'), '0801');
  assert.equal(parseMqttPublish(3, Buffer.from('0003742f73002a0801', 'hex')).retained, true);
  assert.throws(() => parseMqttPublish(2, Buffer.from('0003742f73', 'hex')), /packet ID/);
  assert.throws(() => parseMqttPublish(4, Buffer.from('0003742f73002a0801', 'hex')), /QoS/);
});

test('protobuf parser rejects malformed data and retains unsigned 64-bit precision', () => {
  const large = 0xffffffffffffffffn;
  assert.equal(encodeVarint(large).toString('hex'), 'ffffffffffffffffff01');
  assert.equal(decodeFields(Buffer.concat([Buffer.from([8]), encodeVarint(large)])).get(1)[0], large);
  assert.throws(() => encodeVarint(-1), /range/);
  assert.throws(() => encodeVarint(Number.MAX_SAFE_INTEGER + 1), /Unsafe/);
  assert.throws(() => decodeFields(Buffer.from([8, 128])), /Truncated/);
  assert.throws(() => decodeFields(Buffer.from([10, 4, 1])), /Truncated/);
  assert.throws(() => decodeFields(Buffer.from([0])), /Invalid/);
});

test('command eligibility requires known state and derives pause/resume mode from that state', () => {
  const idle = { verified: true, workMode: 0, workState: 1 };
  assert.deepEqual(commandPlan('clean', idle), { mode: 1, operation: 1, expectedMode: 2, expectedState: 1 });
  assert.deepEqual(commandPlan('level', idle), { mode: 3, operation: 1, expectedMode: 3, expectedState: 1 });
  assert.deepEqual(commandPlan('pause', { verified: true, workMode: 2, workState: 1 }),
    { mode: 1, operation: 2, expectedMode: 2, expectedState: 3 });
  assert.deepEqual(commandPlan('resume', { verified: true, workMode: 3, workState: 3 }),
    { mode: 3, operation: 3, expectedMode: 3, expectedState: 1 });
  assert.throws(() => commandPlan('clean', null), { code: 'STATE_UNAVAILABLE' });
  assert.throws(() => commandPlan('clean', { verified: true, workMode: 2, workState: 1 }), { code: 'DEVICE_NOT_IDLE' });
  assert.throws(() => commandPlan('resume', { verified: true, workMode: 2, workState: 2 }), { code: 'ACTION_NOT_AVAILABLE' });
  assert.throws(() => commandPlan('pause', idle), { code: 'ACTION_NOT_AVAILABLE' });
  assert.throws(() => commandPlan('empty', idle), { code: 'UNSUPPORTED_ACTION' });
});

test('REST setting payloads preserve existing auto-clean fields and reject unproven controls', () => {
  const context = { serial: 'synthetic-box', config: { sensorSwitch: 1, lazyTime: 240 }, deodorant: { alertSwitch: 1 } };
  const off = restActionPlan('auto_clean', { enabled: false }, context);
  assert.equal(off.method, 'PUT');
  assert.equal(off.path, '/catbox-server/box/config/switch/update');
  assert.deepEqual(off.body, { serialNumber: 'synthetic-box', functionType: 2, controlSwitch: 0, optionInt: 240 });
  const delayOnly = restActionPlan('auto_clean', { delayMinutes: 5 }, { ...context, config: { sensorSwitch: 0, lazyTime: 240 } });
  assert.equal(delayOnly.body.controlSwitch, 0);
  assert.equal(delayOnly.body.optionInt, 300);
  assert.deepEqual(restActionPlan('deodorant_reminder', { enabled: false }, context).body,
    { serialNumber: 'synthetic-box', alertSwitch: 0 });
  assert.deepEqual(restActionPlan('reset_waste_counter', {}, context).body, { boxUseTimes: 0, serialNumber: 'synthetic-box' });
  assert.throws(() => restActionPlan('auto_clean', { delayMinutes: '4' }, context), { code: 'INVALID_PARAMETERS' });
  assert.throws(() => restActionPlan('auto_clean', { delayMinutes: 61 }, context), { code: 'INVALID_PARAMETERS' });
  assert.throws(() => restActionPlan('auto_clean', { enabled: false }, { serial: 'synthetic-box', config: {} }), { code: 'SETTING_UNAVAILABLE' });
  assert.throws(() => restActionPlan('auto_clean', { enabled: true, serialNumber: 'another-box' }, context), { code: 'INVALID_PARAMETERS' });
  assert.throws(() => restActionPlan('factory_reset', {}, context), { code: 'UNSUPPORTED_ACTION' });
  assert.throws(() => restActionPlan('object_detection', { enabled: false }, context), { code: 'UNSUPPORTED_ACTION' });
});

test('an attempted REST mutation with a lost response is uncertain and is never retried', async () => {
  const plan = restActionPlan('auto_clean', { enabled: false }, { serial: 'synthetic-box', config: { sensorSwitch: 1, lazyTime: 240 } });
  let calls = 0;
  const lostWrite = await executeRestPlan('auto_clean', plan, async () => { calls++; throw new Error('private-transport-detail'); });
  assert.equal(calls, 1);
  assert.equal(lostWrite.ok, false);
  assert.equal(lostWrite.outcome, 'uncertain');
  assert.match(lostWrite.message, /Check the device settings before trying again/);
  assert.ok(!JSON.stringify(lostWrite).includes('private-transport-detail'));
  calls = 0;
  const lostRead = await executeRestPlan('auto_clean', plan, async (_path, options) => {
    calls++;
    if (options?.method === 'PUT') return null;
    throw new Error('readback timeout');
  });
  assert.equal(calls, 2);
  assert.equal(lostRead.accepted, true);
  assert.equal(lostRead.confirmed, false);
  assert.equal(lostRead.outcome, 'uncertain');
  const confirmed = await executeRestPlan('auto_clean', plan, async (_path, options) =>
    options ? null : { sensorSwitch: 0, lazyTime: 240 });
  assert.equal(confirmed.outcome, 'confirmed');
  assert.equal(confirmed.ok, true);
});

test('live refresh and commands cannot start overlapping sessions in the same process', async () => {
  let release;
  const first = withExclusiveLiveSession(() => new Promise(resolve => { release = resolve; }));
  let secondStarted = false;
  await assert.rejects(withExclusiveLiveSession(async () => { secondStarted = true; }), { code: 'LIVE_SESSION_BUSY', status: 409 });
  assert.equal(secondStarted, false);
  release(); await first;
  await assert.rejects(withExclusiveLiveSession(async () => { throw new Error('synthetic session failure'); }), /synthetic session failure/);
  assert.equal(await withExclusiveLiveSession(async () => 'released'), 'released');
});

test('a refreshed read uses the original deadline and cannot dispatch another attempt after it expires', async () => {
  let now = 1000, calls = 0;
  const original = new AbortController();
  const bounded = deadlineFetcher(2000, { now: () => now, fetcher: async (_url, init) => {
    calls++;
    assert.notEqual(init.signal, original.signal);
    return init.signal;
  } });
  const firstSignal = await bounded('https://synthetic.invalid/data', { signal: original.signal });
  now = 1999;
  const retrySignal = await bounded('https://synthetic.invalid/data', { signal: original.signal });
  assert.equal(calls, 2);
  original.abort();
  assert.equal(firstSignal.aborted, true);
  assert.equal(retrySignal.aborted, true);
  now = 2000;
  assert.throws(() => bounded('https://synthetic.invalid/data'), { code: 'CONTROL_TIMEOUT', status: 504 });
  assert.equal(calls, 2);
});
