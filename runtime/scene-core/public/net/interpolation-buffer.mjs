// Per-visitor timestamped interpolation buffer, shortest-arc quaternion slerp,
// bounded velocity dead-reckoning, and snap/exponential error smoothing.
// Zero renderer, DOM, network, clock, or mutable module state.

import {
  DEFAULT_INTERPOLATION_CONFIG,
  isFiniteNumber,
  isFiniteVec3,
  normalizeUnitQuat,
  validateInterpolationConfig,
} from "./presence-contract.mjs";
import { unpackPoseSnapshot } from "./pose-quantizer.mjs";

export function lerpScalar(a, b, t) {
  return a + (b - a) * t;
}

export function lerpAngleRad(a, b, t) {
  let diff = (b - a) % (Math.PI * 2);
  if (diff > Math.PI) diff -= Math.PI * 2;
  if (diff < -Math.PI) diff += Math.PI * 2;
  return a + diff * t;
}

export function lerpVec3(a, b, t) {
  return [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
  ];
}

export function vec3Distance(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

export function slerpQuat(qA, qB, t) {
  const a = normalizeUnitQuat(qA);
  let b = normalizeUnitQuat(qB);
  if (!a || !b) throw new TypeError("slerpQuat requires unit quaternions");
  let dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
  if (dot < 0) {
    dot = -dot;
    b = [-b[0], -b[1], -b[2], -b[3]];
  }
  const clamped = Math.max(-1, Math.min(1, dot));
  if (clamped > 0.9995) {
    return normalizeUnitQuat([
      a[0] + (b[0] - a[0]) * t,
      a[1] + (b[1] - a[1]) * t,
      a[2] + (b[2] - a[2]) * t,
      a[3] + (b[3] - a[3]) * t,
    ]);
  }
  const theta0 = Math.acos(clamped);
  const sinTheta0 = Math.sin(theta0);
  const theta = theta0 * t;
  const sinTheta = Math.sin(theta);
  const s0 = Math.cos(theta) - (clamped * sinTheta) / sinTheta0;
  const s1 = sinTheta / sinTheta0;
  return normalizeUnitQuat([
    s0 * a[0] + s1 * b[0],
    s0 * a[1] + s1 * b[1],
    s0 * a[2] + s1 * b[2],
    s0 * a[3] + s1 * b[3],
  ]);
}

export function resolveVisitorOverlap(visitorPos, localPos, minPlayerSeparation_m = 0.5) {
  if (!isFiniteVec3(visitorPos) || !isFiniteVec3(localPos) || minPlayerSeparation_m <= 0) {
    return { position_m: [...visitorPos], separated: false };
  }
  const dx = visitorPos[0] - localPos[0];
  const dz = visitorPos[2] - localPos[2];
  const planarDist = Math.hypot(dx, dz);
  if (planarDist >= minPlayerSeparation_m) {
    return { position_m: [...visitorPos], separated: false };
  }
  const nx = planarDist > 1e-5 ? dx / planarDist : 1;
  const nz = planarDist > 1e-5 ? dz / planarDist : 0;
  return {
    position_m: [
      localPos[0] + nx * minPlayerSeparation_m,
      visitorPos[1],
      localPos[2] + nz * minPlayerSeparation_m,
    ],
    separated: true,
  };
}

/** Beyond this silence an update says nothing of the way between: the visitor stood still, or was not heard. */
const LONG_GAP_MS = 400;

export function createInterpolationBuffer(config = {}) {
  const cfg = { ...DEFAULT_INTERPOLATION_CONFIG, ...config };
  const check = validateInterpolationConfig(cfg);
  if (!check.ok) {
    throw new Error(`Invalid interpolation config: ${check.errors.join("; ")}`);
  }

  const visitors = new Map();
  const maxSamples = Math.max(8, Math.min(64, Number(config.maxSamplesPerVisitor) || 32));

  function ensureEntry(visitorId) {
    let entry = visitors.get(visitorId);
    if (!entry) {
      entry = {
        lastSeq: -1,
        samples: [],
        accumulatedPose: null,
        expressionState: { presetWeights: {}, visemeWeights: {}, lookAt: null },
        correctionOffset_m: [0, 0, 0],
        lastRenderedPos_m: null,
        lastSampleNow_ms: null,
      };
      visitors.set(visitorId, entry);
    }
    return entry;
  }

  function pushSnapshot(visitorId, packet, meta = {}) {
    if (typeof visitorId !== "string" || !visitorId) {
      return { accepted: false, reason: "invalid-visitor-id" };
    }
    const entry = ensureEntry(visitorId);
    const seq = Number.isInteger(meta.seq) ? meta.seq : entry.lastSeq + 1;
    if (seq <= entry.lastSeq && !meta.allowOutOfOrderKeyframe) {
      return { accepted: false, reason: "stale-seq", seq };
    }

    let unpacked;
    try {
      unpacked = unpackPoseSnapshot(packet, entry.accumulatedPose);
    } catch (err) {
      return { accepted: false, reason: err.fault || "invalid-pose-snapshot", error: err.message };
    }

    const nextPos = unpacked.root.position_m;
    const timelineAt_ms = isFiniteNumber(meta.receivedAt_ms) ? meta.receivedAt_ms : unpacked.capturedAt_ms;
    const prior = entry.samples[entry.samples.length - 1];
    let snapped = false;
    if (prior) {
      const gap_ms = timelineAt_ms - prior.timelineAt_ms;
      const moved_m = vec3Distance(prior.pose.root.position_m, nextPos);
      const speed_mps = Math.max(Math.hypot(...prior.pose.root.velocity_mps), Math.hypot(...unpacked.root.velocity_mps));
      if (moved_m > cfg.snapThreshold_m + speed_mps * Math.min(Math.max(gap_ms, 0), LONG_GAP_MS) / 1000) {
        // Farther than the visitor can have walked: a jump. The way between the two places is not drawn.
        entry.samples = [];
        entry.lastRenderedPos_m = null;
        entry.correctionOffset_m = [0, 0, 0];
        snapped = true;
      } else if (gap_ms > LONG_GAP_MS && moved_m > 1e-4) {
        // After a long silence the visitor stood where they were until just before this step.
        const step_ms = Math.min(gap_ms, moved_m / Math.max(speed_mps, 0.5) * 1000);
        entry.samples.push({ ...prior, timelineAt_ms: timelineAt_ms - step_ms });
      }
    }
    entry.lastSeq = seq;
    entry.accumulatedPose = unpacked;
    entry.samples.push({
      seq,
      timelineAt_ms,
      pose: unpacked,
    });
    entry.samples.sort((a, b) => a.timelineAt_ms - b.timelineAt_ms);
    if (entry.lastRenderedPos_m && entry.lastSampleNow_ms !== null) {
      // What was drawn last, less what this update says it should have been: only a wrong guess ahead leaves something.
      const drawn = entry.lastRenderedPos_m;
      const now = poseAt(entry.samples, entry.lastSampleNow_ms - cfg.bufferDelay_ms).basePos;
      entry.correctionOffset_m = drawn.map((v, axis) => v - now[axis]);
    }
    if (entry.samples.length > maxSamples) {
      entry.samples.splice(0, entry.samples.length - maxSamples);
    }
    return { accepted: true, seq, snapped };
  }

  function pushExpressionDelta(visitorId, delta) {
    if (!delta || typeof delta !== "object") return false;
    const entry = ensureEntry(visitorId);
    if (delta.presetWeights) {
      Object.assign(entry.expressionState.presetWeights, delta.presetWeights);
    }
    if (delta.visemeWeights) {
      Object.assign(entry.expressionState.visemeWeights, delta.visemeWeights);
    }
    if (delta.lookAt) {
      entry.expressionState.lookAt = { ...delta.lookAt };
    }
    return true;
  }

  /** The pose the samples give for one moment, with no smoothing. */
  function poseAt(samples, renderTime_ms) {
    let mode;
    let basePos;
    let velocity;
    let yaw;
    let latestSample = samples[samples.length - 1];
    let jointLocalRotations = {};
    let proxyTransforms;

    if (renderTime_ms <= samples[0].timelineAt_ms) {
      mode = "initial-hold";
      const s = samples[0].pose;
      basePos = [...s.root.position_m];
      velocity = [...s.root.velocity_mps];
      yaw = s.root.yaw_rad;
      jointLocalRotations = { ...s.jointLocalRotations };
      proxyTransforms = s.proxyTransforms ? structuredClone(s.proxyTransforms) : undefined;
      latestSample = samples[0];
    } else if (renderTime_ms >= latestSample.timelineAt_ms) {
      const over_ms = renderTime_ms - latestSample.timelineAt_ms;
      const clampedExtrap_ms = Math.min(cfg.maxExtrapolation_ms, over_ms);
      mode = over_ms <= cfg.maxExtrapolation_ms ? "dead-reckon" : "clamped-hold";
      const s = latestSample.pose;
      const dtExtrap_s = clampedExtrap_ms / 1000;
      basePos = [
        s.root.position_m[0] + s.root.velocity_mps[0] * dtExtrap_s,
        s.root.position_m[1] + s.root.velocity_mps[1] * dtExtrap_s,
        s.root.position_m[2] + s.root.velocity_mps[2] * dtExtrap_s,
      ];
      velocity = [...s.root.velocity_mps];
      yaw = s.root.yaw_rad + s.root.turnRate_radps * dtExtrap_s;
      jointLocalRotations = { ...s.jointLocalRotations };
      proxyTransforms = s.proxyTransforms ? structuredClone(s.proxyTransforms) : undefined;
    } else {
      mode = "interpolated";
      let idx = 0;
      while (idx + 1 < samples.length && samples[idx + 1].timelineAt_ms < renderTime_ms) {
        idx += 1;
      }
      const s0 = samples[idx];
      const s1 = samples[idx + 1];
      const span = Math.max(1e-6, s1.timelineAt_ms - s0.timelineAt_ms);
      const t = Math.max(0, Math.min(1, (renderTime_ms - s0.timelineAt_ms) / span));
      const p0 = s0.pose;
      const p1 = s1.pose;
      basePos = lerpVec3(p0.root.position_m, p1.root.position_m, t);
      velocity = lerpVec3(p0.root.velocity_mps, p1.root.velocity_mps, t);
      yaw = lerpAngleRad(p0.root.yaw_rad, p1.root.yaw_rad, t);
      const allJoints = new Set([
        ...Object.keys(p0.jointLocalRotations || {}),
        ...Object.keys(p1.jointLocalRotations || {}),
      ]);
      for (const role of allJoints) {
        const qa = p0.jointLocalRotations?.[role] || p1.jointLocalRotations?.[role];
        const qb = p1.jointLocalRotations?.[role] || p0.jointLocalRotations?.[role];
        jointLocalRotations[role] = slerpQuat(qa, qb, t);
      }
      if (p0.proxyTransforms || p1.proxyTransforms) {
        proxyTransforms = {};
        const allProxies = new Set([
          ...Object.keys(p0.proxyTransforms || {}),
          ...Object.keys(p1.proxyTransforms || {}),
        ]);
        for (const pid of allProxies) {
          const pa = p0.proxyTransforms?.[pid] || p1.proxyTransforms?.[pid];
          const pb = p1.proxyTransforms?.[pid] || p0.proxyTransforms?.[pid];
          proxyTransforms[pid] = {
            role: pb.role || pa.role,
            position_m: lerpVec3(pa.position_m, pb.position_m, t),
            rotation: slerpQuat(pa.rotation, pb.rotation, t),
            scale: lerpVec3(pa.scale, pb.scale, t),
          };
        }
      }
      latestSample = t >= 0.5 ? s1 : s0;
    }
    return { mode, basePos, velocity, yaw, latestSample, jointLocalRotations, proxyTransforms };
  }

  function sampleVisitor(visitorId, now_ms) {
    if (!isFiniteNumber(now_ms)) throw new TypeError("sampleVisitor requires finite now_ms");
    const entry = visitors.get(visitorId);
    if (!entry || entry.samples.length === 0) return null;

    const dt_s = entry.lastSampleNow_ms !== null
      ? Math.max(0, (now_ms - entry.lastSampleNow_ms) / 1000)
      : 0;
    entry.lastSampleNow_ms = now_ms;
    if (dt_s > 0) {
      const decay = Math.exp(-dt_s / cfg.correctionSmoothing_s);
      entry.correctionOffset_m = entry.correctionOffset_m.map((v) => v * decay);
    }

    const { mode, basePos, velocity, yaw, latestSample, jointLocalRotations, proxyTransforms } = poseAt(entry.samples, now_ms - cfg.bufferDelay_ms);

    const smoothedPos = [
      basePos[0] + entry.correctionOffset_m[0],
      basePos[1] + entry.correctionOffset_m[1],
      basePos[2] + entry.correctionOffset_m[2],
    ];
    entry.lastRenderedPos_m = [...smoothedPos];

    return {
      visitorId,
      mode,
      bodyKind: latestSample.pose.bodyKind,
      sceneRepresentation: latestSample.pose.sceneRepresentation,
      jointSubsetMode: latestSample.pose.jointSubsetMode,
      position_m: smoothedPos,
      authoritativePosition_m: basePos,
      velocity_mps: velocity,
      yaw_rad: yaw,
      gait: latestSample.pose.root.gait,
      jumpPhase: latestSample.pose.root.jumpPhase,
      posture: latestSample.pose.root.posture,
      grounded: latestSample.pose.root.grounded,
      jointLocalRotations,
      ...(proxyTransforms ? { proxyTransforms } : {}),
      expressionState: {
        presetWeights: { ...entry.expressionState.presetWeights },
        visemeWeights: { ...entry.expressionState.visemeWeights },
        lookAt: entry.expressionState.lookAt ? { ...entry.expressionState.lookAt } : null,
      },
    };
  }

  function removeVisitor(visitorId) {
    return visitors.delete(visitorId);
  }

  function clear() {
    visitors.clear();
  }

  return {
    config: cfg,
    pushSnapshot,
    pushExpressionDelta,
    sampleVisitor,
    removeVisitor,
    clear,
    visitorIds: () => Array.from(visitors.keys()),
  };
}
