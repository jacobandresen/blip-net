// The air for the browser tests: a small server for the test page, one Chromium per test file, and rooms whose pages
// hear each other. Headless Chromium has no air, so each page's microphone is a stream the test feeds, and every beep a
// page plays is carried to the others' microphones, with noise, a speaker's band, an echo, a clock's drift, or lost.
// Needs Chromium: CHROMIUM=/path/to/chrome, or `npx playwright-core install chromium`.

import { before, after } from 'node:test';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright-core';

/** Waits shorter than a player gets, so failures come quickly. */
export const TIMES = { gather: 800, slow: 3000, giveUp: 9000, quiet: 1500, gone: 5000, redial: 1500, beat: 250, leave: 60000,
  beepFor: 120000, heard: 20000, tries: 3, unheard: 25000, answerAfter: 1500, hint: 20000, reach: 5000 };
/** Longest a pairing may take here: a beep or two each way, and a lost one. */
export const PAIRED = 45000;

let browser, server, origin;
before(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    try {
      const body = readFileSync(new URL('../..' + path, import.meta.url));
      res.writeHead(200, { 'content-type': path.endsWith('.html') ? 'text/html' : 'text/javascript' }).end(body);
    } catch { res.writeHead(404).end(); }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  origin = 'http://localhost:' + server.address().port;
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined,
    args: ['--autoplay-policy=no-user-gesture-required', '--mute-audio', '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'] });
});
after(async () => { await browser?.close(); server?.close(); });

/** Runs in every page before its scripts. */
const pageInit = ({ times, rate }) => {
  window.blipNetTimes = times;
  if (rate) {
    const AC = window.AudioContext;
    window.AudioContext = function (o) { return new AC({ ...(o || {}), sampleRate: rate }); };
    window.AudioContext.prototype = AC.prototype;
  }
  window.__out = [];
  window.blipBeepTap = (pcm, rate) => {
    const b = new Uint8Array(pcm.buffer.slice(0));
    let s = '';
    for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode.apply(null, b.subarray(i, i + 8192));
    window.__out.push({ rate, b64: btoa(s) });
  };
  // Every connection the page makes, and its configuration; the Wi-Fi check's own is told apart.
  const PC = window.RTCPeerConnection, made = [];
  window.__pcConfigs = [];
  if (PC) {
    window.RTCPeerConnection = function (cfg) { window.__pcConfigs.push(JSON.stringify(cfg || null)); const pc = new PC(cfg); made.push(pc); return pc; };
    window.RTCPeerConnection.prototype = PC.prototype;
    const channel = PC.prototype.createDataChannel;
    PC.prototype.createDataChannel = function (label, ...rest) { if (label === 'check') this.__check = true; return channel.call(this, label, ...rest); };
  }
  window.__links = () => made.filter((pc) => !pc.__check).length;
  let mic = null, dest = null;
  window.__allowMic = true;
  window.__micAsks = 0;
  if (navigator.mediaDevices) {
    navigator.mediaDevices.getUserMedia = async () => {
      window.__micAsks++;
      if (!window.__allowMic) throw new DOMException('denied', 'NotAllowedError');
      if (!mic) mic = new AudioContext();
      dest = mic.createMediaStreamDestination();
      await mic.resume();
      return dest.stream;
    };
  }
  window.__micOn = () => !!dest && dest.stream.getAudioTracks().some((t) => t.readyState === 'live');
  window.__micGone = () => dest && dest.stream.getAudioTracks().forEach((t) => { t.stop(); t.dispatchEvent(new Event('ended')); });
  window.__feed = (b64, rate, noise, shape) => {
    if (!window.__micOn()) return false;
    const s = atob(b64), b = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i);
    const pcm = new Float32Array(b.buffer), gain = shape && shape.gain || 0.5;
    for (let i = 0; i < pcm.length; i++) pcm[i] = gain * pcm[i] + noise * (Math.random() * 2 - 1);
    const buf = mic.createBuffer(1, pcm.length, rate);
    buf.getChannelData(0).set(pcm);
    const src = mic.createBufferSource();
    src.buffer = buf;
    let out = src;
    if (shape) {
      if (shape.drift) src.playbackRate.value = shape.drift;
      for (const [type, f] of [['highpass', shape.low], ['lowpass', shape.high]]) {
        if (!f) continue;
        for (let k = 0; k < 2; k++) { const q = mic.createBiquadFilter(); q.type = type; q.frequency.value = f; out.connect(q); out = q; }
      }
      if (shape.echo) {
        const d = mic.createDelay(1), g = mic.createGain();
        d.delayTime.value = 0.09; g.gain.value = shape.echo;
        out.connect(d); d.connect(g); g.connect(dest);
      }
    }
    out.connect(dest); src.start();
    return true;
  };
};

/** A room: pages opened in it hear each other's beeps. `air.pass(beep, from, to)` may drop one; `air.log` keeps every
 * beep played, for playing back. */
export async function room(t, { noise = 0.02, times = TIMES, shape = null } = {}) {
  const contexts = [], pages = [];
  const air = { noise, shape, stop: false, log: [], carried: 0, dropped: 0, pass: () => true };
  t.after(async () => { air.stop = true; for (const c of contexts) await c.close().catch(() => {}); });
  async function open(query, { init = null, rate = null, context = null } = {}) {
    if (!context) { context = await browser.newContext(); contexts.push(context); }
    const page = await context.newPage();
    await page.addInitScript(pageInit, { times, rate });
    if (init) await page.addInitScript(init);
    await page.goto(origin + '/test/browser/page.html?' + query);
    pages.push(page);
    return page;
  }
  async function play(beep, from) {
    for (const to of pages) {
      if (to === from || to.isClosed()) continue;
      if (!air.pass(beep, from, to)) { air.dropped++; continue; }
      const heard = await to.evaluate(([b, r, n, s]) => window.__feed && window.__feed(b, r, n, s), [beep.b64, beep.rate, air.noise, air.shape]).catch(() => false);
      if (heard) air.carried++;
    }
  }
  (async () => {
    while (!air.stop) {
      for (const page of [...pages]) {
        if (page.isClosed()) continue;
        const out = await page.evaluate(() => (window.__out || []).splice(0)).catch(() => []);
        for (const beep of out) { beep.from = page; air.log.push(beep); await play(beep, page); }
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  })();
  air.replay = (beep) => play(beep, beep.from);
  return { open, air, pages, get origin() { return origin; } };
}

export const status = (page) => page.evaluate(() => window.__match.status);
export const sound = (page) => page.evaluate(() => window.__signal.state);
export async function statusIs(page, s, timeout = PAIRED) {
  try { await page.waitForFunction((s) => window.__match.status === s, s, { timeout }); }
  catch { throw new Error(`no status "${s}" within ${timeout} ms; seen: ${JSON.stringify(await page.evaluate(() => [window.__statuses, window.__sounds]).catch(() => 'page gone'))}`); }
}
export async function soundIs(page, s, timeout = 20000) {
  try { await page.waitForFunction((s) => window.__signal.state === s, s, { timeout }); }
  catch { throw new Error(`no beep state "${s}" within ${timeout} ms; seen: ${JSON.stringify(await page.evaluate(() => window.__sounds).catch(() => 'page gone'))}`); }
}
/** A tap: sound and the microphone start. */
export const begin = (...pages) => Promise.all(pages.map((p) => p.evaluate(() => window.__signal.begin())));
/** A host and a guest (who listens first), paired and playing. */
export async function pair(r, { host: hq = 'seat=1&code=ACDE', guest: gq = 'seat=2', hostInit, guestInit } = {}) {
  const guest = await r.open(gq, { init: guestInit }), host = await r.open(hq, { init: hostInit });
  await begin(guest, host);
  await Promise.all([statusIs(host, 'playing'), statusIs(guest, 'playing')]);
  return { host, guest };
}
/** Packets each has had from the other since `since` (counts by sender seat). */
export const heardFrom = (page, seat) => page.evaluate((seat) => window.__got.filter((p) => p[0] === seat).length, seat);
/** Both still talking: each hears `n` more packets from the other. */
export async function talking(host, guest, n = 20) {
  const [a, b] = await Promise.all([heardFrom(host, 2), heardFrom(guest, 1)]);
  await Promise.all([host.waitForFunction(([s, k]) => window.__got.filter((p) => p[0] === 2).length >= k, [2, a + n], { timeout: 10000 }),
    guest.waitForFunction(([s, k]) => window.__got.filter((p) => p[0] === 1).length >= k, [1, b + n], { timeout: 10000 })]);
}
/** Every candidate points at a reserved address nothing answers (TEST-NET-1), while `window.__apart` holds. */
export const apart = () => {
  window.__apart = true;
  window.blipNetMangle = (sdp) => window.__apart ? sdp.replace(/^a=candidate:(\S+ \d+ \S+ \d+) \S+ (\d+)/gm, 'a=candidate:$1 192.0.2.1 $2') : sdp;
};
/** No address on any network while `window.__offline` holds. */
export const offline = () => {
  window.__offline = true;
  window.blipNetMangle = (sdp) => window.__offline ? sdp.replace(/^a=candidate:.+\r?\n/gm, '') : sdp;
};

/** Every address this device names (an IP or an mDNS name) is replaced by `addr`: an address nothing answers at, on a
 * network the test picks. */
export const at = (addr) => `(() => { window.blipNetMangle = (sdp) => sdp.replace(/^a=candidate:(\\S+ \\d+ \\S+ \\d+) \\S+ (\\d+)/gm, 'a=candidate:$1 ${addr} $2'); })()`;

/** This device is on more networks than the one it shares with the other: `addrs` are named before its own address,
 * each a network that leads nowhere (mobile data, a VPN, a virtual bridge). */
export const alsoOn = (...addrs) => `(() => { window.blipNetMangle = (sdp) => sdp.replace(/^(a=candidate:\\S+ \\d+ udp \\d+) (\\S+) (\\d+)( typ host.*)$/im,
  (line, head, addr, port, tail) => ${JSON.stringify(addrs)}.map((a, i) => head.replace(/^a=candidate:\\S+/, 'a=candidate:9' + i) + ' ' + a + ' ' + (40000 + i) + tail).concat(line).join('\\r\\n')); })()`;
