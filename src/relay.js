/* blip-net (MIT): github.com/jacobandresen/blip-net
 *
 * Public WebRTC servers for lobby mode (4-letter room codes): discovers working public STUN/TURN servers and
 * connects through a pool of public WebSocket relays (WebTorrent trackers and MQTT-over-WSS brokers, or custom
 * JSON WebSocket relays) so two devices can pair and play even on Wi-Fi networks that isolate clients from each
 * other or across different networks.
 *
 * Strictly opt-in: Blip-Beep (BeepSignal) never touches this module, keeping audio pairing offline and server-free.
 *
 * window.BlipRelay (also on window.BlipNet): RelaySignal, discoverIce, checkLobby, PUBLIC_RELAYS, PUBLIC_STUN, PUBLIC_TURN.
 * Overrides for self-hosting or tests: window.blipNetRelays, window.blipNetIceServers, window.blipNetTurnUrl.
 */
(function (root) {
'use strict';

// Public STUN servers across multiple providers and ports (including 443 for strict firewalls).
var PUBLIC_STUN = [
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.nextcloud.com:443' },
  { urls: 'stun:stun.stunprotocol.org:3478' }
];

// Best-effort public open TURN relays (probed before use; dropped cleanly if throttled or unreachable).
var PUBLIC_TURN = [
  { urls: 'turn:openrelay.metered.ca:443', username: 'openrelayproject', credential: 'openrelayproject' },
  { urls: 'turn:openrelay.metered.ca:443?transport=tcp', username: 'openrelayproject', credential: 'openrelayproject' },
  { urls: 'turn:openrelay.metered.ca:80', username: 'openrelayproject', credential: 'openrelayproject' }
];

// Public serverless WebSocket relays: port-443 WebTorrent trackers and public MQTT-over-WSS brokers.
// Devices connect to every reachable relay in parallel so any single relay reachable by both pairs them.
var PUBLIC_RELAYS = [
  { kind: 'wt', url: 'wss://tracker.openwebtorrent.com' },
  { kind: 'mqtt', url: 'wss://broker.hivemq.com:8884/mqtt' },
  { kind: 'mqtt', url: 'wss://broker.emqx.io:8084/mqtt' },
  { kind: 'wt', url: 'wss://tracker.webtorrent.dev' }
];

var MAX_SDP = 12000;
var ICE_CACHE_MS = 5 * 60 * 1000;
var LOBBY_CACHE_MS = 2 * 60 * 1000;
var iceCache = null;
var lobbyCache = null;

function times() {
  return Object.assign({
    probe: 2500,
    relayConnect: 8000,
    relayRepeat: 4000,
    relayFor: 300000,
    heard: 20000
  }, root.blipNetTimes || {});
}

function randomHex(bytes) {
  var a = new Uint8Array(bytes);
  if (root.crypto && root.crypto.getRandomValues) root.crypto.getRandomValues(a);
  else for (var i = 0; i < bytes; i++) a[i] = Math.floor(Math.random() * 256);
  return Array.from(a, function (b) { return (b < 16 ? '0' : '') + b.toString(16); }).join('');
}

// ---- ICE server discovery (STUN + optional/discovered TURN) ----

function urlsOf(entry) {
  if (!entry || !entry.urls) return [];
  return Array.isArray(entry.urls) ? entry.urls : [entry.urls];
}
function isTurnEntry(entry) {
  return urlsOf(entry).some(function (u) { return /^turns?:/i.test(u); });
}
function isStunEntry(entry) {
  return urlsOf(entry).some(function (u) { return /^stun:/i.test(u); });
}
function normUrl(u) {
  return String(u || '').toLowerCase().replace(/\?.*$/, '');
}
function matchEntry(list, url) {
  if (!url) return null;
  var low = String(url).toLowerCase(), base = normUrl(url), fallback = null;
  for (var i = 0; i < list.length; i++) {
    var us = urlsOf(list[i]);
    for (var j = 0; j < us.length; j++) {
      var u = String(us[j]).toLowerCase();
      if (u === low) return list[i];
      if (!fallback && normUrl(u) === base) fallback = list[i];
    }
  }
  return fallback;
}
function uniqueByJson(list) {
  var out = [], seen = new Set();
  for (var i = 0; i < list.length; i++) {
    var k = JSON.stringify(list[i]);
    if (!seen.has(k)) { seen.add(k); out.push(list[i]); }
  }
  return out;
}

function fetchTurnServers(url, timeoutMs) {
  if (!url || typeof root.fetch !== 'function') return Promise.resolve([]);
  var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  var timer = setTimeout(function () { if (ctrl) try { ctrl.abort(); } catch (e) {} }, timeoutMs);
  return root.fetch(url, ctrl ? { signal: ctrl.signal } : undefined)
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (data) {
      clearTimeout(timer);
      var arr = Array.isArray(data) ? data : (data && Array.isArray(data.iceServers) ? data.iceServers : []);
      return arr.filter(function (s) { return s && (typeof s.urls === 'string' || Array.isArray(s.urls)); });
    }, function () { clearTimeout(timer); return []; });
}

// Probe a set of ICE servers using RTCPeerConnection; resolves to the entries that produce the wanted candidate type.
function probeIceGroup(list, wantType, maxKeep, timeoutMs, relayOnly) {
  if (!list.length || !root.RTCPeerConnection) return Promise.resolve([]);
  return new Promise(function (resolve) {
    var found = [], seen = new Set(), sawType = false, done = false, settle = null, pc = null;
    function finish() {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(settle);
      if (pc) { try { pc.close(); } catch (e) {} pc = null; }
      if (!found.length && sawType) resolve(list.slice(0, maxKeep));
      else resolve(found.slice(0, maxKeep));
    }
    var timer = setTimeout(finish, timeoutMs);
    try {
      var cfg = { iceServers: list };
      if (relayOnly) cfg.iceTransportPolicy = 'relay';
      pc = new root.RTCPeerConnection(cfg);
    } catch (e) { return finish(); }
    pc.onicecandidate = function (e) {
      if (done) return;
      if (!e || !e.candidate) return finish();
      var cand = e.candidate.candidate || '';
      if (cand.indexOf(' typ ' + wantType) < 0) return;
      sawType = true;
      var entry = matchEntry(list, e.url);
      if (entry) {
        var key = JSON.stringify(entry);
        if (!seen.has(key)) { seen.add(key); found.push(entry); }
      }
      // Once enough servers answer (or any relay allocates), settle briefly for one more fast peer then return.
      if (found.length >= maxKeep) finish();
      else if ((relayOnly ? found.length >= 1 : found.length >= 2) && !settle) settle = setTimeout(finish, 250);
    };
    pc.onicegatheringstatechange = function () { if (pc && pc.iceGatheringState === 'complete') finish(); };
    try {
      pc.createDataChannel('probe');
      pc.createOffer().then(function (o) { return pc && pc.setLocalDescription(o); }).catch(finish);
    } catch (e) { finish(); }
  });
}

/** Discover working public ICE servers (STUN + optional/discovered TURN).
 * opts: { iceServers, turnUrl, noDefaults, probe, fresh, timeout }. Cached for 5 minutes when using defaults. */
function discoverIce(opts) {
  opts = opts || {};
  var T = times();
  var timeout = opts.timeout || T.probe;
  var custom = opts.iceServers !== undefined ? opts.iceServers : root.blipNetIceServers;
  var turnUrl = opts.turnUrl !== undefined ? opts.turnUrl : root.blipNetTurnUrl;
  var useDefaults = !opts.noDefaults && !Array.isArray(custom);
  // Explicit server list with probe: false (or custom override in tests): return immediately.
  if (Array.isArray(custom) && opts.probe === false) return Promise.resolve(custom.slice());
  if (useDefaults && !turnUrl && !opts.fresh && iceCache && Date.now() - iceCache.at < ICE_CACHE_MS) {
    return Promise.resolve(iceCache.servers.slice());
  }
  var base = Array.isArray(custom) ? custom.slice() : (opts.noDefaults ? [] : PUBLIC_STUN.concat(PUBLIC_TURN));
  return fetchTurnServers(turnUrl, timeout).then(function (fetched) {
    var all = base.concat(fetched);
    if (!all.length) return [];
    if (opts.probe === false) return all;
    var stuns = all.filter(isStunEntry), turns = all.filter(isTurnEntry);
    return Promise.all([
      probeIceGroup(stuns, 'srflx', 3, timeout, false),
      probeIceGroup(turns, 'relay', 2, timeout, true)
    ]).then(function (res) {
      var out = uniqueByJson(res[0].concat(res[1]));
      if (useDefaults && !turnUrl) iceCache = { servers: out.slice(), at: Date.now() };
      return out;
    });
  });
}
discoverIce.clear = function () { iceCache = null; };

// Race a pool of relays and resolve true as soon as any single relay opens, closing all probe sockets right away.
function probeRelays(specs, timeoutMs) {
  if (!specs.length || !root.WebSocket) return Promise.resolve(false);
  return new Promise(function (resolve) {
    var sockets = [], dead = 0, done = false;
    function finish(ok) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      for (var i = 0; i < sockets.length; i++) { try { sockets[i].close(); } catch (e) {} }
      resolve(ok);
    }
    var timer = setTimeout(function () { finish(false); }, timeoutMs);
    specs.forEach(function (spec) {
      var ws = null, failed = false;
      function onFail() {
        if (failed) return;
        failed = true;
        if (++dead >= specs.length) finish(false);
      }
      try { ws = spec.kind === 'mqtt' ? new root.WebSocket(spec.url, 'mqtt') : new root.WebSocket(spec.url); }
      catch (e) { return onFail(); }
      sockets.push(ws);
      ws.onopen = function () { finish(true); };
      ws.onerror = onFail;
      ws.onclose = onFail;
    });
  });
}

function checkResult(reason, relay, stun, turn) {
  return { ok: !reason, relay: !!relay, stun: !!stun, turn: !!turn, reason: reason || null };
}

/** Fast readiness check for Lobby mode (WebRTC + public signaling relay + public ICE).
 * Warms the ICE server cache so opening/joining a lobby right afterwards is instant.
 * Resolves { ok, relay, stun, turn, reason } where reason is null | 'unsupported' | 'offline' | 'norelay' | 'noice'. */
function checkLobby(opts) {
  opts = opts || {};
  var T = times();
  var timeout = opts.timeout || T.probe;
  var customIce = opts.iceServers !== undefined ? opts.iceServers : root.blipNetIceServers;
  var customRelays = opts.relays !== undefined ? opts.relays : root.blipNetRelays;
  var useDefaults = !opts.noDefaults && !Array.isArray(customIce) && !Array.isArray(customRelays) && !opts.turnUrl && !root.blipNetTurnUrl;
  if (!root.RTCPeerConnection || !root.WebSocket) return Promise.resolve(checkResult('unsupported'));
  if (root.navigator && root.navigator.onLine === false && useDefaults) return Promise.resolve(checkResult('offline'));
  if (useDefaults && !opts.fresh && lobbyCache && Date.now() - lobbyCache.at < LOBBY_CACHE_MS) {
    return Promise.resolve(Object.assign({}, lobbyCache.res));
  }
  var specs = (customRelays || PUBLIC_RELAYS).map(normalizeRelay).filter(Boolean);
  var skipIceCheck = Array.isArray(customIce) && customIce.length === 0;
  return Promise.all([
    probeRelays(specs, timeout),
    skipIceCheck ? Promise.resolve([]) : discoverIce(opts)
  ]).then(function (r) {
    var relayOk = r[0], servers = r[1] || [];
    var stunOk = servers.some(isStunEntry), turnOk = servers.some(isTurnEntry);
    var reason = !relayOk ? 'norelay' : (!(skipIceCheck || stunOk || turnOk) ? 'noice' : null);
    var res = checkResult(reason, relayOk, stunOk, turnOk);
    if (useDefaults) lobbyCache = { res: res, at: Date.now() };
    return res;
  });
}
checkLobby.clear = function () { lobbyCache = null; };

// ---- Minimal MQTT 3.1.1 over WebSocket codec (QoS 0 pub/sub + ping) ----

var enc = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
var dec = typeof TextDecoder !== 'undefined' ? new TextDecoder() : null;
function utf8Bytes(s) {
  if (enc) return enc.encode(s);
  var out = [];
  for (var i = 0; i < s.length; i++) {
    var c = s.charCodeAt(i);
    if (c < 128) out.push(c);
    else if (c < 2048) out.push(192 | (c >> 6), 128 | (c & 63));
    else out.push(224 | (c >> 12), 128 | ((c >> 6) & 63), 128 | (c & 63));
  }
  return new Uint8Array(out);
}
function utf8Str(bytes) {
  if (dec) return dec.decode(bytes);
  var s = '';
  for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return s;
}
function concatBytes(parts) {
  var n = 0;
  for (var i = 0; i < parts.length; i++) n += parts[i].length;
  var out = new Uint8Array(n), off = 0;
  for (i = 0; i < parts.length; i++) { out.set(parts[i], off); off += parts[i].length; }
  return out;
}
function mqttStr(s) {
  var b = utf8Bytes(s);
  return concatBytes([new Uint8Array([b.length >> 8, b.length & 255]), b]);
}
function mqttVarLen(n) {
  var out = [];
  do { var d = n & 127; n >>= 7; if (n > 0) d |= 128; out.push(d); } while (n > 0);
  return new Uint8Array(out);
}
function mqttPacket(header, body) {
  return concatBytes([new Uint8Array([header]), mqttVarLen(body.length), body]);
}
function mqttConnect(clientId) {
  return mqttPacket(0x10, concatBytes([mqttStr('MQTT'), new Uint8Array([4, 2, 0, 30]), mqttStr(clientId)]));
}
function mqttSubscribe(pid, topic) {
  return mqttPacket(0x82, concatBytes([new Uint8Array([pid >> 8, pid & 255]), mqttStr(topic), new Uint8Array([0])]));
}
function mqttPublish(topic, text) {
  return mqttPacket(0x30, concatBytes([mqttStr(topic), utf8Bytes(text)]));
}
function mqttPing() { return new Uint8Array([0xC0, 0x00]); }

function MqttParser(onPacket) {
  var buf = new Uint8Array(0);
  return function push(chunk) {
    var add = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    buf = buf.length ? concatBytes([buf, add]) : add;
    while (buf.length >= 2) {
      var type = buf[0] >> 4, mul = 1, len = 0, p = 1, complete = false;
      while (p < buf.length && p <= 4) {
        var b = buf[p++];
        len += (b & 127) * mul;
        if (!(b & 128)) { complete = true; break; }
        mul *= 128;
      }
      if (!complete || buf.length < p + len) return;
      var body = buf.subarray(p, p + len), flags = buf[0] & 15;
      buf = buf.subarray(p + len);
      if (type === 3 && body.length >= 2) {
        var tlen = (body[0] << 8) | body[1];
        var qos = (flags >> 1) & 3;
        var off = 2 + tlen + (qos ? 2 : 0);
        if (off <= body.length) {
          onPacket({ type: 3, topic: utf8Str(body.subarray(2, 2 + tlen)), payload: utf8Str(body.subarray(off)) });
        }
      } else {
        onPacket({ type: type, body: body });
      }
    }
  };
}

// ---- WebTorrent tracker helpers ----

// Deterministic 20-byte ASCII info_hash from a room topic (FNV-1a across two seeds -> 16 hex + 4 prefix = 20 chars).
function wtInfoHash(topic) {
  function fnv(str, seed) {
    var h = seed >>> 0;
    for (var i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    return (h >>> 0).toString(16).padStart(8, '0');
  }
  return 'bn1_' + fnv(topic, 0x811c9dc5) + fnv(topic + '|2', 0x9e3779b1);
}
function wtOfferId(game, code, re) {
  return (game || '') + ':' + (code || '') + ':' + (re || 0);
}
function parseWtOfferId(id) {
  if (typeof id !== 'string') return null;
  var p = id.split(':');
  if (p.length !== 3) return null;
  var re = Number(p[2]);
  if (!Number.isFinite(re)) return null;
  return { game: p[0], code: p[1], re: re };
}

// ---- Individual relay connections (mqtt, wt, ws) ----

function normalizeRelay(r) {
  if (typeof r === 'string') {
    if (/\/mqtt\b/i.test(r)) return { kind: 'mqtt', url: r };
    if (/tracker/i.test(r)) return { kind: 'wt', url: r };
    return { kind: 'ws', url: r };
  }
  return r && r.url ? { kind: r.kind || 'ws', url: r.url } : null;
}

// Shared WebSocket lifecycle wrapper used by all three relay transports (mqtt, wt, ws).
function openSocket(url, protocol, cb, hooks) {
  var ws = null, ready = false, closed = false;
  try { ws = protocol ? new root.WebSocket(url, protocol) : new root.WebSocket(url); }
  catch (e) { cb.dead(); return { ready: false, send: function () {}, close: function () {} }; }
  if (hooks.binary) ws.binaryType = 'arraybuffer';
  function teardown(notify) {
    if (closed) return;
    closed = true; ready = false;
    if (hooks.onClose) hooks.onClose();
    try { ws.close(); } catch (e) {}
    if (notify) cb.dead();
  }
  function sendRaw(data) {
    if (closed || ws.readyState !== 1) return false;
    try { ws.send(data); return true; } catch (e) { return false; }
  }
  function markReady() {
    if (closed || ready) return;
    ready = true;
    cb.ready();
  }
  var ctl = {
    sendRaw: sendRaw,
    markReady: markReady,
    die: function () { teardown(true); }
  };
  ws.onopen = function () { if (!closed) hooks.onOpen(ctl); };
  ws.onmessage = function (e) { if (!closed) hooks.onMessage(e.data, ctl); };
  ws.onerror = ctl.die;
  ws.onclose = ctl.die;
  return {
    get ready() { return ready && !closed; },
    send: function (obj) { if (ready && !closed) hooks.send(obj, ctl); },
    close: function () { teardown(false); }
  };
}

function openMqttRelay(url, topic, peerId, cb) {
  var ping = null, curCtl = null;
  var parse = MqttParser(function (pkt) {
    if (pkt.type === 2) {
      if (pkt.body && pkt.body[1] === 0 && curCtl.sendRaw(mqttSubscribe(1, topic))) return;
      curCtl.die();
    } else if (pkt.type === 9) {
      if (!ping) ping = setInterval(function () { curCtl.sendRaw(mqttPing()); }, 20000);
      curCtl.markReady();
    } else if (pkt.type === 3 && pkt.topic === topic) {
      try { cb.msg(JSON.parse(pkt.payload)); } catch (e) {}
    }
  });
  return openSocket(url, 'mqtt', cb, {
    binary: true,
    onOpen: function (ctl) { curCtl = ctl; if (!ctl.sendRaw(mqttConnect('bn_' + peerId.slice(0, 16)))) ctl.die(); },
    onMessage: function (data, ctl) { curCtl = ctl; if (data instanceof ArrayBuffer) parse(data); },
    send: function (obj, ctl) { ctl.sendRaw(mqttPublish(topic, JSON.stringify(obj))); },
    onClose: function () { clearInterval(ping); ping = null; }
  });
}

function openWtRelay(url, topic, peerId, cb) {
  var hash = wtInfoHash(topic);
  return openSocket(url, null, cb, {
    onOpen: function (ctl) { ctl.markReady(); },
    onMessage: function (data) {
      if (typeof data !== 'string') return;
      var m;
      try { m = JSON.parse(data); } catch (e) { return; }
      var kind = m && m.offer && m.offer.sdp ? 'offer' : (m && m.answer && m.answer.sdp ? 'answer' : null);
      var meta = kind && m.offer_id ? parseWtOfferId(m.offer_id) : null;
      if (meta) cb.msg({ t: kind, sdp: m[kind].sdp, game: meta.game, code: meta.code, re: meta.re, from: m.peer_id });
    },
    send: function (obj, ctl) {
      if (obj.t === 'offer') {
        ctl.sendRaw(JSON.stringify({
          action: 'announce', info_hash: hash, peer_id: peerId, numwant: 1, uploaded: 0, downloaded: 0, left: 1,
          offers: [{ offer_id: wtOfferId(obj.game, obj.code, obj.re), offer: { type: 'offer', sdp: obj.sdp } }]
        }));
      } else if (obj.t === 'knock') {
        ctl.sendRaw(JSON.stringify({ action: 'announce', info_hash: hash, peer_id: peerId, numwant: 1, uploaded: 0, downloaded: 0, left: 1 }));
      } else if (obj.t === 'answer' && obj.to) {
        ctl.sendRaw(JSON.stringify({
          action: 'announce', info_hash: hash, peer_id: peerId, to_peer_id: obj.to,
          offer_id: wtOfferId(obj.game, obj.code, obj.re), answer: { type: 'answer', sdp: obj.sdp }
        }));
      }
    }
  });
}

function openWsRelay(url, topic, peerId, cb) {
  return openSocket(url, null, cb, {
    onOpen: function (ctl) {
      if (ctl.sendRaw(JSON.stringify({ t: 'join', room: topic, from: peerId }))) ctl.markReady();
      else ctl.die();
    },
    onMessage: function (data) {
      if (typeof data !== 'string') return;
      var m;
      try { m = JSON.parse(data); } catch (e) { return; }
      if (m && m.room === topic && m.msg && typeof m.msg === 'object') cb.msg(m.msg);
    },
    send: function (obj, ctl) { ctl.sendRaw(JSON.stringify({ t: 'msg', room: topic, msg: obj })); }
  });
}

// ---- RelaySignal: Match-compatible signaling over public WebSocket relays ----

/** Signaling for 4-letter room codes over public WebSocket relays + discovered STUN/TURN ICE servers.
 * opts: { seat (1|2), app/game (string or null to listen for any app), code (4-letter room code),
 *         namespace (optional room namespace, default 'blip-net'), relays, iceServers, turnUrl, probe,
 *         onCode(code), onOther(offer) }. */
function RelaySignal(opts) {
  opts = opts || {};
  var host = opts.seat === 1, game = opts.app !== undefined ? opts.app : (opts.game || null);
  var code = (opts.code || '').toUpperCase();
  var ns = opts.namespace || 'blip-net';
  var topic = 'blip-net/v1/' + ns + '/' + code;
  var peerId = ('-BN0140-' + randomHex(8)).slice(0, 20);
  var onCode = opts.onCode || null, onOther = opts.onOther || null;
  var onState = function () {}, state = 'idle', since = 0;
  var deliver = null, early = [], closed = false, quieted = false;
  var conns = [], connGen = 0, readyCount = 0, deadCount = 0;
  var mine = null, pending = null, seen = new Set();
  var pickedRe = 0, yielded = false;
  var connectTimer = null, repeatTimer = null, yieldTimer = null;
  var T = times();

  // Discover working STUN/TURN servers once for this match.
  var customIce = opts.iceServers !== undefined ? opts.iceServers : root.blipNetIceServers;
  var iceOk = null;
  var icePromise = discoverIce({
    iceServers: opts.iceServers,
    turnUrl: opts.turnUrl,
    noDefaults: opts.noDefaults,
    probe: opts.probe
  }).then(function (servers) {
    iceOk = Array.isArray(customIce) ? true : servers.length > 0;
    // If default probing timed out transiently, still give WebRTC two fast public STUN servers as a last chance.
    if (!servers.length && !opts.noDefaults && !Array.isArray(customIce)) return PUBLIC_STUN.slice(0, 2);
    return servers;
  });

  function tell(s) { if (s !== state) { state = s; onState(s); } }
  function give(msg) { if (deliver) deliver(msg); else early.push(msg); }

  function relaySpecs() {
    var list = opts.relays !== undefined ? opts.relays : (root.blipNetRelays || PUBLIC_RELAYS);
    return (list || []).map(normalizeRelay).filter(Boolean);
  }

  function broadcast(obj) {
    for (var i = 0; i < conns.length; i++) if (conns[i].ready) conns[i].send(obj);
  }

  function clearTimers() {
    clearTimeout(connectTimer); connectTimer = null;
    clearInterval(repeatTimer); repeatTimer = null;
    clearTimeout(yieldTimer); yieldTimer = null;
  }

  function closeConns() {
    connGen++;
    clearTimers();
    var old = conns; conns = [];
    readyCount = 0; deadCount = 0;
    for (var i = 0; i < old.length; i++) old[i].close();
  }

  function startRepeat() {
    clearInterval(repeatTimer);
    repeatTimer = setInterval(function () {
      if (closed || quieted || !readyCount) return;
      if (Date.now() - since > T.relayFor) { closeConns(); return tell('idle'); }
      if (mine) broadcast(mine);
      else if (!host && state === 'waiting') broadcast({ t: 'knock', code: code, from: peerId });
    }, T.relayRepeat);
  }

  function onRelayMsg(m) {
    if (closed || quieted || !m || typeof m !== 'object') return;
    if (m.from === peerId) return;
    if (m.code && m.code !== code) return;
    if (m.t === 'knock') {
      if (host && mine) broadcast(mine);
      return;
    }
    if (m.t === 'pick') {
      if (!host && m.game === game && m.to && m.to !== peerId) {
        clearTimeout(yieldTimer); yieldTimer = null;
        yielded = true;
        give({ t: 'rival', re: m.re });
      }
      return;
    }
    if ((m.t !== 'offer' && m.t !== 'answer') || typeof m.sdp !== 'string' || m.sdp.length > MAX_SDP) return;
    var dedup = m.t + ':' + (m.from || '') + ':' + (m.re || 0) + ':' + (m.game || '');
    if (seen.has(dedup)) return;
    seen.add(dedup);
    if (seen.size > 128) seen.delete(seen.values().next().value);

    if (!host && m.t === 'offer') {
      if (game === null || m.game !== game) {
        if (onOther) onOther({ game: m.game, code: code, sdp: m.sdp, re: m.re, from: m.from });
        return;
      }
      var deliverOffer = function () {
        if (closed || quieted) return;
        if (onCode) onCode(code);
        tell('heard');
        give({ t: 'offer', sdp: m.sdp, re: m.re, from: m.from, key: (m.from || '') + ':' + (m.re || 0) });
      };
      if (yielded) {
        clearTimeout(yieldTimer);
        yieldTimer = setTimeout(function () { yieldTimer = null; yielded = false; deliverOffer(); }, Math.min(T.giveUp || 1500, 1500));
      } else {
        deliverOffer();
      }
    } else if (host && m.t === 'answer' && m.game === game) {
      if (m.to && m.to !== peerId) return;
      if (pickedRe === m.re) return;
      pickedRe = m.re;
      if (m.from) broadcast({ t: 'pick', to: m.from, re: m.re, game: game || '', code: code, from: peerId });
      tell('heard');
      give({ t: 'answer', sdp: m.sdp, re: m.re, from: m.from });
    } else if (!host && m.t === 'answer' && m.game === game && (!m.to || m.to !== peerId)) {
      if (yieldTimer) { clearTimeout(yieldTimer); yieldTimer = null; }
      else if (!mine || mine.t !== 'answer' || mine.re !== m.re) {
        yielded = true;
        give({ t: 'rival', re: m.re });
      }
    }
  }

  function connect() {
    if (closed) return;
    quieted = false;
    closeConns();
    var specs = relaySpecs();
    if (!specs.length || !root.WebSocket) return tell('offline');
    since = Date.now();
    tell('connecting');
    var total = specs.length, gen = connGen;
    connectTimer = setTimeout(function () {
      if (!closed && !quieted && gen === connGen && !readyCount) { closeConns(); tell('offline'); }
    }, T.relayConnect);
    specs.forEach(function (spec) {
      var conn = null;
      var cb = {
        ready: function () {
          if (closed || quieted || gen !== connGen) return;
          readyCount++;
          clearTimeout(connectTimer); connectTimer = null;
          if (state === 'connecting') tell('waiting');
          if (host && mine) conn.send(mine);
          else if (!host && pending) {
            var p = pending; pending = null;
            onRelayMsg({ t: 'offer', game: p.game, code: p.code || code, sdp: p.sdp, re: p.re, from: p.from });
          } else if (!host && mine) conn.send(mine);
          else if (!host) conn.send({ t: 'knock', code: code, from: peerId });
          if (readyCount === 1) startRepeat();
        },
        msg: onRelayMsg,
        dead: function () {
          if (closed || quieted || gen !== connGen) return;
          deadCount++;
          var open = 0;
          for (var i = 0; i < conns.length; i++) if (conns[i].ready) open++;
          readyCount = open;
          if (!readyCount && deadCount >= total) { closeConns(); tell('offline'); }
        }
      };
      if (spec.kind === 'mqtt') conn = openMqttRelay(spec.url, topic, peerId, cb);
      else if (spec.kind === 'wt') conn = openWtRelay(spec.url, topic, peerId, cb);
      else conn = openWsRelay(spec.url, topic, peerId, cb);
      if (gen === connGen) conns.push(conn);
    });
  }

  return {
    get state() { return state; },
    get since() { return since; },
    get pending() { return !!pending; },
    get relays() { return readyCount; },
    get iceOk() { return iceOk; },
    get iceServers() { return icePromise; },
    set onState(f) { onState = f || function () {}; },
    start: function (onMessage) {
      deliver = onMessage;
      early.splice(0).forEach(onMessage);
      if (state === 'idle' && !closed) connect();
    },
    hand: function (offer) {
      if (!host && offer && typeof offer.sdp === 'string') pending = offer;
    },
    begin: function () {
      if (closed) return;
      if (state === 'idle' || state === 'offline') connect();
    },
    send: function (msg) {
      if (closed || (msg.t !== 'offer' && msg.t !== 'answer')) return;
      mine = { t: msg.t, game: game || '', code: code, re: msg.re, sdp: msg.sdp, from: peerId };
      if (msg.to) mine.to = msg.to;
      if (readyCount) broadcast(mine);
      else if (state === 'idle' || state === 'offline') connect();
    },
    quiet: function () {
      quieted = true;
      closeConns();
    },
    wake: function () {
      if (closed) return;
      seen.clear();
      mine = null;
      pickedRe = 0;
      connect();
    },
    close: function () {
      if (closed) return;
      closed = true;
      quieted = true;
      closeConns();
    }
  };
}

root.BlipRelay = {
  RelaySignal: RelaySignal,
  discoverIce: discoverIce,
  checkLobby: checkLobby,
  PUBLIC_RELAYS: PUBLIC_RELAYS,
  PUBLIC_STUN: PUBLIC_STUN,
  PUBLIC_TURN: PUBLIC_TURN,
  _mqtt: { connect: mqttConnect, subscribe: mqttSubscribe, publish: mqttPublish, ping: mqttPing, Parser: MqttParser },
  _wt: { infoHash: wtInfoHash, offerId: wtOfferId, parseOfferId: parseWtOfferId }
};
}(typeof window !== 'undefined' ? window : globalThis));
