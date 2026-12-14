// Quantization, smallest-three quaternion packing, sparse expression delta packing,
// and deterministic uplink cadence rate limiting for presence-sync/1.
// Zero renderer, DOM, network, clock, or mutable module state.

import {
  BODY_KIND_TO_SCENE_REP,
  CANONICAL_15_VISEMES,
  CANONICAL_18_PRESETS,
  EXPRESSION_SCHEMA,
  POSE_SNAPSHOT_SCHEMA,
  isFiniteNumber,
  isFiniteVec3,
  normalizeUnitQuat,
  validateExpressionDelta,
  validatePoseSnapshot,
} from "./presence-contract.mjs";

const SQRT1_2 = Math.SQRT1_2;

export function quantizeVec3(vec, resolution_mm = 1.0) {
  if (!isFiniteVec3(vec)) throw new TypeError("quantizeVec3 requires finite [x,y,z]");
  if (!isFiniteNumber(resolution_mm) || resolution_mm <= 0) throw new TypeError("positive resolution_mm required");
  const step_m = resolution_mm / 1000;
  return [
    Math.round(vec[0] / step_m) * step_m,
    Math.round(vec[1] / step_m) * step_m,
    Math.round(vec[2] / step_m) * step_m,
  ].map((n) => (Object.is(n, -0) ? 0 : Math.fround(n)));
}

export function packSmallestThreeQuat(quat, bits = 10) {
  const unit = normalizeUnitQuat(quat);
  if (!unit) throw new TypeError("packSmallestThreeQuat requires non-degenerate finite quaternion");
  const bitCount = bits === 12 ? 12 : 10;
  const maxInt = (1 << bitCount) - 1;
  let maxIndex = 0;
  let maxAbs = Math.abs(unit[0]);
  for (let i = 1; i < 4; i += 1) {
    const absVal = Math.abs(unit[i]);
    if (absVal > maxAbs) {
      maxAbs = absVal;
      maxIndex = i;
    }
  }
  const sign = unit[maxIndex] < 0 ? -1 : 1;
  const kept = [];
  for (let i = 0; i < 4; i += 1) {
    if (i !== maxIndex) kept.push((unit[i] * sign) / SQRT1_2);
  }
  const quantized = kept.map((v) => Math.max(0, Math.min(maxInt, Math.round((v * 0.5 + 0.5) * maxInt))));
  const packed = bitCount === 10
    ? (((maxIndex << 30) | (quantized[0] << 20) | (quantized[1] << 10) | quantized[2]) >>> 0)
    : (maxIndex * 2 ** 36) + (quantized[0] * 2 ** 24) + (quantized[1] * 2 ** 12) + quantized[2];
  return { maxIndex, bits: bitCount, values: quantized, packed };
}

export function unpackSmallestThreeQuat(packedOrTuple, bits = 10) {
  const bitCount = typeof packedOrTuple === "object" && packedOrTuple ? packedOrTuple.bits : bits;
  const maxInt = (1 << (bitCount === 12 ? 12 : 10)) - 1;
  let maxIndex;
  let values;
  if (typeof packedOrTuple === "number") {
    if (bitCount === 10) {
      const u = packedOrTuple >>> 0;
      maxIndex = (u >>> 30) & 0x3;
      values = [(u >>> 20) & 0x3ff, (u >>> 10) & 0x3ff, u & 0x3ff];
    } else {
      const p = packedOrTuple;
      maxIndex = Math.floor(p / 2 ** 36) & 0x3;
      values = [
        Math.floor(p / 2 ** 24) & 0xfff,
        Math.floor(p / 2 ** 12) & 0xfff,
        p & 0xfff,
      ];
    }
  } else if (packedOrTuple && Array.isArray(packedOrTuple.values)) {
    maxIndex = packedOrTuple.maxIndex & 0x3;
    values = packedOrTuple.values;
  } else {
    throw new TypeError("unpackSmallestThreeQuat requires packed number or tuple");
  }
  const comps = [0, 0, 0, 0];
  let sumSq = 0;
  let k = 0;
  for (let i = 0; i < 4; i += 1) {
    if (i === maxIndex) continue;
    const v = ((values[k] / maxInt) * 2 - 1) * SQRT1_2;
    comps[i] = v;
    sumSq += v * v;
    k += 1;
  }
  comps[maxIndex] = Math.sqrt(Math.max(0, 1 - sumSq));
  return normalizeUnitQuat(comps);
}

export function quantizeQuaternion(quat, encoding = "smallest-three-10bit") {
  if (encoding === "float32-unit") {
    const unit = normalizeUnitQuat(quat);
    if (!unit) throw new TypeError("quantizeQuaternion requires finite non-zero quaternion");
    return normalizeUnitQuat(unit.map((c) => Math.fround(c)));
  }
  const bits = encoding === "smallest-three-12bit" ? 12 : 10;
  return unpackSmallestThreeQuat(packSmallestThreeQuat(quat, bits), bits);
}

export function quatAngularDistanceRad(a, b) {
  const ua = normalizeUnitQuat(a);
  const ub = normalizeUnitQuat(b);
  if (!ua || !ub) return Infinity;
  const dot = Math.min(1, Math.abs(ua[0] * ub[0] + ua[1] * ub[1] + ua[2] * ub[2] + ua[3] * ub[3]));
  return 2 * Math.acos(dot);
}

export function quantizeWeight(weight, bits = 8) {
  if (!isFiniteNumber(weight)) throw new TypeError("quantizeWeight requires finite number");
  const clamped = Math.max(0, Math.min(1, weight));
  const levels = bits === 7 ? 127 : 255;
  return Math.round(clamped * levels) / levels;
}

export function packPoseSnapshot(input, prevSnapshot = null, options = {}) {
  const positionResolution_mm = options.positionResolution_mm ?? 1.0;
  const quaternionEncoding = options.quaternionEncoding ?? "smallest-three-10bit";
  const jointDeadband_rad = options.jointDeadband_rad ?? 0.004;
  const bodyKind = input.bodyKind || "glb-body";
  const sceneRepresentation = input.sceneRepresentation || BODY_KIND_TO_SCENE_REP[bodyKind];
  const rootIn = input.root || {};

  const prevJoints = prevSnapshot?.jointLocalRotations || {};
  const isKeyframe = Boolean(options.forceKeyframe) || !prevSnapshot || prevSnapshot.bodyKind !== bodyKind || prevSnapshot.jointSubsetMode !== input.jointSubsetMode;
  const frameKind = isKeyframe ? "keyframe" : "delta";

  const jointLocalRotations = {};
  if (input.jointLocalRotations && typeof input.jointLocalRotations === "object") {
    for (const [role, q] of Object.entries(input.jointLocalRotations)) {
      const qUnit = quantizeQuaternion(q, quaternionEncoding);
      if (!isKeyframe && prevJoints[role] && quatAngularDistanceRad(prevJoints[role], qUnit) < jointDeadband_rad) {
        continue;
      }
      jointLocalRotations[role] = qUnit;
    }
  }

  let proxyTransforms;
  if (bodyKind === "ragdoll-splat-body" || input.proxyTransforms) {
    proxyTransforms = {};
    for (const [proxyId, entry] of Object.entries(input.proxyTransforms || {})) {
      proxyTransforms[proxyId] = {
        role: entry.role,
        position_m: quantizeVec3(entry.position_m, positionResolution_mm),
        rotation: quantizeQuaternion(entry.rotation, quaternionEncoding),
        scale: [...entry.scale],
      };
    }
  }

  const jointCount = Object.keys(jointLocalRotations).length;
  const proxyCount = proxyTransforms ? Object.keys(proxyTransforms).length : 0;
  const bytesPerQuat = quaternionEncoding === "float32-unit" ? 16 : quaternionEncoding === "smallest-three-12bit" ? 5 : 4;
  const encodedBytes = Math.min(4096, Math.max(16, 24 + jointCount * bytesPerQuat + proxyCount * (12 + bytesPerQuat)));

  const packet = {
    payloadSchema: POSE_SNAPSHOT_SCHEMA,
    frameKind,
    capturedAt_ms: input.capturedAt_ms,
    bodyKind,
    sceneRepresentation,
    jointSubsetMode: input.jointSubsetMode || (bodyKind === "ragdoll-splat-body" ? "ragdoll-proxies" : "full-humanoid-15"),
    root: {
      position_m: quantizeVec3(rootIn.position_m, positionResolution_mm),
      velocity_mps: quantizeVec3(rootIn.velocity_mps ?? [0, 0, 0], positionResolution_mm),
      yaw_rad: Math.fround(rootIn.yaw_rad ?? 0),
      turnRate_radps: Math.fround(rootIn.turnRate_radps ?? 0),
      grounded: Boolean(rootIn.grounded ?? true),
      gait: rootIn.gait ?? "idle",
      jumpPhase: rootIn.jumpPhase ?? "none",
      posture: rootIn.posture ?? "kinematic",
    },
    ...(jointCount > 0 || frameKind === "keyframe" ? { jointLocalRotations } : {}),
    ...(proxyTransforms ? { proxyTransforms } : {}),
    quantizationApplied: {
      positionResolution_mm,
      quaternionEncoding,
      encodedBytes,
    },
  };

  const check = validatePoseSnapshot(packet);
  if (!check.ok) {
    const err = new Error(`packPoseSnapshot failed (${check.fault || "invalid"}): ${check.errors.join("; ")}`);
    err.fault = check.fault;
    throw err;
  }
  return packet;
}

export function unpackPoseSnapshot(packet, priorAccumulated = null) {
  const check = validatePoseSnapshot(packet);
  if (!check.ok) {
    const err = new Error(`unpackPoseSnapshot rejected (${check.fault || "invalid"}): ${check.errors.join("; ")}`);
    err.fault = check.fault;
    throw err;
  }
  const mergedJoints = packet.frameKind === "keyframe"
    ? {}
    : { ...(priorAccumulated?.jointLocalRotations || {}) };
  for (const [role, q] of Object.entries(packet.jointLocalRotations || {})) {
    mergedJoints[role] = normalizeUnitQuat(q);
  }
  let mergedProxies;
  if (packet.proxyTransforms || priorAccumulated?.proxyTransforms) {
    mergedProxies = packet.frameKind === "keyframe"
      ? {}
      : { ...(priorAccumulated?.proxyTransforms || {}) };
    for (const [pid, p] of Object.entries(packet.proxyTransforms || {})) {
      mergedProxies[pid] = {
        role: p.role,
        position_m: [...p.position_m],
        rotation: normalizeUnitQuat(p.rotation),
        scale: [...p.scale],
      };
    }
  }
  return {
    ...packet,
    root: {
      ...packet.root,
      position_m: [...packet.root.position_m],
      velocity_mps: [...packet.root.velocity_mps],
    },
    jointLocalRotations: mergedJoints,
    ...(mergedProxies ? { proxyTransforms: mergedProxies } : {}),
  };
}

export function packExpressionDelta(nextExpr, prevExpr = null, options = {}) {
  const bits = options.expressionWeightBits === 7 ? 7 : 8;
  const minWeightDelta = options.minExpressionWeightDelta ?? 0.02;
  const minLookAtDelta = options.minLookAtDelta_deg ?? 0.5;
  const capturedAt_ms = nextExpr?.capturedAt_ms ?? options.capturedAt_ms ?? 0;

  const presetWeights = {};
  const nextPresetState = { ...(prevExpr?.presetWeights || {}) };
  for (const preset of CANONICAL_18_PRESETS) {
    const raw = nextExpr?.presetWeights?.[preset];
    if (raw === undefined) continue;
    const q = quantizeWeight(raw, bits);
    const prev = nextPresetState[preset] ?? 0;
    if (options.force || Math.abs(q - prev) >= minWeightDelta) {
      presetWeights[preset] = q;
      nextPresetState[preset] = q;
    }
  }

  const visemeWeights = {};
  const nextVisemeState = { ...(prevExpr?.visemeWeights || {}) };
  for (const viseme of CANONICAL_15_VISEMES) {
    const raw = nextExpr?.visemeWeights?.[viseme];
    if (raw === undefined) continue;
    const q = quantizeWeight(raw, bits);
    const prev = nextVisemeState[viseme] ?? 0;
    if (options.force || Math.abs(q - prev) >= minWeightDelta) {
      visemeWeights[viseme] = q;
      nextVisemeState[viseme] = q;
    }
  }

  let lookAt;
  let nextLookAt = prevExpr?.lookAt ? { ...prevExpr.lookAt } : null;
  if (nextExpr?.lookAt) {
    const yaw = Math.max(-90, Math.min(90, Math.round(nextExpr.lookAt.yaw_deg * 10) / 10));
    const pitch = Math.max(-60, Math.min(60, Math.round(nextExpr.lookAt.pitch_deg * 10) / 10));
    if (
      options.force ||
      !nextLookAt ||
      Math.abs(yaw - nextLookAt.yaw_deg) >= minLookAtDelta ||
      Math.abs(pitch - nextLookAt.pitch_deg) >= minLookAtDelta
    ) {
      lookAt = { yaw_deg: yaw, pitch_deg: pitch };
      nextLookAt = lookAt;
    }
  }

  const presetCount = Object.keys(presetWeights).length;
  const visemeCount = Object.keys(visemeWeights).length;
  if (!options.force && presetCount === 0 && visemeCount === 0 && !lookAt) {
    return null;
  }

  const encodedBytes = Math.min(512, Math.max(8, 8 + (presetCount + visemeCount) * 2 + (lookAt ? 4 : 0)));
  const payload = {
    schemaRef: EXPRESSION_SCHEMA,
    capturedAt_ms,
    expressionWeightBits: bits,
    ...(presetCount > 0 ? { presetWeights } : {}),
    ...(visemeCount > 0 ? { visemeWeights } : {}),
    ...(lookAt ? { lookAt } : {}),
    encodedBytes,
  };
  const check = validateExpressionDelta(payload);
  if (!check.ok) {
    const err = new Error(`packExpressionDelta failed: ${check.errors.join("; ")}`);
    err.fault = check.fault;
    throw err;
  }
  return {
    payload,
    nextState: {
      presetWeights: nextPresetState,
      visemeWeights: nextVisemeState,
      ...(nextLookAt ? { lookAt: nextLookAt } : {}),
    },
  };
}

export function createUplinkRateLimiter({ maxPacketsPerSecond = 20 } = {}) {
  const effectiveHz = Math.max(1, Math.min(30, Number(maxPacketsPerSecond) || 20));
  const minInterval_ms = 1000 / effectiveHz;
  let lastSentAt_ms = -Infinity;

  return {
    get effectiveHz() { return effectiveHz; },
    get minInterval_ms() { return minInterval_ms; },
    canSend(now_ms) {
      return isFiniteNumber(now_ms) && (now_ms - lastSentAt_ms >= minInterval_ms - 1e-6);
    },
    markSent(now_ms) {
      if (isFiniteNumber(now_ms)) lastSentAt_ms = now_ms;
    },
    reset() {
      lastSentAt_ms = -Infinity;
    },
  };
}
