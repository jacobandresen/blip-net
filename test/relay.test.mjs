// Extensive unit tests for src/relay.js: MQTT 3.1.1 codec, WebTorrent framing & transport,
// ICE discovery/probing/caching/fallbacks, checkLobby health probe, and RelaySignal edge cases.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';

const relaySrc = readFileSync(new URL('../src/relay.js', import.meta.url), 'utf8');
const netSrc = readFileSync(new URL('../src/net.js', import.meta.url), 'utf8');

function loadRelay(extra = {}) {
  const ctx = {
    TextEncoder, TextDecoder, crypto: webcrypto, setTimeout, clearTimeout, setInterval, clearInterval,
    URLSearchParams, Uint8Array, ArrayBuffer, Promise, Math, JSON, Set, Date, Object, Array, Number, String, Error,
    ...extra
  };
  ctx.globalThis = ctx;
  vm.runInNewContext(relaySrc, ctx);
  vm.runInNewContext(netSrc, ctx);
  return { relay: ctx.BlipRelay, net: ctx.BlipNet, ctx };
}

// ---- MQTT 3.1.1 wire codec ----

test('MQTT 3.1.1 codec encodes CONNECT/SUBSCRIBE/PUBLISH/PING and parses 1-byte fragmented & batched packets', () => {
  const { relay } = loadRelay();
  const { connect, subscribe, publish, ping, Parser } = relay._mqtt;
  const conn = connect('bn_client_1');
  assert.equal(conn[0], 0x10);
  // Protocol name "MQTT" starts at byte 2..7 (length 0x00, 0x04, 'M','Q','T','T'), level 4, clean session 0x02.
  assert.equal(new TextDecoder().decode(conn.subarray(4, 8)), 'MQTT');
  assert.equal(conn[8], 4);
  assert.equal(conn[9], 2);

  const sub = subscribe(0x0102, 'blip-net/v1/blip/ACDE');
  assert.equal(sub[0], 0x82);
  assert.equal(sub[2], 0x01);
  assert.equal(sub[3], 0x02);
  assert.deepEqual(Array.from(ping()), [0xC0, 0x00]);

  // Multi-byte remaining length (1-byte, 2-byte >127, and 3-byte >16383) + UTF-8 emoji.
  const small = publish('t/a', 'hi');
  const medPayload = JSON.stringify({ t: 'offer', sdp: 'v=0\r\n' + 'x'.repeat(240), note: '🎮🎟️' });
  const med = publish('blip-net/v1/blip/ACDE', medPayload);
  const largePayload = 'a'.repeat(17000);
  const large = publish('t/big', largePayload);
  const connack = Uint8Array.of(0x20, 0x02, 0x00, 0x00);
  const suback = Uint8Array.of(0x90, 0x03, 0x00, 0x01, 0x00);

  // QoS 1 PUBLISH (header 0x32) includes a 2-byte packet identifier after the topic name.
  const qos1Topic = new TextEncoder().encode('t/q1');
  const qos1Msg = new TextEncoder().encode('qos1-body');
  const qos1Body = new Uint8Array(2 + qos1Topic.length + 2 + qos1Msg.length);
  qos1Body[0] = 0; qos1Body[1] = qos1Topic.length;
  qos1Body.set(qos1Topic, 2);
  qos1Body[2 + qos1Topic.length] = 0x00; qos1Body[3 + qos1Topic.length] = 0x2A; // packet id 42
  qos1Body.set(qos1Msg, 4 + qos1Topic.length);
  const qos1 = new Uint8Array(2 + qos1Body.length);
  qos1[0] = 0x32; qos1[1] = qos1Body.length; qos1.set(qos1Body, 2);

  const parts = [connack, suback, small, med, qos1, large];
  const combined = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) { combined.set(p, off); off += p.length; }

  // Feed 1 byte at a time for the first 400 bytes, then chunks of 113 bytes.
  const got = [];
  const push = Parser((p) => got.push(p));
  for (let i = 0; i < Math.min(400, combined.length); i++) push(combined.subarray(i, i + 1));
  for (let i = 400; i < combined.length; i += 113) push(combined.subarray(i, i + 113));

  assert.equal(got.length, 6);
  assert.equal(got[0].type, 2);
  assert.equal(got[1].type, 9);
  assert.equal(got[2].topic, 't/a');
  assert.equal(got[2].payload, 'hi');
  assert.equal(got[3].topic, 'blip-net/v1/blip/ACDE');
  assert.equal(got[3].payload, medPayload);
  assert.equal(got[4].topic, 't/q1');
  assert.equal(got[4].payload, 'qos1-body', 'QoS 1 packet id stripped cleanly');
  assert.equal(got[5].topic, 't/big');
  assert.equal(got[5].payload, largePayload, '3-byte varlen packet parsed cleanly');
});

// ---- WebTorrent helpers ----

test('WebTorrent helpers produce unique 20-byte info_hashes and strictly parse offer_ids', () => {
  const { relay, net } = loadRelay();
  const seen = new Set();
  for (let i = 0; i < 300; i++) {
    const code = net.tableCode();
    const h = relay._wt.infoHash('blip-net/v1/blip/' + code);
    assert.equal(h.length, 20);
    assert.equal(h, relay._wt.infoHash('blip-net/v1/blip/' + code));
    seen.add(h);
  }
  assert.ok(seen.size > 290, 'minimal hash collisions across codes');
  assert.notEqual(relay._wt.infoHash('blip-net/v1/blip/ACDE'), relay._wt.infoHash('blip-net/v1/other/ACDE'));

  const id = relay._wt.offerId('warlock', 'ACDE', 4219);
  assert.deepEqual({ ...relay._wt.parseOfferId(id) }, { game: 'warlock', code: 'ACDE', re: 4219 });
  for (const bad of ['', 'bad', 'a:b', 'a:b:c:d', 'warlock:ACDE:nan', null, 42]) {
    assert.equal(relay._wt.parseOfferId(bad), null, String(bad));
  }
});

// ---- ICE discovery & probing ----

test('discoverIce probes STUN & TURN, caps counts, matches query params, drops dead servers, and caches', async () => {
  let pcCount = 0;
  class FakePC {
    constructor(cfg) {
      pcCount++;
      this.cfg = cfg;
      this.iceGatheringState = 'new';
      this.onicecandidate = null;
      this.onicegatheringstatechange = null;
    }
    createDataChannel() {}
    async createOffer() { return { type: 'offer', sdp: 'v=0' }; }
    async setLocalDescription() {
      setTimeout(() => {
        if (this.closed) return;
        const urls = this.cfg.iceServers.flatMap((s) => Array.isArray(s.urls) ? s.urls : [s.urls]);
        if (this.cfg.iceTransportPolicy === 'relay') {
          // Return URL without ?transport=tcp to verify normUrl matching.
          if (urls.includes('turn:openrelay.metered.ca:443?transport=tcp')) {
            this.onicecandidate?.({ url: 'turn:openrelay.metered.ca:443?transport=tcp', candidate: { candidate: 'candidate:1 1 tcp 1 1.2.3.4 443 typ relay' } });
          }
          if (urls.includes('turn:openrelay.metered.ca:80')) {
            this.onicecandidate?.({ url: 'turn:openrelay.metered.ca:80', candidate: { candidate: 'candidate:2 1 udp 1 1.2.3.4 80 typ relay' } });
          }
          if (urls.includes('turn:openrelay.metered.ca:443')) {
            this.onicecandidate?.({ url: 'turn:openrelay.metered.ca:443', candidate: { candidate: 'candidate:3 1 udp 1 1.2.3.4 443 typ relay' } });
          }
        } else {
          // 4 STUN servers reply, should cap at 3.
          for (const u of ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302', 'stun:stun.nextcloud.com:443']) {
            if (urls.includes(u)) this.onicecandidate?.({ url: u, candidate: { candidate: 'candidate:9 1 udp 1 5.6.7.8 50000 typ srflx' } });
          }
          // Host candidates should be ignored during srflx probe.
          this.onicecandidate?.({ url: 'stun:stun.stunprotocol.org:3478', candidate: { candidate: 'candidate:8 1 udp 1 192.168.1.2 50000 typ host' } });
        }
        this.iceGatheringState = 'complete';
        this.onicecandidate?.({ candidate: null });
        this.onicegatheringstatechange?.();
      }, 5);
    }
    close() { this.closed = true; }
  }

  const { net } = loadRelay({ RTCPeerConnection: FakePC, blipNetTimes: { probe: 150 } });
  const found = await net.discoverIce();
  assert.equal(found.length, 5, 'capped at 3 STUN + 2 TURN');
  assert.deepEqual(Array.from(found, (s) => s.urls), [
    'stun:stun.cloudflare.com:3478',
    'stun:stun.l.google.com:19302',
    'stun:stun1.l.google.com:19302',
    'turn:openrelay.metered.ca:443?transport=tcp',
    'turn:openrelay.metered.ca:80'
  ]);
  assert.equal(pcCount, 2);

  // Cached hit does not probe again.
  const cached = await net.discoverIce();
  assert.equal(cached.length, 5);
  assert.equal(pcCount, 2);

  // fresh: true bypasses cache.
  await net.discoverIce({ fresh: true });
  assert.equal(pcCount, 4);

  // clear() invalidates cache.
  net.discoverIce.clear();
  await net.discoverIce();
  assert.equal(pcCount, 6);

  // Custom list with probe: false returns verbatim without probing or polluting cache.
  const custom = await net.discoverIce({ iceServers: [{ urls: 'stun:custom.example:3478' }], probe: false });
  assert.deepEqual(Array.from(custom, (s) => ({ ...s })), [{ urls: 'stun:custom.example:3478' }]);
  assert.equal(pcCount, 6);
});

test('discoverIce handles older browsers omitting e.url, throwing RTCPeerConnection, and missing RTCPeerConnection', async () => {
  // Older browser emits srflx/relay candidates without e.url -> falls back to keeping first N entries.
  class NoUrlPC {
    constructor(cfg) { this.cfg = cfg; }
    createDataChannel() {}
    async createOffer() { return {}; }
    async setLocalDescription() {
      setTimeout(() => {
        if (this.closed) return;
        const type = this.cfg.iceTransportPolicy === 'relay' ? 'relay' : 'srflx';
        this.onicecandidate?.({ candidate: { candidate: `candidate:1 1 udp 1 1.2.3.4 5000 typ ${type}` } });
        this.onicecandidate?.({ candidate: null });
      }, 5);
    }
    close() { this.closed = true; }
  }
  const n1 = loadRelay({ RTCPeerConnection: NoUrlPC, blipNetTimes: { probe: 80 } }).net;
  const r1 = await n1.discoverIce();
  assert.equal(r1.length, 5, 'keeps first 3 STUN + 2 TURN when browser omits e.url');

  // RTCPeerConnection throws in constructor -> gracefully resolves [].
  class BrokenPC { constructor() { throw new Error('blocked by policy'); } }
  const n2 = loadRelay({ RTCPeerConnection: BrokenPC, blipNetTimes: { probe: 50 } }).net;
  assert.equal((await n2.discoverIce()).length, 0);

  // No RTCPeerConnection at all -> resolves [].
  const n3 = loadRelay({ blipNetTimes: { probe: 50 } }).net;
  assert.equal((await n3.discoverIce()).length, 0);
});

test('discoverIce fetches turnUrl in both array and { iceServers } formats and ignores bad responses', async () => {
  class TurnPC {
    constructor(cfg) { this.cfg = cfg; }
    createDataChannel() {}
    async createOffer() { return {}; }
    async setLocalDescription() {
      setTimeout(() => {
        if (this.closed) return;
        const urls = this.cfg.iceServers.flatMap((s) => Array.isArray(s.urls) ? s.urls : [s.urls]);
        for (const u of urls) {
          if (this.cfg.iceTransportPolicy === 'relay' && u.startsWith('turn:ok')) {
            this.onicecandidate?.({ url: u, candidate: { candidate: 'candidate:1 1 udp 1 9.9.9.9 443 typ relay' } });
          }
        }
        this.onicecandidate?.({ candidate: null });
      }, 5);
    }
    close() { this.closed = true; }
  }
  const fetchMock = async (u) => {
    if (u.includes('obj')) return { ok: true, json: async () => ({ iceServers: [{ urls: 'turn:ok1.example:443', username: 'u', credential: 'p' }, { bad: true }] }) };
    if (u.includes('arr')) return { ok: true, json: async () => ([{ urls: ['turn:ok2.example:443'] }]) };
    if (u.includes('500')) return { ok: false, status: 500 };
    if (u.includes('badjson')) return { ok: true, json: async () => { throw new Error('syntax'); } };
    throw new Error('network down');
  };
  const { net } = loadRelay({ RTCPeerConnection: TurnPC, fetch: fetchMock, blipNetTimes: { probe: 80 } });
  const rObj = await net.discoverIce({ turnUrl: 'https://t/obj', noDefaults: true });
  assert.equal(rObj.length, 1);
  assert.equal(rObj[0].urls, 'turn:ok1.example:443');

  const rArr = await net.discoverIce({ turnUrl: 'https://t/arr', noDefaults: true });
  assert.equal(rArr.length, 1);
  assert.deepEqual(Array.from(rArr[0].urls), ['turn:ok2.example:443']);

  for (const bad of ['https://t/500', 'https://t/badjson', 'https://t/down']) {
    assert.equal((await net.discoverIce({ turnUrl: bad, noDefaults: true })).length, 0, bad);
  }
});

// ---- checkLobby health probe ----

test('checkLobby covers every outcome (ok, unsupported, offline, norelay, noice, timeout, caching, and mixed pool)', async () => {
  // 1. Unsupported browser (missing RTCPeerConnection or WebSocket)
  assert.equal((await loadRelay({}).net.checkLobby()).reason, 'unsupported');
  assert.equal((await loadRelay({ RTCPeerConnection: function () {} }).net.checkLobby()).reason, 'unsupported');

  // 2. Offline device
  const off = loadRelay({ RTCPeerConnection: function () {}, WebSocket: function () {}, navigator: { onLine: false } }).net;
  const offRes = await off.checkLobby();
  assert.equal(offRes.ok, false);
  assert.equal(offRes.reason, 'offline');

  // 3. Mixed dead + live relay pool: resolves true on first open and closes probe sockets.
  let closedSockets = 0;
  class MixedWS {
    constructor(url) {
      this.url = url;
      setTimeout(() => {
        if (url.includes('openwebtorrent')) this.onopen?.();
        else this.onerror?.();
      }, url.includes('openwebtorrent') ? 10 : 5);
    }
    close() { closedSockets++; }
  }
  class StunPC {
    constructor(cfg) { this.cfg = cfg; }
    createDataChannel() {}
    async createOffer() { return {}; }
    async setLocalDescription() {
      setTimeout(() => {
        if (!this.closed && this.cfg.iceTransportPolicy !== 'relay') {
          this.onicecandidate?.({ url: 'stun:stun.cloudflare.com:3478', candidate: { candidate: 'candidate:1 1 udp 1 1.2.3.4 5000 typ srflx' } });
        }
        this.onicecandidate?.({ candidate: null });
      }, 5);
    }
    close() { this.closed = true; }
  }
  const okNet = loadRelay({ RTCPeerConnection: StunPC, WebSocket: MixedWS, blipNetTimes: { probe: 120 } }).net;
  const okRes = await okNet.checkLobby();
  assert.equal(okRes.ok, true);
  assert.equal(okRes.relay, true);
  assert.equal(okRes.stun, true);
  assert.equal(okRes.turn, false);
  assert.equal(okRes.reason, null);
  assert.ok(closedSockets >= 1, 'probe sockets closed promptly');

  // Cached hit returns identical result without opening new sockets.
  const before = closedSockets;
  const cachedRes = await okNet.checkLobby();
  assert.equal(cachedRes.ok, true);
  assert.equal(closedSockets, before);

  // 4. Relay opens, but ICE returns zero public candidates -> noice.
  class MutePC {
    createDataChannel() {}
    async createOffer() { return {}; }
    async setLocalDescription() { setTimeout(() => this.onicecandidate?.({ candidate: null }), 5); }
    close() {}
  }
  const noIceNet = loadRelay({ RTCPeerConnection: MutePC, WebSocket: MixedWS, blipNetTimes: { probe: 80 } }).net;
  const noIce = await noIceNet.checkLobby();
  assert.equal(noIce.ok, false);
  assert.equal(noIce.relay, true);
  assert.equal(noIce.reason, 'noice');

  // 5. All relays hang forever -> probe timeout -> norelay.
  class HangWS { constructor() {} close() {} }
  const hangNet = loadRelay({ RTCPeerConnection: StunPC, WebSocket: HangWS, blipNetTimes: { probe: 60 } }).net;
  const hangRes = await hangNet.checkLobby();
  assert.equal(hangRes.ok, false);
  assert.equal(hangRes.relay, false);
  assert.equal(hangRes.reason, 'norelay');

  // 6. Custom empty iceServers (local test mode) succeeds as long as relay connects.
  const localNet = loadRelay({ RTCPeerConnection: MutePC, WebSocket: MixedWS, blipNetIceServers: [], blipNetTimes: { probe: 80 } }).net;
  const localRes = await localNet.checkLobby();
  assert.equal(localRes.ok, true);
  assert.equal(localRes.reason, null);
});

// ---- RelaySignal across all 3 transports (WS, MQTT, WebTorrent) + edge cases ----

function createSimulatedNetwork() {
  const wsRooms = new Map();
  const mqttSubs = new Map();
  const wtSwarms = new Map();

  class SimWS {
    constructor(url, proto) {
      this.url = url;
      this.proto = proto;
      this.readyState = 0;
      this.binaryType = 'arraybuffer';
      this._subs = new Set();
      this._wtPeers = [];
      setTimeout(() => {
        if (url.includes('dead')) { this.readyState = 3; this.onerror?.(); return; }
        this.readyState = 1;
        this.onopen?.();
      }, 5);
    }
    send(data) {
      if (this.readyState !== 1) return;
      if (this.proto === 'mqtt') {
        const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
        const type = bytes[0] >> 4;
        if (type === 1) {
          // CONNECT -> CONNACK (rejected if url includes 'reject')
          const rc = this.url.includes('reject') ? 5 : 0;
          setTimeout(() => this.onmessage?.({ data: Uint8Array.of(0x20, 0x02, 0x00, rc).buffer }), 3);
        } else if (type === 8) {
          // SUBSCRIBE -> SUBACK
          const tlen = (bytes[4] << 8) | bytes[5];
          const topic = new TextDecoder().decode(bytes.subarray(6, 6 + tlen));
          this._subs.add(topic);
          if (!mqttSubs.has(topic)) mqttSubs.set(topic, new Set());
          mqttSubs.get(topic).add(this);
          setTimeout(() => this.onmessage?.({ data: Uint8Array.of(0x90, 0x03, bytes[2], bytes[3], 0x00).buffer }), 3);
        } else if (type === 3) {
          // PUBLISH -> forward raw MQTT frame to every subscriber on topic
          let mul = 1, p = 1;
          while (bytes[p++] & 128) mul *= 128;
          const tlen = (bytes[p] << 8) | bytes[p + 1];
          const topic = new TextDecoder().decode(bytes.subarray(p + 2, p + 2 + tlen));
          const copy = bytes.slice().buffer;
          for (const sub of mqttSubs.get(topic) || []) {
            if (sub.readyState === 1) setTimeout(() => sub.onmessage?.({ data: copy }), 3);
          }
        }
        return;
      }
      const m = JSON.parse(data);
      if (m.action === 'announce') {
        // WebTorrent tracker simulation
        if (!wtSwarms.has(m.info_hash)) wtSwarms.set(m.info_hash, new Map());
        const swarm = wtSwarms.get(m.info_hash);
        swarm.set(m.peer_id, this);
        this._wtPeers.push([m.info_hash, m.peer_id]);
        if (m.offers && m.offers.length) {
          for (const [pid, sock] of swarm.entries()) {
            if (pid !== m.peer_id && sock.readyState === 1) {
              const o = m.offers[0];
              setTimeout(() => sock.onmessage?.({ data: JSON.stringify({ info_hash: m.info_hash, peer_id: m.peer_id, offer_id: o.offer_id, offer: o.offer }) }), 3);
            }
          }
        } else if (m.answer && m.to_peer_id) {
          const target = swarm.get(m.to_peer_id);
          if (target && target.readyState === 1) {
            setTimeout(() => target.onmessage?.({ data: JSON.stringify({ info_hash: m.info_hash, peer_id: m.peer_id, offer_id: m.offer_id, answer: m.answer }) }), 3);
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
        const k = this.url + '|' + m.room;
        for (const peer of wsRooms.get(k) || []) {
          if (peer !== this && peer.readyState === 1) {
            setTimeout(() => peer.onmessage?.({ data: JSON.stringify({ room: m.room, msg: m.msg }) }), 3);
          }
        }
      }
    }
    close() {
      this.readyState = 3;
      for (const topic of this._subs) mqttSubs.get(topic)?.delete(this);
      for (const [h, pid] of this._wtPeers) wtSwarms.get(h)?.delete(pid);
      if (this._room) wsRooms.get(this.url + '|' + this._room)?.delete(this);
    }
  }
  return SimWS;
}

test('RelaySignal pairs end-to-end over MQTT, over WebTorrent, and over mixed multi-relay pools with deduplication', async () => {
  const SimWS = createSimulatedNetwork();
  const { net } = loadRelay({ WebSocket: SimWS, blipNetTimes: { probe: 50, relayConnect: 300, relayRepeat: 60 } });

  for (const [label, relays] of [
    ['mqtt-only', [{ kind: 'mqtt', url: 'wss://broker.sim/mqtt' }, { kind: 'mqtt', url: 'wss://reject.sim/mqtt' }]],
    ['wt-only', [{ kind: 'wt', url: 'wss://tracker.sim' }]],
    ['mixed-pool', [
      { kind: 'ws', url: 'ws://dead' },
      { kind: 'mqtt', url: 'wss://broker.sim/mqtt' },
      { kind: 'wt', url: 'wss://tracker.sim' },
      { kind: 'ws', url: 'ws://live' }
    ]]
  ]) {
    const hostMsgs = [], guestMsgs = [];
    const code = 'ACDE';
    // Guest joins FIRST to exercise knock/re-announce across every transport.
    const guest = net.RelaySignal({ seat: 2, app: 'rally', code, namespace: label, relays, iceServers: [], probe: false });
    guest.start((m) => guestMsgs.push(m));
    await new Promise((r) => setTimeout(r, 30));

    const host = net.RelaySignal({ seat: 1, app: 'rally', code, namespace: label, relays, iceServers: [], probe: false });
    try {
      host.start((m) => hostMsgs.push(m));
      host.send({ t: 'offer', sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n', re: 55 });

      await new Promise((r) => setTimeout(r, 140));
      assert.equal(guestMsgs.length, 1, `${label}: guest got offer exactly once`);
      assert.equal(guestMsgs[0].t, 'offer');
      assert.equal(guestMsgs[0].re, 55);

      guest.send({ t: 'answer', sdp: 'v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\n', re: 55, to: guestMsgs[0].from });
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(hostMsgs.length, 1, `${label}: host got answer exactly once`);
      assert.equal(hostMsgs[0].t, 'answer');
      assert.equal(hostMsgs[0].re, 55);

      host.quiet();
      guest.quiet();
      assert.equal(host.relays, 0);
      assert.equal(guest.relays, 0);
    } finally {
      host.close();
      guest.close();
    }
  }
});

test('RelaySignal isolates rooms/namespaces, routes wrong-game offers to onOther, notifies rival guests, and ignores hostile payloads', async () => {
  const SimWS = createSimulatedNetwork();
  const { net } = loadRelay({ WebSocket: SimWS, blipNetTimes: { probe: 50, relayConnect: 300, relayRepeat: 80 } });
  const relays = [{ kind: 'ws', url: 'ws://live' }];

  // Host opens room ACDE for 'warlock' in namespace 'blip'.
  const hostMsgs = [];
  const host = net.RelaySignal({ seat: 1, app: 'warlock', code: 'ACDE', namespace: 'blip', relays, iceServers: [], probe: false });
  host.start((m) => hostMsgs.push(m));
  host.send({ t: 'offer', sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n', re: 11 });

  // Different room FHJK and different namespace 'other' receive NOTHING.
  const otherRoom = [], otherNs = [];
  const gOtherRoom = net.RelaySignal({ seat: 2, app: 'warlock', code: 'FHJK', namespace: 'blip', relays, iceServers: [], probe: false });
  const gOtherNs = net.RelaySignal({ seat: 2, app: 'warlock', code: 'ACDE', namespace: 'other', relays, iceServers: [], probe: false });
  gOtherRoom.start((m) => otherRoom.push(m));
  gOtherNs.start((m) => otherNs.push(m));

  // Guest on wrong game ('rally') with matching code gets onOther redirect info.
  const redirected = [];
  const gWrongGame = net.RelaySignal({ seat: 2, app: 'rally', code: 'ACDE', namespace: 'blip', relays, iceServers: [], probe: false,
    onOther: (o) => redirected.push(o) });
  gWrongGame.start(() => {});

  // Two guests on the right game ('warlock'): when Guest 1 answers, Guest 2 hears 'rival'.
  const g1Msgs = [], g2Msgs = [];
  const g1 = net.RelaySignal({ seat: 2, app: 'warlock', code: 'ACDE', namespace: 'blip', relays, iceServers: [], probe: false });
  const g2 = net.RelaySignal({ seat: 2, app: 'warlock', code: 'ACDE', namespace: 'blip', relays, iceServers: [], probe: false });
  g1.start((m) => g1Msgs.push(m));
  g2.start((m) => g2Msgs.push(m));

  await new Promise((r) => setTimeout(r, 120));
  assert.equal(otherRoom.length, 0, 'different room isolated');
  assert.equal(otherNs.length, 0, 'different namespace isolated');
  assert.equal(redirected.length, 1, 'wrong-game guest notified via onOther');
  assert.equal(redirected[0].game, 'warlock');
  assert.equal(g1Msgs.length, 1);
  assert.equal(g2Msgs.length, 1);

  // Guest 1 answers -> host receives it, Guest 2 receives 'rival'.
  g1.send({ t: 'answer', sdp: 'v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\n', re: 11, to: g1Msgs[0].from });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(hostMsgs.length, 1);
  assert.ok(g2Msgs.some((m) => m.t === 'rival' && m.re === 11), 'rival guest notified');

  // Hostile oversized SDP (>12000 bytes) and wrong-code messages are silently dropped.
  const attacker = new SimWS('ws://live');
  await new Promise((r) => setTimeout(r, 15));
  attacker.send(JSON.stringify({ t: 'join', room: 'blip-net/v1/blip/ACDE' }));
  attacker.send(JSON.stringify({ t: 'msg', room: 'blip-net/v1/blip/ACDE', msg: { t: 'answer', game: 'warlock', code: 'ACDE', re: 12, from: 'evil', sdp: 'x'.repeat(13000) } }));
  attacker.send(JSON.stringify({ t: 'msg', room: 'blip-net/v1/blip/ACDE', msg: { t: 'answer', game: 'warlock', code: 'WRONG', re: 13, from: 'evil', sdp: 'v=0' } }));
  attacker.send(JSON.stringify({ t: 'msg', room: 'blip-net/v1/blip/ACDE', msg: { t: 'bogus', from: 'evil' } }));
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(hostMsgs.length, 1, 'hostile messages dropped');

  attacker.close();
  [host, gOtherRoom, gOtherNs, gWrongGame, g1, g2].forEach((s) => s.close());
});

test('RelaySignal handles offline -> retry via begin(), relayFor idle timeout, and default STUN fallback', async () => {
  let allow = false;
  class ToggleWS {
    constructor() {
      this.readyState = 0;
      setTimeout(() => {
        if (!allow) { this.readyState = 3; this.onerror?.(); return; }
        this.readyState = 1;
        this.onopen?.();
      }, 5);
    }
    send() {}
    close() { this.readyState = 3; }
  }
  // Mute PC makes discoverIce return [] -> RelaySignal falls back to 2 default public STUN servers and sets iceOk=false.
  class MutePC {
    createDataChannel() {}
    async createOffer() { return {}; }
    async setLocalDescription() { setTimeout(() => this.onicecandidate?.({ candidate: null }), 5); }
    close() {}
  }
  const { net } = loadRelay({ WebSocket: ToggleWS, RTCPeerConnection: MutePC, blipNetTimes: { probe: 40, relayConnect: 80, relayRepeat: 30, relayFor: 70 } });
  const s = net.RelaySignal({ seat: 1, app: 'rally', code: 'ACDE', relays: [{ kind: 'ws', url: 'ws://toggle' }] });
  const states = [];
  s.onState = (st) => states.push(st);
  s.start(() => {});

  const fallbackIce = await s.iceServers;
  assert.equal(s.iceOk, false);
  assert.equal(fallbackIce.length, 2, 'falls back to top 2 public STUN servers');
  assert.match(fallbackIce[0].urls, /^stun:/);

  await new Promise((r) => setTimeout(r, 60));
  assert.equal(s.state, 'offline');

  // Network returns -> begin() reconnects cleanly -> relayFor transitions to idle.
  allow = true;
  s.begin();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(s.state, 'waiting');
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(s.state, 'idle', 'times out cleanly to idle after relayFor');
  assert.equal(s.relays, 0);
  s.close();
});
