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
  for (const k of ['gather', 'slow', 'giveUp', 'quiet', 'gone', 'redial', 'beat', 'leave', 'beepFor', 'heard', 'tries', 'unheard', 'answerAfter', 'hint'])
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

test('the built file is the two sources, in order', () => {
  const dist = readFileSync(new URL('../dist/blip-net.js', import.meta.url), 'utf8');
  const beep = readFileSync(new URL('../src/beep.js', import.meta.url), 'utf8');
  assert.equal(dist, beep + '\n' + source, 'run npm run build');
});
