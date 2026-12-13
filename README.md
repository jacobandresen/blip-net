# blip-net

Two devices, no server. Hold two phones close: they pair by a short sound, the **blip-beep**, then talk straight to
each other over the Wi-Fi they share. A two-player game, a shared drawing, a quiz between a phone and a tablet, a
remote control, a file passed across the table: anything two nearby devices do together, with no account, no
internet and nothing in between. For games there is deterministic lockstep too.

- **The blip-beep** (`src/beep.js`, `window.BlipBeep`): a modem in the air. Six tones at once, Reed-Solomon mended,
  about three seconds for a WebRTC offer packed into ~90 bytes. Heard through noise, tinny speakers, echoes and
  clocks apart. Offline and server-free.
- **Public relay & ICE discovery** (`src/relay.js`, `window.BlipRelay`): opt-in lobby mode for 4-letter room codes
  (`BlipNet.RelaySignal`, `BlipNet.discoverIce`, `BlipNet.checkLobby`). Probes WebRTC readiness, discovers working public
  STUN/TURN servers, and pairs over a pool of public WebSocket relays (WebTorrent trackers and MQTT-over-WSS brokers, or
  custom relays) so devices can connect on client-isolated Wi-Fi or across different networks, with no backend of your own.
- **The link** (`src/net.js`, `window.BlipNet`): with `BeepSignal`, host candidates only (no STUN, no TURN, no
  signalling server, no internet); with `RelaySignal`, discovered STUN/TURN servers. A `Match` carries the app's
  packets both ways and tells its status: looking, connecting, playing, waiting, redialing, moving, and the ends
  (left, blocked, unheard, mismatch, busy, desync).
- **Going on together**: `match.go(to)` takes the other device along to the next page (another game, a menu, the next
  step of anything). Both
  leave without a goodbye and meet again there by beep, in the same seats, with a fresh table code.
- **Lockstep** (`rust/`, the `blip-net` crate), for games and simulations: each device runs the whole game; inputs are exchanged and applied
  a few ticks later on both, checksums compared every second. No clock, no sockets, no game: the arithmetic and
  the wire format, plus the five calls a WebAssembly game makes into the page.

It knows nothing of any particular app or site. `app` (a short lowercase word) names what is being paired, so two
apps beeping in one room never pair with each other.

## The sound

Every beep opens with the **blip-beep signature**: a quick rising blip and a clear held beep, pure tones below the data
band, so people learn it as the sound of two devices pairing. `BlipBeep.sound(kind, rate)` gives the same notes for a
page to play: `'pair'` (heard it), `'linked'` (the signature, then the beep an octave up) and `'leave'` (it falling).
On iOS the microphone is asked for before the Wi-Fi check (Safari hides local addresses until then), and the audio
session plays and records while pairing, so the silent switch does not mute the beep. The listener reads each tone
over three windows and adds up repeated beeps too noisy to read alone, so pairing works in louder rooms.

## Use

### Offline pairing (Blip-Beep)

```html
<script src="https://cdn.jsdelivr.net/gh/jacobandresen/blip-net@v1.4.0/dist/blip-net.js"></script>
<script>
  const seat = 1;                                   // 1 the host (beeps first), 2 the guest (listens first)
  const code = seat === 1 ? BlipNet.tableCode(BlipNet.cryptoRandom) : null;
  let match;
  const signal = BlipNet.BeepSignal(seat, 'myapp', code, (heard) => { match.code = heard; });
  match = BlipNet.Match({ seat, app: 'myapp', code, build: 'v1', signal,
    onStatus: (s) => console.log(s),                // "playing" once linked
    onGo: (ticket) => { BlipNet.follow.save(ticket); location.href = ticket.to + '.html'; } });
  button.onclick = () => signal.begin();            // sound and the microphone need a tap
  // match.send(bytes), match.recv() -> bytes | null, match.seed (the same on both), match.go('page2')
  // On the next page: const ticket = BlipNet.follow.take('page2') gives the seat and the code to pair with.
</script>
```

### Online lobby (4-letter code over public WebRTC servers)

```html
<script src="https://cdn.jsdelivr.net/gh/jacobandresen/blip-net@v1.4.0/dist/blip-net.js"></script>
<script>
  const check = await BlipNet.checkLobby();         // { ok, relay, stun, turn, reason }
  if (!check.ok) { /* fall back to BlipNet.BeepSignal */ }
  const seat = 1;                                   // 1 host, 2 guest (enters host's 4-letter code)
  const code = seat === 1 ? BlipNet.tableCode(BlipNet.cryptoRandom) : 'ACDE';
  const signal = BlipNet.RelaySignal({ seat, app: 'myapp', code });
  const match = BlipNet.Match({ seat, app: 'myapp', code, build: 'v1', signal,
    onStatus: (s) => console.log(s) });
</script>
```

A WebAssembly game (or anything that runs the same steps on both devices) links the crate and lets the page answer its calls:
`BlipNet.plug(importObject.env, () => match, () => memory)`.

```toml
[dependencies]
blip-net = { git = "https://github.com/jacobandresen/blip-net", tag = "v1.4.0" }
```

```rust
let mut ls = blip_net::Lockstep::new(seat, blip_net::DELAY, false);
let packet = ls.sample(my_input);          // send it
ls.receive(&their_packet)?;                // what came
if ls.ready() { let [p1, p2] = ls.advance(); /* play the tick */ }
```

Both devices need a microphone and a speaker, and the same Wi-Fi; a network that keeps devices apart (guest Wi-Fi,
a VPN) is named as such (`blocked`).

## Testing hooks

Set before the script loads: `window.blipNetTimes` (shorter waits), `window.blipBeepTap(pcm, rate)` (every beep a
page plays, to carry it to another page's fake microphone), `window.blipNetMangle(sdp)` (rewrite what a device says
about itself, to play a network that drops it), `window.blipNetRelays` (custom signaling relays), `window.blipNetIceServers`
(custom STUN/TURN list), and `window.blipNetTurnUrl` (optional JSON endpoint for TURN credentials).

## Develop

```sh
npm install
npm test               # the modem, relay, ICE discovery, and match matrix, in node
npm run test:browser   # Chromium browser suites: audio pairing and WebRTC relay lobbies (CHROMIUM=/path/to/chrome)
npm run test:rust      # the lockstep against loss, reordering, outages and hostile packets
npm run build          # dist/blip-net.js, the one file a page loads
```

A release is a new tag (`v1.4.0`); jsDelivr serves the built file from it.

## Licence

MIT.
