//! blip-net: deterministic lockstep for two devices running the same steps (a game, a simulation, anything that must
//! stay identical on both).
//!
//! Each device runs the whole game. Every tick it samples its own player's input, sends it to the other device, and
//! applies both players' inputs [`DELAY`] ticks later, so both simulations see the same inputs on the same tick and
//! stay identical. A tick waits until the other device's inputs for it have arrived. Every [`CHECK_EVERY`] ticks both
//! sides compare a checksum of what the game folds in ([`fold`]); a mismatch is reported ([`Lockstep::desync`]).
//!
//! This crate is the arithmetic and the wire format only: no clock, no sockets, no game. The page carries the bytes
//! (`dist/blip-net.js`, which also pairs the devices by sound); in WebAssembly [`web`] is the bridge to it. A record
//! of a match (one line per tick, see [`record_line`] and [`parse_record`]) replays it natively.

use std::collections::BTreeMap;

/// Ticks between a press and the tick that applies it: 50 ms at 60 Hz, which covers a LAN's round trip with room
/// for a late frame.
pub const DELAY: u32 = 3;
/// Ticks between checksums: one a second.
pub const CHECK_EVERY: u32 = 60;
/// How many of the latest inputs each packet repeats, so a lost packet costs nothing.
const REDUNDANCY: u32 = 8;
const _: () = assert!(REDUNDANCY > 2 * DELAY, "a packet must reach back to the slowest tick the peer can be on");
/// The furthest ahead of us a peer's tick can be: no honest peer runs more than [`DELAY`] ahead.
const AHEAD: u32 = 240;
/// Packet kinds.
const INPUTS: u8 = 1;
const CHECK: u8 = 2;
/// Bytes of one [`Input`] on the wire.
pub const INPUT_BYTES: usize = 9;

/// A finger on the picture, as a fraction of the game's canvas (0..=65535 across), and whether it presses.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Touch { pub x: u16, pub y: u16, pub down: bool }

/// One seat's input for one tick: buttons held and gone down since the last tick (one bit each, the game's own
/// numbering), and a finger.
#[derive(Clone, Copy, Default, PartialEq, Eq, Debug)]
pub struct Input { pub held: u16, pub tapped: u16, pub touch: Option<Touch> }

impl Input {
    pub fn write(&self, out: &mut Vec<u8>) {
        out.extend_from_slice(&self.held.to_le_bytes());
        out.extend_from_slice(&self.tapped.to_le_bytes());
        let t = self.touch.unwrap_or(Touch { x: 0, y: 0, down: false });
        out.push(u8::from(self.touch.is_some()) | (u8::from(t.down) << 1));
        out.extend_from_slice(&t.x.to_le_bytes());
        out.extend_from_slice(&t.y.to_le_bytes());
    }

    pub fn read(b: &[u8]) -> Result<Self, &'static str> {
        let u = |i: usize| u16::from_le_bytes([b[i], b[i + 1]]);
        let flags = b[4];
        if flags > 3 || flags == 2 { return Err("bad touch flags"); }
        let touch = (flags & 1 == 1).then(|| Touch { x: u(5), y: u(7), down: flags & 2 == 2 });
        Ok(Input { held: u(0), tapped: u(2), touch })
    }
}

/// The lockstep of one device: its inputs, the peer's, and the checksums, by tick.
#[derive(Debug)]
pub struct Lockstep {
    /// 0 the host (player one), 1 the guest.
    pub seat: usize,
    /// The tick being played.
    pub tick: u32,
    /// The next tick a local sample is for.
    next: u32,
    local: BTreeMap<u32, Input>,
    remote: BTreeMap<u32, Input>,
    checks: BTreeMap<u32, u64>,
    peer_checks: BTreeMap<u32, u64>,
    /// The first tick whose checksums differ.
    pub desync: Option<u32>,
    /// Packets refused as malformed or impossible.
    pub refused: u32,
    /// Checksums both devices made and found the same, and the last tick of one: what a test reads to know the two
    /// played the same game.
    pub agreed: u32,
    last_agreed: Option<u32>,
    /// Alone (record and replay): the peer's inputs are always there and empty.
    solo: bool,
}

impl Lockstep {
    pub fn new(seat: usize, delay: u32, solo: bool) -> Self {
        // Tick 0 is played before anything is sampled, and the next `delay` ticks before a sample can arrive.
        let empty: BTreeMap<u32, Input> = (0..=delay).map(|t| (t, Input::default())).collect();
        Lockstep {
            seat, tick: 0, next: delay + 1, local: empty.clone(), remote: empty,
            checks: BTreeMap::new(), peer_checks: BTreeMap::new(), desync: None, refused: 0, agreed: 0, last_agreed: None, solo,
        }
    }

    /// Our input for the next tick it is due for; returns the packet to send.
    pub fn sample(&mut self, input: Input) -> Vec<u8> {
        self.local.insert(self.next, input);
        self.next += 1;
        self.packet()
    }

    /// Our latest inputs, the newest last: sent after each sample and again while waiting, in case the peer lost them.
    pub fn packet(&self) -> Vec<u8> {
        let last = self.next.saturating_sub(1);
        // The peer can be as far as 2 × DELAY + 1 ticks behind us and still need these.
        let first = self.next.saturating_sub(REDUNDANCY);
        let inputs: Vec<&Input> = (first..=last).filter_map(|t| self.local.get(&t)).collect();
        let mut out = vec![INPUTS];
        out.extend_from_slice(&last.to_le_bytes());
        out.push(inputs.len() as u8);
        for i in inputs { i.write(&mut out); }
        out
    }

    /// A packet from the peer. Anything malformed or impossible is refused whole and counted; the match goes on.
    pub fn receive(&mut self, b: &[u8]) -> Result<(), &'static str> {
        let r = self.parse(b);
        if r.is_err() { self.refused += 1; }
        r
    }

    fn parse(&mut self, b: &[u8]) -> Result<(), &'static str> {
        let head = |b: &[u8]| u32::from_le_bytes([b[1], b[2], b[3], b[4]]);
        match b.first() {
            Some(&INPUTS) if b.len() >= 6 => {
                let (last, n) = (head(b), b[5] as usize);
                if n == 0 || n > REDUNDANCY as usize || b.len() != 6 + n * INPUT_BYTES { return Err("bad length"); }
                if last > self.tick + AHEAD || (last as usize) + 1 < n { return Err("impossible tick"); }
                let inputs = b[6..].chunks(INPUT_BYTES).map(Input::read).collect::<Result<Vec<_>, _>>()?;
                let first = last + 1 - n as u32;
                for (t, input) in (first..).zip(inputs) {
                    // The first copy of a tick stands: a peer cannot rewrite a move already made.
                    if t >= self.tick { self.remote.entry(t).or_insert(input); }
                }
                Ok(())
            }
            Some(&CHECK) if b.len() == 13 => {
                let t = head(b);
                if t % CHECK_EVERY != 0 || t > self.tick + AHEAD { return Err("impossible check"); }
                let hash = u64::from_le_bytes(b[5..13].try_into().unwrap_or_default());
                self.peer_checks.entry(t).or_insert(hash);
                self.compare(t);
                // A peer cannot make us keep every checksum it invents.
                while self.peer_checks.len() > 16 { self.peer_checks.pop_first(); }
                Ok(())
            }
            _ => Err("unknown packet"),
        }
    }

    /// Have the peer's inputs for the next tick arrived?
    pub fn ready(&self) -> bool {
        self.solo || self.remote.contains_key(&(self.tick + 1))
    }

    /// Move to the next tick: both seats' inputs for it, player one's first. Call only when [`Self::ready`].
    pub fn advance(&mut self) -> [Input; 2] {
        self.tick += 1;
        let t = self.tick;
        let mine = self.local.get(&t).copied().unwrap_or_default();
        let theirs = self.remote.get(&t).copied().unwrap_or_default();
        // Keep the last REDUNDANCY local inputs for resending, nothing older.
        self.local.retain(|&k, _| k + REDUNDANCY >= t);
        self.remote.retain(|&k, _| k > t);
        if self.seat == 0 { [mine, theirs] } else { [theirs, mine] }
    }

    /// Our checksum for the current tick; returns the packet to send.
    pub fn check(&mut self, hash: u64) -> Vec<u8> {
        let t = self.tick;
        self.checks.insert(t, hash);
        while self.checks.len() > 16 { self.checks.pop_first(); }
        self.compare(t);
        let mut out = vec![CHECK];
        out.extend_from_slice(&t.to_le_bytes());
        out.extend_from_slice(&hash.to_le_bytes());
        out
    }

    /// Playing alone (record and replay).
    pub fn solo(&self) -> bool { self.solo }

    /// Our checksum for tick `t`, while it is still kept (the last 16).
    pub fn checksum(&self, t: u32) -> Option<u64> { self.checks.get(&t).copied() }

    fn compare(&mut self, t: u32) {
        if let (Some(a), Some(b)) = (self.checks.get(&t), self.peer_checks.get(&t)) {
            if a != b && self.desync.is_none() { self.desync = Some(t); }
            // Each tick once, however often the peer's check (repeated in every packet) comes in.
            if a == b && self.last_agreed.is_none_or(|l| t > l) { self.agreed += 1; self.last_agreed = Some(t); }
        }
    }
}

/// FNV-1a over 64-bit words.
pub fn fold(h: u64, v: u64) -> u64 {
    v.to_le_bytes().iter().fold(h, |h, &b| (h ^ b as u64).wrapping_mul(0x100_0000_01b3))
}
pub const FNV: u64 = 0xcbf2_9ce4_8422_2325;

/// 60 ticks a second whatever the display's rate: the wall clock owed to the match after a frame of `raw` seconds. A
/// 120 Hz screen plays every other frame; a 30 Hz one plays two ticks a frame (`due`), and at most three are owed.
pub fn owe(behind: f32, raw: f32) -> f32 { (behind + raw.clamp(0.0, 0.25)).min(3.0 / 60.0) }
/// A tick is due a little early, so a 60 Hz display's jitter never skips one.
pub const DUE: f32 = 1.0 / 60.0 - 0.004;

/// One tick of a record: `t <tick>` and both seats' input (held, tapped, finger or `-`), then `c <tick> <hash>` on a
/// checksum tick.
pub fn record_line(tick: u32, now: [Input; 2], check: Option<u64>) -> String {
    let mut line = format!("t {tick}");
    for i in now {
        let touch = i.touch.map_or("-".to_string(), |t| format!("{},{},{}", t.x, t.y, u8::from(t.down)));
        line += &format!(" {} {} {touch}", i.held, i.tapped);
    }
    if let Some(h) = check { line += &format!("\nc {tick} {h:016x}"); }
    line
}

/// Parse a record: its seed and, by tick, the inputs and checksum.
#[allow(clippy::type_complexity)]
pub fn parse_record(text: &str) -> Option<(u64, BTreeMap<u32, (Option<[Input; 2]>, Option<u64>)>)> {
    let mut seed = None;
    let mut ticks: BTreeMap<u32, (Option<[Input; 2]>, Option<u64>)> = BTreeMap::new();
    for line in text.lines() {
        let w: Vec<&str> = line.split_whitespace().collect();
        match w.as_slice() {
            ["seed", s] => seed = s.parse().ok(),
            ["t", t, rest @ ..] if rest.len() == 6 => {
                let input = |h: &str, tp: &str, touch: &str| -> Option<Input> {
                    let touch = if touch == "-" { None } else {
                        let v: Vec<u16> = touch.split(',').map(|x| x.parse().ok()).collect::<Option<_>>()?;
                        Some(Touch { x: *v.first()?, y: *v.get(1)?, down: *v.get(2)? == 1 })
                    };
                    Some(Input { held: h.parse().ok()?, tapped: tp.parse().ok()?, touch })
                };
                let a = input(rest[0], rest[1], rest[2])?;
                let b = input(rest[3], rest[4], rest[5])?;
                ticks.entry(t.parse().ok()?).or_default().0 = Some([a, b]);
            }
            ["c", t, h] => { ticks.entry(t.parse().ok()?).or_default().1 = Some(u64::from_str_radix(h, 16).ok()?); }
            _ => return None,
        }
    }
    Some((seed?, ticks))
}

/// The page's side of a match, in WebAssembly: the five calls `BlipNet.plug` (`dist/blip-net.js`) provides.
#[cfg(target_arch = "wasm32")]
pub mod web {
    extern "C" {
        fn blip_net_seat() -> i32;
        fn blip_net_seed() -> u32;
        fn blip_net_send(ptr: *const u8, len: usize);
        fn blip_net_recv(ptr: *mut u8, cap: usize) -> i32;
        fn blip_net_report(kind: i32, a: u32, b: u32);
    }
    /// 1 the host, 2 the guest, 0 no match.
    pub fn seat() -> i32 { unsafe { blip_net_seat() } }
    /// The match's seed, the same on both devices.
    pub fn seed() -> u32 { unsafe { blip_net_seed() } }
    pub fn send(p: &[u8]) { unsafe { blip_net_send(p.as_ptr(), p.len()) } }
    /// The packets that have come, a frame's worth at most (a flood is read 64 at a time).
    pub fn recv() -> Vec<Vec<u8>> {
        let mut out = Vec::new();
        let mut buf = [0u8; 256];
        for _ in 0..64 {
            let n = unsafe { blip_net_recv(buf.as_mut_ptr(), buf.len()) };
            if n <= 0 { break; }
            out.push(buf[..(n as usize).min(buf.len())].to_vec());
        }
        out
    }
    /// 1: a checksum tick (tick, refused packets); 2: out of sync at a tick; 3: checksums agreed so far, and this one's
    /// low bits.
    pub fn report(kind: i32, a: u32, b: u32) { unsafe { blip_net_report(kind, a, b) } }
}

#[cfg(test)]
mod tests;
