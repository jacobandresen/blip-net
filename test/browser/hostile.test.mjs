// A hostile or broken peer: junk on either channel, forged greetings, impossible moves. Refused, counted, and the match
// goes on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { room, TIMES, PAIRED, status, sound, statusIs, soundIs, begin, pair, heardFrom, talking, apart, offline } from './air.mjs';

test('junk on the play and control channels is refused and counted, and the match goes on', async (t) => {
  const r = await room(t);
  const { host, guest } = await pair(r, { host: 'seat=1&code=KLMN' });
  const before = await host.evaluate(() => window.__match.refused);
  await guest.evaluate(() => {
    const play = window.__match.debug.play(), ctl = window.__match.debug.ctl();
    play.send('a string on the play channel');
    play.send(new Uint8Array(4000));
    play.send(new Uint8Array(0));
    for (const m of ['{not json', 'x'.repeat(5000), 'null', '{"t":1}', '[]',
      JSON.stringify({ t: 'hi', session: 'forged', build: 'x', game: 'demo', seat: 1 }),
      JSON.stringify({ t: 'offer', sdp: 'v=0' })]) ctl.send(m);
  });
  await host.waitForFunction((b) => window.__match.refused >= b + 8, before, { timeout: 5000 });
  assert.equal(await status(host), 'playing');
  await talking(host, guest);
});

test('a second greeting, or one from the wrong seat, is refused', async (t) => {
  const r = await room(t);
  const { host, guest } = await pair(r, { host: 'seat=1&code=ACDE' });
  const before = await host.evaluate(() => window.__match.refused);
  await guest.evaluate(() => {
    const ctl = window.__match.debug.ctl();
    ctl.send(JSON.stringify({ t: 'hi', session: 'x', build: 'b1', game: 'demo', seat: 2 }));
    ctl.send(JSON.stringify({ t: 'hi', session: 'x', build: 'b1', game: 'demo', seat: 1 }));
  });
  await host.waitForFunction((b) => window.__match.refused >= b + 2, before, { timeout: 5000 });
  assert.equal(await status(host), 'playing');
});

test('moves that are not moves are refused: bad code, bad seat, no place, too long, before the greeting', async (t) => {
  const r = await room(t);
  const { host, guest } = await pair(r, { host: 'seat=1&code=FHJK' });
  const before = await host.evaluate(() => window.__match.refused);
  await guest.evaluate(() => {
    const ctl = window.__match.debug.ctl();
    for (const m of [{ t: 'go', to: 'x', code: 'nope', seat: 2 }, { t: 'go', to: 'x', code: 'BBBB', seat: 2 },
      { t: 'go', to: 'x'.repeat(65), code: 'ACDE', seat: 2 }, { t: 'go', to: '', code: 'ACDE', seat: 2 },
      { t: 'go', to: 7, code: 'ACDE', seat: 2 }, { t: 'go', to: 'x', code: 'ACDE', seat: 3 }, { t: 'go', to: 'x', code: 'ACDE' }]) ctl.send(JSON.stringify(m));
  });
  await host.waitForFunction((b) => window.__match.refused >= b + 7, before, { timeout: 5000 });
  assert.equal(await status(host), 'playing');
  assert.equal(await host.evaluate(() => window.__tickets.length), 0);
});
