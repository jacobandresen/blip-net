# Agent guide

Keep it small and plain. `src/beep.js` is the modem, `src/net.js` the pairing and the link, `rust/` the lockstep
crate; `dist/blip-net.js` is built from `src/` (`npm run build`, committed). blip-net knows nothing of the pages
or apps that use it (games are one kind): no app names, no page styles, no globals of theirs. Its contract is `window.BlipBeep`,
`window.BlipNet` (`BeepSignal`, `Match`, `plug`, `follow`, …), the crate's public items, and the wire formats:
the beep's compact description, the control channel's JSON (`hi`, `beat`, `bye`, `nope`, `go`), the lockstep
packets and the record lines. A change to any of them is a new major version.

- `npm test`, `npm run test:browser` and `npm run test:rust` pass, and `cargo clippy --manifest-path rust/Cargo.toml
  --all-targets -- -D warnings` is clean, also for `--target wasm32-unknown-unknown`.
- No server of any kind: no STUN, TURN, sockets or requests (`test/net.test.mjs` checks).
- Comments are brief and factual: measured constants and constraints.
- A release is a new tag (never move one). Do not publish or push unless asked.
