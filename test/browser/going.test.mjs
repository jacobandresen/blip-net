// Going on together (match.go): the protocol that takes both players to the next page and pairs them again there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { room, TIMES, PAIRED, status, sound, statusIs, soundIs, begin, pair, heardFrom, talking, apart, offline } from './air.mjs';

/** Both pages go on to `to` with their tickets, in their own tabs. */
async function follow(pages, to, extra = '') {
  for (const p of pages) await p.goto(p.url().split('?')[0] + '?follow=' + to + extra);
  return pages;
}

test('the host picks: both follow without a goodbye, and meet again by beep in the same seats with a fresh code', async (t) => {
  const r = await room(t);
  const { host, guest } = await pair(r, { host: 'seat=1&code=RTWX' });
  const ticket = await host.evaluate(() => window.__match.go('kubo'));
  assert.equal(ticket.to, 'kubo');
  await statusIs(guest, 'moving', 5000);
  assert.equal(await status(host), 'moving');
  const [ht, gt] = await Promise.all([host, guest].map((p) => p.evaluate(() => window.__tickets[0])));
  assert.deepEqual([ht.to, gt.to, ht.code, ht.seat, gt.seat], ['kubo', 'kubo', gt.code, 1, 2]);
  assert.notEqual(ht.code, 'RTWX');
  assert.equal(await host.evaluate(() => window.__match.go('other')), null, 'one move at a time');
  assert.equal(await host.evaluate(() => window.__match.busy()), true, 'moving is still someone at it');
  // Going leaves no goodbye: neither side sees "left" on the way.
  await host.waitForTimeout(1500);
  assert.deepEqual([await status(host), await status(guest)], ['moving', 'moving']);
  const next = await follow([host, guest], 'kubo');
  assert.deepEqual(await Promise.all(next.map((p) => p.evaluate(() => [window.__match.seat, window.__match.code]))), [[1, ht.code], [2, ht.code]]);
  await begin(next[1], next[0]);
  await Promise.all(next.map((p) => statusIs(p, 'playing')));
  await talking(next[0], next[1]);
});

test('the guest may pick too, and when both pick at once the host\'s choice stands', async (t) => {
  const r = await room(t);
  const { host, guest } = await pair(r, { host: 'seat=1&code=YACD' });
  await guest.evaluate(() => window.__match.go('home'));
  await statusIs(host, 'moving', 5000);
  assert.equal(await host.evaluate(() => window.__tickets[0].to), 'home');
  const r2 = await room(t);
  const two = await pair(r2, { host: 'seat=1&code=EFHJ' });
  await Promise.all([two.host.evaluate(() => window.__match.go('host-pick')), two.guest.evaluate(() => window.__match.go('guest-pick'))]);
  await two.host.waitForTimeout(1500);
  const [h, g] = await Promise.all([two.host, two.guest].map((p) => p.evaluate(() => window.__tickets.at(-1))));
  assert.deepEqual([h.to, g.to, g.code], ['host-pick', 'host-pick', h.code]);
});

test('no move before the link, nor while it is mended', async (t) => {
  const r = await room(t);
  const lone = await r.open('seat=1&code=ACDE');
  assert.equal(await lone.evaluate(() => window.__match.go('kubo')), null);
  const { host } = await pair(r, { host: 'seat=1&code=KLMN' });
  await host.evaluate(() => window.__match.debug.drop());
  await statusIs(host, 'redialing', 3000);
  assert.equal(await host.evaluate(() => window.__match.go('kubo')), null);
  for (const bad of ['', 'x'.repeat(65), 7, null]) assert.equal(await host.evaluate((b) => window.__match.go(b), bad), null);
});

test('a ticket is for its page, taken once, and only while fresh', async (t) => {
  const r = await room(t, { times: { ...TIMES, heard: 1500 } });
  const { host, guest } = await pair(r, { host: 'seat=1&code=LMNP' });
  await host.evaluate(() => window.__match.go('kubo'));
  await statusIs(guest, 'moving', 5000);
  await follow([guest], 'warlock');
  assert.equal(await guest.evaluate(() => window.__ticket), null, 'a ticket for another page is not used (and is used up)');
  await follow([host], 'kubo');
  assert.ok(await host.evaluate(() => window.__ticket));
  await follow([host], 'kubo', '&seat=1&code=ACDE');
  assert.equal(await host.evaluate(() => window.__ticket), null, 'taken once');
  await host.evaluate(() => window.BlipNet.follow.save({ to: 'kubo', code: 'ACDE', seat: 1, game: 'demo', at: Date.now() - 5000 }));
  await follow([host], 'kubo');
  assert.equal(await host.evaluate(() => window.__ticket), null, 'too old');
  for (const bad of [{ to: 'kubo', code: 'BBBB', seat: 1, at: Date.now() }, { to: 'kubo', code: 'ACDE', seat: 3, at: Date.now() }, 'garbage']) {
    await host.evaluate((b) => sessionStorage.setItem('blip-net-follow', typeof b === 'string' ? b : JSON.stringify(b)), bad);
    await follow([host], 'kubo');
    assert.equal(await host.evaluate(() => window.__ticket), null, JSON.stringify(bad));
  }
});

test('after a move, an offer from the old table is not answered on the new page', async (t) => {
  const r = await room(t);
  const { host, guest } = await pair(r, { host: 'seat=1&code=PRTW' });
  const oldOffer = r.air.log.find((b) => b.from === host);
  await host.evaluate(() => window.__match.go('kubo'));
  await statusIs(guest, 'moving', 5000);
  const [g] = await follow([guest], 'kubo');
  await begin(g);
  await soundIs(g, 'listening');
  await r.air.replay(oldOffer);
  await g.waitForTimeout(5000);
  assert.equal(await status(g), 'looking', 'the old code is not this table');
  const [h] = await follow([host], 'kubo');
  await begin(h);
  await Promise.all([statusIs(h, 'playing'), statusIs(g, 'playing')]);
});
