// Pairing by the blip-beep through the air: who beeps first, noise, lost beeps, crowds, recordings, and rooms.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { room, TIMES, PAIRED, status, sound, statusIs, soundIs, begin, pair, heardFrom, talking, apart, offline } from './air.mjs';

test('two devices pair by beep alone, with no server, and packets go both ways', async (t) => {
  const r = await room(t);
  const { host, guest } = await pair(r);
  assert.equal(await guest.evaluate(() => window.__match.code), 'ACDE', 'the guest learns the code from the beep');
  assert.equal(await guest.evaluate(() => window.__match.seed), await host.evaluate(() => window.__match.seed));
  await talking(host, guest);
  assert.equal(await heardFrom(host, 1), 0, 'a device never hears its own packets');
  for (const p of [host, guest]) for (const cfg of await p.evaluate(() => window.__pcConfigs)) assert.deepEqual(JSON.parse(cfg).iceServers, [], cfg);
  assert.ok(r.air.carried >= 2, 'an offer and an answer went through the air');
  assert.deepEqual(await Promise.all([host, guest].map((p) => p.evaluate(() => window.__micOn()))), [false, false], 'playing, the microphones are off');
  assert.equal(await host.evaluate(() => window.__match.busy()), true);
});

test('a host that beeps before anyone listens is heard on a later beep', async (t) => {
  const r = await room(t);
  const host = await r.open('seat=1&code=FHJK');
  await begin(host);
  await soundIs(host, 'beeping');
  await host.waitForTimeout(4000);
  const guest = await r.open('seat=2');
  await begin(guest);
  await Promise.all([statusIs(host, 'playing'), statusIs(guest, 'playing')]);
});

test('a host without a code makes one; a guest with the code given hears only that table', async (t) => {
  const r = await room(t);
  const other = await r.open('seat=1&code=YACD');
  await begin(other);
  const guest = await r.open('seat=2&code=LMNP');
  await begin(guest);
  await guest.waitForTimeout(9000);
  assert.equal(await status(guest), 'looking', 'another table\'s offer is not answered');
  assert.ok(r.air.log.length >= 1, 'the other table beeped');
  await other.evaluate(() => window.__match.close());
  const host = await r.open('seat=1&code=LMNP');
  await begin(host);
  await Promise.all([statusIs(host, 'playing'), statusIs(guest, 'playing')]);
  assert.ok(!(await other.evaluate(() => window.__statuses)).includes('playing'), 'the other table never played');
  const lone = await r.open('seat=1');
  assert.match(await lone.evaluate(() => window.__match.code || ''), /^$/, 'no code until the page makes one');
});

test('a noisy room still pairs', async (t) => {
  const r = await room(t, { noise: 0.12 });
  await pair(r);
});

test('phones in the air: a quiet earpiece, a tinny band, a room echo and clocks apart still pair', async (t) => {
  const r = await room(t, { shape: { gain: 0.12, low: 1200, high: 6000, echo: 0.3, drift: 1.002 }, noise: 0.015 });
  const { host, guest } = await pair(r);
  await talking(host, guest);
});

test('a 44.1 kHz laptop and a 16 kHz headset microphone pair', async (t) => {
  const r = await room(t);
  const guest = await r.open('seat=2', { rate: 16000 }), host = await r.open('seat=1&code=PRTW', { rate: 44100 });
  await begin(guest, host);
  assert.equal(await guest.evaluate(() => window.__signal.ctx.sampleRate), 16000);
  assert.equal(await host.evaluate(() => window.__signal.ctx.sampleRate), 44100);
  await Promise.all([statusIs(host, 'playing'), statusIs(guest, 'playing')]);
});

test('an answer the host never hears is said again when the offer comes round again, on the same link', async (t) => {
  const r = await room(t);
  let lost = 0, host = null;
  r.air.pass = (beep, from, to) => !(to === host && lost++ < 1);
  const guest = await r.open('seat=2');
  host = await r.open('seat=1&code=RTWX');
  await begin(guest, host);
  await Promise.all([statusIs(host, 'playing'), statusIs(guest, 'playing')]);
  assert.ok(lost >= 1);
  assert.equal(await guest.evaluate(() => window.__links()), 1, 'the same answer again, not a new connection');
});

test('offers lost in the air are beeped again until one is heard', async (t) => {
  const r = await room(t);
  let lost = 0, host = null;
  r.air.pass = (beep, from) => !(from === host && lost++ < 2);
  const guest = await r.open('seat=2');
  host = await r.open('seat=1&code=KLMN');
  await begin(guest, host);
  await Promise.all([statusIs(host, 'playing', 60000), statusIs(guest, 'playing', 60000)]);
  assert.ok(lost >= 2);
});

test('two listeners at once: one plays with the host, the other is told no link came', async (t) => {
  const r = await room(t);
  const a = await r.open('seat=2'), b = await r.open('seat=2');
  await begin(a, b);
  const host = await r.open('seat=1&code=CDEF');
  await begin(host);
  await statusIs(host, 'playing');
  const which = await Promise.all([a, b].map(status));
  assert.ok(which.includes('playing'), JSON.stringify(which));
  const loser = which[0] === 'playing' ? b : a;
  await statusIs(loser, 'unheard', TIMES.unheard + 30000);
  assert.equal(await status(host), 'playing', 'the match goes on');
});

test('two tables in one room pair each guest with its own host, beeps over each other and all', async (t) => {
  const r = await room(t);
  const ga = await r.open('seat=2&code=ACDE&game=one'), gb = await r.open('seat=2&code=FHJK&game=two');
  await begin(ga, gb);
  const ha = await r.open('seat=1&code=ACDE&game=one'), hb = await r.open('seat=1&code=FHJK&game=two');
  await begin(ha, hb);
  await Promise.all([ha, hb, ga, gb].map((p) => statusIs(p, 'playing', 60000)));
  await talking(ha, ga); await talking(hb, gb);
});

test('two hosts of one game in one room: each is told the other beeps; once one listens, they pair', async (t) => {
  const r = await room(t);
  const a = await r.open('seat=1&code=EFHJ'), b = await r.open('seat=1&code=KLMN');
  await begin(a, b);
  await Promise.race([a, b].map((p) => p.waitForFunction(() => window.__signal.otherHost, null, { timeout: 30000 })));
  await b.goto(b.url().replace('seat=1&code=KLMN', 'seat=2'));
  await begin(b);
  await Promise.all([statusIs(a, 'playing'), statusIs(b, 'playing')]);
});

test('a listener for any game hears another game\'s offer and hands it over; the page it goes to answers it', async (t) => {
  const r = await room(t);
  const lobby = await r.open('seat=2&game=any');
  await begin(lobby);
  const host = await r.open('seat=1&code=PRTW&game=kubo');
  await begin(host);
  await lobby.waitForFunction(() => window.__others.length > 0, null, { timeout: PAIRED });
  const heard = await lobby.evaluate(() => window.__others[0]);
  assert.deepEqual([heard.game, heard.code], ['kubo', 'PRTW']);
  // The next page of that device answers the offer it was handed, without hearing it again.
  await lobby.evaluate((b) => { sessionStorage.setItem('test-hand', JSON.stringify(b)); window.__match.close(); }, heard.bytes);
  r.air.pass = (beep, from, to) => from !== host;   // the host's later offers are not heard: only the hand-off can pair
  await lobby.goto(lobby.url().replace('game=any', 'game=kubo&code=PRTW&hand=1'));
  assert.equal(await lobby.evaluate(() => window.__signal.pending), true);
  await begin(lobby);
  await Promise.all([statusIs(host, 'playing'), statusIs(lobby, 'playing')]);
});

test('a listener who comes late hears nothing of a match under way, which goes on', async (t) => {
  const r = await room(t);
  const { host, guest } = await pair(r);
  const late = await r.open('seat=2');
  await begin(late);
  await late.waitForTimeout(6000);
  assert.equal(await status(late), 'looking');
  assert.equal(await sound(late), 'listening');
  await talking(host, guest);
});

test('a recording of the beeps played back mid-match changes nothing', async (t) => {
  const r = await room(t);
  const { host, guest } = await pair(r);
  for (const p of [host, guest]) await p.evaluate(() => navigator.mediaDevices.getUserMedia({ audio: true }));
  for (const beep of [...r.air.log]) await r.air.replay(beep);
  await host.waitForTimeout(5000);
  assert.deepEqual([await status(host), await status(guest)], ['playing', 'playing']);
  assert.equal(await guest.evaluate(() => window.__links()), 1, 'no new connection from an old offer');
  await talking(host, guest);
});

test('a host nobody answers stops beeping after a while, its microphone off, and beeps again on a tap', async (t) => {
  const r = await room(t, { times: { ...TIMES, beepFor: 7000 } });
  const host = await r.open('seat=1&code=WXYA'.replace('WXYA', 'XYAC'));
  await begin(host);
  assert.equal(await host.evaluate(() => window.__match.busy()), true, 'beeping counts as someone at it');
  await soundIs(host, 'idle', 25000);
  assert.equal(await host.evaluate(() => window.__match.busy()), false);
  assert.equal(await host.evaluate(() => window.__micOn()), false);
  const beeps = r.air.log.length;
  await host.waitForTimeout(4000);
  assert.equal(r.air.log.length, beeps, 'quiet');
  await begin(host);
  await soundIs(host, 'beeping');
  await host.waitForTimeout(3000);
  assert.ok(r.air.log.length > beeps, 'beeping again');
});

test('a host that never hears the answer stops beeping, and the guest says no link came', async (t) => {
  const r = await room(t, { times: { ...TIMES, beepFor: 9000 } });
  let host = null;
  r.air.pass = (beep, from, to) => to !== host;
  const guest = await r.open('seat=2');
  host = await r.open('seat=1&code=DEFH');
  await begin(guest, host);
  await soundIs(host, 'idle', 30000);
  await statusIs(guest, 'unheard', TIMES.unheard + 20000);
  assert.equal(await status(host), 'looking', 'the host may beep again');
});

test('a host whose page closes after its beep leaves the guest told, not waiting for ever', async (t) => {
  const r = await room(t);
  const guest = await r.open('seat=2'), host = await r.open('seat=1&code=HJKL'.replace('HJKL', 'JKLM'));
  await begin(guest, host);
  await soundIs(guest, 'heard', PAIRED);
  await host.close();
  // Nobody answers the guest's checks: it cannot tell a host gone from a network between them, and says one of them.
  await guest.waitForFunction(() => ['unheard', 'blocked'].includes(window.__match.status), null, { timeout: TIMES.unheard + 15000 });
});
