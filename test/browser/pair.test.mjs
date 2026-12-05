// Two devices pair by the blip-beep and talk, in Chromium: each page's microphone is a stream the test feeds, and
// every beep a page plays is carried to the others, with noise. Needs Chromium: CHROMIUM=/path/to/chrome, or
// `npx playwright-core install chromium`.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright-core';

const TIMES = { gather: 800, slow: 3000, giveUp: 9000, quiet: 1500, gone: 5000, redial: 1500, beat: 250, leave: 60000, beepFor: 120000, heard: 20000, tries: 3, unheard: 25000, answerAfter: 1500, hint: 20000 };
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
    args: ['--autoplay-policy=no-user-gesture-required', '--mute-audio', '--disable-background-timer-throttling', '--disable-renderer-backgrounding'] });
});
after(async () => { await browser?.close(); server?.close(); });

/** Runs in every page before its scripts: short waits, a fake microphone fed by the air, a tap on every beep. */
const pageInit = (times) => {
  window.blipNetTimes = times;
  window.__out = [];
  window.blipBeepTap = (pcm, rate) => {
    const b = new Uint8Array(pcm.buffer.slice(0));
    let s = '';
    for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode.apply(null, b.subarray(i, i + 8192));
    window.__out.push({ rate, b64: btoa(s) });
  };
  let mic = null, dest = null;
  navigator.mediaDevices.getUserMedia = async () => {
    if (!mic) mic = new AudioContext();
    dest = mic.createMediaStreamDestination();
    await mic.resume();
    return dest.stream;
  };
  window.__feed = (b64, rate, noise) => {
    if (!dest || !dest.stream.getAudioTracks().some((t) => t.readyState === 'live')) return false;
    const s = atob(b64), b = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i);
    const pcm = new Float32Array(b.buffer);
    for (let i = 0; i < pcm.length; i++) pcm[i] = 0.5 * pcm[i] + noise * (Math.random() * 2 - 1);
    const buf = mic.createBuffer(1, pcm.length, rate);
    buf.getChannelData(0).set(pcm);
    const src = mic.createBufferSource();
    src.buffer = buf; src.connect(dest); src.start();
    return true;
  };
};

/** A room: pages opened in it hear each other's beeps. */
async function room(t, { noise = 0.02, init = null } = {}) {
  const contexts = [], pages = [];
  let stop = false;
  t.after(async () => { stop = true; for (const c of contexts) await c.close().catch(() => {}); });
  async function open(query, { context = null } = {}) {
    if (!context) { context = await browser.newContext(); contexts.push(context); }
    const page = await context.newPage();
    await page.addInitScript(pageInit, TIMES);
    if (init) await page.addInitScript(init);
    await page.goto(origin + '/test/browser/page.html?' + query);
    pages.push(page);
    return page;
  }
  (async () => {
    while (!stop) {
      for (const from of [...pages]) {
        if (from.isClosed()) continue;
        const out = await from.evaluate(() => window.__out.splice(0)).catch(() => []);
        for (const beep of out)
          for (const to of pages)
            if (to !== from && !to.isClosed()) await to.evaluate(([b, r, n]) => window.__feed(b, r, n), [beep.b64, beep.rate, noise]).catch(() => {});
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  })();
  return { open, pages };
}

const status = (page) => page.evaluate(() => window.__match.status);
async function statusIs(page, s, timeout = 45000) {
  try { await page.waitForFunction((s) => window.__match.status === s, s, { timeout }); }
  catch { throw new Error(`no "${s}"; statuses: ${JSON.stringify(await page.evaluate(() => [window.__statuses, window.__sounds]).catch(() => 'gone'))}`); }
}
const begin = (...pages) => Promise.all(pages.map((p) => p.evaluate(() => window.__signal.begin())));
async function pair(r, hostQuery = 'seat=1&code=ACDE', guestQuery = 'seat=2') {
  const host = await r.open(hostQuery), guest = await r.open(guestQuery);
  await begin(guest, host);
  await Promise.all([statusIs(host, 'playing'), statusIs(guest, 'playing')]);
  return { host, guest };
}
const got = (page, from) => page.evaluate((from) => window.__got.filter((p) => p[0] === from).length, from);

test('two devices pair by beep alone, and packets go both ways', async (t) => {
  const r = await room(t);
  const { host, guest } = await pair(r);
  assert.equal(await guest.evaluate(() => window.__match.code), 'ACDE', 'the guest learns the code from the beep');
  assert.equal(await guest.evaluate(() => window.__match.seed), await host.evaluate(() => window.__match.seed));
  await host.waitForFunction(() => window.__got.filter((p) => p[0] === 2).length > 20);
  await guest.waitForFunction(() => window.__got.filter((p) => p[0] === 1).length > 20);
  assert.equal(await got(host, 1), 0, 'a device never hears its own packets');
});

test('a noisy room still pairs', async (t) => {
  const r = await room(t, { noise: 0.12 });
  await pair(r);
});

test('different builds refuse to play', async (t) => {
  const r = await room(t);
  const host = await r.open('seat=1&code=FHJK&build=one'), guest = await r.open('seat=2&build=two');
  await begin(guest, host);
  await Promise.all([statusIs(host, 'mismatch'), statusIs(guest, 'mismatch')]);
});

test('a device that leaves says goodbye: the match ends on the other at once', async (t) => {
  const r = await room(t);
  const { host, guest } = await pair(r, 'seat=1&code=LMNP');
  await guest.goto('about:blank');
  await statusIs(host, 'left', 3000);
});

test('a device that dies without a word is noticed as gone', async (t) => {
  const r = await room(t);
  const { host, guest } = await pair(r, 'seat=1&code=CDEF');
  await guest.evaluate(() => { window.__match.debug.pc().close(); window.close = null; });
  await guest.close({ runBeforeUnload: false });
  await statusIs(host, 'left', 30000);
  assert.ok((await host.evaluate(() => window.__statuses)).includes('redialing'), 'it tried to mend the link first');
});

test('going on together: the host picks, both follow without a goodbye, and meet again by beep in the same seats', async (t) => {
  const r = await room(t);
  const { host, guest } = await pair(r, 'seat=1&code=RTWX');
  const ticket = await host.evaluate(() => window.__match.go('kubo'));
  assert.equal(ticket.to, 'kubo');
  await statusIs(guest, 'moving', 5000);
  const [ht, gt] = await Promise.all([host, guest].map((p) => p.evaluate(() => window.__tickets[0])));
  assert.deepEqual([ht.to, gt.to, ht.code, ht.seat, gt.seat], ['kubo', 'kubo', gt.code, 1, 2]);
  assert.notEqual(ht.code, 'RTWX', 'a fresh code for the next table');
  assert.equal(await host.evaluate(() => window.__match.go('other')), null, 'one move at a time');
  // Each page goes on in its own tab (its sessionStorage holds the ticket); no "left" on either side.
  const next = await Promise.all([host, guest].map(async (p) => {
    await p.goto(origin + '/test/browser/page.html?follow=kubo&game=kubo');
    return p;
  }));
  for (const p of next) assert.ok(await p.evaluate(() => window.__ticket && window.__ticket.to === 'kubo'));
  assert.equal(await next[0].evaluate(() => window.__match.seat), 1);
  await begin(next[1], next[0]);
  await Promise.all(next.map((p) => statusIs(p, 'playing')));
  assert.equal(await next[1].evaluate(() => window.__match.code), ht.code);
  // A ticket is taken once: a reload starts afresh.
  await next[0].goto(origin + '/test/browser/page.html?follow=kubo&seat=1&code=ACDE');
  assert.equal(await next[0].evaluate(() => window.__ticket), null);
});

test('going on together: the guest may pick too, and when both pick at once the host\'s choice stands', async (t) => {
  const r = await room(t);
  const { host, guest } = await pair(r, 'seat=1&code=YACD');
  await guest.evaluate(() => window.__match.go('home'));
  await statusIs(host, 'moving', 5000);
  assert.equal(await host.evaluate(() => window.__tickets[0].to), 'home');
  const r2 = await room(t);
  const two = await pair(r2, 'seat=1&code=EFHJ');
  await Promise.all([two.host.evaluate(() => window.__match.go('host-pick')), two.guest.evaluate(() => window.__match.go('guest-pick'))]);
  await new Promise((r) => setTimeout(r, 1500));
  const [h, g] = await Promise.all([two.host, two.guest].map((p) => p.evaluate(() => window.__tickets.at(-1))));
  assert.equal(h.to, 'host-pick');
  assert.equal(g.to, 'host-pick', 'the guest follows the host');
  assert.equal(g.code, h.code);
});

test('junk and bad moves from a hostile peer are refused and counted, and the match goes on', async (t) => {
  const r = await room(t);
  const { host, guest } = await pair(r, 'seat=1&code=KLMN');
  await guest.evaluate(() => {
    const ctl = window.__match.debug.ctl();
    for (const m of ['nonsense', '{"t":1}', JSON.stringify({ t: 'go', to: 'x', code: 'nope', seat: 2 }), JSON.stringify({ t: 'go', to: 'x'.repeat(65), code: 'ACDE', seat: 2 }),
      JSON.stringify({ t: 'go', to: 'x', code: 'ACDE', seat: 3 }), 'x'.repeat(5000)]) ctl.send(m);
  });
  await host.waitForFunction(() => window.__match.refused >= 6);
  assert.equal(await status(host), 'playing');
  assert.equal(await host.evaluate(() => window.__tickets.length), 0);
});

test('a device with no Wi-Fi says so before it beeps', async (t) => {
  const r = await room(t, { init: () => { window.blipNetMangle = (sdp) => sdp.replace(/^a=candidate:.*\r?\n/gm, ''); } });
  const host = await r.open('seat=1&code=PRTW');
  await begin(host);
  await host.waitForFunction(() => window.__signal.state === 'nonet');
});
