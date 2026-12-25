// motion-record.mjs: the motion fields one movement step publishes, and how a client that draws the avatar reads them back.
// The sender moves the avatar with the movement model (navigation/humanoid/locomotion.mjs) and publishes one record per step;
// every client, the sender's own included, plays the motion from the newest record and lets time run on between records.
//
// Public API
//   motionRecord(locomotion, nowS)     the record of one movement step
//   createMotionReader(tuning)         { advance(dt), state(locomotion) }
//       advance(dt): the client's clock. state(locomotion): the motion state AvatarMotion needs, from the published
//       locomotion ({ motion, speed_mps, grounded, jump_height_m }); without a record, the plain speed and the air.
//
// Plain numbers only: no three.js, no DOM, no clock of its own.

/** The motion fields one movement step publishes, from the movement model's Locomotion. */
export function motionRecord(locomotion, nowS) {
  return {
    runtime: "actionforge",
    speed_mps: Number(locomotion.speed.toFixed(4)),
    phase: locomotion.phase,
    phase_started_s: Number((nowS - locomotion.phaseTime).toFixed(4)),
    crouch_time_s: locomotion.crouchTime,
    jump_style: locomotion.jumpStyle,
    land_moving: locomotion.landMoving === true,
    vy_mps: Number(locomotion.vy.toFixed(4)),
    turn_rate: Number(locomotion.turnRate.toFixed(4)),
    at_s: Number(nowS.toFixed(4)),
  };
}

export function createMotionReader(tuning) {
  let clock = 0, newest = null, recordAt = 0;
  return {
    advance(dt) { clock += dt; },
    state(locomotion) {
      const record = locomotion && locomotion.motion && locomotion.motion.runtime === "actionforge" ? locomotion.motion : null;
      if (record && record !== newest) {
        newest = record;
        recordAt = clock;
      }
      const r = newest;
      const T = tuning;
      if (!r) {
        // A pose without the runtime's record (an older sender): the plain speed, and the air while off the ground.
        const grounded = !locomotion || locomotion.grounded !== false;
        return {
          speed: Number(locomotion?.speed_mps) || 0,
          phase: grounded ? "none" : "air",
          phaseTime: 0,
          turnRate: 0,
          vy: 0,
          timeToContact: grounded ? 0 : Math.sqrt((2 * Math.max(0, Number(locomotion?.jump_height_m) || 0)) / T.gravity),
          landMoving: false,
          crouchTime: T.crouchStanding,
          jumpStyle: "standing",
        };
      }
      const since = clock - recordAt;
      const phaseTime = Math.max(0, r.at_s - r.phase_started_s) + since;
      // In the air the height follows the same ballistic arc the sender uses, so the landing time is known ahead.
      const height = Math.max(0, Number(locomotion.jump_height_m) || 0);
      const vy = r.phase === "air" ? r.vy_mps - T.gravity * since : 0;
      const timeToContact = r.phase === "air" ? (vy + Math.sqrt(Math.max(0, vy * vy + 2 * T.gravity * height))) / T.gravity : 0;
      return {
        speed: r.speed_mps,
        phase: r.phase,
        phaseTime,
        turnRate: r.turn_rate,
        vy,
        timeToContact,
        landMoving: r.land_moving,
        crouchTime: r.crouch_time_s,
        jumpStyle: r.jump_style,
      };
    },
  };
}
