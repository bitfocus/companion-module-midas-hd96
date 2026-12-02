// HD96 network protocol — reverse-engineered from the console's own traffic
// (captures of Mixing Station talking to an HD96-24, firmware 2.4.x).
//
// Transport: ZeroMQ (ZMTP 3.0, NULL mechanism). The console runs a ROUTER on
// TCP 9990 (commands + state) and a PUB on TCP 5555 (meters). We connect to
// 9990 as a DEALER; every message is one frame holding a protobuf.
//
// Every parameter is addressed by a text key:
//   msg:<type>;pt:<point>;param:<param>;
//   msg:enPPCSwitchMessage;pt:enVirtualMicInputs/0;param:enUserMuteSwitch;
// Points are 0-based (input channel 1 = enVirtualMicInputs/0).
//
// Wire shapes seen (field numbers):
//   subscribe  { 3: { 1: { 1: 1 }, 3: { 4: key } } }
//   set        { 2: { 2: { 1: key, 2: value } } }
//   update     { 2: { 2: { 1: key, 2: value, 3: tag... }, 2: {...}... } }  (console → client)
//   value      { 3: string | 4: float | 6: int/bool | 7: key string | 9/10: nested }

const net = require('net');
const os = require('os');
const { EventEmitter } = require('events');

// ─── Protobuf helpers ──────────────────────────────────────────────────────
function varint(n) {
  let v = BigInt.asUintN(64, BigInt(n));
  const out = [];
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v) b |= 0x80;
    out.push(b);
  } while (v);
  return Buffer.from(out);
}

function field(num, wire, payload) {
  const key = varint((num << 3) | wire);
  if (wire === 0) return Buffer.concat([key, varint(payload)]);
  if (wire === 5) return Buffer.concat([key, payload]);
  return Buffer.concat([key, varint(payload.length), payload]); // wire 2
}

function readVarint(b, p) {
  let r = 0n;
  let s = 0n;
  for (;;) {
    if (p >= b.length) throw new Error('truncated varint');
    const x = b[p++];
    r |= BigInt(x & 0x7f) << s;
    s += 7n;
    if (!(x & 0x80)) return [r, p];
  }
}

function readFields(b) {
  const out = [];
  let p = 0;
  while (p < b.length) {
    let k;
    [k, p] = readVarint(b, p);
    const f = Number(k >> 3n);
    const w = Number(k & 7n);
    let v;
    if (w === 0) [v, p] = readVarint(b, p);
    else if (w === 5) { v = b.subarray(p, p + 4); p += 4; }
    else if (w === 1) { v = b.subarray(p, p + 8); p += 8; }
    else if (w === 2) { let l; [l, p] = readVarint(b, p); l = Number(l); v = b.subarray(p, p + l); p += l; }
    else throw new Error(`wire type ${w}`);
    if (p > b.length) throw new Error('truncated field');
    out.push({ f, w, v });
  }
  return out;
}

// ─── Messages ──────────────────────────────────────────────────────────────
function key(type, point, param) {
  return `msg:${type};pt:${point};param:${param};`;
}

function encodeSubscribe(k) {
  return field(3, 2, Buffer.concat([
    field(1, 2, field(1, 0, 1)),
    field(3, 2, field(4, 2, Buffer.from(k, 'latin1')))
  ]));
}

// value: { float } | { int } | { bool } | { string }
function encodeValue(value) {
  if ('float' in value) { const b = Buffer.alloc(4); b.writeFloatLE(Number(value.float)); return field(4, 5, b); }
  if ('bool' in value) return field(6, 0, value.bool ? 1 : 0);
  if ('int' in value) return field(6, 0, Math.trunc(Number(value.int)));
  if ('string' in value) return field(3, 2, Buffer.from(String(value.string), 'utf8'));
  throw new Error('unknown value type');
}

function encodeSet(k, value) {
  return field(2, 2, field(2, 2, Buffer.concat([
    field(1, 2, Buffer.from(k, 'latin1')),
    field(2, 2, encodeValue(value))
  ])));
}

function decodeValue(b) {
  for (const x of readFields(b)) {
    if (x.f === 4 && x.w === 5) return x.v.readFloatLE(0);
    if (x.f === 6 && x.w === 0) return Number(BigInt.asIntN(64, x.v));
    if (x.f === 3 && x.w === 2) return x.v.toString('utf8');
    if (x.f === 7 && x.w === 2) { const inner = readFields(x.v).find((y) => y.w === 2); return inner ? inner.v.toString('latin1') : ''; }
    if (x.f === 2 && x.w === 2) return x.v.toString('utf8'); // ids, e.g. the current scene's UUID
    if (x.f === 8 && x.w === 2) {
      // Channel path, e.g. the selected channel: { 1: path type, 2: 0-based index }
      const p = readFields(x.v);
      const num = (f) => { const y = p.find((z) => z.f === f && z.w === 0); return y ? Number(y.v) : 0; };
      return { pathType: num(1), index: num(2) };
    }
  }
  return undefined; // nested/unknown structures are ignored for now
}

// Console → client: returns [{ key, value }]
function decodeUpdates(frame) {
  const out = [];
  for (const top of readFields(frame)) {
    if (top.f !== 2 || top.w !== 2) continue;
    for (const entry of readFields(top.v)) {
      if (entry.f !== 2 || entry.w !== 2) continue;
      const parts = readFields(entry.v);
      const k = parts.find((x) => x.f === 1 && x.w === 2);
      const v = parts.find((x) => x.f === 2 && x.w === 2);
      if (!k) continue;
      let value;
      try { value = v ? decodeValue(v.v) : undefined; } catch (e) { value = undefined; }
      out.push({ key: k.v.toString('latin1'), value });
    }
  }
  return out;
}

// ─── ZMTP 3.0 DEALER client ────────────────────────────────────────────────
function zmtpCommand(name, body = Buffer.alloc(0)) {
  const n = Buffer.from(name, 'latin1');
  const payload = Buffer.concat([Buffer.from([n.length]), n, body]);
  return payload.length > 255
    ? Buffer.concat([Buffer.from([0x06]), (() => { const l = Buffer.alloc(8); l.writeBigUInt64BE(BigInt(payload.length)); return l; })(), payload])
    : Buffer.concat([Buffer.from([0x04, payload.length]), payload]);
}

function zmtpProperty(name, value) {
  const n = Buffer.from(name, 'latin1');
  const v = Buffer.from(value, 'latin1');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(v.length);
  return Buffer.concat([Buffer.from([n.length]), n, len, v]);
}

function zmtpFrame(body) {
  if (body.length <= 255) return Buffer.concat([Buffer.from([0x00, body.length]), body]);
  const l = Buffer.alloc(8);
  l.writeBigUInt64BE(BigInt(body.length));
  return Buffer.concat([Buffer.from([0x02]), l, body]);
}

function localAddressFor(host) {
  // Best effort: the IPv4 of an interface on the same /24 as the console
  const prefix = String(host).split('.').slice(0, 3).join('.') + '.';
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && a.address.startsWith(prefix)) return a.address;
  }
  return '0.0.0.0';
}

// Events: 'connected', 'disconnected', 'update' ({ key, value }), 'error' (Error), 'debug' (string)
class HD96Client extends EventEmitter {
  constructor({ host, port = 9990, identity = 'Companion', pingSecs = 5, timeoutSecs = 15 } = {}) {
    super();
    this.host = host;
    this.port = port;
    this.identity = identity;
    this.pingSecs = pingSecs;
    this.timeoutSecs = timeoutSecs;
    this.connected = false;
    this.subscriptions = new Set();
  }

  connect() {
    this.closing = false;
    this.buf = Buffer.alloc(0);
    this.greeted = false;
    const sock = net.connect({ host: this.host, port: this.port });
    this.sock = sock;
    sock.setNoDelay(true);
    sock.setTimeout(5000, () => sock.destroy(new Error('connect timeout')));
    sock.on('connect', () => {
      sock.setTimeout(0);
      const g = Buffer.alloc(64);
      g[0] = 0xff; g[9] = 0x7f; g[10] = 3; g[11] = 0;
      g.write('NULL', 12, 'latin1');
      sock.write(g);
    });
    sock.on('data', (d) => this.onData(d));
    sock.on('error', (err) => this.emit('error', err));
    sock.on('close', () => {
      clearInterval(this.pingTimer);
      const was = this.connected;
      this.connected = false;
      if (this.sock === sock) this.sock = null;
      if (was) this.emit('disconnected');
    });
  }

  close() {
    this.closing = true;
    clearInterval(this.pingTimer);
    if (this.sock) { this.sock.removeAllListeners('close'); this.sock.destroy(); this.sock = null; }
    if (this.connected) { this.connected = false; this.emit('disconnected'); }
  }

  onData(d) {
    this.lastRx = Date.now();
    this.buf = Buffer.concat([this.buf, d]);
    if (!this.greeted) {
      if (this.buf.length < 64) return;
      if (this.buf[0] !== 0xff || this.buf[9] !== 0x7f) { this.sock.destroy(new Error('not a ZeroMQ peer')); return; }
      this.buf = this.buf.subarray(64);
      this.greeted = true;
      const ip = localAddressFor(this.host);
      this.sock.write(zmtpCommand('READY', Buffer.concat([
        zmtpProperty('IP-Address', ip),
        zmtpProperty('Socket-Type', 'DEALER'),
        zmtpProperty('Identity', `${this.identity}_${ip}`)
      ])));
    }
    let more = [];
    while (this.buf.length >= 2) {
      const flags = this.buf[0];
      const long = flags & 0x02;
      const hl = long ? 9 : 2;
      if (this.buf.length < hl) break;
      const len = long ? Number(this.buf.readBigUInt64BE(1)) : this.buf[1];
      if (this.buf.length < hl + len) break;
      const body = this.buf.subarray(hl, hl + len);
      this.buf = this.buf.subarray(hl + len);
      if (flags & 0x04) { this.onCommand(body); continue; }
      more.push(body);
      if (!(flags & 0x01)) { this.onMessage(more); more = []; }
    }
  }

  onCommand(body) {
    const name = body.toString('latin1', 1, 1 + body[0]);
    if (name === 'READY') {
      this.connected = true;
      this.lastRx = Date.now();
      this.emit('connected');
      for (const k of this.subscriptions) this.sendRaw(encodeSubscribe(k));
      this.pingTimer = setInterval(() => this.heartbeat(), this.pingSecs * 1000);
    } else if (name === 'PING') {
      this.sock.write(zmtpCommand('PONG', body.subarray(1 + body[0] + 2)));
    } else if (name === 'ERROR') {
      this.emit('error', new Error('console: ' + body.toString('latin1', 2 + body[0])));
    }
  }

  heartbeat() {
    if (!this.sock) return;
    if (Date.now() - this.lastRx > this.timeoutSecs * 1000) {
      this.sock.destroy(new Error('console stopped answering'));
      return;
    }
    this.sock.write(zmtpCommand('PING', Buffer.from([0x00, 0xc8]))); // TTL 20 s, as Mixing Station sends
  }

  onMessage(frames) {
    for (const f of frames) {
      let updates;
      try { updates = decodeUpdates(f); } catch (e) { this.emit('debug', `undecoded frame (${f.length} B): ${e.message}`); continue; }
      for (const u of updates) this.emit('update', u);
    }
  }

  sendRaw(body) {
    if (!this.sock || !this.connected) return false;
    this.sock.write(zmtpFrame(body));
    return true;
  }

  subscribe(k) {
    if (this.subscriptions.has(k)) return;
    this.subscriptions.add(k);
    this.sendRaw(encodeSubscribe(k));
  }

  set(k, value) {
    return this.sendRaw(encodeSet(k, value));
  }
}

// ─── Meters: ZMTP SUB on TCP 5555 ──────────────────────────────────────────
// The console publishes ~25 times per second one frame of 40148 bytes that
// starts with "FULL", one byte (0-255) per meter. Layout notes in
// lib/protocol.js (METERS).
// Events: 'connected', 'disconnected', 'frame' (Buffer), 'error'
class HD96Meters extends EventEmitter {
  constructor({ host, port = 5555 } = {}) {
    super();
    this.host = host;
    this.port = port;
    this.connected = false;
  }

  connect() {
    this.chunks = [];
    this.size = 0;
    this.greeted = false;
    const sock = net.connect({ host: this.host, port: this.port });
    this.sock = sock;
    sock.setTimeout(5000, () => sock.destroy(new Error('meters: connect timeout')));
    sock.on('connect', () => {
      sock.setTimeout(0);
      const g = Buffer.alloc(64);
      g[0] = 0xff; g[9] = 0x7f; g[10] = 3;
      g.write('NULL', 12, 'latin1');
      sock.write(g);
    });
    sock.on('data', (d) => this.onData(d));
    sock.on('error', (err) => this.emit('error', err));
    sock.on('close', () => {
      clearInterval(this.watchdog);
      const was = this.connected;
      this.connected = false;
      if (this.sock === sock) this.sock = null;
      if (was) this.emit('disconnected');
    });
  }

  close() {
    clearInterval(this.watchdog);
    if (this.sock) { this.sock.removeAllListeners('close'); this.sock.destroy(); this.sock = null; }
    if (this.connected) { this.connected = false; this.emit('disconnected'); }
  }

  // Frames are large, so chunks are only joined when a whole frame is in
  take(n) {
    const out = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks, this.size);
    this.chunks = out.length > n ? [out.subarray(n)] : [];
    this.size = out.length - n;
    return out.subarray(0, n);
  }

  peek(n) {
    if (this.chunks.length > 1) this.chunks = [Buffer.concat(this.chunks, this.size)];
    return this.chunks[0].subarray(0, n);
  }

  onData(d) {
    this.lastRx = Date.now();
    this.chunks.push(d);
    this.size += d.length;
    if (!this.greeted) {
      if (this.size < 64) return;
      this.take(64);
      this.greeted = true;
      this.sock.write(zmtpCommand('READY', zmtpProperty('Socket-Type', 'SUB')));
      this.sock.write(zmtpFrame(Buffer.from([0x01]))); // subscribe to everything (ZMTP 3.0 style)
      this.connected = true;
      this.emit('connected');
      this.watchdog = setInterval(() => {
        if (this.sock && Date.now() - this.lastRx > 10000) this.sock.destroy(new Error('meters: no data'));
      }, 5000);
    }
    while (this.size >= 2) {
      const head = this.peek(Math.min(this.size, 9));
      const flags = head[0];
      const hl = flags & 0x02 ? 9 : 2;
      if (this.size < hl) break;
      const len = flags & 0x02 ? Number(head.readBigUInt64BE(1)) : head[1];
      if (this.size < hl + len) break;
      const body = Buffer.from(this.take(hl + len).subarray(hl));
      if (!(flags & 0x04) && body.length > 4 && body.toString('latin1', 0, 4) === 'FULL') this.emit('frame', body);
    }
  }
}

module.exports = { HD96Client, HD96Meters, key, encodeSubscribe, encodeSet, decodeUpdates, readFields };
