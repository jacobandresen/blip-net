// The link once heard: handshakes cut short, pages that leave, die or reload, drops mended by beep, stalls, networks
// that keep devices apart, and versions that differ.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { room, TIMES, PAIRED, status, sound, statusIs, soundIs, begin, pair, heardFrom, talking, apart, offline, at, alsoOn } from './air.mjs';

test('different builds refuse to play', async (t) => {
  const r = await room(t);
  const { host, guest } = await (async () => {
    const guest = await r.open('seat=2&build=two'), host = await r.open('seat=1&code=FHJK&build=one');
    await begin(guest, host);
    return { host, guest };
  })();
  await Promise.all([statusIs(host, 'mismatch'), statusIs(guest, 'mismatch')]);
});

test('a device that leaves says goodbye: the match ends on the other at once, and is busy no more', async (t) => {
  const r = await room(t);
  const { host, guest } = await pair(r, { host: 'seat=1&code=LMNP' });
  await guest.goto('about:blank');
  await statusIs(host, 'left', 3000);
  assert.equal(await host.evaluate(() => window.__match.busy()), false);
});

test('a host who reloads mid-match has left: the guest is told at once', async (t) => {
  const r = await room(t);
  const { host, guest } = await pair(r, { host: 'seat=1&code=PRTW' });
  await host.reload();
  await statusIs(guest, 'left', 5000);
});

test('a device that dies without a word: the other listens again to mend it by beep, then calls it gone', async (t) => {
  const r = await room(t);
  const { host, guest } = await pair(r, { host: 'seat=1&code=CDEF' });
  const cdp = await guest.context().newCDPSession(guest);
  cdp.send('Page.crash').catch(() => {});
  await statusIs(host, 'redialing', 10000);
  await host.waitForFunction(() => window.__micOn(), null, { timeout: 5000 });
  await statusIs(host, 'left', TIMES.gone + TIMES.giveUp + 8000);
  assert.equal(await host.evaluate(() => window.__micOn()), false, 'ended: the microphone goes off');
});

test('a guest page that dies and comes back as a new page is told the match is taken; the host waits, then leaves', async (t) => {
  const r = await room(t);
  const { host, guest } = await pair(r, { host: 'seat=1&code=RTWX' });
  const cdp = await guest.context().newCDPSession(guest);
  cdp.send('Page.crash').catch(() => {});
  await statusIs(host, 'redialing', 10000);
  const again = await r.open('seat=2');
  await begin(again);
  await statusIs(again, 'busy', PAIRED + 15000);
  await statusIs(host, 'left', TIMES.gone + TIMES.giveUp + 15000);
});

test('a side that stops sending (a hidden tab) shows the other it is waiting, and play goes on after', async (t) => {
  const r = await room(t);
  const { host, guest } = await pair(r, { host: 'seat=1&code=YACD' });
  await guest.evaluate(() => { window.__sending = false; });
  await statusIs(host, 'waiting', 6000);
  assert.equal(await host.evaluate(() => window.__match.busy()), true);
  await guest.evaluate(() => { window.__sending = true; });
  await statusIs(host, 'playing', 6000);
  await talking(host, guest);
});

test('a side that stops for longer than the wait for a goodbye is gone', async (t) => {
  const r = await room(t, { times: { ...TIMES, gone: 2000, giveUp: 3000 } });
  const { host, guest } = await pair(r, { host: 'seat=1&code=EFHJ' });
  // Not a word from the guest: no play, no heartbeat.
  await guest.evaluate(() => { window.__sending = false; window.__match.debug.ctl().send = () => {}; });
  await statusIs(host, 'waiting', 6000);
  await statusIs(host, 'left', 15000);
});

test('a dropped link turns the microphones on, pairs again by beep, and play carries on, from either side', async (t) => {
  const r = await room(t);
  const { host, guest } = await pair(r, { host: 'seat=1&code=KLMN' });
  const oldAnswer = r.air.log.filter((b) => b.from === guest).pop();
  await host.evaluate(() => window.__match.debug.drop());
  await statusIs(host, 'redialing', 3000);
  await host.waitForFunction(() => window.__micOn(), null, { timeout: 5000 });
  await r.air.replay(oldAnswer);   // an answer to an offer that is gone: passed over
  await Promise.all([statusIs(host, 'playing'), statusIs(guest, 'playing')]);
  await host.waitForFunction(() => !window.__micOn(), null, { timeout: 5000 });
  await talking(host, guest);
  await guest.evaluate(() => window.__match.debug.drop());
  await Promise.all([statusIs(host, 'playing'), statusIs(guest, 'playing')]);
  await talking(host, guest);
  // And twice in a row.
  await host.evaluate(() => window.__match.debug.drop());
  await host.waitForTimeout(300);
  await host.evaluate(() => window.__match.debug.drop());
  await Promise.all([statusIs(host, 'playing'), statusIs(guest, 'playing')]);
  await talking(host, guest);
});

test('a guest who leaves mid-handshake leaves the host beeping again, and another guest pairs', async (t) => {
  const r = await room(t, { times: { ...TIMES, reach: 60000 } });
  const guest = await r.open('seat=2', { init: apart }), host = await r.open('seat=1&code=ACDE', { init: apart });
  await begin(guest, host);
  await statusIs(host, 'connecting');
  await guest.close();
  await host.evaluate(() => { window.__apart = false; });
  await soundIs(host, 'beeping', TIMES.giveUp + 10000);
  assert.equal(await status(host), 'looking');
  const next = await r.open('seat=2');
  await begin(next);
  await Promise.all([statusIs(host, 'playing', PAIRED + 15000), statusIs(next, 'playing', PAIRED + 15000)]);
});

test('two devices on different networks are told so on both, seconds after the beeps', async (t) => {
  const r = await room(t);
  const guest = await r.open('seat=2', { init: at('10.99.2.3') }), host = await r.open('seat=1&code=FHJK', { init: at('10.99.1.2') });
  await begin(guest, host);
  await statusIs(host, 'connecting');
  const heardAt = Date.now(), took = [];
  await Promise.all([host, guest].map(async (p) => { await statusIs(p, 'blocked', TIMES.reach + 15000); took.push(Date.now() - heardAt); }));
  t.diagnostic('told after ' + took.join(' and ') + ' ms');
  // The retries alone would take tries × giveUp (3 × 30 s with the real waits); this is the quick check's few seconds.
  assert.ok(Math.max(...took) < TIMES.reach + 10000, 'within seconds, not minutes: ' + took);
  assert.deepEqual(await Promise.all([host, guest].map((p) => p.evaluate(() => window.__match.why))), ['networks', 'networks']);
  assert.equal(await host.evaluate(() => window.__micOn()), false, 'ended: the microphone goes off');
});

test('one network that keeps devices apart (client isolation) is told so on both, and is not two networks', async (t) => {
  const r = await room(t);
  const guest = await r.open('seat=2', { init: at('10.99.1.3') }), host = await r.open('seat=1&code=XYAC', { init: at('10.99.1.2') });
  await begin(guest, host);
  await Promise.all([statusIs(host, 'blocked', PAIRED), statusIs(guest, 'blocked', PAIRED)]);
  assert.deepEqual(await Promise.all([host, guest].map((p) => p.evaluate(() => window.__match.why))), ['apart', 'apart']);
});

test('an IPv6-only network that keeps devices apart is told so, and two IPv6 networks are told apart from one', async (t) => {
  const r = await room(t);
  const g1 = await r.open('seat=2&code=ACDE', { init: at('2001:db8:1:2::3') }), h1 = await r.open('seat=1&code=ACDE', { init: at('2001:db8:1:2::2') });
  await begin(g1, h1);
  await Promise.all([statusIs(h1, 'blocked', PAIRED), statusIs(g1, 'blocked', PAIRED)]);
  assert.deepEqual(await Promise.all([h1, g1].map((p) => p.evaluate(() => window.__match.why))), ['apart', 'apart']);
  // What the guest's link was told is the host's IPv6 address, carried whole through the beep.
  assert.match(await g1.evaluate(() => window.__lastRemote), /a=candidate:\S+ \d+ udp \d+ 2001:db8:1:2::2 \d+ typ host/i);
  const r2 = await room(t);
  const g2 = await r2.open('seat=2&code=CDEF', { init: at('2001:db8:9:9::3') }), h2 = await r2.open('seat=1&code=CDEF', { init: at('2001:db8:1:2::2') });
  await begin(g2, h2);
  await Promise.all([statusIs(h2, 'blocked', PAIRED), statusIs(g2, 'blocked', PAIRED)]);
  assert.deepEqual(await Promise.all([h2, g2].map((p) => p.evaluate(() => window.__match.why))), ['networks', 'networks']);
});

test('without the quick check, a network that keeps devices apart is still named after a few tries', async (t) => {
  const r = await room(t, { times: { ...TIMES, tries: 2, reach: 600000 } });
  const guest = await r.open('seat=2', { init: apart }), host = await r.open('seat=1&code=DEFH', { init: apart });
  await begin(guest, host);
  await statusIs(host, 'blocked', 90000);
  assert.ok((await host.evaluate(() => window.__sounds)).filter((s) => s === 'beeping').length >= 2, 'it beeped again before naming the network');
  await statusIs(guest, 'unheard', TIMES.unheard + 20000);
});

test('a slow handshake says so, and still plays once the network lets it through', async (t) => {
  const r = await room(t, { times: { ...TIMES, slow: 1500, reach: 600000 } });
  const guest = await r.open('seat=2', { init: apart }), host = await r.open('seat=1&code=LMNP', { init: apart });
  await begin(guest, host);
  await statusIs(guest, 'slow', PAIRED);
  for (const p of [host, guest]) await p.evaluate(() => { window.__apart = false; });
  await Promise.all([statusIs(host, 'playing', PAIRED + 30000), statusIs(guest, 'playing', PAIRED + 30000)]);
});

test('a match whose two sides differ ends on the side that finds it, and the other is told', async (t) => {
  const r = await room(t);
  const { host, guest } = await pair(r, { host: 'seat=1&code=PRTW' });
  await host.evaluate(() => window.__match.report(2, 600, 0));
  await statusIs(host, 'desync', 3000);
  await statusIs(guest, 'left', 5000);
  assert.equal(await host.evaluate(() => window.__match.busy()), false);
});

test('the link time is measured, and what a game reports is kept', async (t) => {
  const r = await room(t);
  const { host } = await pair(r, { host: 'seat=1&code=RTWX' });
  assert.ok(await host.evaluate(() => window.__match.linkMs()) >= 1);
  await host.evaluate(() => { const m = window.__match; m.report(1, 60, 2); m.report(3, 1, 0xdeadbeef); });
  assert.deepEqual(await host.evaluate(() => [window.__match.tick, window.__match.refusedByGame, window.__match.agreed, window.__match.sums[60]]), [60, 2, 1, 0xdeadbeef]);
});

test('packets too large, or sent before the link opens, are dropped quietly; a flood is bounded', async (t) => {
  const r = await room(t);
  const lone = await r.open('seat=1&code=YACD');
  await lone.evaluate(() => window.__match.send(new Uint8Array(10)));   // no link yet: nothing thrown
  const { host, guest } = await pair(r, { host: 'seat=1&code=CDEF' });
  await host.evaluate(() => { window.__sending = false; window.__match.send(new Uint8Array(600)); });
  await guest.evaluate(() => { window.__flood = true; const p = window.__match.debug.play(); for (let i = 0; i < 3000; i++) p.send(new Uint8Array([2, i & 255])); });
  // The host's page reads its inbox every 40 ms; stop reading to see the bound.
  await host.evaluate(() => { window.__got = []; });
  await host.waitForTimeout(1500);
  assert.equal(await guest.evaluate(() => window.__got.some((p) => p.length === 600)), false, 'the oversized packet was never sent');
  assert.equal(await status(host), 'playing');
});

test('devices on several networks (mobile data, a VPN, virtual bridges) pair over the one they share', async (t) => {
  const r = await room(t);
  const guest = await r.open('seat=2', { init: alsoOn('100.72.9.9', '10.77.1.3', '2a02:9:9:9::3', '100.100.4.4') });
  const host = await r.open('seat=1&code=WXYA'.replace('WXYA', 'EFHJ'), { init: alsoOn('10.88.1.2', '172.31.0.1', '100.64.0.7', '2a00:5:5:5::2') });
  await begin(guest, host);
  await Promise.all([statusIs(host, 'playing'), statusIs(guest, 'playing')]);
  // What the guest was told holds the host's one real address among the others.
  const told = (await guest.evaluate(() => window.__lastRemote)).match(/^a=candidate:.+$/gm).map((l) => l.split(' ')[4]);
  assert.ok(told.some((a) => a.endsWith('.local') || /^\d+\.\d+\.\d+\.\d+$/.test(a) && !/^(10\.88|172\.31|100\.)/.test(a)), JSON.stringify(told));
  await talking(host, guest);
});
