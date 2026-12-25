// Where another visitor is drawn between two updates. The engine's interpolation buffer (net/interpolation-buffer.mjs) does
// the smoothing; this file keeps its clock. Each visitor is drawn a little in the past, far enough that the next update
// has nearly always arrived: about a tenth of a second for one who is seen at every step, about three tenths at six updates a second.
// Nothing is guessed ahead, so a visitor who stops does not walk on. A jump is a jump: it is not drawn as a slide.

const CONFIG = Object.freeze({ bufferDelay_ms: 90, maxExtrapolation_ms: 0, snapThreshold_m: 1.5, correctionSmoothing_s: 0.12, minPlayerSeparation_m: 0.5 });
/** `first_gap_ms`: the wait taken for a newcomer. `margin_ms`: over the longest recent wait. `catch_up`: how far the clock may run fast or slow, as a share of time.
 * `trips_kept_ms`: how long a trip counts as recent. `clock_follow`: the clock difference followed, as a share of time.
 * `clock_set_ms`: a larger change than this means that a clock was set. */
export const PEER_SMOOTHING = Object.freeze({ first_gap_ms: 280, waits_kept: 24, still_gap_ms: 600, margin_ms: 35, longest_delay_ms: 350, catch_up: 0.1, trips_kept_ms: 2000, clock_follow: 0.03, clock_set_ms: 250 });

export function createPeerSmoother({ createInterpolationBuffer }) {
  const buffer = createInterpolationBuffer(CONFIG), clocks = new Map();

  /** Takes one update: `snapshot` as it came, `seq`, and when it came. */
  function push(id, snapshot, seq, received_ms) {
    let clock = clocks.get(id);
    if (!clock) clocks.set(id, clock = { offset: 0, trips: [], heard: null, last: null, waits: [PEER_SMOOTHING.first_gap_ms], delay: null, sampled: null });
    // The sender's own clock spaces the updates, so uneven travel times do not show. The quickest recent trip sets the
    // difference between the two clocks. No two clocks run at the same speed, so the difference is followed both ways,
    // a little at a time, so that the change is not seen. A clock that was set anew is followed at once.
    const captured = Number(snapshot.capturedAt_ms), trip = received_ms - captured;
    clock.trips = [...clock.trips.filter((t) => received_ms >= t.at && received_ms - t.at < PEER_SMOOTHING.trips_kept_ms), { at: received_ms, trip }];
    const quickest = Math.min(...clock.trips.map((t) => t.trip)), reach = 3 + (received_ms - (clock.heard ?? received_ms)) * PEER_SMOOTHING.clock_follow;
    clock.offset = clock.last === null || Math.abs(quickest - clock.offset) > PEER_SMOOTHING.clock_set_ms ? quickest : Math.max(clock.offset - reach, Math.min(clock.offset + reach, quickest));
    clock.heard = received_ms;
    let at = captured + clock.offset;
    if (clock.last !== null && at <= clock.last) { buffer.removeVisitor(id); clock.offset = trip; at = received_ms; clock.last = null; }
    // How old the newest place had become when this one came: the drawn clock must be at least that far behind.
    if (clock.last !== null && at - clock.last < PEER_SMOOTHING.still_gap_ms) {
      clock.waits.push(received_ms - clock.last);
      if (clock.waits.length > PEER_SMOOTHING.waits_kept) clock.waits.shift();
    }
    clock.last = at;
    return buffer.pushSnapshot(id, snapshot, { seq, receivedAt_ms: at });
  }

  /** Where the visitor is drawn now, or null before the first update. */
  function placeOf(id, now_ms) {
    const clock = clocks.get(id);
    if (!clock) return null;
    const wanted = Math.min(PEER_SMOOTHING.longest_delay_ms, Math.max(CONFIG.bufferDelay_ms, Math.max(...clock.waits) + PEER_SMOOTHING.margin_ms));
    const change = Math.max(0, now_ms - (clock.sampled ?? now_ms)) * PEER_SMOOTHING.catch_up;
    clock.delay = clock.delay === null ? wanted : Math.max(clock.delay - change, Math.min(clock.delay + change, wanted));
    clock.sampled = now_ms;
    const drawn = buffer.sampleVisitor(id, now_ms - (clock.delay - CONFIG.bufferDelay_ms));
    if (!drawn) return null;
    const moving = drawn.gait !== "idle" && drawn.gait !== "none";
    return {
      position: drawn.position_m, rotation_y: drawn.yaw_rad,
      locomotion: { moving, movement_mode: drawn.gait, run_mode: drawn.gait === "run", speed_mps: moving ? Math.hypot(...drawn.velocity_mps) : 0, grounded: drawn.grounded !== false },
    };
  }

  return { push, placeOf, remove: (id) => { clocks.delete(id); buffer.removeVisitor(id); } };
}
