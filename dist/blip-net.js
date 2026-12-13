/* blip-net (MIT): github.com/jacobandresen/blip-net
 *
 * The blip-beep: two devices pair by sound alone, trading their WebRTC offer and answer as short beeps.
 *
 * The modem: six tones at once, each one of sixteen pitches in its own band from 1875 Hz to 6375 Hz (46.875 Hz apart,
 * so one 21 ms window tells them apart), a symbol every 64 ms carrying three bytes. A frame is a rising chord (the
 * preamble, for timing), a length, then the data with a CRC-16 and 32 Reed-Solomon bytes, which mend up to 16 bytes
 * heard wrong. The payload is a compact SDP: the ICE credentials, the certificate's fingerprint and the host
 * candidates, about 90 bytes, rebuilt into a full description on the other side.
 *
 * Measured against ggwave 0.4.0 on one channel (90 bytes, equal power, white noise, 48 kHz): ours 3.1 s on air and
 * 20/20 heard at noise 0.15; ggwave's normal and fast protocols 8.9 s and 6.2 s, and 1/10 and 3/10 heard there.
 *
 * Every frame opens with the blip-beep signature (sound('pair')): a rising blip and a held beep below the data, the
 * sound people know as two devices pairing. sound('linked') and sound('leave') are the same notes for a page to play.
 *
 * window.BlipBeep; the tests load it in node (test/beep.test.mjs). */
(function (root) {
'use strict';

// ---- Reed-Solomon over GF(256), primitive polynomial 0x11d, first root 1 ----
var EXP = new Uint8Array(512), LOG = new Uint8Array(256);
(function () {
  for (var i = 0, x = 1; i < 255; i++) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x & 256) x ^= 0x11d; }
  for (i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
}());
function mul(a, b) { return a && b ? EXP[LOG[a] + LOG[b]] : 0; }
function div(a, b) { return a ? EXP[(LOG[a] + 255 - LOG[b]) % 255] : 0; }
function pow2(e) { return EXP[((e % 255) + 255) % 255]; }
// Polynomials are arrays, highest power first.
function polyMul(p, q) {
  var r = new Array(p.length + q.length - 1).fill(0);
  for (var i = 0; i < p.length; i++) for (var j = 0; j < q.length; j++) r[i + j] ^= mul(p[i], q[j]);
  return r;
}
function polyAdd(p, q) {
  var n = Math.max(p.length, q.length), r = new Array(n).fill(0);
  for (var i = 0; i < p.length; i++) r[i + n - p.length] = p[i];
  for (i = 0; i < q.length; i++) r[i + n - q.length] ^= q[i];
  return r;
}
function polyScale(p, x) { return p.map(function (c) { return mul(c, x); }); }
function polyEval(p, x) { var y = p[0]; for (var i = 1; i < p.length; i++) y = mul(y, x) ^ p[i]; return y; }

function rsEncode(msg, nsym) {
  var gen = [1];
  for (var i = 0; i < nsym; i++) gen = polyMul(gen, [1, pow2(i)]);
  var out = new Uint8Array(msg.length + nsym);
  out.set(msg);
  for (i = 0; i < msg.length; i++) {
    var c = out[i];
    if (c) for (var j = 1; j < gen.length; j++) out[i + j] ^= mul(gen[j], c);
  }
  out.set(msg);
  return out;
}
// The codeword mended, or null when it has more wrong bytes than the parity can find.
function rsDecode(word, nsym) {
  var msg = Array.from(word), synd = [0];
  var clean = true;
  for (var i = 0; i < nsym; i++) { var s = polyEval(msg, pow2(i)); synd.push(s); if (s) clean = false; }
  if (clean) return Uint8Array.from(msg.slice(0, msg.length - nsym));
  // Berlekamp-Massey: the error locator.
  var loc = [1], old = [1];
  for (i = 0; i < nsym; i++) {
    var k = i + 1, delta = synd[k];
    for (var j = 1; j < loc.length; j++) delta ^= mul(loc[loc.length - 1 - j], synd[k - j]);
    old = old.concat([0]);
    if (delta) {
      if (old.length > loc.length) { var next = polyScale(old, delta); old = polyScale(loc, div(1, delta)); loc = next; }
      loc = polyAdd(loc, polyScale(old, delta));
    }
  }
  while (loc.length && loc[0] === 0) loc.shift();
  var errs = loc.length - 1;
  if (errs * 2 > nsym) return null;
  // Chien search: where the locator's roots are.
  var rev = loc.slice().reverse(), pos = [], n = msg.length;
  for (i = 0; i < n; i++) if (polyEval(rev, pow2(i)) === 0) pos.push(n - 1 - i);
  if (pos.length !== errs) return null;
  // Forney: how wrong each one is.
  var coef = pos.map(function (p) { return n - 1 - p; });
  var eloc = [1];
  coef.forEach(function (c) { eloc = polyMul(eloc, polyAdd([1], [pow2(c), 0])); });
  var prod = polyMul(synd.slice().reverse(), eloc), nev = eloc.length;
  var evalr = prod.slice(prod.length - nev).reverse();
  var X = coef.map(function (c) { return pow2(-(255 - c)); });
  for (i = 0; i < X.length; i++) {
    var xinv = div(1, X[i]), prime = 1;
    for (j = 0; j < X.length; j++) if (j !== i) prime = mul(prime, 1 ^ mul(xinv, X[j]));
    if (!prime) return null;
    var y = mul(X[i], polyEval(evalr.slice().reverse(), xinv));
    msg[pos[i]] ^= div(y, prime);
  }
  for (i = 0; i < nsym; i++) if (polyEval(msg, pow2(i))) return null;
  return Uint8Array.from(msg.slice(0, msg.length - nsym));
}

function crc16(bytes) {   // CCITT, 0xffff
  var c = 0xffff;
  for (var i = 0; i < bytes.length; i++) {
    c ^= bytes[i] << 8;
    for (var b = 0; b < 8; b++) c = c & 0x8000 ? ((c << 1) ^ 0x1021) & 0xffff : (c << 1) & 0xffff;
  }
  return c;
}

// ---- The modem ----
var BASE = 1875, STEP = 46.875, TONES = 6, BINS = 16, PARITY = 32, MAX_DATA = 200;
var HOPS = 6;            // a symbol is six hops; a window two
var PREAMBLE = [0, 1, 2, 3].map(function (s) {
  return Array.from({ length: TONES }, function (_, i) { return 1 + 4 * s + (i & 1) * 2; });   // a rising chord
});
var LEAD = PREAMBLE.length + 1;   // preamble and length

function frequency(tone, nib) { return BASE + STEP * (tone * BINS + nib); }
function nibbles(bytes) {
  var out = [];
  for (var i = 0; i < bytes.length; i += 3) {
    var row = [];
    for (var j = 0; j < 3; j++) { var b = bytes[i + j] || 0; row.push(b >> 4, b & 15); }
    out.push(row);
  }
  return out;
}
function frameBytes(data) {
  if (data.length > MAX_DATA) throw new Error('beep payload too long');
  var body = new Uint8Array(data.length + 2), c = crc16(data);
  body.set(data); body[data.length] = c >> 8; body[data.length + 1] = c & 255;
  return rsEncode(body, PARITY);
}
// The blip-beep signature: a quick rising blip and a clear held beep, pure tones with soft edges, all below 1.5 kHz so
// the listener never takes it for data. It opens every frame, and a page plays it for what happens next (sound(kind)):
// one sound for pairing, in one place.
var MOTIFS = {
  // [start s, length s, from Hz, to Hz, loudness]
  pair: [[0, 0.06, 520, 1040, 0.45], [0.085, 0.18, 1040, 1040, 0.5]],
  // the signature, then the beep an octave up: linked
  linked: [[0, 0.06, 520, 1040, 0.45], [0.085, 0.14, 1040, 1040, 0.5], [0.24, 0.26, 2080, 2080, 0.4]],
  // the signature falling: the beep, then a dropping blip
  leave: [[0, 0.16, 1040, 1040, 0.45], [0.185, 0.09, 1040, 520, 0.4]]
};
var SIGNATURE = 0.3;   // seconds before a frame's data: the signature and a breath
function sound(kind, rate) {
  var notes = MOTIFS[kind] || MOTIFS.pair, end = 0;
  notes.forEach(function (n) { end = Math.max(end, n[0] + n[1]); });
  var out = new Float32Array(Math.ceil(rate * end)), edge = Math.round(rate * 0.012);
  notes.forEach(function (n) {
    var from = Math.round(rate * n[0]), len = Math.round(rate * n[1]), ph = 0;
    for (var t = 0; t < len && from + t < out.length; t++) {
      var f = n[2] + (n[3] - n[2]) * Math.sin(Math.PI / 2 * t / len);   // eases into its pitch
      ph += 2 * Math.PI * f / rate;
      var env = t < edge ? 0.5 - 0.5 * Math.cos(Math.PI * t / edge) : t > len - edge ? 0.5 - 0.5 * Math.cos(Math.PI * (len - t) / edge) : 1;
      out[from + t] += n[4] * env * Math.sin(ph);
    }
  });
  return out;
}
// The data tones: 8 ms raised-cosine edges, and the higher bands a little softer, so the beep is less shrill. Measured
// against the old 4 ms edges with the 217 Hz crackle under the data (90 bytes, 20 frames, noise relative to the peak):
// heard 20/20 at 0.8 where the old beep was heard 9/20; the edge moved from about 0.8 to 0.95.
var EDGE = 0.008, TONE_GAIN = [0.13, 0.126, 0.122, 0.118, 0.114, 0.11];
// `data` as sound: Float32 samples at `rate`: the signature, then the frame with a symbol of quiet either side.
function encode(data, rate) {
  var word = frameBytes(data), L = word.length;
  var symbols = PREAMBLE.concat(nibbles([L, L ^ 255, L]), nibbles(word));
  var S = rate * 0.064, ramp = Math.round(rate * EDGE), lead = Math.round(rate * SIGNATURE);
  var out = new Float32Array(lead + Math.ceil(S * (symbols.length + 2)));
  out.set(sound('pair', rate));
  symbols.forEach(function (nibs, k) {
    var from = lead + Math.round(S * (k + 1)), to = lead + Math.round(S * (k + 2)), n = to - from;
    nibs.forEach(function (nib, tone) {
      var w = 2 * Math.PI * frequency(tone, nib) / rate;
      for (var t = 0; t < n; t++) {
        var env = t < ramp ? 0.5 - 0.5 * Math.cos(Math.PI * t / ramp) : t > n - ramp ? 0.5 - 0.5 * Math.cos(Math.PI * (n - t) / ramp) : 1;
        out[from + t] += TONE_GAIN[tone] * env * Math.sin(w * t);
      }
    });
  });
  var peak = 0;
  for (var i = 0; i < out.length; i++) peak = Math.max(peak, Math.abs(out[i]));
  if (peak > 0.98) for (i = 0; i < out.length; i++) out[i] *= 0.98 / peak;
  return out;
}

function seconds(bytes) { return SIGNATURE + 0.064 * (LEAD + Math.ceil((bytes + 2 + PARITY) / 3) + 2); }

/** Hears frames in a stream of samples at `rate`: push() the samples as they come; onFrame(bytes) for each frame whose
 * CRC holds after mending. */
function Listener(rate, onFrame) {
  var H = rate / 93.75, W = Math.round(2 * H);
  var coeff = new Float64Array(TONES * BINS);
  for (var b = 0; b < coeff.length; b++) coeff[b] = 2 * Math.cos(2 * Math.PI * (BASE + STEP * b) / rate);
  var buf = new Float32Array(Math.ceil(rate * 12)), bufStart = 0, bufLen = 0;   // samples [bufStart, bufStart + bufLen)
  var energy = [], hopBase = 0, nextHop = 0, scan = 0;
  function sample(i) { return buf[i - bufStart]; }
  function hop(k) {   // the energies of the window starting at hop k
    var from = Math.round(k * H), e = new Float32Array(TONES * BINS);
    for (var bin = 0; bin < e.length; bin++) {
      var c = coeff[bin], s1 = 0, s2 = 0;
      for (var t = 0; t < W; t++) { var s0 = sample(from + t) + c * s1 - s2; s2 = s1; s1 = s0; }
      e[bin] = s1 * s1 + s2 * s2 - c * s1 * s2;
    }
    return e;
  }
  function E(k) { return energy[k - hopBase]; }
  function at(p, s) { return p + HOPS * s + 2; }   // the window in the middle of symbol s of a frame at hop p
  // A symbol's sound: the windows a hop either side of its middle too, all inside its steady part. Added up, noise
  // averages out where the tone does not.
  function sym(p, s) {
    var k = at(p, s), a = E(k - 1), b = E(k), c = E(k + 1), e = new Float32Array(b.length);
    for (var i = 0; i < e.length; i++) e[i] = a[i] + b[i] + c[i];
    return e;
  }
  // Each band's energies as shares of the band, so a loud copy and a quiet one weigh alike when added up.
  function shares(e) {
    var out = new Float32Array(e.length);
    for (var tone = 0; tone < TONES; tone++) {
      var all = 1e-12;
      for (var b = 0; b < BINS; b++) all += e[tone * BINS + b];
      for (b = 0; b < BINS; b++) out[tone * BINS + b] = e[tone * BINS + b] / all;
    }
    return out;
  }
  function pick(e) {
    var row = [];
    for (var tone = 0; tone < TONES; tone++) {
      var best = 0;
      for (var b = 1; b < BINS; b++) if (e[tone * BINS + b] > e[tone * BINS + best]) best = b;
      row.push(best);
    }
    return row;
  }
  function read(p, s) { return pick(sym(p, s)); }
  // A frame heard too broken to mend: its sound is kept, and added to the next copy of the same length (the other
  // device says it again), whose noise falls elsewhere. The CRC still has the last word.
  var KEEP = 4, kept = [];
  function decode(rows, L) {
    var body = rsDecode(Uint8Array.from(bytesOf(rows.map(pick)).slice(0, L)), PARITY);
    if (!body) return null;
    var data = body.subarray(0, body.length - 2), c = crc16(data);
    return body[body.length - 2] === c >> 8 && body[body.length - 1] === (c & 255) ? data : null;
  }
  function mended(rows, L, p) {
    var data = decode(rows, L);
    if (data) return data;
    var mine = rows.map(shares), span = HOPS * (LEAD + rows.length);
    // The same sound read a hop or two along is one copy, not two.
    kept = kept.filter(function (k) { return Math.abs(k.p - p) >= span; });
    for (var k = kept.length - 1; k >= 0; k--) {
      if (kept[k].L !== L) continue;
      var sum = mine.map(function (e, s) { var o = new Float32Array(e.length); for (var i = 0; i < e.length; i++) o[i] = e[i] + kept[k].rows[s][i]; return o; });
      data = decode(sum, L);
      if (data) { kept.splice(k, 1); return data; }
      // Three copies together, when two are not enough.
      for (var j = k - 1; j >= 0; j--) {
        if (kept[j].L !== L || Math.abs(kept[j].p - kept[k].p) < span) continue;
        var three = sum.map(function (e, s) { var o = new Float32Array(e.length); for (var i = 0; i < e.length; i++) o[i] = e[i] + kept[j].rows[s][i]; return o; });
        data = decode(three, L);
        if (data) { kept.splice(k, 1); kept.splice(j, 1); return data; }
      }
    }
    kept.push({ L: L, rows: mine, p: p });
    if (kept.length > KEEP) kept.shift();
    return null;
  }
  function bytesOf(rows) {
    var out = [];
    rows.forEach(function (r) { for (var j = 0; j < 6; j += 2) out.push((r[j] << 4) | r[j + 1]); });
    return out;
  }
  function score(p) {   // how much of each band's sound is on the preamble's pitch, 0..1
    var sum = 0;
    for (var s = 0; s < PREAMBLE.length; s++) {
      var e = sym(p, s);
      for (var tone = 0; tone < TONES; tone++) {
        var all = 1e-12;
        for (var b = 0; b < BINS; b++) all += e[tone * BINS + b];
        sum += e[tone * BINS + PREAMBLE[s][tone]] / all;
      }
    }
    return sum / (PREAMBLE.length * TONES);
  }
  function length(p) {
    var h = bytesOf([read(p, PREAMBLE.length)]);
    if (h[0] === (h[1] ^ 255) || h[0] === h[2]) return h[0];
    if (h[2] === (h[1] ^ 255)) return h[2];
    return 0;
  }
  function tryFrame(p) {   // true: done with p (decoded, or not a frame); false: wait for more sound
    var have = hopBase + energy.length;
    if (at(p, LEAD - 1) + 2 > have) return false;
    // Noise alone scores about 1/16; a preamble under noise as loud as the tones per band, about 0.3.
    if (score(p) < 0.18) return true;
    for (var d = 1; d <= 2; d++) if (at(p + d, LEAD - 1) + 2 <= have && score(p + d) > score(p)) return true;
    if (p - 1 >= hopBase && score(p - 1) > score(p)) return true;
    var L = length(p);
    if (L < PARITY + 3 || L > MAX_DATA + PARITY + 2) return true;
    var rows = Math.ceil(L / 3);
    if (at(p, LEAD + rows - 1) + 2 > have) return false;
    var r = [];
    for (var s = 0; s < rows; s++) r.push(sym(p, LEAD + s));
    var data = mended(r, L, p);
    if (!data) return true;
    scan = at(p, LEAD + rows);
    onFrame(data);
    return 'skip';
  }
  function take(samples) {
    if (bufLen + samples.length > buf.length) {   // drop what no hop still needs
      var drop = Math.min(bufLen, Math.max(0, Math.round(nextHop * H) - bufStart));
      buf.copyWithin(0, drop, bufLen); bufStart += drop; bufLen -= drop;
    }
    buf.set(samples, bufLen); bufLen += samples.length;
    while (Math.round(nextHop * H) + W <= bufStart + bufLen) { energy.push(hop(nextHop)); nextHop++; }
  }
  function look() {
    // Frames start at least a frame's length back; older energies go.
    var oldest = nextHop - HOPS * (LEAD + Math.ceil((MAX_DATA + PARITY + 2) / 3) + 4);
    if (oldest > hopBase) { energy.splice(0, oldest - hopBase); hopBase = oldest; }
    scan = Math.max(scan, hopBase);
    while (scan < nextHop) {
      var r = tryFrame(scan);
      if (r === false) break;
      if (r !== 'skip') scan++;
    }
  }
  return {
    push: function (samples) {
      var chunk = rate >> 1;
      for (var from = 0; from < samples.length; from += chunk) { take(samples.subarray(from, from + chunk)); look(); }
    },
    reset: function () { energy = []; hopBase = nextHop; scan = nextHop; }
  };
}

// ---- The compact description ----
// [2][kind][code 4][re 2][ufrag][pwd][fingerprint 32][setup][game][n][candidates: type, address, port]; a string is its
// length and its bytes. Kinds: 1 offer, 2 answer. Candidate types: 0 IPv4 (4 bytes), 1 an mDNS name (16 bytes of
// its UUID), 2 IPv6 (16 bytes). `re` names the offer: an offer's own random id, echoed by its answer, so an answer
// heard late, or played back from an earlier pairing, is known for what it is.
var SETUPS = ['actpass', 'active', 'passive'];
var MAX_CANDIDATES = 4;
var VERSION = 2;
function compact(sdp, kind, code, game, re) {
  var line = function (re) { var m = sdp.match(re); return m && m[1].trim(); };
  var ufrag = line(/^a=ice-ufrag:(.+)$/m), pwd = line(/^a=ice-pwd:(.+)$/m);
  var fp = line(/^a=fingerprint:sha-256 (.+)$/m), setup = SETUPS.indexOf(line(/^a=setup:(.+)$/m));
  if (!ufrag || !pwd || !fp || setup < 0 || ufrag.length > 32 || pwd.length > 64) return null;
  var hex = fp.split(':');
  if (hex.length !== 32) return null;
  if (!/^[ACDEFHJKLMNPRTWXY]{4}$/.test(code || '') || !(re > 0 && re < 65536 && re % 1 === 0) || !/^[a-z]{1,16}$/.test(game || '')) return null;
  var out = [VERSION, kind === 'answer' ? 2 : 1];
  var str = function (s) { out.push(s.length); for (var i = 0; i < s.length; i++) out.push(s.charCodeAt(i) & 255); };
  for (var i = 0; i < 4; i++) out.push(code.charCodeAt(i) & 255);
  out.push(re >> 8, re & 255);
  str(ufrag); str(pwd);
  hex.forEach(function (h) { out.push(parseInt(h, 16)); });
  out.push(setup);
  str(game);
  // A device on several networks (Wi-Fi and mobile data, a VPN, a laptop's virtual bridges) has more addresses than a beep
  // carries: one per network first, so the network both devices share is among them; never loopback, link-local or
  // self-assigned ones, which reach no other device; carrier-grade NAT (100.64/10: mobile data, some VPNs) last.
  var found = [];
  (sdp.match(/^a=candidate:.+$/gm) || []).forEach(function (c, order) {
    var w = c.split(' ');
    if (w.length < 8 || w[2].toLowerCase() !== 'udp' || w[7] !== 'host') return;
    var addr = w[4], port = Number(w[5]), bytes = null, type, net = addr, rank = 0;
    if (/^\d+\.\d+\.\d+\.\d+$/.test(addr)) {
      type = 0; bytes = addr.split('.').map(Number);
      if (bytes.some(function (b) { return b > 255; }) || bytes[0] === 127 || bytes[0] === 0 || (bytes[0] === 169 && bytes[1] === 254)) return;
      if (bytes[0] === 100 && bytes[1] >= 64 && bytes[1] < 128) rank = 1;
      net = bytes.slice(0, 3).join('.');
    } else if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.local$/i.test(addr)) {
      type = 1; bytes = addr.slice(0, 36).replace(/-/g, '').match(/../g).map(function (h) { return parseInt(h, 16); });
    } else if (addr.indexOf(':') >= 0) {
      var v6 = expand6(addr);
      if (!v6) return;
      if (v6.every(function (b, i) { return i < 15 ? b === 0 : b <= 1; }) || (v6[0] === 0xfe && (v6[1] & 0xc0) === 0x80)) return;
      type = 2; bytes = v6;
      net = v6.slice(0, 8).join('.');
    }
    if (!bytes || !(port > 0 && port < 65536)) return;
    found.push({ rank: rank, order: order, net: net, bytes: [type].concat(bytes, [port >> 8, port & 255]) });
  });
  found.sort(function (a, b) { return a.rank - b.rank || a.order - b.order; });
  var seen = {}, first = [], again = [];
  found.forEach(function (f) { (seen[f.net] ? again : first).push(f); seen[f.net] = true; });
  var cands = first.concat(again).slice(0, MAX_CANDIDATES).map(function (f) { return f.bytes; });
  out.push(cands.length);
  cands.forEach(function (c) { out.push.apply(out, c); });
  return Uint8Array.from(out);
}
function expand6(a) {
  var halves = a.toLowerCase().split('::');
  if (halves.length > 2) return null;
  var head = halves[0] ? halves[0].split(':') : [], tail = halves.length > 1 && halves[1] ? halves[1].split(':') : [];
  var g = halves.length > 1 ? head.concat(new Array(8 - head.length - tail.length).fill('0'), tail) : head;
  if (g.length !== 8 || g.some(function (x) { return !/^[0-9a-f]{1,4}$/.test(x); })) return null;
  var out = [];
  g.forEach(function (x) { var n = parseInt(x, 16); out.push(n >> 8, n & 255); });
  return out;
}
// The compact form back as {kind, code, re, game, sdp}, or null when it does not read as one.
function expand(bytes) {
  var i = 0, ok = true;
  var byte = function () { if (i >= bytes.length) ok = false; return bytes[i++] || 0; };
  var str = function (re) {
    var n = byte(), s = '';
    for (var k = 0; k < n; k++) s += String.fromCharCode(byte());
    if (!re.test(s)) ok = false;
    return s;
  };
  if (!bytes || byte() !== VERSION) return null;
  var kind = byte();
  if (kind !== 1 && kind !== 2) return null;
  var code = '';
  for (var k = 0; k < 4; k++) code += String.fromCharCode(byte());
  var re = (byte() << 8) | byte();
  var ufrag = str(/^[A-Za-z0-9+/]{4,32}$/), pwd = str(/^[A-Za-z0-9+/]{22,64}$/);
  var fp = [];
  for (k = 0; k < 32; k++) fp.push(('0' + byte().toString(16).toUpperCase()).slice(-2));
  var setup = SETUPS[byte()];
  var game = str(/^[a-z]{1,16}$/);
  var n = byte(), cands = [];
  if (!setup || n > MAX_CANDIDATES) return null;
  for (k = 0; k < n && ok; k++) {
    var type = byte(), addr;
    if (type === 0) addr = [byte(), byte(), byte(), byte()].join('.');
    else if (type === 1 || type === 2) {
      var b = [];
      for (var j = 0; j < 16; j++) b.push(('0' + byte().toString(16)).slice(-2));
      if (type === 1) { var h = b.join(''); addr = h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20) + '.local'; }
      else addr = b.join('').match(/..../g).join(':');
    } else return null;
    var port = (byte() << 8) | byte();
    cands.push('a=candidate:' + (k + 1) + ' 1 udp ' + (2122260223 - k) + ' ' + addr + ' ' + port + ' typ host generation 0');
  }
  if (!ok || i !== bytes.length || !re || !/^[ACDEFHJKLMNPRTWXY]{4}$/.test(code)) return null;
  var sdp = ['v=0', 'o=- ' + (1e15 + Math.floor(Math.random() * 1e15)) + ' 2 IN IP4 127.0.0.1', 's=-', 't=0 0',
    'a=group:BUNDLE 0', 'a=msid-semantic: WMS', 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP4 0.0.0.0']
    .concat(cands, ['a=ice-ufrag:' + ufrag, 'a=ice-pwd:' + pwd, 'a=fingerprint:sha-256 ' + fp.join(':'), 'a=setup:' + setup,
      'a=mid:0', 'a=sctp-port:5000', 'a=max-message-size:262144']).join('\r\n') + '\r\n';
  return { kind: kind === 2 ? 'answer' : 'offer', code: code, re: re, game: game, sdp: sdp };
}

root.BlipBeep = {
  rsEncode: rsEncode, rsDecode: rsDecode, crc16: crc16, encode: encode, seconds: seconds, Listener: Listener,
  frameBytes: frameBytes, compact: compact, expand: expand, PARITY: PARITY, MAX_DATA: MAX_DATA, VERSION: VERSION,
  BASE: BASE, sound: sound, MOTIFS: MOTIFS, SIGNATURE: SIGNATURE
};
}(typeof window !== 'undefined' ? window : globalThis));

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
