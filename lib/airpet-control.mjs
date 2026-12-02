import { createHash, randomInt } from 'node:crypto';
import { connect as connectTls } from 'node:tls';
import { getSession, request, items } from './airpet.mjs';
import { EXTRA_SETTINGS, extraRestActionPlan, extraSettingsCapabilities } from './airpet-settings.mjs';

// Protocol references (SC-01 commands verified by their author; SC09 requires its own live state):
// github.com/Abbondanzo/ha-meowant/{API.md,custom_components/meowant/{im_proto,mqtt,im}.py}
// REST settings: github.com/CrazzyBerg/upet-hass/custom_components/ubpet/{api,switch,number}.py
// No session, state request, or physical command is sent by importing this module.
const HOST = 'apis.airrobo-home.com';
const PORT = 21000;
const MAX_PACKET = 1024 * 1024;
const LIVE_MAX_AGE = 30_000;
const liveStates = new Map();
let liveSessionActive = false;
export const CMD_OPERATION = 0x3fb;
export const CMD_ALL_STATE = 0x3fd;
export const CMD_STATE_PUSH = 0x400;
const TYPE_BYTES = 'type.googleapis.com/google.protobuf.BytesValue';
const TYPE_RECEIPT = 'type.googleapis.com/rosa.im.protobuf.ReceiptNotification';
const COMMANDS = new Set(['clean', 'level', 'pause', 'resume']);
const SETTINGS = new Set(['auto_clean', 'deodorant_reminder', 'reset_waste_counter', ...EXTRA_SETTINGS]);

export class AirpetControlError extends Error {
  constructor(code, status, message) {
    super(message);
    this.name = 'AirpetControlError';
    this.code = code;
    this.status = status;
    this.expose = true;
  }
}
const fail = (code, status, message) => new AirpetControlError(code, status, message);
const isoNow = () => new Date().toISOString();
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const stateLabel = status => ({ idle: 'Standby', cleaning: 'Cleaning', levelling: 'Spreading litter flat',
  paused: 'Paused', blocked: 'Blocked', resetting: 'Resetting', replacing_litter: 'Replacing litter',
  raking_up: 'Rake raised', unknown: 'State unavailable' })[status] || 'State unavailable';

// Protobuf uint64 values use BigInt internally, including the millisecond-based GID.
export function encodeVarint(value) {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) throw new RangeError('Unsafe varint value');
  let n = BigInt(value);
  if (n < 0n || n > 0xffffffffffffffffn) throw new RangeError('Varint out of range');
  const bytes = [];
  do { const low = Number(n & 127n); n >>= 7n; bytes.push(low | (n ? 128 : 0)); } while (n);
  return Buffer.from(bytes);
}
function readVarint(buffer, start) {
  let value = 0n;
  for (let i = 0; i < 10; i++) {
    const pos = start + i;
    if (pos >= buffer.length) throw new Error('Truncated protobuf varint');
    const byte = buffer[pos];
    if (i === 9 && byte > 1) throw new Error('Oversized protobuf varint');
    value |= BigInt(byte & 127) << BigInt(i * 7);
    if (!(byte & 128)) return { value, end: pos + 1 };
  }
  throw new Error('Oversized protobuf varint');
}
function numberValue(value) { return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value; }
function pbInt(field, value) {
  return BigInt(value) === 0n ? Buffer.alloc(0) : Buffer.concat([encodeVarint(field * 8), encodeVarint(value)]);
}
function pbBytes(field, value) {
  const buffer = Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8');
  return buffer.length ? Buffer.concat([encodeVarint(field * 8 + 2), encodeVarint(buffer.length), buffer]) : Buffer.alloc(0);
}
export function decodeFields(input) {
  const buffer = Buffer.from(input);
  if (buffer.length > MAX_PACKET) throw new Error('Protobuf message too large');
  const fields = new Map();
  let pos = 0;
  while (pos < buffer.length) {
    const tag = readVarint(buffer, pos); pos = tag.end;
    const field = Number(tag.value >> 3n), wire = Number(tag.value & 7n);
    if (field < 1 || field > 0x1fffffff) throw new Error('Invalid protobuf field');
    let value;
    if (wire === 0) {
      const parsed = readVarint(buffer, pos); pos = parsed.end; value = numberValue(parsed.value);
    } else if (wire === 2) {
      const parsed = readVarint(buffer, pos); pos = parsed.end;
      if (parsed.value > BigInt(buffer.length - pos)) throw new Error('Truncated protobuf bytes');
      const length = Number(parsed.value); value = buffer.subarray(pos, pos + length); pos += length;
    } else if (wire === 1 || wire === 5) {
      const size = wire === 1 ? 8 : 4;
      if (pos + size > buffer.length) throw new Error('Truncated fixed protobuf field');
      value = size === 8 ? numberValue(buffer.readBigUInt64LE(pos)) : buffer.readUInt32LE(pos); pos += size;
    } else throw new Error('Unsupported protobuf wire type');
    if (!fields.has(field)) fields.set(field, []);
    fields.get(field).push(value);
  }
  return fields;
}
const intField = (fields, key) => fields.get(key)?.find(v => typeof v === 'number' || typeof v === 'bigint');
const bytesField = (fields, key) => fields.get(key)?.find(Buffer.isBuffer);
const stringField = (fields, key) => bytesField(fields, key)?.toString('utf8') ?? null;

export function crc8(buffer) {
  let crc = 0;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = ((crc << 1) ^ ((crc & 128) ? 7 : 0)) & 255;
  }
  return crc ^ 0x55;
}
export function buildRispFrame(command, sequence, body = Buffer.alloc(0)) {
  if (!Number.isInteger(command) || command < 1 || command > 0xffff) throw new RangeError('Invalid RISP command');
  if (!Number.isInteger(sequence) || sequence < 1 || sequence > 0x7fff) throw new RangeError('Invalid RISP sequence');
  const data = Buffer.from(body);
  const header = Buffer.concat([pbInt(1, 2), pbInt(2, command), pbInt(4, data.length), pbInt(5, 1), pbInt(7, sequence)]);
  return Buffer.concat([Buffer.from([0xdb, header.length]), header, Buffer.from([crc8(header)]),
    ...(data.length ? [data, Buffer.from([crc8(data)])] : [])]);
}
export function parseRispFrame(input) {
  const frame = Buffer.from(input);
  if (frame.length < 3 || frame[0] !== 0xdb) throw new Error('Invalid RISP frame');
  const end = 2 + frame[1];
  if (end >= frame.length) throw new Error('Truncated RISP header');
  const header = frame.subarray(2, end), fields = decodeFields(header);
  const length = intField(fields, 4) ?? 0;
  if (!Number.isSafeInteger(length) || length < 0 || end + 1 + length + (length ? 1 : 0) !== frame.length)
    throw new Error('Invalid RISP body length');
  const body = frame.subarray(end + 1, end + 1 + length);
  return { device: intField(fields, 1), command: intField(fields, 2), attribute: intField(fields, 5),
    sequence: intField(fields, 7), body,
    crcOk: frame[end] === crc8(header) && (!length || frame[end + 1 + length] === crc8(body)) };
}
export function encodeOperation(mode, state) {
  if (![1, 3].includes(mode) || ![1, 2, 3].includes(state)) throw new RangeError('Unsupported operation');
  return Buffer.concat([pbInt(1, mode), pbInt(2, state)]);
}
export function encodeImMessage({ frame, fromUid, toUid, cid, gid, createdAtMs }) {
  const command = Buffer.concat([pbInt(1, 2), pbBytes(2, frame)]);
  const any = Buffer.concat([pbBytes(1, TYPE_BYTES), pbBytes(2, pbBytes(1, command))]);
  const content = Buffer.concat([pbBytes(1, 'custom'), pbBytes(2, any)]);
  return Buffer.concat([pbBytes(1, cid), pbBytes(2, gid), pbInt(3, createdAtMs), pbBytes(4, String(fromUid)),
    pbBytes(5, String(toUid)), pbBytes(7, content), pbBytes(8, '1.0.1')]);
}
export function decodeImMessage(input) {
  const outer = decodeFields(input);
  const result = { cid: stringField(outer, 1), fromUid: stringField(outer, 4), toUid: stringField(outer, 5), frame: null, receipt: null };
  const content = decodeFields(bytesField(outer, 7) || Buffer.alloc(0));
  const any = decodeFields(bytesField(content, 2) || Buffer.alloc(0));
  const type = stringField(any, 1), value = bytesField(any, 2) || Buffer.alloc(0);
  if (type === TYPE_RECEIPT) {
    const receipt = decodeFields(value);
    result.receipt = { status: stringField(receipt, 1), cause: stringField(receipt, 2) };
  } else if (type === TYPE_BYTES) {
    const wrapped = decodeFields(value);
    const command = decodeFields(bytesField(wrapped, 1) || Buffer.alloc(0));
    const frame = bytesField(command, 2);
    if (intField(command, 1) === 2 && frame) result.frame = parseRispFrame(frame);
  }
  return result;
}
export function parseWorkState(body, receivedAt = isoNow()) {
  const fields = decodeFields(body);
  const names = ['workMode', 'workState', 'cause', 'toilet', 'foreignObject', 'weigh', 'lid', 'motor', 'key',
    'object', 'camera', 'imageControl', 'pictureControl', 'update', 'hall', 'infrared', 'box', 'timestamp', 'weighSensor', 'led'];
  const values = {};
  for (let i = 0; i < names.length; i++) {
    const value = intField(fields, i + 1);
    if (value !== undefined) values[names[i]] = typeof value === 'bigint' ? value.toString() : value;
  }
  const workMode = values.workMode ?? 0, workState = values.workState ?? 0, cause = values.cause ?? 0;
  // An empty proto3 body can represent zeros, but an acknowledgement alone is not
  // positive evidence that this model is ready for physical motion.
  const verified = body.length > 0 && typeof intField(fields, 2) === 'number'
    && [0, 1, 2, 3, 4, 5].includes(workMode) && [0, 1, 2, 3].includes(workState);
  const status = !verified ? 'unknown' : workMode === 0 && [0, 1].includes(workState) ? 'idle' : workState === 3 ? 'paused' : workState === 2 ? 'blocked'
    : ({ 1: 'resetting', 2: 'cleaning', 3: 'levelling', 4: 'replacing_litter', 5: 'raking_up' })[workMode] || 'unknown';
  return { status, label: stateLabel(status), workMode, workState, cause, fields: values, receivedAt, verified };
}

// MQTT 3.1.1 over TLS, with no reconnect or retransmission of physical commands.
function mqttString(value) {
  const bytes = Buffer.from(String(value), 'utf8');
  if (bytes.length > 65535 || bytes.includes(0)) throw new Error('Invalid MQTT string');
  const length = Buffer.alloc(2); length.writeUInt16BE(bytes.length);
  return Buffer.concat([length, bytes]);
}
export function mqttPacket(typeAndFlags, body = Buffer.alloc(0)) {
  if (body.length > MAX_PACKET) throw new RangeError('MQTT packet too large');
  let size = body.length; const length = [];
  do { const digit = size % 128; size = Math.floor(size / 128); length.push(digit | (size ? 128 : 0)); } while (size);
  return Buffer.concat([Buffer.from([typeAndFlags, ...length]), body]);
}
export function mqttConnectPacket(clientId, username, password, keepalive = 20) {
  const fixed = Buffer.alloc(4); fixed[0] = 4; fixed[1] = 0xc2; fixed.writeUInt16BE(keepalive, 2);
  return mqttPacket(0x10, Buffer.concat([mqttString('MQTT'), fixed, mqttString(clientId), mqttString(username), mqttString(password)]));
}
export function mqttSubscribePacket(packetId, topic) {
  const id = Buffer.alloc(2); id.writeUInt16BE(packetId);
  return mqttPacket(0x82, Buffer.concat([id, mqttString(topic), Buffer.from([1])]));
}
export function mqttPublishPacket(topic, payload) { return mqttPacket(0x30, Buffer.concat([mqttString(topic), payload])); }
export function parseMqttPublish(flags, body) {
  if (body.length < 2) throw new Error('Truncated MQTT publish');
  const end = 2 + body.readUInt16BE(0);
  if (end > body.length) throw new Error('Truncated MQTT topic');
  const qos = (flags >> 1) & 3;
  if (qos > 1) throw new Error('Unsupported MQTT QoS');
  if (qos && end + 2 > body.length) throw new Error('Truncated MQTT packet ID');
  return { topic: body.subarray(2, end).toString('utf8'), qos, retained: Boolean(flags & 1),
    packetId: qos ? body.readUInt16BE(end) : null, payload: body.subarray(end + (qos ? 2 : 0)) };
}
class MqttConnection {
  constructor(deadline) {
    this.deadline = deadline; this.socket = null; this.buffer = Buffer.alloc(0); this.closed = false;
    this.waiters = new Set(); this.publishListeners = new Set(); this.closeListeners = new Set();
  }
  remaining(maximum) {
    const left = this.deadline - Date.now();
    if (left <= 0) throw fail('CONTROL_TIMEOUT', 504, 'AIRPET did not respond in time.');
    return Math.min(maximum, left);
  }
  waitPacket(predicate, timeout) {
    return new Promise((resolve, reject) => {
      const item = { predicate, resolve, reject, timer: null };
      item.timer = setTimeout(() => { this.waiters.delete(item); reject(fail('MQTT_TIMEOUT', 504, 'AIRPET live connection did not respond in time.')); }, this.remaining(timeout));
      this.waiters.add(item);
    });
  }
  send(packet) {
    if (this.closed || !this.socket || this.socket.destroyed) throw fail('MQTT_CLOSED', 502, 'AIRPET live connection closed.');
    this.socket.write(packet);
  }
  async connect(credentials) {
    this.socket = connectTls({ host: HOST, port: PORT, servername: HOST, rejectUnauthorized: true });
    this.socket.on('data', data => this.receive(data));
    this.socket.on('error', () => this.stop(fail('MQTT_CONNECTION_FAILED', 502, 'Could not establish the AIRPET live connection.')));
    this.socket.on('close', () => this.stop(fail('MQTT_CLOSED', 502, 'AIRPET live connection closed.')));
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { cleanup(); reject(fail('MQTT_CONNECT_TIMEOUT', 504, 'AIRPET live connection timed out.')); }, this.remaining(8000));
      const onSecure = () => { cleanup(); resolve(); };
      const onClose = error => { cleanup(); reject(error); };
      const cleanup = () => { clearTimeout(timer); this.socket.off('secureConnect', onSecure); this.closeListeners.delete(onClose); };
      this.socket.once('secureConnect', onSecure); this.closeListeners.add(onClose);
    });
    const ackPromise = this.waitPacket(p => p.type === 2, 5000);
    this.send(mqttConnectPacket(credentials.clientId, credentials.username, credentials.password));
    const ack = await ackPromise;
    if (ack.body.length !== 2 || ack.body[1] !== 0) throw fail('MQTT_AUTH_REJECTED', 502, 'AIRPET rejected the live connection.');
    const subscription = this.waitPacket(p => p.type === 9 && p.body.length >= 3 && p.body.readUInt16BE(0) === 1, 5000);
    this.send(mqttSubscribePacket(1, credentials.subTopic));
    const suback = await subscription;
    if (suback.body[2] > 1) throw fail('MQTT_SUBSCRIPTION_REJECTED', 502, 'AIRPET did not grant the live subscription.');
    this.ping = setInterval(() => { try { this.send(mqttPacket(0xc0)); } catch { /* close handler rejects pending work */ } }, 10000);
  }
  receive(data) {
    try {
      this.buffer = Buffer.concat([this.buffer, data]);
      while (this.buffer.length >= 2) {
        let length = 0, multiplier = 1, end = 1, complete = false;
        for (let i = 0; i < 4; i++) {
          if (end >= this.buffer.length) return;
          const digit = this.buffer[end++]; length += (digit & 127) * multiplier;
          if (!(digit & 128)) { complete = true; break; }
          multiplier *= 128;
        }
        if (!complete || length > MAX_PACKET) throw new Error('Invalid MQTT packet length');
        if (this.buffer.length < end + length) return;
        const first = this.buffer[0], packet = { type: first >> 4, flags: first & 15, body: this.buffer.subarray(end, end + length) };
        this.buffer = this.buffer.subarray(end + length);
        for (const waiter of [...this.waiters]) {
          if (waiter.predicate(packet)) { clearTimeout(waiter.timer); this.waiters.delete(waiter); waiter.resolve(packet); }
        }
        if (packet.type === 3) {
          const publish = parseMqttPublish(packet.flags, packet.body);
          if (publish.qos === 1) { const id = Buffer.alloc(2); id.writeUInt16BE(publish.packetId); this.send(mqttPacket(0x40, id)); }
          for (const listener of [...this.publishListeners]) listener(publish);
        }
      }
    } catch { this.stop(fail('MQTT_PROTOCOL_ERROR', 502, 'AIRPET sent an unreadable live response.')); }
  }
  stop(error = fail('MQTT_CLOSED', 502, 'AIRPET live connection closed.'), destroy = true) {
    if (this.closed) return;
    this.closed = true; clearInterval(this.ping);
    for (const waiter of this.waiters) { clearTimeout(waiter.timer); waiter.reject(error); }
    this.waiters.clear();
    for (const listener of [...this.closeListeners]) listener(error);
    this.closeListeners.clear(); this.publishListeners.clear(); if (destroy) this.socket?.destroy();
  }
  async close() {
    const socket = this.socket;
    if (this.closed || !socket || socket.destroyed) { this.stop(); return; }
    this.stop(undefined, false);
    await new Promise(resolve => {
      const timer = setTimeout(() => { socket.destroy(); finish(); }, 500);
      const finish = () => { clearTimeout(timer); socket.off('close', finish); resolve(); };
      socket.once('close', finish);
      try { socket.end(mqttPacket(0xe0)); } catch { socket.destroy(); finish(); }
    });
  }
}

export function deadlineFetcher(deadline, { fetcher = fetch, now = Date.now } = {}) {
  return (url, init = {}) => {
    // A managed read may be retried after refreshing its token. Each attempt
    // consumes the same absolute budget instead of starting a new timeout.
    const remaining = deadline - now();
    if (remaining <= 0) throw fail('CONTROL_TIMEOUT', 504, 'AIRPET did not respond in time.');
    const signals = [AbortSignal.timeout(Math.ceil(remaining))];
    if (init.signal) signals.push(init.signal);
    return fetcher(url, { ...init, signal: AbortSignal.any(signals) });
  };
}
async function vendor(ctx, path, options = {}) {
  const remaining = ctx.deadline - Date.now();
  if (remaining <= 0) throw fail('CONTROL_TIMEOUT', 504, 'AIRPET did not respond in time.');
  let result;
  try {
    result = await request(path, { ...options, token: ctx.token, fetcher: deadlineFetcher(ctx.deadline) });
  } catch (error) {
    if (error instanceof AirpetControlError && error.code === 'CONTROL_TIMEOUT') throw error;
    throw fail('AIRPET_UNAVAILABLE', 502, 'AIRPET could not be reached.');
  }
  if (result.status < 200 || result.status >= 300 || (result.code !== null && Number(result.code) !== 0))
    throw fail('AIRPET_REJECTED', 502, 'AIRPET did not accept this request.');
  return result.data;
}
export function deviceReference(serial) { return createHash('sha256').update(`airpet:${serial}`).digest('hex').slice(0, 24); }
async function contextFor(index, deadline = Date.now() + 50_000) {
  if (!Number.isInteger(index) || index < 0) throw fail('INVALID_DEVICE', 400, 'Choose a valid litter box.');
  const auth = await getSession({ fetcher: deadlineFetcher(deadline) });
  if (!auth.authenticated) throw fail('AIRPET_NOT_CONNECTED', 503, auth.paused ? 'AIRPET authentication is paused.' : 'AIRPET is not connected.');
  const ctx = { token: auth.token, userId: auth.userId, deadline };
  const devices = items(await vendor(ctx, '/user-service-rest/v2/robot/common/device/list'));
  const device = devices[index];
  if (!device || typeof device.serialNumber !== 'string' || !device.serialNumber)
    throw fail('DEVICE_NOT_FOUND', 404, 'This litter box is no longer available on the connected account.');
  return { ...ctx, serial: device.serialNumber, device: { index, name: device.deviceName || 'Meowant litter box', ref: deviceReference(device.serialNumber) } };
}
function credentialsFrom(data, fallbackUid) {
  if (!isRecord(data)) throw fail('IM_CONFIGURATION_MISSING', 502, 'AIRPET did not return its live connection details.');
  const values = { clientId: data.clientId, username: data.mqttUserName, password: data.mqttPassword,
    pubTopic: data.pubTopic, subTopic: data.subTopic, uid: data.uid ?? data.userId ?? fallbackUid };
  if (Object.values(values).some(v => v === null || v === undefined || String(v) === ''))
    throw fail('IM_CONFIGURATION_MISSING', 502, 'AIRPET did not return complete live connection details.');
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, String(value)]));
}
export async function withExclusiveLiveSession(work) {
  // One configured AIRPET account per bridge. This guard covers refreshes and
  // commands in this warm process; it is not a distributed session lock.
  if (liveSessionActive) throw fail('LIVE_SESSION_BUSY', 409, 'Another live refresh or command is in progress. Wait for it to finish.');
  liveSessionActive = true;
  try { return await work(); }
  finally { liveSessionActive = false; }
}
async function withLiveSession(ctx, work) {
  return withExclusiveLiveSession(() => openLiveSession(ctx, work));
}
async function openLiveSession(ctx, work) {
  // im/login may affect another app's IM session; callers must explicitly request live work.
  const credentials = credentialsFrom(await vendor(ctx, '/v1/ubtechinc-im-manager/im/login', { method: 'POST', body: { type: 2 } }), ctx.userId);
  const friends = await vendor(ctx, '/v1/ubtechinc-im-manager/im/friends');
  const contact = Array.isArray(friends) ? friends.find(f => f?.userName === ctx.serial && f.userId !== null && f.userId !== undefined) : null;
  if (!contact) throw fail('DEVICE_NOT_IN_LIVE_CONTACTS', 409, 'This litter box is not available in the account’s live device list.');
  const targetUid = String(contact.userId), mqtt = new MqttConnection(ctx.deadline);
  let sequence = randomInt(1, 0x8000), gidCounter = randomInt(0x100000);
  const messageFor = (command, body = Buffer.alloc(0)) => {
    const seq = sequence; sequence = sequence % 0x7fff + 1;
    const now = Date.now(), cid = `${now}+${randomInt(100000, 1000000)}`;
    gidCounter = (gidCounter + 1) & 0xfffff;
    const payload = encodeImMessage({ frame: buildRispFrame(command, seq, body), fromUid: credentials.uid, toUid: targetUid,
      cid, gid: ((BigInt(now) << 20n) + BigInt(gidCounter)).toString(), createdAtMs: now });
    return { seq, cid, packet: mqttPublishPacket(credentials.pubTopic, payload) };
  };
  const decode = publication => {
    if (publication.topic !== credentials.subTopic) return null;
    try { return decodeImMessage(publication.payload); } catch { return null; }
  };
  const read = () => new Promise((resolve, reject) => {
    const outgoing = messageFor(CMD_ALL_STATE);
    let timer;
    const cleanup = () => { clearTimeout(timer); mqtt.publishListeners.delete(onMessage); mqtt.closeListeners.delete(onClose); };
    const onClose = error => { cleanup(); reject(error); };
    const onMessage = publication => {
      const incoming = decode(publication), frame = incoming?.frame;
      if (publication.retained || incoming?.fromUid !== targetUid || !frame?.crcOk || frame.device !== 2 || frame.command !== CMD_ALL_STATE || frame.attribute !== 2 || frame.sequence !== outgoing.seq) return;
      try {
        const state = parseWorkState(frame.body); liveStates.set(ctx.serial, state); cleanup(); resolve(state);
      } catch { /* malformed state never enables controls */ }
    };
    mqtt.publishListeners.add(onMessage); mqtt.closeListeners.add(onClose);
    timer = setTimeout(() => { cleanup(); reject(fail('STATE_UNAVAILABLE', 504, 'The litter box did not confirm its current state.')); }, mqtt.remaining(6500));
    try { mqtt.send(outgoing.packet); } catch (error) { cleanup(); reject(error); }
  });
  try { await mqtt.connect(credentials); return await work({ mqtt, read, messageFor, decode, targetUid }); }
  finally { await mqtt.close(); }
}
export async function readState({ serial, token, userId, deadline = Date.now() + 40_000 }) {
  if (!serial || !token) throw fail('INVALID_SESSION', 400, 'A connected account and litter box are required.');
  return withLiveSession({ serial, token, userId, deadline }, session => session.read());
}
export function commandPlan(action, state) {
  if (!COMMANDS.has(action)) throw fail('UNSUPPORTED_ACTION', 400, 'This litter-box command is not supported.');
  if (!state?.verified) throw fail('STATE_UNAVAILABLE', 409, 'Refresh live state to enable controls.');
  if (action === 'clean' || action === 'level') {
    if (state.workMode !== 0 || ![0, 1].includes(state.workState)) throw fail('DEVICE_NOT_IDLE', 409, 'Wait until the litter box is in Standby.');
    return { mode: action === 'clean' ? 1 : 3, operation: 1, expectedMode: action === 'clean' ? 2 : 3, expectedState: 1 };
  }
  const mode = ({ 2: 1, 3: 3 })[state.workMode];
  if (!mode || state.workState !== (action === 'pause' ? 1 : 3))
    throw fail('ACTION_NOT_AVAILABLE', 409, action === 'pause' ? 'There is no running cleaning or levelling cycle to pause.' : 'There is no paused cleaning or levelling cycle to resume.');
  return { mode, operation: action === 'pause' ? 2 : 3, expectedMode: state.workMode, expectedState: action === 'pause' ? 3 : 1 };
}
async function operate(ctx, action) {
  return withLiveSession(ctx, async session => {
    const before = await session.read(), plan = commandPlan(action, before);
    if (ctx.deadline - Date.now() < 3500) throw fail('CONTROL_TIMEOUT', 504, 'No command was sent because too little time remained to confirm it. Refresh live state before trying again.');
    const outgoing = session.messageFor(CMD_OPERATION, encodeOperation(plan.mode, plan.operation));
    return new Promise((resolve, reject) => {
      let dispatched = false, settled = false, acknowledged = false, receipt = null, state = before, timer, acknowledgementTimer;
      const cleanup = () => { clearTimeout(timer); clearTimeout(acknowledgementTimer);
        session.mqtt.publishListeners.delete(onMessage); session.mqtt.closeListeners.delete(onClose); };
      const finish = outcome => {
        if (settled) return;
        settled = true;
        cleanup();
        const confirmed = outcome === 'confirmed', accepted = confirmed || acknowledged || receipt === 'receipt/success';
        resolve({ provider: 'airpet', action, ok: outcome !== 'uncertain' && accepted, accepted, confirmed, acknowledged, receipt, outcome,
          message: confirmed ? 'The litter box reported the requested state.' : outcome === 'accepted' ? 'The command was acknowledged; check the live state for progress.'
            : 'Command response was not confirmed. Check device state before trying again.', state, checkedAt: isoNow() });
      };
      const onClose = error => { if (dispatched) finish(acknowledged || receipt === 'receipt/success' ? 'accepted' : 'uncertain'); else { settled = true; cleanup(); reject(error); } };
      const onMessage = publication => {
        const incoming = session.decode(publication);
        if (!incoming || publication.retained) return;
        if (incoming.cid === outgoing.cid && incoming.receipt) {
          receipt = incoming.receipt.status === 'receipt/success' ? 'receipt/success'
            : incoming.receipt.status === 'receipt/unreachable' ? 'receipt/unreachable' : null;
          if (receipt === 'receipt/unreachable') { finish('uncertain'); return; }
        }
        const frame = incoming.frame;
        if (incoming.fromUid !== session.targetUid || !frame?.crcOk || frame.device !== 2) return;
        if (frame.command === CMD_OPERATION && frame.attribute === 2 && frame.sequence === outgoing.seq) {
          acknowledged = true;
          if (!acknowledgementTimer) acknowledgementTimer = setTimeout(() => finish('accepted'), Math.min(1800, session.mqtt.remaining(1800)));
        }
        if (frame.command === CMD_STATE_PUSH && frame.attribute === 6) {
          try { state = parseWorkState(frame.body); liveStates.set(ctx.serial, state); } catch { return; }
          if (state.workMode === plan.expectedMode && state.workState === plan.expectedState) finish('confirmed');
        }
      };
      session.mqtt.publishListeners.add(onMessage); session.mqtt.closeListeners.add(onClose);
      timer = setTimeout(() => finish(acknowledged || receipt === 'receipt/success' ? 'accepted' : 'uncertain'), session.mqtt.remaining(8000));
      try { dispatched = true; session.mqtt.send(outgoing.packet); }
      catch { finish('uncertain'); }
    });
  });
}

function knownSwitch(value) { return value === 1 ? true : value === 0 ? false : null; }
function onlyKeys(params, keys) {
  if (!isRecord(params) || Object.keys(params).some(key => !keys.includes(key))) throw fail('INVALID_PARAMETERS', 400, 'This action contains unsupported settings.');
}
export function restActionPlan(action, params, { serial, config = {}, deodorant = {} }) {
  if (action === 'auto_clean') {
    onlyKeys(params, ['enabled', 'delayMinutes']);
    const enabled = Object.hasOwn(params, 'enabled') ? params.enabled : knownSwitch(config.sensorSwitch);
    if (typeof enabled !== 'boolean') throw fail('INVALID_PARAMETERS', 400, 'Choose whether automatic cleaning is enabled.');
    let delaySeconds = config.lazyTime;
    if (Object.hasOwn(params, 'delayMinutes')) {
      if (!Number.isInteger(params.delayMinutes) || params.delayMinutes < 1 || params.delayMinutes > 60)
        throw fail('INVALID_PARAMETERS', 400, 'Choose a delay from 1 to 60 whole minutes.');
      delaySeconds = params.delayMinutes * 60;
    }
    if (!Number.isInteger(delaySeconds) || delaySeconds < 1) throw fail('SETTING_UNAVAILABLE', 409, 'The current cleaning delay is unavailable. Refresh the settings.');
    return { method: 'PUT', path: '/catbox-server/box/config/switch/update',
      body: { serialNumber: serial, functionType: 2, controlSwitch: enabled ? 1 : 0, optionInt: delaySeconds },
      readPath: `/catbox-server/box/config/allConfig?serialNumber=${encodeURIComponent(serial)}`,
      expected: { sensorSwitch: enabled ? 1 : 0, lazyTime: delaySeconds } };
  }
  if (action === 'deodorant_reminder') {
    onlyKeys(params, ['enabled']);
    if (typeof params.enabled !== 'boolean' || knownSwitch(deodorant.alertSwitch) === null)
      throw fail('SETTING_UNAVAILABLE', 409, 'The deodorant reminder setting is unavailable. Refresh the settings.');
    return { method: 'POST', path: '/catbox-server/app/deodorant-block/switch',
      body: { serialNumber: serial, alertSwitch: params.enabled ? 1 : 0 },
      readPath: `/catbox-server/app/deodorant-block/status?serialNumber=${encodeURIComponent(serial)}`,
      expected: { alertSwitch: params.enabled ? 1 : 0 } };
  }
  if (action === 'reset_waste_counter') {
    onlyKeys(params, []);
    return { method: 'PUT', path: '/catbox-server/box/config/box-use-times/reset',
      body: { boxUseTimes: 0, serialNumber: serial },
      readPath: `/catbox-server/box/config/box-use-times/?serialNumber=${encodeURIComponent(serial)}`, expected: { boxUseTimes: 0 } };
  }
  return extraRestActionPlan(action, params, { serial, config, deodorant });
}
export async function executeRestPlan(action, plan, send) {
  let acknowledgement;
  try { acknowledgement = await send(plan.path, { method: plan.method, body: plan.body }); }
  catch {
    // The response may have been lost after the vendor applied the change.
    // Do not retry the write or imply that it definitely did not happen.
    return { provider: 'airpet', action, ok: false, accepted: false, confirmed: false, outcome: 'uncertain',
      message: 'Setting response was not confirmed. Check the device settings before trying again.', checkedAt: isoNow() };
  }
  let data = null;
  try { data = await send(plan.readPath); } catch { /* accepted write, unconfirmed readback */ }
  let assessment;
  try {
    assessment = typeof plan.assess === 'function' ? plan.assess(data, acknowledgement)
      : { confirmed: isRecord(data) && Object.entries(plan.expected).every(([key, value]) => data[key] === value) };
  } catch { assessment = { confirmed: false }; }
  const confirmed = assessment?.confirmed === true;
  const outcome = confirmed ? 'confirmed' : assessment?.accepted === true ? 'accepted' : 'uncertain';
  return { provider: 'airpet', action, ok: outcome !== 'uncertain', accepted: true, confirmed, outcome,
    ...(assessment?.values ? { values: assessment.values } : {}),
    message: assessment?.message || (confirmed ? 'The updated setting was confirmed.'
      : 'AIRPET accepted the setting, but its new value was not confirmed. Refresh before trying again.'), checkedAt: isoNow() };
}
function commandMetadata(action, label, description, state, online) {
  let enabled = true, unavailableReason = null;
  try { if (online === false) throw fail('DEVICE_OFFLINE', 409, 'The litter box is offline.'); commandPlan(action, state); }
  catch (error) { enabled = false; unavailableReason = error.message; }
  return { id: action, label, description, kind: 'command', fields: [], enabled, unavailableReason };
}
export async function getCapabilities(deviceIndex, { live = false } = {}) {
  const ctx = await contextFor(deviceIndex);
  const sn = encodeURIComponent(ctx.serial);
  const [config, onlineData, deodorant] = await Promise.all([
    vendor(ctx, `/catbox-server/box/config/allConfig?serialNumber=${sn}`),
    vendor(ctx, `/v1/ubtechinc-im-manager/im/online/device/?sn=${sn}`),
    vendor(ctx, `/catbox-server/app/deodorant-block/status?serialNumber=${sn}`).catch(() => null)
  ]);
  const online = typeof onlineData?.online === 'boolean' ? onlineData.online : null;
  const cached = liveStates.get(ctx.serial);
  let state = cached && Date.now() - Date.parse(cached.receivedAt) <= LIVE_MAX_AGE ? cached : null;
  let liveStateError = null;
  if (live && online !== false) {
    try { state = await withLiveSession(ctx, session => session.read()); }
    catch (error) { state = null; liveStateError = error.expose ? error.message : 'Live state is unavailable.'; }
  }
  if (online === false) state = null;
  const autoEnabled = knownSwitch(config?.sensorSwitch), delay = Number.isFinite(config?.lazyTime) ? config.lazyTime / 60 : null;
  const deodorantEnabled = knownSwitch(deodorant?.alertSwitch);
  const actions = [
    commandMetadata('clean', 'Clean now', 'Start a normal waste-cleaning cycle.', state, online),
    commandMetadata('level', 'Spread litter flat', 'Level the litter surface.', state, online),
    commandMetadata('pause', 'Pause', 'Pause the running cleaning or levelling cycle.', state, online),
    commandMetadata('resume', 'Resume', 'Resume the paused cleaning or levelling cycle.', state, online),
    { id: 'auto_clean', label: 'Automatic cleaning', kind: 'settings',
      description: 'Choose whether to clean after a cat leaves and how long to wait. This bridge supports delays from 1 to 60 minutes.',
      enabled: autoEnabled !== null && delay !== null, unavailableReason: autoEnabled === null || delay === null ? 'The current cleaning settings are unavailable.' : null,
      fields: [{ name: 'enabled', label: 'Automatic cleaning', type: 'boolean', value: autoEnabled },
        { name: 'delayMinutes', label: 'Delay after cat leaves (minutes)', type: 'number', min: 1, max: 60, step: 1, value: delay }] },
    { id: 'reset_waste_counter', label: 'Waste drawer emptied', kind: 'settings', fields: [], enabled: true,
      description: 'Reset the waste-drawer usage counter after emptying it. This does not empty or move the litter box.',
      confirmation: 'Confirm you have emptied the waste drawer.' }
  ];
  if (deodorantEnabled !== null) actions.push({ id: 'deodorant_reminder', label: 'Deodorant reminders', kind: 'settings', enabled: true,
    description: 'Enable or disable deodorant replacement reminders.',
    fields: [{ name: 'enabled', label: 'Replacement reminders', type: 'boolean', value: deodorantEnabled }] });
  const extras = extraSettingsCapabilities(config, deodorant);
  actions.push(...extras.actions);
  return { provider: 'airpet', device: ctx.device, online, state, actions, timezone: extras.timezone,
    values: { autoCleanEnabled: autoEnabled, autoCleanDelayMinutes: delay, childLockEnabled: knownSwitch(config?.controlBoardSwitch),
      deodorantReminderEnabled: deodorantEnabled, ...extras.values }, liveStateError, checkedAt: isoNow() };
}
export async function performAction(deviceIndex, action, params = {}, { deviceRef, requestId } = {}) {
  if (!COMMANDS.has(action) && !SETTINGS.has(action)) throw fail('UNSUPPORTED_ACTION', 400, 'This litter-box action is not supported.');
  const ctx = await contextFor(deviceIndex);
  if (typeof deviceRef !== 'string' || deviceRef !== ctx.device.ref)
    throw fail('DEVICE_CHANGED', 409, 'The selected device changed. Refresh its controls before continuing.');
  if (typeof requestId !== 'string' || !requestId) throw fail('INVALID_REQUEST', 400, 'A unique action request is required.');
  if (COMMANDS.has(action)) {
    onlyKeys(params, []);
    const online = await vendor(ctx, `/v1/ubtechinc-im-manager/im/online/device/?sn=${encodeURIComponent(ctx.serial)}`);
    if (online?.online === false) throw fail('DEVICE_OFFLINE', 409, 'The litter box is offline.');
    return operate(ctx, action);
  }
  const needsConfig = action === 'auto_clean' || (EXTRA_SETTINGS.includes(action) && action !== 'deodorant_replaced');
  const config = needsConfig ? await vendor(ctx, `/catbox-server/box/config/allConfig?serialNumber=${encodeURIComponent(ctx.serial)}`) : {};
  const deodorant = ['deodorant_reminder', 'deodorant_replaced'].includes(action)
    ? await vendor(ctx, `/catbox-server/app/deodorant-block/status?serialNumber=${encodeURIComponent(ctx.serial)}`) : {};
  const plan = restActionPlan(action, params, { serial: ctx.serial, config, deodorant });
  return executeRestPlan(action, plan, (path, options) => vendor(ctx, path, options));
}
