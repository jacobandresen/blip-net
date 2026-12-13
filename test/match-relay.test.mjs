// Full Match + RelaySignal state-machine integration tests using an in-memory WebRTC + WebSocket harness.
// Covers every handshake, error, retry, redial, hostile/mismatch, and go-together angle deterministically.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';

const relaySrc = readFileSync(new URL('../src/relay.js', import.meta.url), 'utf8');
const netSrc = readFileSync(new URL('../src/net.js', import.meta.url), 'utf8');

function createHarness(opts = {}) {
  const rooms = new Map();
  const peers = new Map(); // sdpToken -> FakePC
  let nextId = 1;
  const pcConfigs = [];

  class FakeWS {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      setTimeout(() => {
        if (opts.deadRelay) { this.readyState = 3; this.onerror?.(); return; }
        this.readyState = 1;
        this.onopen?.();
      }, 2);
    }
    send(raw) {
      if (this.readyState !== 1) return;
      const m = JSON.parse(raw);
      if (m.t === 'join') {
        this._room = m.room;
        if (!rooms.has(m.room)) rooms.set(m.room, new Set());
        rooms.get(m.room).add(this);
      } else if (m.t === 'msg') {
        for (const p of rooms.get(m.room) || []) {
          if (p !== this && p.readyState === 1) setTimeout(() => p.onmessage?.({ data: JSON.stringify({ room: m.room, msg: m.msg }) }), 2);
        }
      }
    }
    close() {
      this.readyState = 3;
      if (this._room) rooms.get(this._room)?.delete(this);
    }
  }

  class FakeDC {
    constructor(label, id) { this.label = label; this.id = id; this.readyState = 'connecting'; this.bufferedAmount = 0; this.binaryType = 'arraybuffer'; }
    send(data) {
      if (this.readyState !== 'open' || !this._peer || this._peer.readyState !== 'open') return;
      const copy = data instanceof Uint8Array ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) : data;
      setTimeout(() => { if (this._peer && this._peer.readyState === 'open') this._peer.onmessage?.({ data: copy }); }, 2);
    }
    close() {
      if (this.readyState === 'closed') return;
      this.readyState = 'closed';
      const p = this._peer;
      this._peer = null;
      if (p && p.readyState !== 'closed') { p.readyState = 'closed'; setTimeout(() => p.onclose?.(), 2); }
    }
  }

  class FakePC {
    constructor(cfg) {
      this.id = nextId++;
      this.cfg = cfg;
      pcConfigs.push(JSON.parse(JSON.stringify(cfg || null)));
      this.signalingState = 'stable';
      this.iceGatheringState = 'complete';
      this.connectionState = 'new';
      this.channels = new Map();
      this.closed = false;
      this._listeners = {};
    }
    addEventListener(k, fn) { (this._listeners[k] = this._listeners[k] || []).push(fn); }
    createDataChannel(label, o = {}) {
      const dc = new FakeDC(label, o.id ?? 0);
      this.channels.set(dc.id, dc);
      return dc;
    }
    async createOffer() {
      if (opts.failOffer) throw new Error('offer failed');
      return { type: 'offer', sdp: `v=0\r\na=pcid:${this.id}\r\na=candidate:1 1 udp 1 198.51.100.1 50000 typ srflx\r\n` };
    }
    async createAnswer() {
      if (opts.failAnswer) throw new Error('answer failed');
      return { type: 'answer', sdp: `v=0\r\na=pcid:${this.id}\r\na=candidate:1 1 udp 1 198.51.100.2 50001 typ srflx\r\n` };
    }
    async setLocalDescription(desc) {
      this.localDescription = desc;
      this.signalingState = desc.type === 'offer' ? 'have-local-offer' : 'stable';
      peers.set(this.id, this);
    }
    async setRemoteDescription(desc) {
      if (opts.failRemote) throw new Error('bad remote sdp');
      this.remoteDescription = desc;
      const m = /a=pcid:(\d+)/.exec(desc.sdp);
      this._remoteId = m ? Number(m[1]) : null;
      if (desc.type === 'offer') {
        this.signalingState = 'have-remote-offer';
      } else {
        this.signalingState = 'stable';
        // Answer arrived at offerer: connect or fail according to harness mode.
        const remote = peers.get(this._remoteId);
        if (remote && !this.closed && !remote.closed) this._pairWith(remote);
      }
    }
    _pairWith(other) {
      if (opts.silentIce) {
        // ICE packets go out, zero responses come back (firewalled/isolated network).
        this._stats = [{ type: 'candidate-pair', requestsSent: 6, responsesReceived: 0, requestsReceived: 0 }];
        other._stats = [{ type: 'candidate-pair', requestsSent: 6, responsesReceived: 0, requestsReceived: 0 }];
        return;
      }
      if (opts.failIce) {
        setTimeout(() => {
          if (!this.closed) { this.connectionState = 'failed'; this.onconnectionstatechange?.(); }
          if (!other.closed) { other.connectionState = 'failed'; other.onconnectionstatechange?.(); }
        }, 10);
        return;
      }
      setTimeout(() => {
        if (this.closed || other.closed) return;
        this.connectionState = other.connectionState = 'connected';
        this._stats = [{ type: 'candidate-pair', state: 'succeeded', nominated: true, currentRoundTripTime: 0.024 }];
        other._stats = [{ type: 'candidate-pair', state: 'succeeded', nominated: true, currentRoundTripTime: 0.024 }];
        this.onconnectionstatechange?.();
        other.onconnectionstatechange?.();
        for (const [id, dc] of this.channels) {
          const rdc = other.channels.get(id);
          if (!rdc) continue;
          dc._peer = rdc; rdc._peer = dc;
          dc.readyState = rdc.readyState = 'open';
          dc.onopen?.(); rdc.onopen?.();
        }
      }, 6);
    }
    async getStats() {
      const list = this._stats || [];
      return { forEach: (fn) => list.forEach(fn) };
    }
    close() {
      this.closed = true;
      this.connectionState = 'closed';
      for (const dc of this.channels.values()) dc.close();
      peers.delete(this.id);
    }
  }

  const times = {
    probe: 30, gather: 30, gatherRelay: 30, slow: 80, giveUp: 180, quiet: 120, gone: 250,
    redial: 50, beat: 25, leave: 1000, beepFor: 1000, heard: 5000, tries: 2, relayTries: 2,
    unheard: 160, answerAfter: 10, hint: 200, reach: 60, reachRelay: 60, relayConnect: 100, relayRepeat: 40,
    ...(opts.times || {})
  };
  const ctx = {
    TextEncoder, TextDecoder, crypto: webcrypto, setTimeout, clearTimeout, setInterval, clearInterval,
    URLSearchParams, Uint8Array, ArrayBuffer, Promise, Math, JSON, Set, Date, Object, Array, Number, String, Error,
    WebSocket: FakeWS, RTCPeerConnection: FakePC, blipNetTimes: times
  };
  ctx.globalThis = ctx;
  vm.runInNewContext(relaySrc, ctx);
  vm.runInNewContext(netSrc, ctx);
  return { net: ctx.BlipNet, pcConfigs };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(fn, ms = 1500) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return; await wait(10); }
  throw new Error('timed out waiting for condition');
}

test('Match + RelaySignal happy path: passes discovered ICE servers, pairs, exchanges packets, reports linkMs, closes relays, and handles bye', async () => {
  const { net, pcConfigs } = createHarness();
  const ice = [{ urls: 'stun:stun.cloudflare.com:3478' }, { urls: 'turn:openrelay.metered.ca:443', username: 'u', credential: 'p' }];
  const relays = [{ kind: 'ws', url: 'ws://local' }];
  const hostSt = [], guestSt = [];

  const hs = net.RelaySignal({ seat: 1, app: 'rally', code: 'ACDE', relays, iceServers: ice, probe: false });
  const gs = net.RelaySignal({ seat: 2, app: 'rally', code: 'ACDE', relays, iceServers: ice, probe: false });
  const host = net.Match({ seat: 1, app: 'rally', code: 'ACDE', build: 'v1', signal: hs, onStatus: (s) => hostSt.push(s) });
  const guest = net.Match({ seat: 2, app: 'rally', code: 'ACDE', build: 'v1', signal: gs, onStatus: (s) => guestSt.push(s) });

  await waitUntil(() => host.status === 'playing' && guest.status === 'playing');
  assert.equal(hs.relays, 0, 'host closed signaling sockets once playing');
  assert.equal(gs.relays, 0, 'guest closed signaling sockets once playing');
  assert.equal(host.iceServers.length, 2);
  assert.ok(pcConfigs.every((c) => c.iceServers.length === 2), 'both peer connections got discovered ICE servers');
  assert.equal(await host.linkMs(), 24);
  assert.equal(host.busy(), true);

  // Bidirectional gameplay packets.
  host.send(Uint8Array.of(1, 2, 3));
  guest.send(Uint8Array.of(9, 8, 7));
  await waitUntil(() => host.recv() && guest.recv());

  // Guest closes -> sends bye -> host sees 'left'.
  guest.close();
  await waitUntil(() => host.status === 'left');
  assert.equal(host.busy(), false);
  host.close();
});

test('Match with BeepSignal stays strictly server-free (iceServers: [])', async () => {
  const { net, pcConfigs } = createHarness();
  const dummyBeep = { state: 'idle', start() {}, send() {}, quiet() {}, wake() {}, close() {} };
  const m = net.Match({ seat: 1, app: 'rally', code: 'ACDE', build: 'v1', signal: dummyBeep });
  await waitUntil(() => pcConfigs.length > 0);
  assert.deepEqual(pcConfigs[0], { iceServers: [] });
  assert.equal(m.iceServers.length, 0);
  m.close();
});

test('Match reports blocked (webrtc) immediately when createOffer fails instead of hanging', async () => {
  const { net } = createHarness({ failOffer: true });
  const relays = [{ kind: 'ws', url: 'ws://local' }];
  const hs = net.RelaySignal({ seat: 1, app: 'rally', code: 'ACDE', relays, iceServers: [], probe: false });
  const host = net.Match({ seat: 1, app: 'rally', code: 'ACDE', build: 'v1', signal: hs });
  await waitUntil(() => host.status === 'blocked');
  assert.equal(host.why, 'webrtc');
  host.close();
});

test('Match reports blocked (relay) promptly on both host and guest when ICE gets no responses or fails repeatedly', async () => {
  // Case A: ICE checks sent, zero responses (firewalled / strict isolated Wi-Fi without working TURN).
  const h1 = createHarness({ silentIce: true });
  const relays = [{ kind: 'ws', url: 'ws://local' }];
  const host1 = h1.net.Match({ seat: 1, app: 'rally', code: 'ACDE', build: 'v1',
    signal: h1.net.RelaySignal({ seat: 1, app: 'rally', code: 'ACDE', relays, iceServers: [], probe: false }) });
  const guest1 = h1.net.Match({ seat: 2, app: 'rally', code: 'ACDE', build: 'v1',
    signal: h1.net.RelaySignal({ seat: 2, app: 'rally', code: 'ACDE', relays, iceServers: [], probe: false }) });
  await waitUntil(() => host1.status === 'blocked' && guest1.status === 'blocked');
  assert.equal(host1.why, 'relay');
  assert.equal(guest1.why, 'relay');

  // Case B: WebRTC connectionState transitions to 'failed' repeatedly -> caps at relayTries (2) for both host & guest!
  const h2 = createHarness({ failIce: true });
  const host2 = h2.net.Match({ seat: 1, app: 'rally', code: 'FHJK', build: 'v1',
    signal: h2.net.RelaySignal({ seat: 1, app: 'rally', code: 'FHJK', relays, iceServers: [], probe: false }) });
  const guest2 = h2.net.Match({ seat: 2, app: 'rally', code: 'FHJK', build: 'v1',
    signal: h2.net.RelaySignal({ seat: 2, app: 'rally', code: 'FHJK', relays, iceServers: [], probe: false }) });
  await waitUntil(() => host2.status === 'blocked' && guest2.status === 'blocked');
  assert.equal(host2.why, 'relay');
  assert.equal(guest2.why, 'relay');
});

test('Match detects build mismatch, recovers from mid-game drop via redial, rejects reloaded peer as busy, and supports match.go()', async () => {
  const relays = [{ kind: 'ws', url: 'ws://local' }];

  // 1. Build mismatch
  const hm = createHarness();
  const m1 = hm.net.Match({ seat: 1, app: 'rally', code: 'ACDE', build: 'build-A',
    signal: hm.net.RelaySignal({ seat: 1, app: 'rally', code: 'ACDE', relays, iceServers: [], probe: false }) });
  const m2 = hm.net.Match({ seat: 2, app: 'rally', code: 'ACDE', build: 'build-B',
    signal: hm.net.RelaySignal({ seat: 2, app: 'rally', code: 'ACDE', relays, iceServers: [], probe: false }) });
  await waitUntil(() => m1.status === 'mismatch' && m2.status === 'mismatch');

  // 2. Mid-game drop -> redial over relays -> playing again -> match.go('kubo')
  const hr = createHarness();
  const hTickets = [], gTickets = [], hLog = [];
  const host = hr.net.Match({ seat: 1, app: 'rally', code: 'LMNP', build: 'v1',
    signal: hr.net.RelaySignal({ seat: 1, app: 'rally', code: 'LMNP', relays, iceServers: [], probe: false }),
    onStatus: (s) => hLog.push(s), onGo: (t) => hTickets.push(t) });
  const guest = hr.net.Match({ seat: 2, app: 'rally', code: 'LMNP', build: 'v1',
    signal: hr.net.RelaySignal({ seat: 2, app: 'rally', code: 'LMNP', relays, iceServers: [], probe: false }),
    onGo: (t) => gTickets.push(t) });
  await waitUntil(() => host.status === 'playing' && guest.status === 'playing');

  host.debug.drop();
  await waitUntil(() => hLog.includes('redialing'));
  await waitUntil(() => host.status === 'playing' && guest.status === 'playing');

  // Go on together to 'kubo'
  const ticket = host.go('kubo');
  assert.ok(ticket && ticket.to === 'kubo');
  await waitUntil(() => hTickets.length === 1 && gTickets.length === 1);
  assert.equal(gTickets[0].to, 'kubo');
  assert.equal(gTickets[0].code, hTickets[0].code);
  assert.equal(gTickets[0].seat, 2);
  host.close();
  guest.close();

  // 3. Reloaded guest tries to rejoin existing host mid-redial -> told 'busy' (nope)
  const hb = createHarness();
  const hStay = hb.net.Match({ seat: 1, app: 'rally', code: 'RTWX', build: 'v1',
    signal: hb.net.RelaySignal({ seat: 1, app: 'rally', code: 'RTWX', relays, iceServers: [], probe: false }) });
  const gOrig = hb.net.Match({ seat: 2, app: 'rally', code: 'RTWX', build: 'v1',
    signal: hb.net.RelaySignal({ seat: 2, app: 'rally', code: 'RTWX', relays, iceServers: [], probe: false }) });
  await waitUntil(() => hStay.status === 'playing' && gOrig.status === 'playing');
  // Original guest disappears silently (no bye) while host drops and redials.
  gOrig.debug.pc().close();
  gOrig.debug.signal().close();
  hStay.debug.drop();
  const gReloaded = hb.net.Match({ seat: 2, app: 'rally', code: 'RTWX', build: 'v1',
    signal: hb.net.RelaySignal({ seat: 2, app: 'rally', code: 'RTWX', relays, iceServers: [], probe: false }) });
  await waitUntil(() => gReloaded.status === 'busy');
  assert.notEqual(hStay.status, 'busy', 'original host stays waiting for original partner');
  hStay.close();
  gOrig.close();
  gReloaded.close();
});
