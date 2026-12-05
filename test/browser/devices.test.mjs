// What a device may lack or lose: a microphone, sound, Wi-Fi, WebRTC, an address short enough to beep.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { room, TIMES, PAIRED, status, sound, statusIs, soundIs, begin, pair, heardFrom, talking, apart, offline } from './air.mjs';

test('a microphone refused says so, and a second tap once allowed pairs', async (t) => {
  const r = await room(t);
  const guest = await r.open('seat=2', { init: () => { window.__allowMic = false; } });
  await begin(guest);
  await soundIs(guest, 'nomic');
  await guest.evaluate(() => { window.__allowMic = true; });
  await begin(guest);
  await soundIs(guest, 'listening');
  const host = await r.open('seat=1&code=LMNP');
  await begin(host);
  await Promise.all([statusIs(host, 'playing'), statusIs(guest, 'playing')]);
});

test('a microphone taken away while listening says so, and a tap listens again', async (t) => {
  const r = await room(t);
  const guest = await r.open('seat=2');
  await begin(guest);
  await soundIs(guest, 'listening');
  await guest.evaluate(() => window.__micGone());
  await soundIs(guest, 'nomic');
  await begin(guest);
  await soundIs(guest, 'listening');
  const host = await r.open('seat=1&code=XYAC');
  await begin(host);
  await Promise.all([statusIs(host, 'playing'), statusIs(guest, 'playing')]);
});

test('a browser with no microphone, or no sound at all, says so', async (t) => {
  const r = await room(t);
  const deaf = await r.open('seat=2', { init: () => { delete Navigator.prototype.mediaDevices; Object.defineProperty(navigator, 'mediaDevices', { value: undefined }); } });
  await begin(deaf);
  await soundIs(deaf, 'nomic');
  const mute = await r.open('seat=2', { init: () => { delete window.AudioContext; delete window.webkitAudioContext; } });
  await begin(mute);
  await soundIs(mute, 'nomic');
});

test('a browser with no WebRTC cannot pair: it says there is no network to pair over', async (t) => {
  const r = await room(t);
  const old = await r.open('seat=1&code=ACDE', { init: () => { delete window.RTCPeerConnection; } });
  assert.equal(await old.evaluate(() => window.BlipNet.wifiCheck()), 0);
});

test('a device with no Wi-Fi says so before it beeps, lets go of the microphone, and pairs once it has one', async (t) => {
  const r = await room(t);
  const guest = await r.open('seat=2', { init: offline });
  await begin(guest);
  await soundIs(guest, 'nonet');
  assert.equal(await guest.evaluate(() => window.__micOn()), false, 'the microphone is off again');
  await guest.evaluate(() => { window.__offline = false; });
  await begin(guest);
  await soundIs(guest, 'listening');
  const host = await r.open('seat=1&code=RTWX');
  await begin(host);
  await Promise.all([statusIs(host, 'playing'), statusIs(guest, 'playing')]);
});

test('an address too long to beep says so', async (t) => {
  const r = await room(t);
  const host = await r.open('seat=1&code=FHJK', { init: () => { window.blipNetMangle = (sdp) => sdp.replace(/^a=ice-pwd:.+$/m, 'a=ice-pwd:' + 'x'.repeat(70)); } });
  await begin(host);
  await soundIs(host, 'toolong', 15000);
  await host.waitForTimeout(3000);
  assert.equal(await sound(host), 'toolong', 'it stays said: nothing beeps');
  await begin(host);
  assert.equal(await sound(host), 'toolong', 'a tap changes nothing');
  assert.equal(r.air.log.length, 0);
});

test('sound stopped by the system while listening or beeping comes back by itself, and the pairing goes on', async (t) => {
  const r = await room(t);
  const guest = await r.open('seat=2');
  await begin(guest);
  await soundIs(guest, 'listening');
  await guest.evaluate(() => window.__signal.ctx.suspend());
  await guest.waitForFunction(() => window.__signal.ctx.state === 'running', null, { timeout: 5000 });
  assert.equal(await sound(guest), 'listening');
  const host = await r.open('seat=1&code=EFHJ');
  await begin(host);
  await soundIs(host, 'beeping');
  await host.evaluate(() => window.__signal.ctx.suspend());
  await host.waitForFunction(() => window.__signal.ctx.state === 'running', null, { timeout: 5000 });
  await Promise.all([statusIs(host, 'playing'), statusIs(guest, 'playing')]);
});

test('sound the system will not give back stops the beep, and a tap carries on', async (t) => {
  const r = await room(t);
  const guest = await r.open('seat=2');
  await begin(guest);
  await soundIs(guest, 'listening');
  await guest.evaluate(() => {
    const ctx = window.__signal.ctx, resume = ctx.resume.bind(ctx);
    ctx.resume = () => Promise.reject(new Error('interrupted'));
    window.__giveBack = () => { ctx.resume = resume; };
    return ctx.suspend();
  });
  await soundIs(guest, 'idle', 5000);
  assert.equal(await guest.evaluate(() => window.__micOn()), false, 'the microphone goes with it');
  await guest.evaluate(() => window.__giveBack());
  await begin(guest);
  await soundIs(guest, 'listening');
  const host = await r.open('seat=1&code=KLMN');
  await begin(host);
  await Promise.all([statusIs(host, 'playing'), statusIs(guest, 'playing')]);
});

test('sound that may already play starts by itself (auto); a second tap while beeping changes nothing', async (t) => {
  const r = await room(t);
  const guest = await r.open('seat=2&auto=1');
  await soundIs(guest, 'listening');
  const host = await r.open('seat=1&code=CDEF&auto=1');
  await soundIs(host, 'beeping');
  await begin(host); await begin(guest);
  assert.equal(await host.evaluate(() => window.__micAsks), 1, 'one microphone, however many taps');
  await Promise.all([statusIs(host, 'playing'), statusIs(guest, 'playing')]);
});

test('closing a signal or a match twice is harmless, and a closed one beeps no more', async (t) => {
  const r = await room(t);
  const host = await r.open('seat=1&code=DEFH');
  await begin(host);
  await soundIs(host, 'beeping');
  await host.evaluate(() => { window.__match.close(); window.__match.close(); window.__signal.close(); window.__signal.close(); });
  assert.equal(await status(host), 'left');
  await host.waitForTimeout(1500);   // the air takes in what was played before the close
  const beeps = r.air.log.length;
  await host.waitForTimeout(5000);
  assert.equal(r.air.log.length, beeps);
  assert.equal(await host.evaluate(() => window.__micOn()), false);
  await begin(host);
  assert.equal(await host.evaluate(() => window.__micOn()), false, 'closed stays closed');
});

test('iOS: addresses hidden until the page may use the microphone; the microphone comes first, so the Wi-Fi check passes', async (t) => {
  const r = await room(t);
  // Safari names no host address to a page that has not been given the microphone.
  const ios = () => { window.blipNetMangle = (sdp) => (window.__micAsks ? sdp : sdp.replace(/^a=candidate:.*\r?\n/gm, '')); };
  const guest = await r.open('seat=2', { init: ios }), host = await r.open('seat=1&code=WXYA', { init: ios });
  await begin(guest, host);
  await Promise.all([statusIs(host, 'playing'), statusIs(guest, 'playing')]);
  for (const p of [host, guest]) assert.ok(!(await p.evaluate(() => window.__sounds)).includes('nonet'), 'never "no Wi-Fi" on Wi-Fi');
});

test('iOS: the audio session plays and records while pairing (the silent switch cannot mute the beep), and is put back', async (t) => {
  const r = await room(t);
  const session = () => { Object.defineProperty(navigator, 'audioSession', { value: { type: 'auto' }, configurable: true }); };
  const guest = await r.open('seat=2', { init: session }), host = await r.open('seat=1&code=YACD', { init: session });
  const type = (p) => p.evaluate(() => navigator.audioSession.type);
  await begin(guest);
  await soundIs(guest, 'listening');
  assert.equal(await type(guest), 'play-and-record');
  await begin(host);
  await Promise.all([statusIs(host, 'playing'), statusIs(guest, 'playing')]);
  await guest.waitForFunction(() => navigator.audioSession.type === 'auto', null, { timeout: 5000 });
  await host.waitForFunction(() => navigator.audioSession.type === 'auto', null, { timeout: 5000 });
  // A tap that ends on "no microphone" puts it back too.
  const deaf = await r.open('seat=2', { init: () => { Object.defineProperty(navigator, 'audioSession', { value: { type: 'ambient' }, configurable: true }); window.__allowMic = false; } });
  await begin(deaf);
  await soundIs(deaf, 'nomic');
  assert.equal(await type(deaf), 'ambient');
});

test('the blip-beep signature opens every beep the air carries, offers and answers alike', async (t) => {
  const r = await room(t);
  const { host } = await pair(r);
  assert.ok(r.air.log.length >= 2);
  for (const beep of r.air.log) {
    const same = await host.evaluate(([b64, rate]) => {
      const s = atob(b64), u = new Uint8Array(s.length);
      for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i);
      const pcm = new Float32Array(u.buffer), sig = BlipBeep.sound('pair', rate);
      let worst = 0;
      for (let i = 0; i < sig.length; i++) worst = Math.max(worst, Math.abs(pcm[i] - sig[i]));
      return worst;
    }, [beep.b64, beep.rate]);
    assert.ok(same < 1e-3, 'differs by ' + same);
  }
});
