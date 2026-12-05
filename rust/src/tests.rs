//! The lockstep against a bad network and a hostile peer, without a game.

use super::*;

/// A small generator for the network's mischief, apart from the game's random numbers.
struct Lcg(u64);
impl Lcg {
    fn next(&mut self) -> u32 {
        self.0 = self.0.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        (self.0 >> 33) as u32
    }
    fn chance(&mut self, p: f32) -> bool { (self.next() % 10_000) as f32 / 10_000.0 < p }
}

/// A one-way link: loss, duplication, a random delay of up to `jitter` frames (which reorders), and outages.
struct Link { queue: Vec<(u32, Vec<u8>)>, loss: f32, dup: f32, jitter: u32, down: Option<(u32, u32)> }
impl Link {
    fn new(loss: f32, dup: f32, jitter: u32) -> Self { Link { queue: Vec::new(), loss, dup, jitter, down: None } }
    fn send(&mut self, now: u32, p: Vec<u8>, rng: &mut Lcg) {
        if self.down.is_some_and(|(a, b)| now >= a && now < b) || rng.chance(self.loss) { return; }
        let copies = if rng.chance(self.dup) { 2 } else { 1 };
        for _ in 0..copies { self.queue.push((now + 1 + rng.next() % (self.jitter + 1), p.clone())); }
    }
    fn due(&mut self, now: u32) -> Vec<Vec<u8>> {
        let (due, later): (Vec<_>, Vec<_>) = self.queue.drain(..).partition(|(t, _)| *t <= now);
        self.queue = later;
        due.into_iter().map(|(_, p)| p).collect()
    }
}

/// A seat's made-up player: a fresh input most ticks.
fn player(rng: &mut Lcg) -> Input {
    let touch = rng.chance(0.3).then(|| Touch { x: rng.next() as u16, y: rng.next() as u16, down: rng.chance(0.5) });
    Input { held: rng.next() as u16, tapped: rng.next() as u16 & 0x0f0f, touch }
}

/// Two devices play `ticks` over the links (host to guest, guest to host). Returns the frames it took; panics if the
/// two ever apply different inputs to a tick, or a checksum differs.
fn play(ticks: u32, mut ab: Link, mut ba: Link, seed: u64, max_frames: u32) -> u32 {
    let mut rng = Lcg(seed);
    let mut seats = [Lockstep::new(0, DELAY, false), Lockstep::new(1, DELAY, false)];
    let mut applied: [Vec<[Input; 2]>; 2] = [Vec::new(), Vec::new()];
    let mut players = [Lcg(seed ^ 1), Lcg(seed ^ 2)];
    for frame in 0..max_frames {
        for p in ab.due(frame) { seats[1].receive(&p).expect("an honest packet"); }
        for p in ba.due(frame) { seats[0].receive(&p).expect("an honest packet"); }
        for s in 0..2 {
            // Each device runs at its own pace: now and then a frame comes late.
            if rng.chance(0.05) { continue; }
            let out = if seats[s].ready() {
                let input = player(&mut players[s]);
                let packet = seats[s].sample(input);
                applied[s].push(seats[s].advance());
                let mut out = vec![packet];
                if seats[s].tick.is_multiple_of(CHECK_EVERY) {
                    // The game's state is a function of the inputs so far: hash them.
                    let h = applied[s].iter().fold(FNV, |h, i| fold(fold(h, i[0].held as u64), i[1].held as u64));
                    out.push(seats[s].check(h));
                }
                out
            } else {
                vec![seats[s].packet()]
            };
            for p in out { if s == 0 { ab.send(frame, p, &mut rng) } else { ba.send(frame, p, &mut rng) } }
        }
        let n = applied[0].len().min(applied[1].len());
        assert_eq!(applied[0][..n], applied[1][..n], "the two devices applied different inputs");
        assert_eq!(seats[0].desync, None);
        assert_eq!(seats[1].desync, None);
        if n as u32 >= ticks { return frame; }
    }
    panic!("stuck: host at tick {}, guest at tick {}", seats[0].tick, seats[1].tick);
}

#[test]
fn a_clean_lan_plays_at_full_speed() {
    let frames = play(3600, Link::new(0.0, 0.0, 0), Link::new(0.0, 0.0, 0), 1, 20_000);
    // A minute of play in little more than a minute of frames (5% of frames come late on each side).
    assert!(frames < 3600 * 112 / 100, "{frames} frames for 3600 ticks");
}

#[test]
fn inputs_arrive_in_order_on_both_seats() {
    for seed in 1..6 {
        play(600, Link::new(0.0, 0.0, 0), Link::new(0.0, 0.0, 0), seed, 5_000);
    }
}

#[test]
fn loss_duplication_and_reordering_change_nothing() {
    for seed in 1..9 {
        play(1800, Link::new(0.3, 0.2, 6), Link::new(0.3, 0.2, 6), seed, 60_000);
    }
}

#[test]
fn a_one_sided_bad_link_still_agrees() {
    play(1800, Link::new(0.0, 0.0, 0), Link::new(0.6, 0.0, 12), 7, 100_000);
}

#[test]
fn an_outage_stalls_and_then_recovers() {
    let mut ab = Link::new(0.05, 0.0, 2);
    ab.down = Some((300, 900));
    let mut ba = Link::new(0.05, 0.0, 2);
    ba.down = Some((600, 1500));
    let frames = play(2400, ab, ba, 3, 20_000);
    assert!(frames > 2400 + 600, "the outage must have stalled play ({frames} frames)");
}

#[test]
fn a_tick_waits_for_the_peer() {
    let mut host = Lockstep::new(0, DELAY, false);
    // The prefilled ticks play at once; the next needs the guest.
    for _ in 0..DELAY {
        assert!(host.ready());
        host.sample(Input::default());
        host.advance();
    }
    assert!(!host.ready());
    let mut guest = Lockstep::new(1, DELAY, false);
    let p = guest.sample(Input { held: 5, ..Default::default() });
    host.receive(&p).unwrap();
    assert!(host.ready());
    let both = host.advance();
    assert_eq!(both[1].held, 5, "the guest is player two");
    assert_eq!(host.tick, DELAY + 1);
}

#[test]
fn alone_there_is_no_delay_and_no_wait() {
    let mut solo = Lockstep::new(0, 0, true);
    for t in 1..100u16 {
        assert!(solo.ready());
        solo.sample(Input { held: t, ..Default::default() });
        assert_eq!(solo.advance()[0].held, t, "a sample plays on the tick it was taken for");
    }
}

#[test]
fn input_round_trips() {
    let mut rng = Lcg(9);
    for _ in 0..1000 {
        let i = player(&mut rng);
        let mut b = Vec::new();
        i.write(&mut b);
        assert_eq!(b.len(), INPUT_BYTES);
        assert_eq!(Input::read(&b).unwrap(), i);
    }
}

fn packet(last: u32, inputs: &[Input]) -> Vec<u8> {
    let mut out = vec![INPUTS];
    out.extend_from_slice(&last.to_le_bytes());
    out.push(inputs.len() as u8);
    for i in inputs { i.write(&mut out); }
    out
}

#[test]
fn malformed_packets_are_refused_and_counted() {
    let mut ls = Lockstep::new(0, DELAY, false);
    let one = Input { held: 1, ..Default::default() };
    let mut bad_flags = packet(4, &[one]);
    bad_flags[6 + 4] = 2; // "pressed" without a finger
    let cases: Vec<Vec<u8>> = vec![
        vec![],
        vec![INPUTS],
        vec![9, 0, 0, 0, 0],
        packet(4, &[]),                                    // no inputs
        packet(20, &[one; 9]),                             // more than a packet carries
        { let mut p = packet(4, &[one]); p.pop(); p },     // cut short
        { let mut p = packet(4, &[one]); p.push(0); p },   // trailing byte
        packet(AHEAD + 10, &[one]),                        // from far in the future
        packet(1, &[one; 3]),                              // starts before tick 0
        bad_flags,
        vec![CHECK, 7, 0, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8],   // a check off its beat
        vec![CHECK, 60, 0, 0, 0, 1, 2, 3],                 // cut short
    ];
    for (i, p) in cases.iter().enumerate() {
        assert!(ls.receive(p).is_err(), "case {i} must be refused");
    }
    assert_eq!(ls.refused, cases.len() as u32);
    assert!(ls.remote.keys().all(|&t| t <= DELAY), "nothing refused may be stored");
}

#[test]
fn random_bytes_never_panic() {
    let mut rng = Lcg(5);
    let mut ls = Lockstep::new(1, DELAY, false);
    for _ in 0..20_000 {
        let len = (rng.next() % 90) as usize;
        let mut p: Vec<u8> = (0..len).map(|_| rng.next() as u8).collect();
        if !p.is_empty() && rng.chance(0.5) { p[0] = INPUTS; }
        let _ = ls.receive(&p);
    }
    assert!(ls.remote.keys().all(|&t| t <= AHEAD + DELAY + 1));
}

#[test]
fn a_peer_cannot_rewrite_a_tick_it_sent() {
    let mut host = Lockstep::new(0, DELAY, false);
    let first = Input { held: 1, ..Default::default() };
    let second = Input { held: 2, ..Default::default() };
    host.receive(&packet(DELAY + 1, &[first])).unwrap();
    host.receive(&packet(DELAY + 1, &[second])).unwrap();
    for _ in 0..=DELAY { host.sample(Input::default()); host.advance(); }
    assert_eq!(host.tick, DELAY + 1);
    // advance() returned the stored input; check the next tick is still waiting and the stored one was the first.
    let mut h2 = Lockstep::new(0, DELAY, false);
    h2.receive(&packet(DELAY + 1, &[first])).unwrap();
    h2.receive(&packet(DELAY + 1, &[second])).unwrap();
    let mut last = [Input::default(); 2];
    for _ in 0..=DELAY { h2.sample(Input::default()); last = h2.advance(); }
    assert_eq!(last[1], first);
}

#[test]
fn checksums_agree_or_report_the_tick() {
    let mut a = Lockstep::new(0, 0, true);
    let mut b = Lockstep::new(1, 0, true);
    for _ in 0..CHECK_EVERY { a.sample(Input::default()); a.advance(); b.sample(Input::default()); b.advance(); }
    let pa = a.check(42);
    let pb = b.check(42);
    a.receive(&pb).unwrap();
    b.receive(&pa).unwrap();
    assert_eq!((a.desync, b.desync), (None, None));
    // Agreement is counted once a tick, however often the peer's check arrives (every packet repeats it).
    a.receive(&pb).unwrap();
    assert_eq!((a.agreed, b.agreed), (1, 1));
    for _ in 0..CHECK_EVERY { a.sample(Input::default()); a.advance(); b.sample(Input::default()); b.advance(); }
    // The peer's checksum may come before ours is made.
    b.receive(&a.check(1)).unwrap();
    assert_eq!(b.desync, None);
    b.check(2);
    assert_eq!(b.desync, Some(2 * CHECK_EVERY));
    assert_eq!(b.agreed, 1, "a differing checksum is not counted");
}

#[test]
fn a_checksum_flood_is_bounded() {
    let mut ls = Lockstep::new(0, 0, true);
    for k in 0..=(AHEAD / CHECK_EVERY) {
        let mut p = vec![CHECK];
        p.extend_from_slice(&(k * CHECK_EVERY).to_le_bytes());
        p.extend_from_slice(&7u64.to_le_bytes());
        ls.receive(&p).unwrap();
    }
    assert!(ls.peer_checks.len() <= 16);
}

#[test]
fn a_record_line_reads_back() {
    let a = Input { held: 3, tapped: 1, touch: None };
    let b = Input { held: 9, tapped: 8, touch: Some(Touch { x: 100, y: 200, down: true }) };
    let text = format!("seed 7\n{}\n", record_line(60, [a, b], Some(255)));
    let (seed, ticks) = parse_record(&text).unwrap();
    assert_eq!(seed, 7);
    assert_eq!(ticks[&60], (Some([a, b]), Some(255)));
}

#[test]
fn record_files_parse_and_refuse_garbage() {
    let (seed, ticks) = parse_record("seed 7\nt 1 3 1 - 0 0 -\nt 2 0 0 100,200,1 9 8 -\nc 60 00000000000000ff\n").unwrap();
    assert_eq!(seed, 7);
    assert_eq!(ticks[&1].0.unwrap()[0].held, 3);
    assert_eq!(ticks[&2].0.unwrap()[0].touch, Some(Touch { x: 100, y: 200, down: true }));
    assert_eq!(ticks[&60].1, Some(255));
    assert!(parse_record("t 1 3 1 - 0 0 -\n").is_none(), "no seed");
    assert!(parse_record("seed 1\nt 1 x 1 - 0 0 -\n").is_none());
    assert!(parse_record("seed 1\nhello\n").is_none());
}

/// Ticks a display at `hz` plays in `seconds`, as the engine paces them: one owed tick when a frame comes, then more
/// before the frame is shown while they are due.
fn paced(hz: f32, seconds: f32) -> (u32, u32) {
    paced_frames(std::iter::repeat_n(1.0 / hz, (hz * seconds) as usize))
}
fn paced_frames(frames: impl Iterator<Item = f32>) -> (u32, u32) {
    let (mut behind, mut ticks, mut most) = (0.0, 0, 0);
    for raw in frames {
        behind = owe(behind, raw);
        let mut n = 0;
        while behind >= DUE { behind -= 1.0 / 60.0; n += 1; }
        ticks += n;
        most = most.max(n);
    }
    (ticks, most)
}

#[test]
fn any_display_rate_plays_sixty_ticks_a_second() {
    for hz in [30.0, 60.0, 75.0, 90.0, 120.0, 144.0] {
        let (ticks, _) = paced(hz, 10.0);
        assert!((598..=601).contains(&ticks), "{hz} Hz: {ticks} ticks in 10 s");
    }
    // A 60 Hz display whose frames come 16.7 ms +- 4 ms apart.
    let mut r = 12345u32;
    let frames: Vec<f32> = (0..600).map(|_| { r = r.wrapping_mul(1103515245).wrapping_add(12345); 1.0 / 60.0 + ((r >> 16) % 8001) as f32 / 1e6 - 0.004 }).collect();
    let owed = (frames.iter().sum::<f32>() * 60.0).round() as i64;
    let (ticks, _) = paced_frames(frames.into_iter());
    assert!((ticks as i64 - owed).abs() <= 1, "jittery 60 Hz: {ticks} ticks for {owed} owed");
    // Slower than 20 Hz the debt is capped: three ticks a frame, never a burst that could not keep up.
    let (ticks, most) = paced(12.0, 10.0);
    assert_eq!(most, 3);
    assert_eq!(ticks, 360);
}

#[test]
fn an_hour_of_lossy_play_keeps_memory_bounded() {
    // A match that runs on: what each side keeps of inputs and checksums must not grow with it.
    let mut rng = Lcg(99);
    let mut players = [Lcg(5), Lcg(6)];
    let mut seats = [Lockstep::new(0, DELAY, false), Lockstep::new(1, DELAY, false)];
    let (mut ab, mut ba) = (Link::new(0.2, 0.05, 6), Link::new(0.2, 0.05, 6));
    for frame in 0..60 * 60 * 60 {
        for p in ab.due(frame) { seats[1].receive(&p).expect("an honest packet"); }
        for p in ba.due(frame) { seats[0].receive(&p).expect("an honest packet"); }
        for s in 0..2 {
            let out = if seats[s].ready() {
                let packet = seats[s].sample(player(&mut players[s]));
                seats[s].advance();
                let mut out = vec![packet];
                if seats[s].tick.is_multiple_of(CHECK_EVERY) { out.push(seats[s].check(seats[s].tick as u64)); }
                out
            } else {
                vec![seats[s].packet()]
            };
            for p in out { if s == 0 { ab.send(frame, p, &mut rng) } else { ba.send(frame, p, &mut rng) } }
            let l = &seats[s];
            assert!(l.local.len() + l.remote.len() < 400, "inputs pile up at frame {frame}");
            assert!(l.checks.len() <= 16 && l.peer_checks.len() <= 64, "checksums pile up at frame {frame}");
        }
    }
    // 20% loss and up to 100 ms of jitter (past the delay) stall it now and then: two thirds of full speed measured.
    assert!(seats[0].tick > 60 * 60 * 60 / 2, "it played on: {}", seats[0].tick);
    assert_eq!((seats[0].desync, seats[1].desync), (None, None));
    // A checksum packet lost is not sent again (the next one catches a difference): about 80% compared at 20% loss.
    assert!(seats[0].agreed > seats[0].tick / CHECK_EVERY * 7 / 10, "{} agreed", seats[0].agreed);
}
