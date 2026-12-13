// End-to-end browser tests for RelaySignal (4-letter room codes over WebSocket relays + WebRTC DataChannel).

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { room, TIMES, statusIs } from './air.mjs';

// Tiny zero-dependency RFC 6455 WebSocket room relay for local deterministic browser tests.
function startLocalRelay() {
  const rooms = new Map();
  const sockets = new Set();
  function sendFrame(sock, text) {
    const data = Buffer.from(text, 'utf8');
    const hdr = data.length < 126
      ? Buffer.from([0x81, data.length])
      : Buffer.from([0x81, 126, data.length >> 8, data.length & 255]);
    try { sock.write(Buffer.concat([hdr, data])); } catch {}
  }
  const server = createServer();
  server.on('upgrade', (req, sock) => {
    const key = req.headers['sec-websocket-key'];
    const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    sockets.add(sock);
    let buf = Buffer.alloc(0), myRoom = null;
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f, off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        const need = off + (masked ? 4 : 0) + len;
        if (buf.length < need) return;
        let payload = buf.subarray(off + (masked ? 4 : 0), need);
        if (masked) {
          const mask = buf.subarray(off, off + 4);
          payload = Buffer.from(payload);
          for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
        }
        buf = buf.subarray(need);
        if (opcode === 8) { sock.end(); return; }
        if (opcode !== 1) continue;
        let m;
        try { m = JSON.parse(payload.toString('utf8')); } catch { continue; }
        if (m.t === 'join' && m.room) {
          myRoom = m.room;
          if (!rooms.has(myRoom)) rooms.set(myRoom, new Set());
          rooms.get(myRoom).add(sock);
        } else if (m.t === 'msg' && m.room) {
          for (const peer of rooms.get(m.room) || []) {
            if (peer !== sock) sendFrame(peer, JSON.stringify({ room: m.room, msg: m.msg }));
          }
        }
      }
    });
    sock.on('close', () => { sockets.delete(sock); if (myRoom) rooms.get(myRoom)?.delete(sock); });
    sock.on('error', () => { sockets.delete(sock); if (myRoom) rooms.get(myRoom)?.delete(sock); });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: `ws://127.0.0.1:${server.address().port}`,
        close: () => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(r); })
      });
    });
  });
}

const RELAY_TIMES = { ...TIMES, probe: 200, gatherRelay: 1000, reachRelay: 5000, relayConnect: 2000, relayRepeat: 400 };

const makeInit = (url, hand = null) => new Function(
  `window.blipNetRelays = [{ kind: 'ws', url: ${JSON.stringify(url)} }];` +
  `window.blipNetIceServers = [];` +
  (hand ? `sessionStorage.setItem('test-hand', ${JSON.stringify(JSON.stringify(hand))});` : '')
);

test('two devices pair over RelaySignal by 4-letter code without microphone or audio, exchange packets, and redial on drop', async (t) => {
  const relay = await startLocalRelay();
  t.after(() => relay.close());
  const r = await room(t, { times: RELAY_TIMES });
  const init = makeInit(relay.url);
  const host = await r.open('mode=relay&seat=1&code=ACDE&game=demo', { init });
  // Wait until host is waiting on the relay before guest joins.
  await host.waitForFunction(() => window.__signal.state === 'waiting', null, { timeout: 5000 });
  const guest = await r.open('mode=relay&seat=2&code=ACDE&game=demo', { init });

  await Promise.all([statusIs(host, 'playing', 10000), statusIs(guest, 'playing', 10000)]);
  // No microphone was ever asked for, and relay sockets closed once linked.
  assert.equal(await host.evaluate(() => window.__micAsks), 0);
  assert.equal(await guest.evaluate(() => window.__micAsks), 0);
  assert.equal(await host.evaluate(() => window.__signal.relays), 0);
  assert.equal(await guest.evaluate(() => window.__signal.relays), 0);

  // Both exchange packets over the WebRTC DataChannel.
  await Promise.all([host, guest].map((p, i) => p.waitForFunction((other) => window.__got.some((g) => g[0] === other), i === 0 ? 2 : 1, { timeout: 5000 })));

  // Drop the link: devices redial automatically over the relay and resume playing.
  await host.evaluate(() => window.__match.debug.drop());
  await host.waitForFunction(() => window.__statuses.includes('redialing'), null, { timeout: 5000 });
  await Promise.all([statusIs(host, 'playing', 10000), statusIs(guest, 'playing', 10000)]);
});

test('guest arriving before host pairs via knock as soon as host creates the room', async (t) => {
  const relay = await startLocalRelay();
  t.after(() => relay.close());
  const r = await room(t, { times: RELAY_TIMES });
  const init = makeInit(relay.url);
  const guest = await r.open('mode=relay&seat=2&code=FHJK&game=demo', { init });
  await guest.waitForFunction(() => window.__signal.state === 'waiting', null, { timeout: 5000 });
  const host = await r.open('mode=relay&seat=1&code=FHJK&game=demo', { init });
  await Promise.all([statusIs(host, 'playing', 10000), statusIs(guest, 'playing', 10000)]);
});

test('lobby lookup (game=any) finds the host\'s game from only the 4-letter code and hands off to the game page', async (t) => {
  const relay = await startLocalRelay();
  t.after(() => relay.close());
  const r = await room(t, { times: RELAY_TIMES });
  const init = makeInit(relay.url);
  const host = await r.open('mode=relay&seat=1&code=LMNP&game=warlock', { init });
  await host.waitForFunction(() => window.__signal.state === 'waiting', null, { timeout: 5000 });
  // Guest listens for any game on code LMNP.
  const lobby = await r.open('mode=relay&seat=2&code=LMNP&game=any', { init });
  await lobby.waitForFunction(() => window.__others.length > 0, null, { timeout: 5000 });
  const found = await lobby.evaluate(() => window.__others[0]);
  assert.equal(found.game, 'warlock');
  assert.equal(found.code, 'LMNP');

  // Guest opens warlock with the handed-off offer and links immediately.
  const guest = await r.open('mode=relay&seat=2&code=LMNP&game=warlock&hand=1', { init: makeInit(relay.url, found) });
  await Promise.all([statusIs(host, 'playing', 10000), statusIs(guest, 'playing', 10000)]);
  assert.equal(await guest.evaluate(() => window.__match.code), 'LMNP');
});

test('checkLobby reports ok against a live relay and norelay against an unreachable relay in Chromium', async (t) => {
  const relay = await startLocalRelay();
  t.after(() => relay.close());
  const r = await room(t, { times: RELAY_TIMES });
  const okPage = await r.open('mode=relay&seat=1&code=RTWX&game=demo', { init: makeInit(relay.url) });
  const okRes = await okPage.evaluate(() => BlipNet.checkLobby({ fresh: true }));
  assert.equal(okRes.ok, true);
  assert.equal(okRes.relay, true);

  const deadPage = await r.open('mode=relay&seat=1&code=YACD&game=demo', { init: makeInit('ws://127.0.0.1:1') });
  const deadRes = await deadPage.evaluate(() => BlipNet.checkLobby({ fresh: true }));
  assert.equal(deadRes.ok, false);
  assert.equal(deadRes.reason, 'norelay');
});

test('build mismatch and match.go() work over RelaySignal in Chromium', async (t) => {
  const relay = await startLocalRelay();
  t.after(() => relay.close());
  const r = await room(t, { times: RELAY_TIMES });
  const init = makeInit(relay.url);

  // Build mismatch
  const h1 = await r.open('mode=relay&seat=1&code=EFHJ&game=demo&build=v1', { init });
  const g1 = await r.open('mode=relay&seat=2&code=EFHJ&game=demo&build=v2', { init });
  await Promise.all([statusIs(h1, 'mismatch', 10000), statusIs(g1, 'mismatch', 10000)]);

  // Going on together (match.go)
  const h2 = await r.open('mode=relay&seat=1&code=KLMN&game=demo&build=v1', { init });
  const g2 = await r.open('mode=relay&seat=2&code=KLMN&game=demo&build=v1', { init });
  await Promise.all([statusIs(h2, 'playing', 10000), statusIs(g2, 'playing', 10000)]);
  await h2.evaluate(() => window.__match.go('kubo'));
  await g2.waitForFunction(() => window.__tickets.length === 1, null, { timeout: 5000 });
  const tkt = await g2.evaluate(() => window.__tickets[0]);
  assert.equal(tkt.to, 'kubo');
  assert.equal(tkt.seat, 2);
});

test('two guests racing for the same lobby code in Chromium: one wins and exchanges packets cleanly', async (t) => {
  const relay = await startLocalRelay();
  t.after(() => relay.close());
  const r = await room(t, { times: RELAY_TIMES });
  const init = makeInit(relay.url);
  const host = await r.open('mode=relay&seat=1&code=PRTW&game=demo', { init });
  await host.waitForFunction(() => window.__signal.state === 'waiting', null, { timeout: 5000 });
  const [g1, g2] = await Promise.all([
    r.open('mode=relay&seat=2&code=PRTW&game=demo', { init }),
    r.open('mode=relay&seat=2&code=PRTW&game=demo', { init }),
  ]);
  await statusIs(host, 'playing', 15000);
  const states = await Promise.all([g1, g2].map((p) => p.evaluate(() => window.__match.status)));
  assert.equal(states.filter((s) => s === 'playing').length, 1, `exactly one guest wins: ${JSON.stringify(states)}`);
  const winner = states[0] === 'playing' ? g1 : g2;
  await Promise.all([
    host.waitForFunction(() => window.__got.some((g) => g[0] === 2), null, { timeout: 5000 }),
    winner.waitForFunction(() => window.__got.some((g) => g[0] === 1), null, { timeout: 5000 }),
  ]);
});
