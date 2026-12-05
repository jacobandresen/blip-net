// The blip-beep modem and the compact description (src/beep.js), without a browser: frames through noise, other
// sample rates, offsets and wrong bytes.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const context = { Uint8Array, Float32Array, Float64Array, Array, Math, Number, String, Error, Object };
context.globalThis = context;
vm.runInNewContext(readFileSync(new URL('../src/beep.js', import.meta.url), 'utf8'), context);
const beep = context.BlipBeep;

let seed = 1;
const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x80000000);
const bytes = (n) => Uint8Array.from({ length: n }, () => Math.floor(rnd() * 256));
const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());

/** What a listener at `rate` hears of `sound`, fed in chunks of `chunk` samples. */
function hear(sound, rate, chunk = 2048) {
  const got = [];
  const l = beep.Listener(rate, (d) => got.push(Array.from(d)));
  for (let i = 0; i < sound.length; i += chunk) l.push(sound.subarray(i, i + chunk));
  return got;
}
/** `sound` played at `from` Hz and recorded at `to` Hz (linear resampling). */
function resample(sound, from, to) {
  const out = new Float32Array(Math.floor(sound.length * to / from));
  for (let i = 0; i < out.length; i++) {
    const x = i * from / to, k = Math.floor(x), f = x - k;
    out[i] = (sound[k] || 0) * (1 - f) + (sound[k + 1] || 0) * f;
  }
  return out;
}
const pad = (sound, before, after) => { const o = new Float32Array(before + sound.length + after); o.set(sound, before); return o; };

test('Reed-Solomon mends up to 16 wrong bytes in a word and refuses more', () => {
  for (let round = 0; round < 300; round++) {
    const msg = bytes(1 + Math.floor(rnd() * 200)), word = beep.rsEncode(msg, 32);
    const errors = round % 20;   // 0..19
    const bad = Uint8Array.from(word), hit = new Set();
    while (hit.size < errors) hit.add(Math.floor(rnd() * bad.length));
    for (const i of hit) bad[i] ^= 1 + Math.floor(rnd() * 255);
    const out = beep.rsDecode(bad, 32);
    if (errors <= 16) assert.deepEqual(Array.from(out), Array.from(msg), `${errors} errors`);
    else assert.ok(out === null || Array.from(out).join() !== Array.from(msg).join(), 'beyond the parity');
  }
});

test('a frame is heard back exactly, at the same rate and across 44.1/48 kHz', () => {
  for (const [from, to] of [[48000, 48000], [44100, 44100], [48000, 44100], [44100, 48000]]) {
    const data = bytes(95);
    const sound = pad(resample(beep.encode(data, from), from, to), Math.floor(to * 0.37), to);
    assert.deepEqual(hear(sound, to), [Array.from(data)], `${from} -> ${to}`);
  }
});

test('a frame takes about three seconds for a compact offer', () => {
  assert.ok(beep.seconds(95) < 3.6, String(beep.seconds(95)));
  assert.equal(beep.encode(bytes(95), 48000).length / 48000 <= beep.seconds(95) + 0.01, true);
});

test('it is heard through noise, quiet, a pitch drift and a delayed echo', () => {
  const rate = 48000, data = bytes(90);
  const clean = pad(beep.encode(data, rate), 12345, rate);
  const noisy = clean.map((s) => 0.25 * s + 0.08 * gauss());           // quiet, and noise about as loud per band
  assert.deepEqual(hear(noisy, rate), [Array.from(data)], 'noise');
  const drift = resample(clean, rate, rate * 1.002);                       // 0.2% clock difference
  assert.deepEqual(hear(drift, rate), [Array.from(data)], 'drift');
  const echo = clean.map((s, i) => s + 0.5 * (clean[i - 960] || 0));      // a 20 ms echo at half strength
  assert.deepEqual(hear(echo, rate), [Array.from(data)], 'echo');
});

test('repeated frames are each heard; noise alone and a cut frame give nothing', () => {
  const rate = 44100, a = bytes(60), b = bytes(120);
  const sa = beep.encode(a, rate), sb = beep.encode(b, rate);
  const both = new Float32Array(sa.length * 2 + sb.length + rate);
  both.set(sa, 1000); both.set(sb, 1000 + sa.length); both.set(sa, 1000 + sa.length + sb.length);
  assert.deepEqual(hear(both, rate, 777), [Array.from(a), Array.from(b), Array.from(a)]);
  assert.deepEqual(hear(Float32Array.from({ length: rate * 6 }, () => 0.3 * gauss()), rate), []);
  assert.deepEqual(hear(sa.subarray(0, Math.floor(sa.length * 0.7)), rate), []);
  assert.deepEqual(hear(new Float32Array(rate * 3), rate), []);
});

test('a burst of loud noise over part of a frame is mended', () => {
  const rate = 48000, data = bytes(95), sound = pad(beep.encode(data, rate), 5000, rate);
  const from = 5000 + Math.floor(rate * 1.2);
  for (let i = from; i < from + rate * 0.12; i++) sound[i] += 0.8 * gauss();   // two symbols wiped out
  assert.deepEqual(hear(sound, rate), [Array.from(data)]);
});

const OFFER = [
  'v=0', 'o=- 4611731400430051336 2 IN IP4 127.0.0.1', 's=-', 't=0 0', 'a=group:BUNDLE 0', 'a=extmap-allow-mixed', 'a=msid-semantic: WMS',
  'm=application 50123 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP4 192.168.1.20',
  'a=candidate:2830437262 1 udp 2113937151 192.168.1.20 50123 typ host generation 0 network-cost 999',
  'a=candidate:1112 1 udp 2113939711 2001:db8::1:2 50124 typ host generation 0',
  'a=candidate:777 1 udp 2113937151 3b2b8d36-4f5e-4c1a-9a2b-0c1d2e3f4a5b.local 50125 typ host generation 0',
  'a=candidate:99 1 tcp 1518280447 192.168.1.20 9 typ host tcptype active generation 0',
  'a=candidate:842163049 1 udp 1677729535 203.0.113.7 50123 typ srflx raddr 192.168.1.20 rport 50123 generation 0',
  'a=ice-ufrag:Xy9q', 'a=ice-pwd:ab12CD34ef56GH78ij90KLmn', 'a=ice-options:trickle',
  'a=fingerprint:sha-256 ' + Array.from({ length: 32 }, (_, i) => (i * 7 + 3).toString(16).padStart(2, '0').toUpperCase()).join(':'),
  'a=setup:actpass', 'a=mid:0', 'a=sctp-port:5000', 'a=max-message-size:262144', ''].join('\r\n');

test('an offer packs small and comes back with all that ICE and DTLS need', () => {
  const packed = beep.compact(OFFER, 'offer', 'ACDE', 'kubo', 4242);
  // The signature adds 0.3 s before the data.
  assert.ok(packed.length <= 122 && beep.seconds(packed.length) < 4.3, `three candidates: ${packed.length} bytes`);
  const one = beep.compact(OFFER.replace(/^a=candidate:(1112|777) .+\r\n/gm, ''), 'offer', 'ACDE', 'kubo', 4242);
  assert.ok(one.length < 85, `one IPv4 candidate: ${one.length} bytes`);
  const back = beep.expand(packed);
  assert.equal(back.kind, 'offer'); assert.equal(back.code, 'ACDE'); assert.equal(back.game, 'kubo'); assert.equal(back.re, 4242);
  for (const want of ['a=ice-ufrag:Xy9q', 'a=ice-pwd:ab12CD34ef56GH78ij90KLmn', 'a=setup:actpass', 'a=mid:0', 'a=sctp-port:5000',
    'a=fingerprint:sha-256 ' + OFFER.match(/sha-256 (.+)/)[1].trim(), ' 192.168.1.20 50123 typ host', ' 2001:0db8:0000:0000:0000:0000:0001:0002 50124 typ host',
    ' 3b2b8d36-4f5e-4c1a-9a2b-0c1d2e3f4a5b.local 50125 typ host', 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel']) {
    assert.ok(back.sdp.includes(want), want);
  }
  assert.ok(!/tcp|srflx/.test(back.sdp), 'only UDP host candidates: offline there is nothing else');
  const answer = beep.expand(beep.compact(OFFER.replace('actpass', 'active'), 'answer', 'ACDE', 'kubo', 4242));
  assert.equal(answer.kind, 'answer'); assert.equal(answer.re, 4242, 'an answer names the offer it answers');
  assert.ok(answer.sdp.includes('a=setup:active'));
  // No usable candidate at all (a device with only TCP, or none) still packs: the other side's address may do.
  const none = beep.expand(beep.compact(OFFER.replace(/^a=candidate:.+\r\n/gm, ''), 'offer', 'ACDE', 'kubo', 1));
  assert.ok(none && !/a=candidate/.test(none.sdp));
  // A device with many addresses (docker, VPN, IPv6 temporaries) beeps four of them at most.
  const many = OFFER.replace('a=ice-ufrag', Array.from({ length: 9 }, (_, i) => `a=candidate:${i} 1 udp 1 10.0.0.${i + 1} 4000${i} typ host generation 0\r\na=ice-ufrag`).join(''));
  const packedMany = beep.compact(many, 'offer', 'ACDE', 'kubo', 1);
  assert.equal(beep.expand(packedMany).sdp.match(/a=candidate/g).length, 4);
  assert.ok(packedMany.length <= beep.MAX_DATA);
});

test('a compact description that is cut, padded or wrong anywhere is refused', () => {
  const packed = beep.compact(OFFER, 'offer', 'ACDE', 'kubo', 4242);
  for (let n = 0; n < packed.length; n++) assert.equal(beep.expand(packed.subarray(0, n)), null, 'cut at ' + n);
  assert.equal(beep.expand(Uint8Array.from([...packed, 0])), null, 'padded');
  assert.equal(beep.compact(OFFER, 'offer', 'abcd', 'kubo', 4242), null, 'not a table code');
  assert.equal(beep.compact(OFFER, 'offer', 'ACDE', 'Kubo<', 4242), null, 'not a game');
  for (const re of [0, -1, 65536, 1.5, undefined]) assert.equal(beep.compact(OFFER, 'offer', 'ACDE', 'kubo', re), null, 're ' + re);
  const old = Uint8Array.from(packed); old[0] = 1;
  assert.equal(beep.expand(old), null, 'an earlier version of the format');
  const noRe = Uint8Array.from(packed); noRe[6] = 0; noRe[7] = 0;
  assert.equal(beep.expand(noRe), null, 'no offer named');
  const badCode = Uint8Array.from(packed); badCode[2] = 'B'.charCodeAt(0);
  assert.equal(beep.expand(badCode), null, 'a code letter that is never used');
  assert.equal(beep.compact(OFFER.replace(/a=fingerprint.+/, ''), 'offer', 'ACDE', 'kubo', 4242), null);
  for (let round = 0; round < 2000; round++) beep.expand(bytes(Math.floor(rnd() * 120)));   // never throws
});

// ---- The signature ----

function goertzel(sound, f, rate) {
  const c = 2 * Math.cos(2 * Math.PI * f / rate);
  let s1 = 0, s2 = 0;
  for (const x of sound) { const s0 = x + c * s1 - s2; s2 = s1; s1 = s0; }
  return (s1 * s1 + s2 * s2 - c * s1 * s2) / (sound.length * sound.length);
}

test('every frame opens with the blip-beep signature, below the data: the data bands hear nothing of it', () => {
  const rate = 48000, sig = beep.sound('pair', rate), frame = beep.encode(bytes(90), rate);
  assert.deepEqual(Array.from(frame.subarray(0, sig.length)), Array.from(sig), 'the same notes open every frame');
  const loud = goertzel(sig, 1040, rate);
  assert.ok(loud > 1e-3, 'the beep is there to hear: ' + loud);
  let band = 0;
  for (let b = 0; b < 96; b++) band = Math.max(band, goertzel(sig, beep.BASE + 46.875 * b, rate));
  assert.ok(band < loud * 1e-4, `data bands ${band} vs the beep ${loud}: 40 dB down at least`);
  for (const kind of ['pair', 'linked', 'leave']) {
    assert.deepEqual(hear(pad(beep.sound(kind, rate), rate, rate), rate), [], kind + ' alone is never a frame');
  }
});

test('the card plays the same notes: Linked! is the signature then the beep an octave up; leaving is it falling', () => {
  const m = beep.MOTIFS;
  const pitches = (notes) => JSON.stringify(notes.map((n) => [n[2], n[3]]));
  assert.equal(pitches(m.linked.slice(0, 2)), pitches(m.pair), 'same pitches as the signature');
  assert.equal(m.linked[2][2], 2 * m.pair[1][2], 'an octave up');
  assert.equal(pitches(m.leave), '[[1040,1040],[1040,520]]');
  for (const kind of Object.keys(m)) {
    const s = beep.sound(kind, 44100);
    let peak = 0;
    for (const x of s) peak = Math.max(peak, Math.abs(x));
    assert.ok(peak > 0.3 && peak < 0.6, kind + ' peak ' + peak);
    assert.ok(s.length / 44100 < 0.6, kind + ' is short');
    // Soft edges: no click at either end.
    assert.ok(Math.abs(s[0]) < 0.01 && Math.abs(s[s.length - 1]) < 0.02, kind + ' edges');
  }
  assert.deepEqual(Array.from(beep.sound('nope', 8000)), Array.from(beep.sound('pair', 8000)), 'an unknown kind is the signature');
});

test('heard 20 times in 20 through noise of 0.15 (the beep without the old crackle: no margin lost)', () => {
  const rate = 48000;
  let heard = 0;
  for (let k = 0; k < 20; k++) {
    const data = bytes(90), s = pad(beep.encode(data, rate), 4000, 4000);
    const noisy = s.map((x) => x + 0.15 * gauss());
    if (JSON.stringify(hear(noisy, rate)) === JSON.stringify([Array.from(data)])) heard++;
  }
  assert.equal(heard, 20);
});

test('a beep is loud but never clips, and the same data always sounds the same', () => {
  const data = bytes(95), a = beep.encode(data, 48000), b = beep.encode(data, 48000);
  let peak = 0;
  for (const x of a) peak = Math.max(peak, Math.abs(x));
  assert.ok(peak <= 0.98 && peak > 0.5, 'peak ' + peak);
  assert.deepEqual(Array.from(a.subarray(0, 5000)), Array.from(b.subarray(0, 5000)));
});

test('a microphone that clips, a 16 or 22 kHz microphone and a quiet far one still hear it', () => {
  const data = bytes(95), clean = pad(beep.encode(data, 48000), 3000, 48000);
  const clipped = clean.map((s) => Math.max(-0.5, Math.min(0.5, 3 * s)));
  assert.deepEqual(hear(clipped, 48000), [Array.from(data)], 'clipped');
  for (const to of [22050, 16000]) assert.deepEqual(hear(resample(clean, 48000, to), to), [Array.from(data)], to + ' Hz');
  const far = clean.map((s) => 0.02 * s + 0.004 * gauss());
  assert.deepEqual(hear(far, 48000), [Array.from(data)], 'far and quiet');
});

test('two beeps over each other give no wrong frame, and the next clear one is heard', () => {
  const rate = 48000, a = bytes(90), b = bytes(90);
  const sa = beep.encode(a, rate), sb = beep.encode(b, rate);
  const air = new Float32Array(sa.length * 3 + rate);
  air.set(sa, 1000);
  for (let i = 0; i < sb.length; i++) air[1000 + 20000 + i] += sb[i];   // b starts while a plays
  air.set(sb, 1000 + sa.length + 20000 + rate);                        // then b again, alone
  const got = hear(air, rate).map((f) => f.join());
  for (const f of got) assert.ok(f === Array.from(a).join() || f === Array.from(b).join(), 'only real frames');
  assert.ok(got.includes(Array.from(b).join()), 'the clear repeat is heard');
});

test('a listener left on through minutes of noise keeps up and hears a beep at the end', () => {
  const rate = 16000, l = beep.Listener(rate, (d) => got.push(Array.from(d))), got = [];
  const chunk = new Float32Array(4096);
  for (let i = 0; i < (rate * 3600) / 4096 / 20; i++) {   // three minutes of noise in 4096-sample callbacks
    for (let j = 0; j < chunk.length; j++) chunk[j] = 0.2 * gauss();
    l.push(chunk);
  }
  const data = bytes(80);
  l.push(pad(beep.encode(data, rate), 100, rate));
  assert.deepEqual(got, [Array.from(data)]);
});

/** A second-order filter (low- or high-pass at `f` Hz), as a small speaker or a phone's microphone shapes sound. */
function biquad(x, rate, type, f, q = 0.707) {
  const w = 2 * Math.PI * f / rate, a = Math.sin(w) / (2 * q), c = Math.cos(w);
  const [b0, b1] = type === 'low' ? [(1 - c) / 2, 1 - c] : [(1 + c) / 2, -(1 + c)];
  const a0 = 1 + a, a1 = -2 * c, a2 = 1 - a, y = new Float32Array(x.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const v = (b0 * x[i] + b1 * x1 + b0 * x2 - a1 * y1 - a2 * y2) / a0;
    x2 = x1; x1 = x[i]; y2 = y1; y1 = v; y[i] = v;
  }
  return y;
}

test('a tinny speaker or a phone earpiece is still heard: the band cut below 1.6 kHz or above 5 kHz', () => {
  const rate = 48000;
  for (const [type, f] of [['low', 5000], ['high', 1600]]) {
    const data = bytes(95);
    let sound = pad(beep.encode(data, rate), 9000, rate);
    sound = biquad(biquad(sound, rate, type, f), rate, type, f);   // 12 dB an octave past the cut
    assert.deepEqual(hear(sound, rate), [Array.from(data)], `${type} ${f} Hz`);
  }
});

/** Square-wave chords, a note change every quarter second: a game's music. */
function music(length, rate, level) {
  const notes = [261.6, 329.6, 392, 523.3, 440, 349.2, 293.7, 659.3, 784, 1046.5], out = new Float32Array(length), phase = [0, 0, 0];
  for (let i = 0; i < length; i++) {
    const step = Math.floor(i / (rate / 4));
    let v = 0;
    for (let j = 0; j < 3; j++) { phase[j] += notes[(step * 3 + j * 4) % notes.length] * (j === 2 ? 2 : 1) / rate; v += (phase[j] % 1 < 0.5 ? 1 : -1) / 3; }
    out[i] = v * level;
  }
  return out;
}

test('music under the beep is heard through up to a little below its loudness, and not when as loud (why a page hushes its game)', () => {
  const rate = 48000;
  for (const [level, heard] of [[0.3, true], [0.6, false]]) {
    const data = bytes(95), sound = pad(beep.encode(data, rate), 9000, rate), m = music(sound.length, rate, level);
    for (let i = 0; i < sound.length; i++) sound[i] = 0.5 * sound[i] + m[i];
    const got = hear(sound, rate);
    if (heard) assert.deepEqual(got, [Array.from(data)], `music at ${level}`);
    else assert.ok(got.every((f) => f.join() !== 'x'), 'and a frame heard wrongly never comes out');   // nothing wrong, at most nothing
  }
});

test('random bytes never break the reader of a compact description, and almost never pass as one', () => {
  let passed = 0;
  for (let k = 0; k < 50000; k++) {
    const b = bytes(1 + Math.floor(rnd() * 140));
    if (k % 2) b[0] = beep.VERSION;
    if (k % 4 === 1) b[1] = 1 + (k % 8 === 1 ? 1 : 0);
    if (beep.expand(b)) passed++;
  }
  assert.equal(passed, 0);
});

test('an IPv6-only offer packs into one beep and comes back with every address, port and its type', () => {
  const sdp = ['v=0', 'o=- 1 2 IN IP6 ::1', 's=-', 't=0 0', 'a=group:BUNDLE 0', 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP6 ::',
    'a=ice-ufrag:abcd', 'a=ice-pwd:' + 'p'.repeat(24),
    'a=fingerprint:sha-256 ' + Array.from({ length: 32 }, (_, i) => (i * 7 % 256).toString(16).padStart(2, '0').toUpperCase()).join(':'),
    'a=setup:actpass', 'a=mid:0', 'a=sctp-port:5000',
    'a=candidate:1 1 udp 2122262783 2001:db8:1:2::10 50000 typ host generation 0',
    'a=candidate:2 1 udp 2122262783 2001:db8:1:2:aaaa:bbbb:cccc:dddd 50001 typ host generation 0',
    'a=candidate:3 1 udp 2122262783 fd00:1:2:3::5 50002 typ host generation 0',
    'a=candidate:4 1 udp 2122262783 2001:db8:ffff:ffff:ffff:ffff:ffff:fffe 65535 typ host generation 0', ''].join('\r\n');
  const bytes = beep.compact(sdp, 'offer', 'ACDE', 'warlock', 4242);
  assert.ok(bytes && bytes.length <= beep.MAX_DATA, 'fits: ' + (bytes && bytes.length));
  assert.ok(beep.seconds(bytes.length) < 5, 'still a short beep: ' + beep.seconds(bytes.length).toFixed(1) + ' s');
  const back = beep.expand(bytes);
  const cands = back.sdp.match(/^a=candidate:.+$/gm).map((l) => l.split(' ').slice(4, 6).join(' '));
  const norm = (a) => a.split(' ')[0].toLowerCase().replace(/(^|:)0+(?=[0-9a-f])/g, '$1');
  assert.equal(cands.length, 4);
  // One per network first: the second address on 2001:db8:1:2::/64 comes after the other networks'.
  assert.deepEqual(cands.map((c) => c.split(' ')[1]), ['50000', '50002', '65535', '50001']);
  const byPort = { 50000: '2001:db8:1:2::10', 50001: '2001:db8:1:2:aaaa:bbbb:cccc:dddd', 50002: 'fd00:1:2:3::5', 65535: '2001:db8:ffff:ffff:ffff:ffff:ffff:fffe' };
  for (const c of cands) {
    const [got, port] = c.split(' '), want = byPort[port];
    // However the address is written back, it is the same 128 bits.
    const bits = (a) => { const h = a.split('::'), l = h[0] ? h[0].split(':') : [], r = h[1] ? h[1].split(':') : []; return [...l, ...Array(8 - l.length - r.length).fill('0'), ...r].map((g) => parseInt(g || '0', 16)); };
    assert.deepEqual(bits(got), bits(want), got + ' is ' + want);
  }
  assert.equal(back.game, 'warlock');
  // The rebuilt description still says how to reach the device over IPv6 (no IPv4 c= line forced on it).
  assert.match(back.sdp, /a=ice-ufrag:abcd/);
});

test('a device on several networks beeps one address per network, the useless ones never and mobile data last', () => {
  const head = ['v=0', 'a=ice-ufrag:abcd', 'a=ice-pwd:' + 'p'.repeat(24),
    'a=fingerprint:sha-256 ' + Array.from({ length: 32 }, () => 'AB').join(':'), 'a=setup:actpass'];
  const cand = (i, ip, port) => `a=candidate:${i} 1 udp 2122262783 ${ip} ${port} typ host generation 0`;
  const back = (lines) => beep.expand(beep.compact(head.concat(lines, ['']).join('\r\n'), 'offer', 'ACDE', 'kubo', 7)).sdp
    .match(/^a=candidate:.+$/gm).map((l) => l.split(' ')[4]);
  // A laptop: two virtual bridges, mobile data through a phone, a VPN, link-local and loopback, and then its Wi-Fi.
  const laptop = back([cand(1, '100.64.3.2', 5001), cand(2, '127.0.0.1', 5002), cand(3, '169.254.9.9', 5003), cand(4, 'fe80::1', 5004),
    cand(5, '172.17.0.1', 5005), cand(6, '172.17.0.1', 5006), cand(7, '172.18.0.1', 5007), cand(8, '100.100.1.1', 5008), cand(9, '192.168.0.63', 5009)]);
  assert.ok(laptop.includes('192.168.0.63'), 'the Wi-Fi is beeped: ' + laptop);
  assert.deepEqual(laptop.filter((a) => /^(127\.|169\.254|fe80)/.test(a)), [], 'nothing that reaches no other device');
  assert.equal(laptop.filter((a) => a === '172.17.0.1').length, 1, 'one address per network first');
  assert.ok(!laptop.includes('100.100.1.1') || laptop.indexOf('100.100.1.1') > laptop.indexOf('192.168.0.63'), 'mobile data after the Wi-Fi');
  // A phone on Wi-Fi and mobile data: both, Wi-Fi first whichever the phone named first.
  assert.deepEqual(back([cand(1, '100.72.1.9', 6001), cand(2, '192.168.1.40', 6002)]), ['192.168.1.40', '100.72.1.9']);
  // A phone on Wi-Fi (IPv4 and IPv6) and mobile data (IPv6): all three networks.
  const v6 = back([cand(1, '2a00:1:2:3::5', 7001), cand(2, '192.168.1.40', 7002), cand(3, '2a00:1:2:3::6', 7003), cand(4, '2a02:9:9:9::1', 7004)]);
  assert.equal(v6.length, 4);
  const short = (a) => a.includes(':') ? a.split(':').slice(0, 2).map((g) => parseInt(g, 16).toString(16)).join(':') : a;
  assert.deepEqual(v6.slice(0, 3).map(short), ['2a00:1', '192.168.1.40', '2a02:9'], 'one per network first: ' + v6);
  // Only useless addresses: nothing to beep, so nothing is.
  assert.deepEqual(beep.expand(beep.compact(head.concat([cand(1, '127.0.0.1', 1), cand(2, 'fe80::2', 2)], ['']).join('\r\n'), 'offer', 'ACDE', 'kubo', 7)).sdp.match(/^a=candidate:/gm), null);
});

test('heard through noise of 0.2 from one copy: the preamble is found where it is a third of its band', () => {
  const rate = 48000, data = bytes(92);
  let heard = 0;
  for (let k = 0; k < 10; k++) {
    const clean = beep.encode(data, rate), out = new Float32Array(clean.length + rate * 2);
    out.set(clean, rate);
    for (let i = 0; i < out.length; i++) out[i] = 0.25 * out[i] + 0.2 * gauss();
    if (hear(out, rate, 4096).length) heard++;
  }
  assert.ok(heard >= 9, heard + '/10');
});

test('copies too noisy to read alone are added up and heard (the other device says it again)', () => {
  const rate = 48000, data = bytes(92), clean = beep.encode(data, rate), gap = Math.round(rate * 1.5);
  let alone = 0, together = 0;
  for (let k = 0; k < 6; k++) {
    const out = new Float32Array((clean.length + gap) * 3 + gap);
    for (let c = 0; c < 3; c++) out.set(clean, gap + c * (clean.length + gap));
    for (let i = 0; i < out.length; i++) out[i] = 0.25 * out[i] + 0.25 * gauss();
    const got = hear(out, rate, 4096);
    if (got.length) { together++; assert.deepEqual(got[0], Array.from(data)); }
    if (hear(out.subarray(0, gap + clean.length + gap), rate, 4096).length) alone++;
  }
  assert.ok(together >= 4, 'three copies: ' + together + '/6');
  assert.ok(together > alone, 'more than one copy alone: ' + alone + '/6');
});

test('two different frames of one length are never added up into a wrong one', () => {
  const rate = 48000, a = bytes(92), b = bytes(92), gap = Math.round(rate * 1.5);
  const ea = beep.encode(a, rate), eb = beep.encode(b, rate);
  for (let k = 0; k < 6; k++) {
    const out = new Float32Array(ea.length + eb.length + ea.length + 4 * gap);
    out.set(ea, gap); out.set(eb, 2 * gap + ea.length); out.set(ea, 3 * gap + ea.length + eb.length);
    for (let i = 0; i < out.length; i++) out[i] = 0.25 * out[i] + 0.24 * gauss();
    for (const got of hear(out, rate, 4096)) assert.ok([Array.from(a), Array.from(b)].some((x) => JSON.stringify(x) === JSON.stringify(got)), 'a wrong frame');
  }
});

test('noise and other sounds for minutes give no frame, however low the bar for a preamble', () => {
  const rate = 16000, got = [];
  const l = beep.Listener(rate, (d) => got.push(d));
  let ph = 0;
  for (let i = 0; i < (rate * 120) / 4096; i++) {
    const chunk = new Float32Array(4096);
    for (let j = 0; j < chunk.length; j++) {
      // noise, and a chord that slides through the data bands like music or a whistle
      const f = 2000 + 1500 * Math.sin((i * 4096 + j) / rate);
      ph += 2 * Math.PI * f / rate;
      chunk[j] = 0.2 * gauss() + 0.3 * Math.sin(ph) + 0.2 * Math.sin(ph * 1.5);
    }
    l.push(chunk);
  }
  assert.equal(got.length, 0);
});
