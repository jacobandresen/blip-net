# Agent guide

Keep it small and plain. `src/beep.js` is the modem, `src/relay.js` the public WebRTC signaling/ICE discovery for lobby
codes, `src/net.js` the pairing and the link, `rust/` the lockstep
crate; `dist/blip-net.js` is built from `src/` (`npm run build`, committed). blip-net knows nothing of the pages
or apps that use it (games are one kind): no app names, no page styles, no globals of theirs. Its contract is `window.BlipBeep`,
`window.BlipRelay`, `window.BlipNet` (`BeepSignal`, `RelaySignal`, `discoverIce`, `Match`, `plug`, `follow`, …), the crate's public items, and the wire formats:
the beep's compact description, the control channel's JSON (`hi`, `beat`, `bye`, `nope`, `go`), the lockstep
packets and the record lines. A change to any of them is a new major version.

- `npm test`, `npm run test:browser` and `npm run test:rust` pass, and `cargo clippy --manifest-path rust/Cargo.toml
  --all-targets -- -D warnings` is clean, also for `--target wasm32-unknown-unknown`.
- Blip-Beep (`src/beep.js`, `src/net.js`) stays strictly server-free: no STUN, TURN, sockets or requests (`test/net.test.mjs` checks). All public WebRTC server discovery and signaling live exclusively in `src/relay.js` and are opt-in via `RelaySignal` / `discoverIce` / `checkLobby`.
- Comments are brief and factual: measured constants and constraints.
- A release is a new tag (never move one). Do not publish or push unless asked.
