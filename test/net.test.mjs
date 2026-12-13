// The pure parts of src/net.js without a browser: table codes, seeds, the statuses, the wasm bridge, and no server.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';

const source = readFileSync(new URL('../src/net.js', import.meta.url), 'utf8');
const context = { TextEncoder, TextDecoder, crypto: webcrypto, setTimeout, clearTimeout, setInterval, clearInterval,
  URLSearchParams, Uint8Array, Promise, Math, JSON, Set, Date, Object, Array, Number, String, Error };
context.globalThis = context;
vm.runInNewContext(source, context);
const net = context.BlipNet;

test('table codes use only letters that cannot be misread', () => {
  const seen = new Set();
  for (let i = 0; i < 2000; i++) {
    const code = net.tableCode();
    assert.match(code, /^[ACDEFHJKLMNPRTWXY]{4}$/);
    assert.ok(net.validCode(code));
    seen.add(code);
  }
  assert.ok(seen.size > 1900, 'codes repeat too often');
  assert.ok(net.validCode(net.tableCode(() => 0.9999999999)));
  assert.ok(net.validCode(net.tableCode(net.cryptoRandom)));
  for (const bad of ['', 'ABCD', 'acde', 'ACDEF', 'AC0E', null, 7, 'ACD ']) assert.equal(net.validCode(bad), false, String(bad));
});

test('both devices derive the same seed from the code, and codes differ', () => {
  assert.equal(net.seedFor('ACDE'), net.seedFor('ACDE'));
  assert.notEqual(net.seedFor('ACDE'), net.seedFor('ACDF'));
  assert.ok(Number.isInteger(net.seedFor('YYYY')) && net.seedFor('YYYY') >= 0 && net.seedFor('YYYY') < 2 ** 32);
});

test('the ends of a match are the ones that leave, and the waits are all there', () => {
  assert.deepEqual(Object.keys(net.ENDS).sort(), ['blocked', 'busy', 'desync', 'left', 'mismatch', 'unheard']);
  for (const k of ['gather', 'slow', 'giveUp', 'quiet', 'gone', 'redial', 'beat', 'leave', 'beepFor', 'heard', 'tries', 'unheard', 'answerAfter', 'hint', 'reach'])
    assert.ok(net.T[k] > 0, k);
});

test('the page can shorten the waits before the script loads', () => {
  const c = { ...context, blipNetTimes: { gather: 5 } };
  c.globalThis = c;
  vm.runInNewContext(source, c);
  assert.equal(c.BlipNet.T.gather, 5);
  assert.equal(c.BlipNet.T.slow, net.T.slow);
});

test('plug gives a game its five calls, with no match and with one', () => {
  const env = {};
  net.plug(env, null);
  assert.equal(env.blip_net_seat(), 0);
  assert.equal(env.blip_net_seed(), 0);
  assert.equal(env.blip_net_recv(0, 16), 0);
  env.blip_net_send(0, 0); env.blip_net_report(1, 2, 3);   // nothing to do, nothing thrown
  const memory = { buffer: new ArrayBuffer(64) }, sent = [], reports = [], inbox = [Uint8Array.of(7, 8, 9), Uint8Array.of(1, 2, 3, 4, 5)];
  const match = { seat: 2, seed: 99, send: (b) => sent.push(Array.from(b)), recv: () => inbox.shift() || null, report: (...a) => reports.push(a) };
  let current = null;
  net.plug(env, () => current, () => memory);
  assert.equal(env.blip_net_seat(), 0, 'no match yet');
  current = match;
  assert.equal(env.blip_net_seat(), 2);
  assert.equal(env.blip_net_seed(), 99);
  new Uint8Array(memory.buffer).set([4, 5, 6], 10);
  env.blip_net_send(10, 3);
  assert.deepEqual(sent, [[4, 5, 6]]);
  assert.equal(env.blip_net_recv(20, 16), 3);
  assert.deepEqual(Array.from(new Uint8Array(memory.buffer, 20, 3)), [7, 8, 9]);
  assert.equal(env.blip_net_recv(20, 4), 0, 'a packet larger than the room is dropped');
  env.blip_net_report(3, 1, 2);
  assert.deepEqual(reports, [[3, 1, 2]]);
});

test('no server anywhere: no broker, STUN, TURN or socket, and no request at all', () => {
  for (const f of ['net.js', 'beep.js']) {
    const text = readFileSync(new URL('../src/' + f, import.meta.url), 'utf8');
    const hit = text.match(/['"`](?:stun|turns?):|wss?:\/\/|mqtt|new WebSocket|fetch\(|XMLHttpRequest/i);
    assert.equal(hit && hit[0], null, f);
  }
  assert.match(source, /iceServers: \[\]/);
});

test('the built file is the three sources, in order', () => {
  const dist = readFileSync(new URL('../dist/blip-net.js', import.meta.url), 'utf8');
  const beep = readFileSync(new URL('../src/beep.js', import.meta.url), 'utf8');
  const relay = readFileSync(new URL('../src/relay.js', import.meta.url), 'utf8');
  assert.equal(dist, beep + '\n' + relay + '\n' + source, 'run npm run build');
});

test('two devices are told apart from two networks by their addresses', () => {
  const sdp = (...ips) => ips.map((ip, i) => `a=candidate:${i} 1 udp 2122260223 ${ip} 5${i}000 typ host generation 0`).join('\r\n');
  assert.equal(net.apartWhy(sdp('192.168.1.20'), sdp('192.168.1.31')), 'apart');
  assert.equal(net.apartWhy(sdp('192.168.1.20', '10.0.0.4'), sdp('10.0.0.9')), 'apart', 'any network in common');
  assert.equal(net.apartWhy(sdp('192.168.1.20'), sdp('172.20.10.2')), 'networks');
  assert.equal(net.apartWhy(sdp('172.20.10.2'), sdp('172.20.10.3')), 'apart', 'one hotspot');
  assert.equal(net.apartWhy('a=candidate:0 1 udp 1 4f3c-11.local 50000 typ host', sdp('192.168.1.2')), 'apart', 'a hidden name: unknown, one network');
  assert.equal(net.apartWhy('', ''), 'apart');
  // IPv6-only networks: one /64 is one network, whatever the rest of the address; link-local says nothing.
  assert.equal(net.apartWhy(sdp('2001:db8:1:2::10'), sdp('2001:db8:1:2:aaaa:bbbb:cccc:dddd')), 'apart');
  assert.equal(net.apartWhy(sdp('2001:db8:1:2::10'), sdp('2001:db8:1:3::10')), 'networks');
  assert.equal(net.apartWhy(sdp('2001:DB8:0001:0002::10'), sdp('2001:db8:1:2::99')), 'apart', 'written differently, one prefix');
  assert.equal(net.apartWhy(sdp('fe80::1'), sdp('fe80::2')), 'apart', 'link-local only: unknown');
  assert.equal(net.apartWhy(sdp('fe80::1', '2001:db8:1:2::1'), sdp('fe80::2', '2001:db8:9:9::1')), 'networks', 'link-local is not a network in common');
  assert.equal(net.apartWhy(sdp('fd00:1:2:3::5'), sdp('fd00:1:2:3::6')), 'apart', 'a ULA network');
  assert.equal(net.apartWhy(sdp('192.168.1.2', '2001:db8:1:2::1'), sdp('10.0.0.2', '2001:db8:1:2::7')), 'apart', 'dual-stack: the IPv6 network in common');
  assert.equal(net.apartWhy(null, undefined), 'apart');
});

test('a ticket for the next page is kept across the navigation, for that page, once, while fresh', () => {
  const store = new Map();
  const c = { ...context, sessionStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) } };
  c.globalThis = c;
  vm.runInNewContext(source, c);
  const f = c.BlipNet.follow, now = Date.now();
  f.save({ to: 'kubo', code: 'ACDE', seat: 2, game: 'demo', at: now });
  assert.equal(f.take('rally'), null, 'another page');
  assert.equal(f.take('kubo'), null, 'used up by the wrong page');
  f.save({ to: 'kubo', code: 'ACDE', seat: 2, game: 'demo', at: now });
  assert.equal(f.take('kubo').seat, 2);
  assert.equal(f.take('kubo'), null, 'once');
  for (const bad of [{ to: 'kubo', code: 'ACDE', seat: 2, at: now - c.BlipNet.T.heard - 1 }, { to: 'kubo', code: 'abcd', seat: 2, at: now },
    { to: 'kubo', code: 'ACDE', seat: 0, at: now }, { to: 'kubo', code: 'ACDE', seat: 2 }]) {
    f.save(bad);
    assert.equal(f.take('kubo'), null, JSON.stringify(bad));
  }
  store.set('blip-net-follow', '{broken');
  assert.equal(f.take('kubo'), null);
  // No storage at all (a private window that refuses it): nothing kept, nothing thrown.
  const bare = { ...context, sessionStorage: { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); }, removeItem() {} } };
  bare.globalThis = bare;
  vm.runInNewContext(source, bare);
  bare.BlipNet.follow.save({ to: 'kubo' });
  assert.equal(bare.BlipNet.follow.take('kubo'), null);
});

test('an IPv6-only device is on a network: the Wi-Fi check counts its addresses', async () => {
  // wifiCheck with a stand-in RTCPeerConnection whose description names only IPv6 host addresses.
  const v6only = 'v=0\r\na=candidate:1 1 udp 2122262783 2001:db8:1:2::10 50000 typ host generation 0\r\na=candidate:2 1 udp 2122262783 2001:db8:1:2:abcd::1 50001 typ host generation 0\r\n';
  const c = { ...context, RTCPeerConnection: function () {
    return { createDataChannel() {}, createOffer: async () => ({}), setLocalDescription: async () => {}, iceGatheringState: 'complete',
      localDescription: { sdp: v6only }, close() {}, addEventListener() {} };
  } };
  c.globalThis = c;
  vm.runInNewContext(source, c);
  assert.equal(await c.BlipNet.wifiCheck(), 2);
});
