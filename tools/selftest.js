// Offline checks (no console needed):   node tools/selftest.js
// The expected bytes were captured from Mixing Station talking to a real HD96-24.

const assert = require('assert');
const net = require('net');

const hd96 = require('../lib/hd96');
const { keys, allKeys, STRIPS } = require('../lib/protocol');

let failed = 0;
async function test(name, fn) {
  try { await fn(); console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message}`); }
}

// Minimal fake HD96: ZMTP 3.0 ROUTER that answers subscriptions and echoes sets
function fakeConsole(state) {
  const received = [];
  const server = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    let greeted = false;
    const g = Buffer.alloc(64); g[0] = 0xff; g[9] = 0x7f; g[10] = 3; g.write('NULL', 12, 'latin1');
    sock.write(g);
    const frame = (body) => Buffer.concat([Buffer.from([0x02]), (() => { const l = Buffer.alloc(8); l.writeBigUInt64BE(BigInt(body.length)); return l; })(), body]);
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (!greeted) { if (buf.length < 64) return; buf = buf.subarray(64); greeted = true; }
      while (buf.length >= 2) {
        const long = buf[0] & 2; const hl = long ? 9 : 2;
        const len = long ? Number(buf.readBigUInt64BE(1)) : buf[1];
        if (buf.length < hl + len) break;
        const body = buf.subarray(hl, hl + len); const flags = buf[0];
        buf = buf.subarray(hl + len);
        if (flags & 4) {
          const name = body.toString('latin1', 1, 1 + body[0]);
          if (name === 'READY') {
            const payload = Buffer.concat([Buffer.from([5]), Buffer.from('READY'), Buffer.from([11]), Buffer.from('Socket-Type'), Buffer.from([0, 0, 0, 6]), Buffer.from('ROUTER')]);
            sock.write(Buffer.concat([Buffer.from([0x04, payload.length]), payload]));
          }
          continue;
        }
        const top = hd96.readFields(body)[0];
        if (top.f === 3) { // subscribe
          const k = hd96.readFields(hd96.readFields(top.v).find((x) => x.f === 3).v)[0].v.toString('latin1');
          if (k in state) sock.write(frame(hd96.encodeSet(k, state[k])));
        } else if (top.f === 2) { // set → echo like the console does
          const [u] = hd96.decodeUpdates(body);
          received.push(u);
          sock.write(frame(body));
        }
      }
    });
    sock.on('error', () => {});
  });
  return { server, received };
}

(async () => {
  await test('subscribe bytes match the capture', () => {
    assert.strictEqual(
      hd96.encodeSubscribe('msg:enPPCRotaryMessage;pt:enVirtualMicInputs/124;param:enExpanderGateRange;').toString('hex'),
      '1a530a0208011a4d224b6d73673a656e505043526f746172794d6573736167653b70743a656e5669727475616c4d6963496e707574732f3132343b706172616d3a656e457870616e6465724761746552616e67653b'
    );
  });

  await test('fader set bytes match the capture (input 1 → +2.22 dB)', () => {
    assert.strictEqual(
      hd96.encodeSet(keys.fader('input', 1), { float: 2.219999313354492 }).toString('hex'),
      '124c124a0a416d73673a656e50504346616465724d6573736167653b70743a656e5669727475616c4d6963496e707574732f303b706172616d3a656e46616465724c6576656c3b12052578140e40'
    );
  });

  await test('mute set decodes back (input 1 on)', () => {
    const [u] = hd96.decodeUpdates(hd96.encodeSet(keys.mute('input', 1), { bool: true }));
    assert.deepStrictEqual(u, { key: 'msg:enPPCSwitchMessage;pt:enVirtualMicInputs/0;param:enUserMuteSwitch;', value: 1 });
  });

  await test('selected channel value (path) decodes — bytes as sent by the console for input 20', () => {
    // 2:{2:{1:"msg:LocalTransient;pt:selectedChannel/0;param:channelTouch;" 2:{8:{1:1 2:19}}}}
    const k = Buffer.from('msg:LocalTransient;pt:selectedChannel/0;param:channelTouch;', 'latin1');
    const value = Buffer.from([0x42, 0x04, 0x08, 0x01, 0x10, 0x13]);
    const entry = Buffer.concat([Buffer.from([0x0a, k.length]), k, Buffer.from([0x12, value.length]), value]);
    const inner = Buffer.concat([Buffer.from([0x12, entry.length]), entry]);
    const frame = Buffer.concat([Buffer.from([0x12, inner.length]), inner]);
    assert.deepStrictEqual(hd96.decodeUpdates(frame), [{ key: k.toString('latin1'), value: { pathType: 1, index: 19 } }]);
  });

  await test('keys are 0-based on the wire and use each strip type\'s param', () => {
    assert.strictEqual(keys.mute('submix', 96), 'msg:enPPCSwitchMessage;pt:enVirtualSubMixes/95;param:enFaderMute;');
    assert.strictEqual(keys.fader('matrix', 1), 'msg:enPPCFaderMessage;pt:enVirtualMainOuts/0;param:enFaderLevel;');
    assert.strictEqual(keys.fader('vca', 1), 'msg:enPPCFaderMessage;pt:enVirtualVCAGroups/0;param:enVCAFaderLevel;');
    assert.strictEqual(keys.muteGroup(12), 'msg:enPPCSwitchMessage;pt:enVirtualMuteGroups/11;param:enMuteGroupMute;');
    const total = Object.values(STRIPS).reduce((n, s) => n + s.count * 3, 0) + 12 * 2;
    assert.strictEqual(allKeys().length, total);
  });

  await test('end to end against a fake HD96: connect, read state, set, echo', async () => {
    const F = keys.fader('input', 1);
    const M = keys.mute('input', 1);
    const N = keys.name('input', 1);
    const { server, received } = fakeConsole({ [F]: { float: 3.8 }, [M]: { bool: true }, [N]: { string: 'MIC 1' } });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const c = new hd96.HD96Client({ host: '127.0.0.1', port: server.address().port });
    const got = {};
    c.on('update', (u) => { got[u.key] = u.value; });
    c.on('error', () => {});
    [F, M, N].forEach((k) => c.subscribe(k));
    c.connect();
    await new Promise((r) => c.once('connected', r));
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(Math.abs(got[F] - 3.8) < 1e-5, `fader ${got[F]}`);
    assert.strictEqual(got[M], 1);
    assert.strictEqual(got[N], 'MIC 1');
    c.set(F, { float: -10 });
    await new Promise((r) => setTimeout(r, 200));
    assert.strictEqual(received.length, 1);
    assert.strictEqual(got[F], -10);
    c.close();
    server.close();
  });

  await test('meters: FULL frames split across TCP chunks are reassembled', async () => {
    const { METERS } = require('../lib/protocol');
    const frame = Buffer.alloc(METERS.frameSize);
    frame.write('FULL', 0, 'latin1');
    frame[METERS.input.offset + 10 * METERS.input.stride] = 128; // input 11
    const len = Buffer.alloc(8); len.writeBigUInt64BE(BigInt(frame.length));
    const wire = Buffer.concat([Buffer.from([0x02]), len, frame]);
    const server = net.createServer((sock) => {
      const g = Buffer.alloc(64); g[0] = 0xff; g[9] = 0x7f; g[10] = 3; g.write('NULL', 12, 'latin1');
      sock.write(g);
      sock.once('data', () => {
        const all = Buffer.concat([wire, wire]);
        for (let p = 0; p < all.length; p += 1000) sock.write(all.subarray(p, p + 1000)); // small chunks
      });
      sock.on('error', () => {});
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const m = new hd96.HD96Meters({ host: '127.0.0.1', port: server.address().port });
    const frames = [];
    m.on('frame', (f) => frames.push(f));
    m.on('error', () => {});
    m.connect();
    await new Promise((r) => setTimeout(r, 500));
    m.close();
    server.close();
    assert.strictEqual(frames.length, 2);
    assert.strictEqual(frames[1].length, METERS.frameSize);
    assert.strictEqual(frames[1][METERS.input.offset + 10 * METERS.input.stride], 128);
  });

  console.log(failed ? `\n${failed} test(s) failed` : '\nall tests passed');
  process.exit(failed ? 1 : 0);
})();
