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
