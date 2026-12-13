/* blip-net (MIT): github.com/jacobandresen/blip-net
 *
 * Two devices, no server: pairing by sound and the link between them, for a game or any app two devices share.
 *
 * The devices pair by the blip-beep (BlipBeep, beep.js): the host beeps its WebRTC offer, the guest beeps its
 * answer, and play goes straight between the two over the local network (host candidates only; no STUN, no TURN).
 * A match (Match) carries the app's packets both ways and tells its status. A game can keep itself in step with the
 * lockstep crate (rust/), whose calls into the page plug() provides.
 *
 * window.BlipNet: tableCode, validCode, seedFor, wifiCheck, BeepSignal, Match, plug, ENDS, T. Tests shorten the
 * waits with window.blipNetTimes, carry the beeps through window.blipBeepTap, and rewrite what a device says about
 * itself with window.blipNetMangle.
 */
(function () {
'use strict';
var root = typeof window !== 'undefined' ? window : globalThis;

// ---- Codes and seeds ----

// Table codes skip letters a player could misread: B/8, G/6, I/1, O/0, Q, S/5, U/V, Z/2.
var LETTERS = 'ACDEFHJKLMNPRTWXY';
function tableCode(random) {
  random = random || Math.random;
  var s = '';
  for (var i = 0; i < 4; i++) s += LETTERS[Math.floor(random() * LETTERS.length) % LETTERS.length];
  return s;
}
function validCode(code) { return typeof code === 'string' && /^[ACDEFHJKLMNPRTWXY]{4}$/.test(code); }
// The match's random numbers: FNV-1a of the code, the same on both devices before they have met.
function seedFor(code) {
  var h = 0x811c9dc5;
  for (var i = 0; i < code.length; i++) { h ^= code.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h >>> 0;
}

function hex(buf) { return Array.from(new Uint8Array(buf), function (b) { return (b < 16 ? '0' : '') + b.toString(16); }).join(''); }
function randomId() { return hex(root.crypto.getRandomValues(new Uint8Array(8))); }
function cryptoRandom() { return root.crypto.getRandomValues(new Uint32Array(1))[0] / 4294967296; }

// ---- Timings (ms); tests shorten them through window.blipNetTimes ----

var T = Object.assign({
  gather: 2500,       // longest wait for ICE candidates before an offer or answer goes
  slow: 8000,         // still connecting: perhaps a network that keeps devices apart
  giveUp: 30000,      // a link that never comes: say so
  quiet: 2500,        // no play from the peer: it is waiting (a hidden tab, a stall)
  gone: 12000,        // no word at all from the peer, on top of giveUp (mending by sound takes beeps): it has left
  redial: 4000,       // a dropped connection gets this long to come back by itself before it is beeped again
  beat: 1000,         // the heartbeat that shows a device is still there while its app waits
  leave: 8000,        // an ended match's card stays up this long before the page goes back
  beepFor: 120000,    // a host beeps this long for a guest, then waits for a tap
  heard: 20000,       // an offer heard on another page is still answered this long after
  tries: 3,           // links that fail after an answer is heard before the network is named
  unheard: 40000,     // a guest whose answer brings no link and no offer again for this long says so (two beep cycles)
  answerAfter: 2500,  // a guest answers within this, at random: two listeners rarely answer over each other
  hint: 20000,        // a listener that has heard nothing this long is told what the other device should do
  reach: 7000,        // the handshake's own checks unanswered this long: the network keeps the devices apart
  probe: 2500,        // longest wait when probing public STUN/TURN servers
  gatherRelay: 5000,  // longest wait for ICE candidates when STUN/TURN servers are used
  reachRelay: 12000,  // reachability check delay when using public ICE servers
  relayConnect: 8000, // longest wait for at least one public signaling relay to open
  relayRepeat: 4000,  // interval to re-announce an offer or knock while waiting on relays
  relayFor: 300000,   // a lobby room waits this long before going idle
  relayTries: 2       // failed relay WebRTC attempts before clearly naming a blocked link
}, root.blipNetTimes || {});

// ---- The Wi-Fi check ----
//
// Two devices play over the network they share, so each needs an address on one. WebRTC names this device's own
// addresses without asking anyone: none (no Wi-Fi, flight mode) and there is nothing to beep. Whether the Wi-Fi lets
// the two devices reach each other only the link itself can tell: that is the handshake after the beeps, and a network
// that keeps devices apart is named then (blocked).
function wifiCheck() {
  if (!root.RTCPeerConnection) return Promise.resolve(0);
  var pc = new RTCPeerConnection({ iceServers: [] });
  pc.createDataChannel('check');
  return pc.createOffer().then(function (o) { return pc.setLocalDescription(o); })
    .then(function () {
      return new Promise(function (resolve) {
        if (pc.iceGatheringState === 'complete') return resolve();
        var t = setTimeout(resolve, T.gather);
        pc.addEventListener('icegatheringstatechange', function () { if (pc.iceGatheringState === 'complete') { clearTimeout(t); resolve(); } });
      });
    })
    .then(function () {
      var sdp = pc.localDescription.sdp;
      if (root.blipNetMangle) sdp = root.blipNetMangle(sdp);
      pc.close();
      return (sdp.match(/^a=candidate:\S+ \d+ udp \d+ \S+ \d+ typ host/gim) || []).length;
    }, function () { pc.close(); return 0; });
}

// ---- The blip-beep: the offer and the answer as sound (blip_beep.js) ----
//
// Turn by turn: the host beeps its offer, then keeps quiet long enough for an answer; the guest answers each offer it
// hears. Each device hears its own beeps too, and passes over its own kind. `game` names the app (the wire still says
// "game"); null listens for any app (a lobby), and an offer for another app goes to onOther.

var HANDOFF = 'blip-beep-heard';
function BeepSignal(seat, game, code, onCode, onOther) {
  var host = seat === 1, beep = root.BlipBeep, deliver = null, early = [];
  var ctx = null, stream = null, node = null, source = null, listener = null, analyser = null, closed = false;
  var mine = null, mineRe = 0, timer = null, answerTimer = null, yieldTimer = null, since = 0, state = 'idle', pending = null, onState = function () {};
  var yielded = false, otherHostAt = 0, tooLong = false, session = null;
  // iOS: while pairing, the audio session plays and records, so the silent switch does not mute the beep; then back.
  function audioSession(on) {
    var s = root.navigator && navigator.audioSession;
    if (!s) return;
    try {
      if (on && session === null) { session = s.type; s.type = 'play-and-record'; }
      else if (!on && session !== null) { s.type = session; session = null; }
    } catch (e) {}
  }
  function tell(s) { if (s !== state) { state = s; onState(s); } }
  function scope() {
    if (!analyser && ctx) { analyser = ctx.createAnalyser(); analyser.fftSize = 1024; }
    return analyser;
  }
  function play(bytes) {
    if (!ctx || closed) return 0;
    var pcm = beep.encode(bytes, ctx.sampleRate), buf = ctx.createBuffer(1, pcm.length, ctx.sampleRate);
    buf.getChannelData(0).set(pcm);
    var src = ctx.createBufferSource(), gain = ctx.createGain();
    gain.gain.value = 0.9;
    src.buffer = buf; src.connect(gain); gain.connect(ctx.destination); gain.connect(scope());
    src.start();
    if (root.blipBeepTap) root.blipBeepTap(pcm, ctx.sampleRate);   // tests carry the sound to the other devices
    return pcm.length / ctx.sampleRate;
  }
  // The host's turn: its offer, then quiet for the answer (gathering, then a beep of the same length).
  function offerLoop() {
    clearTimeout(timer);
    if (closed || !mine || state !== 'beeping') return;
    if (Date.now() - since > T.beepFor) { quiet(); return tell('idle'); }   // nobody came: a tap starts again
    var took = play(mine);
    // Quiet for the answer (gathering, a moment, its beep), and a random while more, so two hosts in one room drift
    // apart instead of beeping over each other for ever.
    timer = setTimeout(offerLoop, (2 * took + 3 + 2 * took * Math.random()) * 1000);
  }
  // Another table's offer was on the air: its answer comes next, so the air is left to it.
  function yieldAir() {
    var took = beep.seconds(mine ? mine.length : 90);
    clearTimeout(timer);
    timer = setTimeout(offerLoop, (3 * took + 3 + took * Math.random()) * 1000);
  }
  function same(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }
  function smaller(a, b) {
    for (var i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] < b[i];
    return a.length < b.length;
  }
  function give(msg) { if (deliver) deliver(msg); else early.push(msg); }
  function heard(bytes) {
    if (closed) return;
    var r = beep.expand(bytes);
    if (!r || same(bytes, mine)) return;   // our own beep, heard back
    if (host && r.kind === 'offer') {
      if (state === 'beeping' && r.code !== code) {
        yieldAir();
        // Both devices beeping for the same app: neither listens, so neither pairs. Told for a while (redrawn after).
        if (r.game === game) { otherHostAt = Date.now(); onState(state); setTimeout(function () { onState(state); }, T.hint); }
      }
      return;
    }
    if (!host && r.kind === 'offer' && r.game !== game) { if (!code && onOther) onOther(r, bytes); return; }
    if (r.game !== game) return;
    if (host && r.kind === 'answer' && r.code === code && r.re === mineRe && state === 'beeping') {
      clearTimeout(timer);
      tell('heard');
      give({ t: 'answer', sdp: r.sdp, re: r.re });
    } else if (!host && r.kind === 'offer' && (!code || r.code === code)) {
      var deliverOffer = function () {
        if (closed) return;
        if (!code) { code = r.code; if (onCode) onCode(code); }
        tell('heard');
        give({ t: 'offer', sdp: r.sdp, re: r.re, key: Array.from(bytes).join() });
      };
      if (yielded) {
        clearTimeout(yieldTimer);
        var waitMs = T.gather + T.answerAfter + beep.seconds(bytes.length) * 1000 + 1500;
        yieldTimer = setTimeout(function () { yieldTimer = null; yielded = false; deliverOffer(); }, waitMs);
      } else {
        deliverOffer();
      }
    } else if (!host && r.kind === 'answer' && code && r.code === code) {
      // Another device answered this table's offer: stay off the air (and off the host's UDP port) while it links.
      if (yieldTimer) { clearTimeout(yieldTimer); yieldTimer = null; }
      else if (answerTimer) { clearTimeout(answerTimer); answerTimer = null; yielded = true; give({ t: 'rival', re: r.re }); }
      else if (mine && r.re === mineRe && smaller(bytes, mine)) { yielded = true; give({ t: 'rival', re: r.re }); }
    }
  }
  function listen() {
    var md = navigator.mediaDevices;
    if (!md || !md.getUserMedia) return Promise.reject(new Error('no microphone'));
    return md.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } }).then(function (s) {
      if (closed) { s.getTracks().forEach(function (t) { t.stop(); }); return; }
      if (stream) stream.getTracks().forEach(function (t) { t.stop(); });   // two taps: keep one microphone
      stream = s;
      listener = beep.Listener(ctx.sampleRate, heard);
      source = ctx.createMediaStreamSource(s);
      node = ctx.createScriptProcessor(4096, 1, 1);
      node.onaudioprocess = function (e) { if (!closed && listener) listener.push(e.inputBuffer.getChannelData(0).slice()); };
      source.connect(node);
      source.connect(scope());
      node.connect(ctx.destination);   // a processor runs only when it leads somewhere; it writes silence
      // A microphone taken away (another app, a revoked permission) says so instead of hearing nothing for ever.
      s.getAudioTracks().forEach(function (t) { t.onended = function () { if (stream === s && !closed) { quiet(); tell('nomic'); } }; });
    });
  }
  function quiet() {
    clearTimeout(timer); clearTimeout(answerTimer); clearTimeout(yieldTimer);
    yieldTimer = null;
    if (node) { node.onaudioprocess = null; node.disconnect(); }
    if (source) source.disconnect();
    if (stream) stream.getTracks().forEach(function (t) { t.onended = null; t.stop(); });
    node = source = stream = listener = null;
    audioSession(false);
  }
  // Sound stopped by the system (a call, another app): resumed if it may be; if not, a tap starts it again.
  function watch() {
    ctx.onstatechange = function () {
      if (closed || !ctx || ctx.state === 'running' || ctx.state === 'closed') return;
      if (state !== 'beeping' && state !== 'listening') return;
      ctx.resume().catch(function () {});
      setTimeout(function () {
        if (!closed && ctx && ctx.state !== 'running' && (state === 'beeping' || state === 'listening')) { quiet(); tell('idle'); }
      }, 1000);
    };
  }
  function begin() {
    if (closed || state === 'beeping' || state === 'listening' || state === 'heard' || state === 'checking') return;
    // This device's address does not fit in a beep: no tap changes that.
    if (tooLong) return tell('toolong');
    var AC = root.AudioContext || root.webkitAudioContext;
    if (!AC || !beep) return tell('nomic');
    if (!ctx) { ctx = new AC(); watch(); }
    if (ctx.resume) ctx.resume().catch(function () {});
    tell('checking');
    audioSession(true);
    // The microphone first: Safari names this device's addresses only to a page that may use it, so the Wi-Fi check
    // before it would find none on Wi-Fi.
    (stream ? Promise.resolve() : listen()).then(function () {
      if (closed) return Promise.reject(null);
      return wifiCheck();
    }, function () {
      if (!closed) { quiet(); tell('nomic'); }
      return Promise.reject(null);
    }).then(function (addresses) {
      if (closed) return;
      if (!addresses) { quiet(); return tell('nonet'); }
      if (tooLong) { quiet(); return tell('toolong'); }
      since = Date.now();
      tell(host ? 'beeping' : 'listening');
      if (pending) { var p = pending; pending = null; heard(p); }
      if (host) offerLoop();
    }, function () {});
  }
  return {
    get state() { return state; },
    get since() { return since; },
    get otherHost() { return host && state === 'beeping' && Date.now() - otherHostAt < T.hint; },
    set onState(f) { onState = f; },
    get pending() { return !!pending; },
    get analyser() { return analyser; },
    get ctx() { return ctx; },
    start: function (onMessage) { deliver = onMessage; early.splice(0).forEach(onMessage); },
    // An offer heard on another page (a lobby, another app's page): answered as soon as sound may play.
    hand: function (bytes) { if (!host) pending = bytes; },
    // From a tap: sound needs one to start, and the microphone may ask.
    begin: begin,
    // Without a tap: when this page may already play sound (a tap on the page before), it starts at once.
    auto: function () {
      var AC = root.AudioContext || root.webkitAudioContext;
      if (!AC || !beep || ctx || closed) return;
      ctx = new AC();
      watch();
      var go = function () { if (ctx && ctx.state === 'running' && state === 'idle') begin(); };
      if (ctx.resume) ctx.resume().then(go, function () {});
      setTimeout(go, 0);
    },
    send: function (msg) {
      if (closed || (msg.t !== 'offer' && msg.t !== 'answer')) return;
      var bytes = beep.compact(msg.sdp, msg.t, code || '', game || '', msg.re);
      if (!bytes || bytes.length > beep.MAX_DATA) { tooLong = true; quiet(); return tell('toolong'); }
      mine = bytes; mineRe = msg.re;
      if (!host) {
        clearTimeout(answerTimer);
        var after = Math.random() * T.answerAfter;
        answerTimer = setTimeout(function () { answerTimer = null; if (!closed) play(bytes); }, after);
        return;
      }
      if (!ctx || state === 'idle' || state === 'nomic' || state === 'nonet' || state === 'checking' || state === 'toolong') return;   // waits
      // A new offer while beeping goes at once; after a pairing (a dropped link) a moment first, for the guest's
      // microphone to come back on.
      var again = state !== 'beeping';
      tell('beeping');
      since = Date.now();
      clearTimeout(timer);
      timer = setTimeout(offerLoop, again ? 1500 : 0);
    },
    // Playing, the microphone is off (and its light); a link to mend by sound turns it on again.
    quiet: quiet,
    wake: function () { if (ctx && !stream && !closed && state !== 'nomic') listen().catch(function () { tell('nomic'); }); },
    close: function () {
      if (closed) return;
      closed = true;
      quiet();
      if (ctx) ctx.close().catch(function () {});
    }
  };
}

// ---- The match ----

var MAX_PACKET = 512, MAX_INBOX = 512, MAX_SDP = 12000, MAX_CTL = 2048;

// Statuses: looking (beeping or listening), connecting, slow, playing, waiting (peer paused), redialing, moving (both
// going on together: Match.go), and the ends:
// left, blocked (the network keeps them apart), unheard (no link came of the beeps), mismatch, busy (the other device
// is already in a match with another page), desync.
var ENDS = { left: 1, blocked: 1, unheard: 1, mismatch: 1, busy: 1, desync: 1 };

// Two devices' host addresses on one network (IPv4: one /24, a home or hotspot network, an iPhone hotspot's /28 inside
// one; IPv6: one /64, link-local fe80:: aside, which every device has) are one network that keeps them apart; none in
// common, two networks. Names hidden behind mDNS count as one network: nothing to tell.
function networks(sdp) {
  var out = [];
  ((sdp || '').match(/^a=candidate:\S+ \d+ udp \d+ \S+ \d+ typ host/gim) || []).forEach(function (l) {
    var addr = l.split(' ')[4];
    var v4 = /^(\d+\.\d+\.\d+)\.\d+$/.exec(addr);
    if (v4) return out.push(v4[1]);
    if (addr.indexOf(':') < 0 || /^fe[89ab]/i.test(addr)) return;
    out.push(expand6(addr).slice(0, 4).join(':'));
  });
  return out;
}
// An IPv6 address as its eight groups, :: filled in.
function expand6(a) {
  var halves = a.toLowerCase().split('::'), head = halves[0] ? halves[0].split(':') : [], tail = halves.length > 1 && halves[1] ? halves[1].split(':') : [];
  var groups = head.concat(new Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), tail);
  return groups.map(function (g) { return (parseInt(g, 16) || 0).toString(16); });
}
function apartWhy(mine, theirs) {
  var a = networks(mine), b = networks(theirs);
  if (!a.length || !b.length) return 'apart';
  return a.some(function (x) { return b.indexOf(x) >= 0; }) ? 'apart' : 'networks';
}

/** A match between this device (opts.seat: 1 the host, 2 the guest) and the other, for opts.app (a short lowercase
 * word naming what is paired; opts.game is the same), on the beeps of
 * opts.signal (a BeepSignal). opts.code: the table's code (the host's own; a guest without one takes the offer's);
 * opts.build: what both must agree on; opts.onStatus(status, detail). */
function Match(opts) {
  var host = opts.seat === 1, me = randomId(), game = opts.app || opts.game, build = null, code = opts.code, signal = opts.signal;
  var iceSource = opts.iceServers !== undefined ? opts.iceServers : (signal && signal.iceServers !== undefined ? signal.iceServers : null);
  var useRelay = iceSource !== null, iceServers = [];
  var pc = null, ctl = null, play = null, everPlayed = false, status = '', ended = false, peerSession = null;
  var inbox = [], heardAt = 0, playedAt = 0, dialAt = 0, mendAt = 0, refused = 0, fails = 0;
  var redialTimer = null, beat = null, greeted = false, moving = null, theirSdp = '', mySdp = '', why = null, probing = false;
  var offerId = 0, lastOffer = null, lastAnswer = null, lastRe = 0, lastFrom = null;
  var onStatus = opts.onStatus || function () {}, onGo = opts.onGo || function () {};

  function set(s, detail) {
    if (ended || s === status) return;
    status = s;
    if (ENDS[s]) { ended = true; stop(); }
    onStatus(s, detail);
  }
  function stop() {
    clearTimeout(redialTimer); clearInterval(beat);
    // Going on together (go) is no goodbye: the other page is on its way too.
    if (ctl && ctl.readyState === 'open' && !moving) { try { ctl.send(JSON.stringify({ t: 'bye' })); } catch (e) {} }
    signal.close();
    var c = pc;
    // A moment for the goodbye to leave before the link goes.
    if (c) setTimeout(function () { try { c.close(); } catch (e) {} }, 200);
  }
  function linked() { return !!(ctl && ctl.readyState === 'open' && greeted); }

  // What the beeps carry: offers (to the guest) and answers (to the host).
  function onSignal(msg) {
    if (msg.t === 'rival') msg.sdp = '';
    if (ended || typeof msg.sdp !== 'string' || msg.sdp.length > MAX_SDP) return;
    if (!host && msg.t === 'offer') {
      if (linked()) return;   // a match under way: an offer now is an echo, or a recording played back
      var alive = pc && pc.connectionState !== 'failed' && pc.connectionState !== 'closed';
      if (msg.key === lastOffer && alive) {
        // The host missed our answer, or we are still making it.
        if (lastAnswer) {
          dialAt = Date.now();
          var resend = { t: 'answer', sdp: lastAnswer, re: msg.re };
          if (msg.from || lastFrom) resend.to = msg.from || lastFrom;
          signal.send(resend);
        }
        return;
      }
      lastOffer = msg.key;
      lastRe = msg.re;
      lastFrom = msg.from || null;
      lastAnswer = null;
      theirSdp = msg.sdp;
      answer(msg.sdp, msg.re, msg.from);
    } else if (!host && msg.t === 'rival') {
      if (linked() || (pc && pc.connectionState === 'connected') || !lastOffer || msg.re !== lastRe) return;
      // Another device answered the same offer: we leave the host to it (and stop knocking at its address).
      if (pc) { try { pc.close(); } catch (e) {} }
      pc = ctl = play = null;
      lastOffer = lastAnswer = null;
      set(everPlayed ? 'redialing' : 'looking');
    } else if (host && msg.t === 'answer') {
      if (msg.re !== offerId || !pc || pc.signalingState !== 'have-local-offer') return;
      dialAt = Date.now();
      theirSdp = msg.sdp;
      if (!everPlayed) set('connecting');
      pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp }).catch(function () { redial(); });
    }
  }

  function connection() {
    if (pc) { try { pc.close(); } catch (e) {} }
    // Beep mode uses host candidates only ({ iceServers: [] }); relay mode uses the discovered STUN/TURN list.
    var c = new RTCPeerConnection({ iceServers: useRelay ? iceServers : [] });
    pc = c;
    // Negotiated channels open on both sides without another round of signalling. Play is unordered and never
    // resent: a late input is useless, and every packet repeats the last eight anyway.
    greeted = false;
    ctl = c.createDataChannel('ctl', { negotiated: true, id: 0, ordered: true });
    play = c.createDataChannel('play', { negotiated: true, id: 1, ordered: false, maxRetransmits: 0 });
    play.binaryType = 'arraybuffer';
    ctl.onopen = function () { if (pc === c) ctl.send(JSON.stringify({ t: 'hi', session: me, build: build, game: game, seat: opts.seat })); };
    ctl.onmessage = function (e) { if (pc === c) onCtl(e.data); };
    // The peer's side of the link went: our own state can take a while to say so.
    ctl.onclose = function () { if (pc === c && !ended && !moving) { clearTimeout(redialTimer); redialTimer = setTimeout(function () { if (pc === c) redial(); }, 300); } };
    play.onmessage = function (e) {
      if (pc !== c || !(e.data instanceof ArrayBuffer) || e.data.byteLength > MAX_PACKET || !e.data.byteLength) { refused++; return; }
      heardAt = playedAt = Date.now();
      inbox.push(new Uint8Array(e.data));
      if (inbox.length > MAX_INBOX) inbox.shift();
    };
    c.onconnectionstatechange = function () {
      if (pc !== c) return;
      var s = c.connectionState;
      if (s === 'failed') redial();
      else if (s === 'disconnected') {
        clearTimeout(redialTimer);
        redialTimer = setTimeout(function () { if (pc === c && c.connectionState !== 'connected') redial(); }, T.redial);
      }
    };
    return c;
  }
  function gathered(c) {
    return new Promise(function (resolve) {
      if (c.iceGatheringState === 'complete') return resolve();
      var t = setTimeout(resolve, useRelay ? T.gatherRelay : T.gather);
      c.addEventListener('icegatheringstatechange', function () {
        if (c.iceGatheringState === 'complete') { clearTimeout(t); resolve(); }
      });
    });
  }
  function offer() {
    var c = connection(), id = 1 + Math.floor(cryptoRandom() * 65535);
    offerId = id;
    dialAt = 0;   // the clock starts when the answer is heard: until then the host is waiting for its guest
    c.createOffer().then(function (o) { return c.setLocalDescription(o); })
      .then(function () { return gathered(c); })
      .then(function () { if (pc === c && !ended) { mySdp = mangle(c.localDescription.sdp); signal.send({ t: 'offer', sdp: mySdp, re: id }); } })
      .catch(function () {
        if (pc === c && !ended) {
          why = useRelay ? 'webrtc' : 'apart';
          set('blocked', why);
        }
      });
  }
  function answer(sdp, re, from) {
    var c = connection();
    dialAt = Date.now();
    if (!everPlayed) set('connecting');
    c.setRemoteDescription({ type: 'offer', sdp: sdp })
      .then(function () { return c.createAnswer(); })
      .then(function (a) { return c.setLocalDescription(a); })
      .then(function () { return gathered(c); })
      .then(function () {
        if (pc !== c || ended) return;
        lastAnswer = mySdp = mangle(c.localDescription.sdp);
        var reply = { t: 'answer', sdp: lastAnswer, re: re };
        if (from) reply.to = from;
        signal.send(reply);
      })
      .catch(function () {
        if (pc !== c || ended) return;
        lastOffer = null;
        if (!everPlayed && (useRelay || ++fails >= T.tries)) {
          why = useRelay ? 'webrtc' : 'apart';
          return set('blocked', why);
        }
        set(everPlayed ? 'redialing' : 'looking');
      });
  }
  // A dropped link: the app waits (a lockstep game simply holds its tick), and the devices pair again.
  function redial() {
    if (ended) return;
    if (pc) { try { pc.close(); } catch (e) {} }
    pc = ctl = play = null;
    greeted = false;
    // Repeated failures before a link opens name the trouble promptly rather than looping forever.
    var maxTries = useRelay ? T.relayTries : T.tries;
    if (!everPlayed && dialAt && (host || useRelay) && ++fails >= maxTries) {
      why = useRelay ? 'relay' : apartWhy(mySdp, theirSdp);
      return set('blocked', why);
    }
    // Noticing a dead link can take seconds: the time to mend it by beep counts from here.
    if (everPlayed && status !== 'redialing') mendAt = Date.now();
    set(everPlayed ? 'redialing' : host ? 'looking' : 'connecting');
    signal.wake();
    if (host) offer();
  }
  // Can the two devices reach each other at all? On a network that lets them, the handshake's checks are answered in
  // milliseconds; when none of ours is answered and none of theirs arrives, the network keeps them apart (a guest or
  // café Wi-Fi with client isolation, a VPN), or they are on two networks: said at once, not after minutes of retries.
  function reach() {
    var c = pc;
    if (!c || !c.getStats) return;
    probing = true;
    c.getStats().then(function (stats) {
      probing = false;
      if (pc !== c || ended || everPlayed || linked()) return;
      var sent = 0, heard = 0;
      stats.forEach(function (r) {
        if (r.type !== 'candidate-pair') return;
        sent += r.requestsSent || 0;
        heard += (r.responsesReceived || 0) + (r.requestsReceived || 0);
      });
      if (sent >= 3 && !heard) { why = useRelay ? 'relay' : apartWhy(mySdp, theirSdp); set('blocked', why); }
    }, function () { probing = false; });
  }
  // Tests rewrite what a device says about itself (window.blipNetMangle), to play a network that drops it.
  function mangle(sdp) { return root.blipNetMangle ? root.blipNetMangle(sdp) : sdp; }

  function onCtl(data) {
    if (typeof data !== 'string' || data.length > MAX_CTL) { refused++; return; }
    var m;
    try { m = JSON.parse(data); } catch (e) { refused++; return; }
    if (!m || typeof m.t !== 'string') { refused++; return; }
    heardAt = Date.now();
    if (m.t === 'hi') {
      // One greeting per link: the peer must be the same app and build, in the other seat, and after a drop the
      // same page as before.
      if (greeted) { refused++; return; }
      if (m.build !== build || m.game !== game) return set('mismatch');
      if (m.seat !== (host ? 2 : 1)) { refused++; return; }
      if (peerSession && m.session !== peerSession) {
        // Another page where our partner was (a reload): a match can't be picked up there. It is told, and its link
        // goes; we wait on for our own.
        refused++;
        try { ctl.send(JSON.stringify({ t: 'nope' })); } catch (e) {}
        return;
      }
      greeted = true;
      peerSession = m.session;
      everPlayed = true;
      fails = 0;
      signal.quiet();
      dialAt = 0;
      playedAt = Date.now();
      set('playing');
    } else if (m.t === 'go') {
      // The other device goes on to `to` (a game, a menu, a next step: the page's own names), and this one follows.
      if (!greeted || typeof m.to !== 'string' || !m.to || m.to.length > 64 || !validCode(m.code) || (m.seat !== 1 && m.seat !== 2)) { refused++; return; }
      // Both at once: the host's choice stands.
      if (moving && host) return;
      follow(m.to, m.code, m.seat === 1 ? 2 : 1);
    } else if (m.t === 'bye') {
      if (!moving) set('left');
    } else if (m.t === 'nope') {
      set('busy');
    }
  }

  // Going on together: both pages leave for `to`, and meet again there by beep with a fresh code, in the same seats
  // (`mySeat`). The ticket is what the next page needs (follow.save keeps it across the navigation).
  function follow(to, newCode, mySeat) {
    moving = { to: to, code: newCode, seat: mySeat, game: game, at: Date.now() };
    clearTimeout(redialTimer);
    set('moving', moving);
    onGo(moving);
  }

  // Liveness: our heartbeat, and the peer's play and word.
  function watchdog() {
    if (ended || moving) return;
    var now = Date.now();
    if (ctl && ctl.readyState === 'open') { try { ctl.send(JSON.stringify({ t: 'beat' })); } catch (e) {} }
    if (everPlayed) {
      if (now - (status === 'redialing' ? Math.max(heardAt, mendAt) : heardAt) > T.gone + T.giveUp) return set('left');
      if (status === 'playing' && now - playedAt > T.quiet) set('waiting');
      else if (status === 'waiting' && now - playedAt <= T.quiet) set('playing');
      else if (status === 'redialing' && linked()) set('playing');
    } else if (dialAt) {
      var waited = now - dialAt;
      // A host whose answered offer never became a link (its guest gone mid-handshake, or a network between them)
      // beeps again; redial names the network once that has failed often enough.
      if (host && waited > T.giveUp) return redial();
      if (!host && waited > T.unheard) return set('unheard');
      if (waited > T.slow && status === 'connecting') set('slow');
      if (waited > (useRelay ? T.reachRelay : T.reach) && !probing) reach();
    }
  }

  // Both sides must name the same build (opts.build: a string, or a promise of one): two builds would not play alike.
  Promise.all([
    Promise.resolve(opts.build),
    useRelay ? Promise.resolve(iceSource).then(function (s) { return Array.isArray(s) ? s : []; }, function () { return []; }) : Promise.resolve([])
  ]).then(function (res) {
    build = res[0];
    iceServers = res[1];
    if (ended) return;
    set('looking');
    signal.start(onSignal);
    if (host) offer();
    beat = setInterval(watchdog, T.beat);
  });

  return {
    seat: opts.seat,
    get code() { return code; },
    set code(c) { if (!code && validCode(c)) code = c; },
    get seed() { return code ? seedFor(code) : 0; },
    get status() { return status; },
    get refused() { return refused; },
    send: function (bytes) {
      if (!play || play.readyState !== 'open' || bytes.length > MAX_PACKET || play.bufferedAmount > 65536) return;
      try { play.send(bytes); } catch (e) {}
    },
    recv: function () { return inbox.shift() || null; },
    report: function (kind, a, b) {
      if (kind === 1) { this.tick = a; this.refusedByGame = b; }
      if (kind === 2) set('desync', a);
      // For tests: how many checksums both devices found the same, and ours by tick (the last minute's).
      if (kind === 3) { this.agreed = a; this.sums[this.tick] = b >>> 0; delete this.sums[this.tick - 3600]; }
    },
    tick: 0,
    refusedByGame: 0,
    agreed: 0,
    sums: {},
    // For tests: the link as it is, and a drop that is not a goodbye.
    debug: {
      ctl: function () { return ctl; }, play: function () { return play; }, pc: function () { return pc; },
      offerId: function () { return offerId; }, signal: function () { return signal; },
      drop: function () { if (pc) { try { pc.close(); } catch (e) {} } redial(); }
    },
    // The link's round trip in ms (null before there is one).
    linkMs: function () {
      if (!pc || !pc.getStats) return Promise.resolve(null);
      return pc.getStats().then(function (stats) {
        var ms = null;
        stats.forEach(function (r) {
          if (r.type === 'candidate-pair' && r.state === 'succeeded' && r.nominated && typeof r.currentRoundTripTime === 'number') ms = Math.max(1, Math.round(r.currentRoundTripTime * 1000));
        });
        return ms;
      }, function () { return null; });
    },
    // Is someone at it: a match under way, or two people pairing (a host still waiting for a guest is not).
    busy: function () {
      if (ended) return false;
      var st = signal.state;
      return everPlayed || status === 'connecting' || status === 'slow' || st === 'beeping' || st === 'listening' || st === 'heard' || st === 'checking' || st === 'connecting' || st === 'waiting';
    },
    /** Go on together to `to` (the page's name for a game or a menu): the other page is told and follows, and both
     * get onGo(ticket). Only while linked; returns the ticket, or null. */
    go: function (to) {
      if (!linked() || moving || typeof to !== 'string' || !to || to.length > 64) return null;
      var next = tableCode(cryptoRandom);
      try { ctl.send(JSON.stringify({ t: 'go', to: to, code: next, seat: opts.seat })); } catch (e) { return null; }
      follow(to, next, opts.seat);
      return moving;
    },
    get moving() { return moving; },
    /** Why a blocked match could not link: 'apart' (one network that keeps devices apart), 'networks' (the two are on
     * different networks), 'relay' (public STUN/TURN could not connect), or 'webrtc' (browser SDP failure); null otherwise. */
    get why() { return why; },
    get iceServers() { return iceServers.slice(); },
    end: function () { set('left'); },
    close: function () { set('left'); }
  };
}

// ---- The game's side: five calls a WebAssembly game makes (the crate's web module) ----

/** Fill a WebAssembly import object's env with the five calls the crate's web module makes. `match`: the page's
 * Match, null when there is none, or a function returning either (asked at each call); `memory`: a function returning
 * the game's WebAssembly.Memory. */
function plug(env, match, memory) {
  var now = typeof match === 'function' ? match : function () { return match; };
  var mem = memory || function () { throw new Error('BlipNet.plug needs the game\'s memory'); };
  env.blip_net_seat = function () { var m = now(); return m ? m.seat : 0; };
  env.blip_net_seed = function () { var m = now(); return m ? m.seed : 0; };
  env.blip_net_send = function (ptr, len) { var m = now(); if (m) m.send(new Uint8Array(mem().buffer, ptr, len).slice()); };
  env.blip_net_recv = function (ptr, cap) {
    var m = now(), p = m && m.recv();
    if (!p) return 0;
    if (p.length > cap) return 0;
    new Uint8Array(mem().buffer, ptr, p.length).set(p);
    return p.length;
  };
  env.blip_net_report = function (kind, a, b) { var m = now(); if (m) m.report(kind, a, b); };
}

// ---- Going on together: the ticket a page leaves for the next one ----

var FOLLOW = 'blip-net-follow';
/** follow.save(ticket) before the page goes; follow.take(to) on the next page: the ticket if it is for `to` and fresh
 * (T.heard), once. A ticket is { to, code, seat, game, at }. */
var follow = {
  save: function (t) { try { root.sessionStorage.setItem(FOLLOW, JSON.stringify(t)); } catch (e) {} },
  take: function (to) {
    var t = null;
    try { t = JSON.parse(root.sessionStorage.getItem(FOLLOW) || 'null'); root.sessionStorage.removeItem(FOLLOW); } catch (e) {}
    if (!t || t.to !== to || !validCode(t.code) || (t.seat !== 1 && t.seat !== 2) || !(Date.now() - t.at < T.heard)) return null;
    return t;
  }
};

var Relay = root.BlipRelay || {};
root.BlipNet = { follow: follow, apartWhy: apartWhy, version: '1.4.0', tableCode: tableCode, validCode: validCode, seedFor: seedFor, cryptoRandom: cryptoRandom,
  wifiCheck: wifiCheck, BeepSignal: BeepSignal, RelaySignal: Relay.RelaySignal, discoverIce: Relay.discoverIce, checkLobby: Relay.checkLobby,
  PUBLIC_RELAYS: Relay.PUBLIC_RELAYS, PUBLIC_STUN: Relay.PUBLIC_STUN, PUBLIC_TURN: Relay.PUBLIC_TURN,
  Match: Match, plug: plug, ENDS: ENDS, T: T };
}());
