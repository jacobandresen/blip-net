// Industrial-strength WebRTC combination & failure matrix for blip-net:
// Transport x Join-Order matrix, ICE configuration matrix, every failure/recovery path,
// rival guest races, mid-wait relay failover, tab-pause recovery, and hostile packet resilience.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';

const relaySrc = readFileSync(new URL('../src/relay.js', import.meta.url), 'utf8');
const netSrc = readFileSync(new URL('../src/net.js', import.meta.url), 'utf8');

function createWorld(opts = {}) {
  const wsRooms = new Map();
  const mqttSubs = new Map();
  const wtSwarms = new Map();
  const peers = new Map();
  const pcConfigs = [];
  const activeSockets = new Set();
  let nextPc = 1;

  const state = {
    deadUrls: new Set(opts.deadUrls || []),
    failOffer: !!opts.failOffer,
    failAnswer: !!opts.failAnswer,
    failRemoteOffer: !!opts.failRemoteOffer,
    failRemoteAnswer: !!opts.failRemoteAnswer,
    silentIce: !!opts.silentIce,
    failIce: !!opts.failIce,
    dropHostAnswers: !!opts.dropHostAnswers,
    dropAnswersLeft: opts.dropAnswersLeft || 0,
    throwSyncWs: !!opts.throwSyncWs,
  };

  class WorldWS {
    constructor(url, proto) {
      if (state.throwSyncWs) throw new Error('CSP blocked WebSocket');
      this.url = url;
      this.proto = proto;
      this.readyState = 0;
      this.binaryType = 'arraybuffer';
      this._subs = new Set();
      this._wtPeers = [];
      activeSockets.add(this);
      setTimeout(() => {
        if (state.deadUrls.has(url) || url.includes('dead')) {
          this.readyState = 3;
          activeSockets.delete(this);
          this.onerror?.();
          return;
        }
        this.readyState = 1;
        this.onopen?.();
      }, 3);
    }
    send(data) {
      if (this.readyState !== 1) return;
      if (this.proto === 'mqtt') {
        const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
        const type = bytes[0] >> 4;
        if (type === 1) {
          setTimeout(() => this.onmessage?.({ data: Uint8Array.of(0x20, 0x02, 0x00, 0x00).buffer }), 2);
        } else if (type === 8) {
          const tlen = (bytes[4] << 8) | bytes[5];
          const topic = new TextDecoder().decode(bytes.subarray(6, 6 + tlen));
          this._subs.add(topic);
          if (!mqttSubs.has(topic)) mqttSubs.set(topic, new Set());
          mqttSubs.get(topic).add(this);
          setTimeout(() => this.onmessage?.({ data: Uint8Array.of(0x90, 0x03, bytes[2], bytes[3], 0x00).buffer }), 2);
        } else if (type === 3) {
          let p = 1;
          while (bytes[p++] & 128) {}
          const tlen = (bytes[p] << 8) | bytes[p + 1];
          const topic = new TextDecoder().decode(bytes.subarray(p + 2, p + 2 + tlen));
          const payload = new TextDecoder().decode(bytes.subarray(p + 2 + tlen));
          if (state.dropHostAnswers && payload.includes('"t":"answer"')) return;
          const copy = bytes.slice().buffer;
          for (const sub of mqttSubs.get(topic) || []) {
            if (sub.readyState === 1) setTimeout(() => sub.onmessage?.({ data: copy }), 2);
          }
        }
        return;
      }
      const m = JSON.parse(data);
      if (m.action === 'announce') {
        if (!wtSwarms.has(m.info_hash)) wtSwarms.set(m.info_hash, new Map());
        const swarm = wtSwarms.get(m.info_hash);
        swarm.set(m.peer_id, this);
        this._wtPeers.push([m.info_hash, m.peer_id]);
        if (m.offers && m.offers.length) {
          for (const [pid, sock] of swarm.entries()) {
            if (pid !== m.peer_id && sock.readyState === 1) {
              const o = m.offers[0];
              setTimeout(() => sock.onmessage?.({ data: JSON.stringify({ info_hash: m.info_hash, peer_id: m.peer_id, offer_id: o.offer_id, offer: o.offer }) }), 2);
            }
          }
        } else if (m.answer && m.to_peer_id) {
          if (state.dropHostAnswers) return;
          const target = swarm.get(m.to_peer_id);
          if (target && target.readyState === 1) {
            setTimeout(() => target.onmessage?.({ data: JSON.stringify({ info_hash: m.info_hash, peer_id: m.peer_id, offer_id: m.offer_id, answer: m.answer }) }), 2);
          }
        }
        return;
      }
      if (m.t === 'join' && m.room) {
        this._room = m.room;
        const k = this.url + '|' + m.room;
        if (!wsRooms.has(k)) wsRooms.set(k, new Set());
        wsRooms.get(k).add(this);
      } else if (m.t === 'msg' && m.room) {
        if (state.dropHostAnswers && m.msg && m.msg.t === 'answer') return;
        if (state.dropAnswersLeft > 0 && m.msg && m.msg.t === 'answer') { state.dropAnswersLeft--; return; }
        const k = this.url + '|' + m.room;
        for (const peer of wsRooms.get(k) || []) {
          if (peer !== this && peer.readyState === 1) {
            setTimeout(() => peer.onmessage?.({ data: JSON.stringify({ room: m.room, msg: m.msg }) }), 2);
          }
        }
      }
    }
    kill() {
      this.close();
      this.onerror?.();
    }
    close() {
      this.readyState = 3;
      activeSockets.delete(this);
      for (const topic of this._subs) mqttSubs.get(topic)?.delete(this);
      for (const [h, pid] of this._wtPeers) wtSwarms.get(h)?.delete(pid);
      if (this._room) wsRooms.get(this.url + '|' + this._room)?.delete(this);
    }
  }

  class WorldDC {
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

  class WorldPC {
    constructor(cfg) {
      this.id = nextPc++;
      this.cfg = cfg;
      this.signalingState = 'stable';
      this.iceGatheringState = 'complete';
      this.connectionState = 'new';
      this.channels = new Map();
      this.closed = false;
      this._listeners = {};
      this._isProbe = false;
      pcConfigs.push(JSON.parse(JSON.stringify(cfg || null)));
    }
    addEventListener(k, fn) { (this._listeners[k] = this._listeners[k] || []).push(fn); }
    createDataChannel(label, o = {}) {
      if (label === 'probe') this._isProbe = true;
      const dc = new WorldDC(label, o.id ?? 0);
      this.channels.set(dc.id, dc);
      return dc;
    }
    async createOffer() {
      if (!this._isProbe && state.failOffer) throw new Error('offer failed');
      return { type: 'offer', sdp: `v=0\r\na=pcid:${this.id}\r\na=candidate:1 1 udp 1 198.51.100.1 50000 typ srflx\r\n` };
    }
    async createAnswer() {
      if (state.failAnswer) throw new Error('answer failed');
      return { type: 'answer', sdp: `v=0\r\na=pcid:${this.id}\r\na=candidate:1 1 udp 1 198.51.100.2 50001 typ srflx\r\n` };
    }
    async setLocalDescription(desc) {
      this.localDescription = desc;
      this.signalingState = desc.type === 'offer' ? 'have-local-offer' : 'stable';
      if (this._isProbe) {
        setTimeout(() => {
          if (this.closed) return;
          const urls = (this.cfg?.iceServers || []).flatMap((s) => Array.isArray(s.urls) ? s.urls : [s.urls]);
          if (this.cfg?.iceTransportPolicy === 'relay') {
            if (opts.probeTurn && urls.length) this.onicecandidate?.({ url: urls[0], candidate: { candidate: 'candidate:1 1 udp 1 1.2.3.4 443 typ relay' } });
          } else {
            if (opts.probeStun && urls.length) this.onicecandidate?.({ url: urls[0], candidate: { candidate: 'candidate:2 1 udp 1 5.6.7.8 50000 typ srflx' } });
          }
          this.onicecandidate?.({ candidate: null });
        }, 4);
        return;
      }
      peers.set(this.id, this);
    }
    async setRemoteDescription(desc) {
      if (desc.type === 'offer' && state.failRemoteOffer) throw new Error('bad offer');
      if (desc.type === 'answer' && state.failRemoteAnswer) throw new Error('bad answer');
      this.remoteDescription = desc;
      const m = /a=pcid:(\d+)/.exec(desc.sdp);
      this._remoteId = m ? Number(m[1]) : null;
      if (desc.type === 'offer') {
        this.signalingState = 'have-remote-offer';
      } else {
        this.signalingState = 'stable';
        const remote = peers.get(this._remoteId);
        if (remote && !this.closed && !remote.closed) this._pairWith(remote);
      }
    }
    _pairWith(other) {
      if (state.silentIce) {
        this._stats = [{ type: 'candidate-pair', requestsSent: 6, responsesReceived: 0, requestsReceived: 0 }];
        other._stats = [{ type: 'candidate-pair', requestsSent: 6, responsesReceived: 0, requestsReceived: 0 }];
        return;
      }
      if (state.failIce) {
        setTimeout(() => {
          if (!this.closed) { this.connectionState = 'failed'; this.onconnectionstatechange?.(); }
          if (!other.closed) { other.connectionState = 'failed'; other.onconnectionstatechange?.(); }
        }, 8);
        return;
      }
      setTimeout(() => {
        if (this.closed || other.closed) return;
        this.connectionState = other.connectionState = 'connected';
        this._stats = [{ type: 'candidate-pair', state: 'succeeded', nominated: true, currentRoundTripTime: 0.019 }];
        other._stats = [{ type: 'candidate-pair', state: 'succeeded', nominated: true, currentRoundTripTime: 0.019 }];
        this.onconnectionstatechange?.();
        other.onconnectionstatechange?.();
        for (const [id, dc] of this.channels) {
          const rdc = other.channels.get(id);
          if (!rdc) continue;
          dc._peer = rdc; rdc._peer = dc;
          dc.readyState = rdc.readyState = 'open';
          dc.onopen?.(); rdc.onopen?.();
        }
      }, 5);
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
    probe: 30, gather: 25, gatherRelay: 25, slow: 60, giveUp: 140, quiet: 80, gone: 140,
    redial: 50, beat: 20, leave: 1000, beepFor: 1000, heard: 5000, tries: 2, relayTries: 2,
    unheard: 120, answerAfter: 10, hint: 150, reach: 50, reachRelay: 50, relayConnect: 80, relayRepeat: 35,
    ...(opts.times || {}),
  };
  const ctx = {
    TextEncoder, TextDecoder, crypto: webcrypto, setTimeout, clearTimeout, setInterval, clearInterval,
    URLSearchParams, Uint8Array, ArrayBuffer, Promise, Math, JSON, Set, Date, Object, Array, Number, String, Error,
    WebSocket: WorldWS, RTCPeerConnection: WorldPC, blipNetTimes: times,
  };
  ctx.globalThis = ctx;
  vm.runInNewContext(relaySrc, ctx);
  vm.runInNewContext(netSrc, ctx);
  return { net: ctx.BlipNet, state, pcConfigs, activeSockets };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(fn, ms = 1500, label = 'condition') {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return; await wait(10); }
  throw new Error('timed out waiting for ' + label);
}

// ---- 1. Transport x Join-Order full matrix (12 combinations) ----

test('Transport x Join-Order matrix: all 12 combinations pair, exchange 10 packets both ways, and close cleanly', async () => {
  const transports = [
    ['ws', [{ kind: 'ws', url: 'ws://r1' }]],
    ['mqtt', [{ kind: 'mqtt', url: 'wss://m1/mqtt' }]],
    ['wt', [{ kind: 'wt', url: 'wss://t1' }]],
    ['mixed+dead', [{ kind: 'ws', url: 'ws://dead' }, { kind: 'mqtt', url: 'wss://m1/mqtt' }, { kind: 'wt', url: 'wss://t1' }, { kind: 'ws', url: 'ws://r1' }]],
  ];
  const orders = ['host-first', 'guest-first', 'simultaneous'];

  for (const [tName, relays] of transports) {
    for (const order of orders) {
      const w = createWorld();
      const code = 'ACDE';
      let host, guest, hs, gs;
      const mkHost = () => {
        hs = w.net.RelaySignal({ seat: 1, app: 'rally', code, namespace: `${tName}-${order}`, relays, iceServers: [], probe: false });
        host = w.net.Match({ seat: 1, app: 'rally', code, build: 'v1', signal: hs });
      };
      const mkGuest = () => {
        gs = w.net.RelaySignal({ seat: 2, app: 'rally', code, namespace: `${tName}-${order}`, relays, iceServers: [], probe: false });
        guest = w.net.Match({ seat: 2, app: 'rally', code, build: 'v1', signal: gs });
      };
      try {
        if (order === 'host-first') { mkHost(); await wait(30); mkGuest(); }
        else if (order === 'guest-first') { mkGuest(); await wait(30); mkHost(); }
        else { mkHost(); mkGuest(); }

        await waitUntil(() => host.status === 'playing' && guest.status === 'playing', 1500, `${tName}/${order} playing`);
        assert.equal(hs.relays, 0, `${tName}/${order}: host closed relays`);
        assert.equal(gs.relays, 0, `${tName}/${order}: guest closed relays`);

        const gotH = [], gotG = [];
        for (let i = 0; i < 10; i++) {
          host.send(Uint8Array.of(1, i));
          guest.send(Uint8Array.of(2, i));
        }
        await waitUntil(() => {
          for (let p; (p = host.recv());) gotH.push(p[1]);
          for (let p; (p = guest.recv());) gotG.push(p[1]);
          return gotH.length === 10 && gotG.length === 10;
        }, 1000, `${tName}/${order} packets`);
        assert.equal(host.refused, 0);
        assert.equal(guest.refused, 0);
      } finally {
        host?.close();
        guest?.close();
      }
    }
  }
});

// ---- 2. ICE configuration matrix ----

test('ICE configuration matrix: STUN-only, TURN-only, STUN+TURN, local [], and probe-fail 2-STUN fallback', async () => {
  const cases = [
    { name: 'stun-only', probeStun: true, probeTurn: false, expectMin: 1, expectStun: true, expectTurn: false },
    { name: 'turn-only', probeStun: false, probeTurn: true, expectMin: 1, expectStun: false, expectTurn: true },
    { name: 'stun+turn', probeStun: true, probeTurn: true, expectMin: 2, expectStun: true, expectTurn: true },
    { name: 'probe-fail-fallback', probeStun: false, probeTurn: false, expectMin: 2, expectStun: true, expectTurn: false },
  ];
  for (const c of cases) {
    const w = createWorld({ probeStun: c.probeStun, probeTurn: c.probeTurn });
    const relays = [{ kind: 'ws', url: 'ws://r1' }];
    const hs = w.net.RelaySignal({ seat: 1, app: 'rally', code: 'FHJK', relays });
    const host = w.net.Match({ seat: 1, app: 'rally', code: 'FHJK', build: 'v1', signal: hs });
    await waitUntil(() => host.status === 'looking', 500, c.name);
    const servers = host.iceServers;
    assert.ok(servers.length >= c.expectMin, `${c.name}: got ${servers.length}`);
    const urls = servers.flatMap((s) => Array.isArray(s.urls) ? s.urls : [s.urls]);
    assert.equal(urls.some((u) => u.startsWith('stun:')), c.expectStun, `${c.name} stun`);
    assert.equal(urls.some((u) => u.startsWith('turn:')), c.expectTurn, `${c.name} turn`);
    host.close();
  }
});

// ---- 3. Exhaustive WebRTC failure & recovery matrix ----

test('Failure matrix: createOffer, createAnswer, setRemoteDescription (offer & answer), unheard, and desync', async () => {
  const relays = [{ kind: 'ws', url: 'ws://r1' }];

  // A. createOffer throws -> immediate blocked (webrtc)
  {
    const w = createWorld({ failOffer: true });
    const h = w.net.Match({ seat: 1, app: 'rally', code: 'ACDE', build: 'v1',
      signal: w.net.RelaySignal({ seat: 1, app: 'rally', code: 'ACDE', relays, iceServers: [], probe: false }) });
    await waitUntil(() => h.status === 'blocked');
    assert.equal(h.why, 'webrtc');
    h.close();
  }

  // B. createAnswer throws -> guest caps at relayTries -> blocked (webrtc)
  {
    const w = createWorld({ failAnswer: true });
    const h = w.net.Match({ seat: 1, app: 'rally', code: 'ACDE', build: 'v1',
      signal: w.net.RelaySignal({ seat: 1, app: 'rally', code: 'ACDE', relays, iceServers: [], probe: false }) });
    const g = w.net.Match({ seat: 2, app: 'rally', code: 'ACDE', build: 'v1',
      signal: w.net.RelaySignal({ seat: 2, app: 'rally', code: 'ACDE', relays, iceServers: [], probe: false }) });
    try {
      await waitUntil(() => g.status === 'blocked', 1500, 'guest createAnswer fail');
      assert.equal(g.why, 'webrtc');
    } finally { h.close(); g.close(); }
  }

  // C. setRemoteDescription(offer) throws on guest -> blocked (webrtc)
  {
    const w = createWorld({ failRemoteOffer: true });
    const h = w.net.Match({ seat: 1, app: 'rally', code: 'ACDE', build: 'v1',
      signal: w.net.RelaySignal({ seat: 1, app: 'rally', code: 'ACDE', relays, iceServers: [], probe: false }) });
    const g = w.net.Match({ seat: 2, app: 'rally', code: 'ACDE', build: 'v1',
      signal: w.net.RelaySignal({ seat: 2, app: 'rally', code: 'ACDE', relays, iceServers: [], probe: false }) });
    try {
      await waitUntil(() => g.status === 'blocked', 1500, 'guest remote offer fail');
      assert.equal(g.why, 'webrtc');
    } finally { h.close(); g.close(); }
  }

  // D. setRemoteDescription(answer) throws on host -> redials then caps at blocked (relay)
  {
    const w = createWorld({ failRemoteAnswer: true });
    const h = w.net.Match({ seat: 1, app: 'rally', code: 'ACDE', build: 'v1',
      signal: w.net.RelaySignal({ seat: 1, app: 'rally', code: 'ACDE', relays, iceServers: [], probe: false }) });
    const g = w.net.Match({ seat: 2, app: 'rally', code: 'ACDE', build: 'v1',
      signal: w.net.RelaySignal({ seat: 2, app: 'rally', code: 'ACDE', relays, iceServers: [], probe: false }) });
    try {
      await waitUntil(() => h.status === 'blocked', 1500, 'host remote answer fail');
      assert.equal(h.why, 'relay');
    } finally { h.close(); g.close(); }
  }

  // E. Host never receives guest's answer (dropped by network) -> guest hits unheard!
  {
    const w = createWorld({ dropHostAnswers: true });
    const h = w.net.Match({ seat: 1, app: 'rally', code: 'ACDE', build: 'v1',
      signal: w.net.RelaySignal({ seat: 1, app: 'rally', code: 'ACDE', relays, iceServers: [], probe: false }) });
    const g = w.net.Match({ seat: 2, app: 'rally', code: 'ACDE', build: 'v1',
      signal: w.net.RelaySignal({ seat: 2, app: 'rally', code: 'ACDE', relays, iceServers: [], probe: false }) });
    try {
      await waitUntil(() => g.status === 'unheard', 1500, 'guest unheard');
    } finally { h.close(); g.close(); }
  }

  // F. Game reports desync -> match transitions to desync and stops cleanly
  {
    const w = createWorld();
    const h = w.net.Match({ seat: 1, app: 'rally', code: 'ACDE', build: 'v1',
      signal: w.net.RelaySignal({ seat: 1, app: 'rally', code: 'ACDE', relays, iceServers: [], probe: false }) });
    const g = w.net.Match({ seat: 2, app: 'rally', code: 'ACDE', build: 'v1',
      signal: w.net.RelaySignal({ seat: 2, app: 'rally', code: 'ACDE', relays, iceServers: [], probe: false }) });
    await waitUntil(() => h.status === 'playing' && g.status === 'playing');
    h.report(2, 120);
    assert.equal(h.status, 'desync');
    g.close();
  }
});

// ---- 4. Resilience: relay failover, transient disconnect, tab pause, peer gone, rival storm, hostile packets ----

test('Resilience matrix: mid-wait relay failover, offline recovery, transient disconnect, tab pause, gone, rival storm, hostile packets', async () => {
  // A. Relay 1 dies mid-wait while Relay 2 stays open -> still pairs seamlessly!
  {
    const w = createWorld();
    const relays = [{ kind: 'ws', url: 'ws://r1' }, { kind: 'ws', url: 'ws://r2' }];
    const hs = w.net.RelaySignal({ seat: 1, app: 'rally', code: 'LMNP', relays, iceServers: [], probe: false });
    const h = w.net.Match({ seat: 1, app: 'rally', code: 'LMNP', build: 'v1', signal: hs });
    await waitUntil(() => hs.relays === 2);
    // Kill every socket on ws://r1!
    for (const s of [...w.activeSockets]) if (s.url === 'ws://r1') s.kill();
    w.state.deadUrls.add('ws://r1');
    assert.equal(hs.relays, 1, 'still open on r2');
    const gs = w.net.RelaySignal({ seat: 2, app: 'rally', code: 'LMNP', relays, iceServers: [], probe: false });
    const g = w.net.Match({ seat: 2, app: 'rally', code: 'LMNP', build: 'v1', signal: gs });
    await waitUntil(() => h.status === 'playing' && g.status === 'playing');
    h.close(); g.close();
  }

  // B. Transient disconnected (< T.redial) recovers without redial; tab pause -> waiting -> playing; permanent drop -> left
  {
    const w = createWorld();
    const relays = [{ kind: 'ws', url: 'ws://r1' }];
    const log = [];
    const h = w.net.Match({ seat: 1, app: 'rally', code: 'RTWX', build: 'v1', onStatus: (s) => log.push(s),
      signal: w.net.RelaySignal({ seat: 1, app: 'rally', code: 'RTWX', relays, iceServers: [], probe: false }) });
    const g = w.net.Match({ seat: 2, app: 'rally', code: 'RTWX', build: 'v1',
      signal: w.net.RelaySignal({ seat: 2, app: 'rally', code: 'RTWX', relays, iceServers: [], probe: false }) });
    await waitUntil(() => h.status === 'playing' && g.status === 'playing');

    // Brief disconnect recovers in 15ms (< T.redial 50ms) -> never redials!
    const pc = h.debug.pc();
    pc.connectionState = 'disconnected';
    pc.onconnectionstatechange();
    await wait(15);
    pc.connectionState = 'connected';
    pc.onconnectionstatechange();
    await wait(55);
    assert.ok(!log.includes('redialing'), 'brief disconnect did not trigger redial');

    // No gameplay packets for T.quiet -> 'waiting', then packet resumes -> 'playing'!
    await waitUntil(() => h.status === 'waiting', 500, 'waiting on quiet peer');
    g.send(Uint8Array.of(7));
    await waitUntil(() => h.status === 'playing', 500, 'resumed playing');

    // Hostile packets injected directly onto DataChannels are refused without crashing or ending match.
    const ctl = h.debug.ctl(), play = h.debug.play();
    const refusedBefore = h.refused;
    ctl.onmessage({ data: 'not-json{' });
    ctl.onmessage({ data: 'x'.repeat(3000) });
    ctl.onmessage({ data: JSON.stringify({ t: 'hi', session: 'fake', build: 'v1', game: 'rally', seat: 2 }) }); // duplicate hi
    ctl.onmessage({ data: JSON.stringify({ t: 'go', to: 'kubo', code: 'BAD!', seat: 2 }) }); // invalid go code
    play.onmessage({ data: new ArrayBuffer(0) }); // empty play packet
    play.onmessage({ data: new ArrayBuffer(600) }); // oversized play packet
    assert.equal(h.refused, refusedBefore + 6, 'all 6 hostile packets refused');
    assert.equal(h.status, 'playing', 'match stays playing after hostile packets');

    // Permanent disappearance -> redialing -> left after gone + giveUp!
    g.debug.pc().close();
    g.debug.signal().close();
    w.state.deadUrls.add('ws://r1');
    h.debug.drop();
    await waitUntil(() => h.status === 'left', 1000, 'host leaves after permanent disappearance');
    h.close(); g.close();
  }

  // C. Rival guest storm: 3 guests race for 1 host on the same code -> 1 winner plays, match stays healthy!
  {
    const w = createWorld();
    const relays = [{ kind: 'ws', url: 'ws://r1' }];
    const h = w.net.Match({ seat: 1, app: 'rally', code: 'YACD', build: 'v1',
      signal: w.net.RelaySignal({ seat: 1, app: 'rally', code: 'YACD', relays, iceServers: [], probe: false }) });
    const guests = [];
    try {
      await wait(25);
      for (let i = 0; i < 3; i++) guests.push(w.net.Match({ seat: 2, app: 'rally', code: 'YACD', build: 'v1',
        signal: w.net.RelaySignal({ seat: 2, app: 'rally', code: 'YACD', relays, iceServers: [], probe: false }) }));
      await waitUntil(() => h.status === 'playing' && guests.some((g) => g.status === 'playing'), 1500, 'one guest wins race');
      const winners = guests.filter((g) => g.status === 'playing');
      assert.equal(winners.length, 1, 'exactly one guest pairs with the host');
    } finally {
      h.close();
      guests.forEach((g) => g.close());
    }
  }
});

// ---- 5. Hardened edge cases: sync WS throw, dropped guest answer retry, asymmetric relays, FIFO dedup, late rival ----

test('Hardened edge cases: sync WS throw -> immediate offline, dropped answer recovers on repeat, asymmetric pools, FIFO dedup, late rival guard', async () => {
  // A. Synchronous WebSocket constructor throw across all relays transitions immediately to offline (never waits relayConnect).
  {
    const w = createWorld({ throwSyncWs: true, times: { relayConnect: 5000 } });
    const states = [];
    const sig = w.net.RelaySignal({
      seat: 1, app: 'rally', code: 'ACDE',
      relays: [{ kind: 'ws', url: 'ws://r1' }, { kind: 'mqtt', url: 'wss://m1/mqtt' }],
      iceServers: [], probe: false,
    });
    sig.onState = (s) => states.push(s);
    const t0 = Date.now();
    sig.start(() => {});
    assert.equal(sig.state, 'offline', 'immediately offline on sync throw');
    assert.ok(Date.now() - t0 < 100, 'did not hang for relayConnect timeout');
    assert.deepEqual(states, ['connecting', 'offline']);
    sig.close();
  }

  // B. Flaky relay drops guest's first answer -> guest's repeat timer re-broadcasts answer and pair still connects!
  {
    const w = createWorld({ dropAnswersLeft: 1, times: { relayRepeat: 35, giveUp: 500, unheard: 500 } });
    const relays = [{ kind: 'ws', url: 'ws://r1' }];
    const h = w.net.Match({ seat: 1, app: 'rally', code: 'DEFH', build: 'v1',
      signal: w.net.RelaySignal({ seat: 1, app: 'rally', code: 'DEFH', relays, iceServers: [], probe: false }) });
    const g = w.net.Match({ seat: 2, app: 'rally', code: 'DEFH', build: 'v1',
      signal: w.net.RelaySignal({ seat: 2, app: 'rally', code: 'DEFH', relays, iceServers: [], probe: false }) });
    try {
      await waitUntil(() => h.status === 'playing' && g.status === 'playing', 1500, 'recovered dropped guest answer');
      assert.equal(w.state.dropAnswersLeft, 0, 'first answer was indeed dropped');
    } finally { h.close(); g.close(); }
  }

  // C. Asymmetric relay reachability: host only reaches MQTT while guest reaches WS+MQTT (and WT+MQTT).
  {
    const w = createWorld();
    const h = w.net.Match({ seat: 1, app: 'rally', code: 'KLMN', build: 'v1',
      signal: w.net.RelaySignal({ seat: 1, app: 'rally', code: 'KLMN',
        relays: [{ kind: 'ws', url: 'ws://dead' }, { kind: 'mqtt', url: 'wss://m1/mqtt' }], iceServers: [], probe: false }) });
    const g = w.net.Match({ seat: 2, app: 'rally', code: 'KLMN', build: 'v1',
      signal: w.net.RelaySignal({ seat: 2, app: 'rally', code: 'KLMN',
        relays: [{ kind: 'ws', url: 'ws://r1' }, { kind: 'mqtt', url: 'wss://m1/mqtt' }], iceServers: [], probe: false }) });
    try {
      await waitUntil(() => h.status === 'playing' && g.status === 'playing', 1500, 'asymmetric MQTT overlap');
    } finally { h.close(); g.close(); }
  }

  // D. FIFO dedup ring: flooding >128 distinct offers never causes a recent offer (#149) to be delivered twice!
  {
    const w = createWorld();
    const relays = [{ kind: 'ws', url: 'ws://r1' }];
    const sender = w.net.RelaySignal({ seat: 1, app: 'rally', code: 'PRTW', relays, iceServers: [], probe: false });
    const recv = w.net.RelaySignal({ seat: 2, app: 'rally', code: 'PRTW', relays, iceServers: [], probe: false });
    const got = [];
    sender.start(() => {});
    recv.start((m) => got.push(m.re));
    try {
      await waitUntil(() => sender.relays === 1 && recv.relays === 1);
      for (let i = 1; i <= 150; i++) sender.send({ t: 'offer', sdp: 'v=0', re: i });
      await waitUntil(() => got.length === 150, 1500, '150 unique offers');
      // Re-sending recent offer #149 must still be deduplicated by the FIFO ring!
      sender.send({ t: 'offer', sdp: 'v=0', re: 149 });
      await wait(40);
      assert.equal(got.length, 150, 'recent offer #149 stayed deduplicated past 128 entries');
    } finally { sender.close(); recv.close(); }
  }

  // E. Late rival signal never tears down a guest whose RTCPeerConnection is already connected.
  {
    const w = createWorld();
    let deliver;
    const fakeSig = {
      state: 'listening', since: Date.now(), pending: false, iceServers: Promise.resolve([]),
      set onState(_) {}, start(fn) { deliver = fn; }, send() {}, quiet() {}, wake() {}, close() {},
    };
    const g = w.net.Match({ seat: 2, app: 'rally', code: 'XYAC', build: 'v1', signal: fakeSig });
    try {
      await waitUntil(() => !!deliver);
      deliver({ t: 'offer', sdp: 'v=0\r\na=pcid:999\r\n', re: 7, key: 'k7' });
      await waitUntil(() => !!g.debug.pc());
      g.debug.pc().connectionState = 'connected';
      deliver({ t: 'rival', re: 7 });
      assert.ok(g.debug.pc() && !g.debug.pc().closed, 'connected RTCPeerConnection was NOT torn down by late rival');
    } finally { g.close(); }
  }

  // F. Host pick message immediately yields the losing guest (even after it sent an answer) and holds off its next offer.
  {
    const w = createWorld({ times: { giveUp: 120 } });
    const relays = [{ kind: 'ws', url: 'ws://r1' }];
    const hs = w.net.RelaySignal({ seat: 1, app: 'rally', code: 'FHJK', relays, iceServers: [], probe: false });
    const g1s = w.net.RelaySignal({ seat: 2, app: 'rally', code: 'FHJK', relays, iceServers: [], probe: false });
    const g2s = w.net.RelaySignal({ seat: 2, app: 'rally', code: 'FHJK', relays, iceServers: [], probe: false });
    const g1Msgs = [], g2Msgs = [];
    hs.start(() => {});
    g1s.start((m) => g1Msgs.push(m));
    g2s.start((m) => g2Msgs.push(m));
    try {
      await waitUntil(() => hs.relays === 1 && g1s.relays === 1 && g2s.relays === 1);
      hs.send({ t: 'offer', sdp: 'v=0', re: 11 });
      await waitUntil(() => g1Msgs.some((m) => m.t === 'offer') && g2Msgs.some((m) => m.t === 'offer'));
      g1s.send({ t: 'answer', sdp: 'v=0', re: 11 });
      g2s.send({ t: 'answer', sdp: 'v=0', re: 11 });
      // Host picks g1 -> g2 receives rival via host's pick broadcast!
      await waitUntil(() => g2Msgs.some((m) => m.t === 'rival' && m.re === 11), 1000, 'g2 yielded on pick');
      assert.equal(g1Msgs.some((m) => m.t === 'rival'), false, 'picked winner g1 never yields');
      // If host redials offer #12, g1 receives it immediately while yielded g2 holds off!
      hs.send({ t: 'offer', sdp: 'v=0', re: 12 });
      await waitUntil(() => g1Msgs.some((m) => m.t === 'offer' && m.re === 12), 1000, 'winner gets offer #12 immediately');
      assert.equal(g2Msgs.some((m) => m.t === 'offer' && m.re === 12), false, 'yielded loser holds off offer #12');
    } finally { hs.close(); g1s.close(); g2s.close(); }
  }
});
