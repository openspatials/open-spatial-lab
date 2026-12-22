// Pure presence-sync/1 schema constants, validation guards, and capability builders.
// Zero renderer, DOM, network, clock, or mutable module state.

export const PRESENCE_SYNC_SCHEMA = "presence-sync/1";
export const POSE_SNAPSHOT_SCHEMA = "avatar-pose-snapshot/1";
export const EXPRESSION_SCHEMA = "avatar-expression/1";

export const BODY_KIND_TO_SCENE_REP = Object.freeze({
  "glb-body": "skinned-mesh",
  "procedural-body": "procedural-mesh",
  "ragdoll-splat-body": "articulated-splat",
});

export const JOINT_SUBSET_MODES = Object.freeze([
  "root-locomotion-only",
  "upper-body-ik",
  "full-humanoid-15",
  "ragdoll-proxies",
]);

export const CANONICAL_18_PRESETS = Object.freeze([
  "neutral",
  "happy",
  "angry",
  "sad",
  "relaxed",
  "surprised",
  "blink",
  "blinkLeft",
  "blinkRight",
  "lookUp",
  "lookDown",
  "lookLeft",
  "lookRight",
  "aa",
  "ih",
  "ou",
  "ee",
  "oh",
]);

export const CANONICAL_15_VISEMES = Object.freeze([
  "sil",
  "PP",
  "FF",
  "TH",
  "DD",
  "kk",
  "CH",
  "SS",
  "nn",
  "RR",
  "aa",
  "E",
  "I",
  "O",
  "U",
]);

export const VRM_ROLES = Object.freeze([
  "hips", "spine", "chest", "upperChest", "neck", "head",
  "leftEye", "rightEye", "jaw",
  "leftShoulder", "leftUpperArm", "leftLowerArm", "leftHand",
  "rightShoulder", "rightUpperArm", "rightLowerArm", "rightHand",
  "leftUpperLeg", "leftLowerLeg", "leftFoot", "leftToes",
  "rightUpperLeg", "rightLowerLeg", "rightFoot", "rightToes",
]);

export const LOD_TIER_ORDER = Object.freeze(["high", "mid", "low", "impostor"]);
export const ALL_LOD_TIERS = Object.freeze(["high", "mid", "low", "impostor", "culled"]);
export const GAIT_KINDS = Object.freeze(["idle", "walk", "jog", "run", "jump", "none"]);
export const JUMP_PHASES = Object.freeze(["none", "crouch", "push", "air", "land"]);
export const POSTURE_KINDS = Object.freeze(["kinematic", "partial-ragdoll", "full-ragdoll", "recovering"]);
export const QUAT_ENCODINGS = Object.freeze(["smallest-three-10bit", "smallest-three-12bit", "float32-unit"]);
export const PROXY_ROLES = Object.freeze(["torso", "head", "leftArm", "rightArm", "leftLeg", "rightLeg", "pelvis", "limb", "extra"]);

export const DEFAULT_INTERPOLATION_CONFIG = Object.freeze({
  bufferDelay_ms: 90,
  maxExtrapolation_ms: 150,
  snapThreshold_m: 1.5,
  correctionSmoothing_s: 0.12,
  minPlayerSeparation_m: 0.5,
});

export const DEFAULT_LIFECYCLE_CONFIG = Object.freeze({
  heartbeatInterval_ms: 3000,
  visibleTabTtl_ms: 10000,
  hiddenTabTtl_ms: 30000,
  staleReap_ms: 12000,
  departTombstone_ms: 5000,
});

export const DEFAULT_INTEREST_POLICY = Object.freeze({
  mode: "radius-rings",
  interestRadius_m: 45,
  hysteresisMargin_m: 3,
  maxVisibleVisitors: 24,
  uplinkMaxPacketsPerSecond: 20,
  downlinkAggregateMaxPacketsPerSecond: 120,
  downlinkMaxBytesPerSecond: 65536,
  lodTiers: Object.freeze([
    Object.freeze({ tier: "high", minDistance_m: 0, maxDistance_m: 12, maxPacketsPerSecond: 20, jointSubsetMode: "full-humanoid-15", expressionSyncEnabled: true, avatarLodTarget: "high" }),
    Object.freeze({ tier: "mid", minDistance_m: 12, maxDistance_m: 26, maxPacketsPerSecond: 10, jointSubsetMode: "upper-body-ik", expressionSyncEnabled: true, avatarLodTarget: "mid" }),
    Object.freeze({ tier: "low", minDistance_m: 26, maxDistance_m: 45, maxPacketsPerSecond: 4, jointSubsetMode: "root-locomotion-only", expressionSyncEnabled: false, avatarLodTarget: "low" }),
  ]),
});

export const DEFAULT_VISITOR_ID_POLICY = Object.freeze({
  mode: "pairwise-world-pseudonym",
  rotatesOnWorldCrossing: true,
  exposesGlobalAccountId: false,
  exposesHardwareOrDeviceId: false,
  permanentCorrelationConsent: Object.freeze({ granted: false }),
});

const PRESET_SET = new Set(CANONICAL_18_PRESETS);
const VISEME_SET = new Set(CANONICAL_15_VISEMES);
const VRM_ROLE_SET = new Set(VRM_ROLES);
const PROXY_ROLE_SET = new Set(PROXY_ROLES);
const JOINT_SUBSET_SET = new Set(JOINT_SUBSET_MODES);
const FORBIDDEN_HANDLE_KEYS = new Set([
  "three", "threeObject", "object3d", "meshHandle", "groupHandle", "sceneGraph",
  "gpuHandle", "glContext", "domElement", "domNode", "filamentEntity",
  "socketHandle", "channelHandle", "rtcConnection",
  "isObject3D", "isBone", "isSkinnedMesh", "isBufferGeometry", "matrixWorld",
  "nativeEvent", "broadcastChannelInstance", "webSocketInstance", "rtcPeerConnection",
]);
const HARDWARE_ID_PREFIXES = ["hw-", "hardware-", "mac-", "device-id-", "serial-", "imei-", "uuid-hw-"];
const GLOBAL_ACCOUNT_PREFIXES = ["acct-", "global-acct-", "global-user-", "user-global-"];

export function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

export function isFiniteVec3(vec) {
  return Array.isArray(vec) && vec.length === 3 &&
    isFiniteNumber(vec[0]) && isFiniteNumber(vec[1]) && isFiniteNumber(vec[2]);
}

export function isFinitePositiveVec3(vec) {
  return isFiniteVec3(vec) && vec[0] > 0 && vec[1] > 0 && vec[2] > 0;
}

export function quatLength(q) {
  if (!Array.isArray(q) || q.length !== 4) return NaN;
  if (!isFiniteNumber(q[0]) || !isFiniteNumber(q[1]) || !isFiniteNumber(q[2]) || !isFiniteNumber(q[3])) return NaN;
  return Math.hypot(q[0], q[1], q[2], q[3]);
}

export function isUnitQuat(q, tolerance = 1e-2) {
  const len = quatLength(q);
  return Number.isFinite(len) && len > 1e-6 && Math.abs(len - 1) <= tolerance;
}

export function normalizeUnitQuat(q) {
  const len = quatLength(q);
  if (!Number.isFinite(len) || len <= 1e-8) return null;
  const inv = 1 / len;
  return [q[0] * inv, q[1] * inv, q[2] * inv, q[3] * inv];
}

export function scanForbiddenHandles(value, path = "$") {
  if (!value || typeof value !== "object") return null;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const hit = scanForbiddenHandles(value[i], `${path}[${i}]`);
      if (hit) return hit;
    }
    return null;
  }
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_HANDLE_KEYS.has(key)) return `${path}.${key}`;
    const hit = scanForbiddenHandles(value[key], `${path}.${key}`);
    if (hit) return hit;
  }
  return null;
}

export function validateInterpolationConfig(cfg) {
  const errors = [];
  if (!cfg || typeof cfg !== "object") return { ok: false, errors: ["interpolation config must be an object"] };
  if (!Number.isInteger(cfg.bufferDelay_ms) || cfg.bufferDelay_ms < 20 || cfg.bufferDelay_ms > 300) {
    errors.push("bufferDelay_ms must be integer in [20, 300]");
  }
  if (!Number.isInteger(cfg.maxExtrapolation_ms) || cfg.maxExtrapolation_ms < 0 || cfg.maxExtrapolation_ms > 500) {
    errors.push("maxExtrapolation_ms must be integer in [0, 500]");
  }
  if (!isFiniteNumber(cfg.snapThreshold_m) || cfg.snapThreshold_m <= 0 || cfg.snapThreshold_m > 10) {
    errors.push("snapThreshold_m must be in (0, 10]");
  }
  if (!isFiniteNumber(cfg.correctionSmoothing_s) || cfg.correctionSmoothing_s < 0.02 || cfg.correctionSmoothing_s > 0.5) {
    errors.push("correctionSmoothing_s must be in [0.02, 0.5]");
  }
  if (!isFiniteNumber(cfg.minPlayerSeparation_m) || cfg.minPlayerSeparation_m < 0 || cfg.minPlayerSeparation_m > 2.0) {
    errors.push("minPlayerSeparation_m must be in [0, 2.0]");
  }
  return { ok: errors.length === 0, errors };
}

export function validateVisitorIdPolicy(policy, visitorIds = []) {
  const errors = [];
  let fault = null;
  if (!policy || typeof policy !== "object") {
    return { ok: false, fault: "invalid-visitor-id-policy", errors: ["visitorIdPolicy must be an object"] };
  }
  if (policy.exposesHardwareOrDeviceId !== false) {
    fault = "unconsented-permanent-id-correlation";
    errors.push("exposesHardwareOrDeviceId must be false");
  }
  const consentGranted = policy.permanentCorrelationConsent?.granted === true;
  if (policy.mode === "consented-persistent") {
    if (
      !consentGranted ||
      typeof policy.permanentCorrelationConsent?.consentRef !== "string" ||
      !policy.permanentCorrelationConsent.consentRef ||
      typeof policy.permanentCorrelationConsent?.expiresAt !== "string" ||
      !policy.permanentCorrelationConsent.expiresAt
    ) {
      fault = "unconsented-permanent-id-correlation";
      errors.push("consented-persistent requires granted consent, consentRef, and expiresAt");
    }
  } else if (policy.mode === "ephemeral-session" || policy.mode === "pairwise-world-pseudonym") {
    if (policy.exposesGlobalAccountId !== false) {
      fault = "unconsented-permanent-id-correlation";
      errors.push(`${policy.mode} forbids exposesGlobalAccountId=true`);
    }
    if (policy.rotatesOnWorldCrossing !== true) {
      fault = "unconsented-permanent-id-correlation";
      errors.push(`${policy.mode} requires rotatesOnWorldCrossing=true`);
    }
  } else {
    fault = "invalid-visitor-id-policy";
    errors.push(`unknown visitorIdPolicy mode '${policy.mode}'`);
  }

  for (const id of visitorIds) {
    if (typeof id !== "string" || id.length < 3 || id.length > 120) {
      errors.push(`invalid visitor id '${String(id)}'`);
      continue;
    }
    const lower = id.toLowerCase();
    if (HARDWARE_ID_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
      fault = "unconsented-permanent-id-correlation";
      errors.push(`hardware/device identifier '${id}' is strictly forbidden`);
    }
    if (!consentGranted && GLOBAL_ACCOUNT_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
      fault = "unconsented-permanent-id-correlation";
      errors.push(`global account identifier '${id}' cannot be exposed without permanentCorrelationConsent`);
    }
  }
  return { ok: errors.length === 0, fault, errors };
}

export function validatePoseSnapshot(snapshot) {
  const errors = [];
  let fault = null;
  if (!snapshot || typeof snapshot !== "object") {
    return { ok: false, fault: "invalid-pose-snapshot", errors: ["poseSnapshot must be an object"] };
  }
  const handleHit = scanForbiddenHandles(snapshot, "poseSnapshot");
  if (handleHit) {
    return { ok: false, fault: "forbidden-handle-leak", errors: [`forbidden handle at ${handleHit}`] };
  }
  if (snapshot.payloadSchema !== POSE_SNAPSHOT_SCHEMA) {
    errors.push(`payloadSchema must be '${POSE_SNAPSHOT_SCHEMA}'`);
  }
  if (snapshot.frameKind !== "keyframe" && snapshot.frameKind !== "delta") {
    errors.push(`invalid frameKind '${snapshot.frameKind}'`);
  }
  if (!isFiniteNumber(snapshot.capturedAt_ms) || snapshot.capturedAt_ms < 0) {
    errors.push("capturedAt_ms must be non-negative finite number");
  }
  const expectedRep = BODY_KIND_TO_SCENE_REP[snapshot.bodyKind];
  if (!expectedRep) {
    fault = "representation-mismatch";
    errors.push(`unknown bodyKind '${snapshot.bodyKind}'`);
  } else if (snapshot.sceneRepresentation !== expectedRep) {
    fault = "representation-mismatch";
    errors.push(`bodyKind '${snapshot.bodyKind}' requires sceneRepresentation '${expectedRep}', got '${snapshot.sceneRepresentation}'`);
  }
  if (!JOINT_SUBSET_SET.has(snapshot.jointSubsetMode)) {
    errors.push(`invalid jointSubsetMode '${snapshot.jointSubsetMode}'`);
  }
  if (snapshot.bodyKind === "ragdoll-splat-body") {
    if (snapshot.jointSubsetMode !== "ragdoll-proxies") {
      fault = fault || "representation-mismatch";
      errors.push("ragdoll-splat-body requires jointSubsetMode 'ragdoll-proxies'");
    }
    const proxies = snapshot.proxyTransforms;
    if (!proxies || typeof proxies !== "object" || Object.keys(proxies).length === 0) {
      fault = fault || "representation-mismatch";
      errors.push("ragdoll-splat-body requires non-empty proxyTransforms");
    } else {
      for (const [proxyId, entry] of Object.entries(proxies)) {
        if (!entry || typeof entry !== "object") {
          errors.push(`proxyTransforms.${proxyId} must be an object`);
          continue;
        }
        if (!VRM_ROLE_SET.has(entry.role) && !PROXY_ROLE_SET.has(entry.role)) {
          errors.push(`proxyTransforms.${proxyId}.role '${entry.role}' invalid`);
        }
        if (!isFiniteVec3(entry.position_m)) {
          fault = "non-finite-pose-quaternion";
          errors.push(`proxyTransforms.${proxyId}.position_m must be finite vec3`);
        }
        if (!isUnitQuat(entry.rotation)) {
          fault = "non-finite-pose-quaternion";
          errors.push(`proxyTransforms.${proxyId}.rotation must be finite unit quaternion`);
        }
        if (!isFinitePositiveVec3(entry.scale)) {
          fault = "non-finite-pose-quaternion";
          errors.push(`proxyTransforms.${proxyId}.scale must be positive finite vec3`);
        }
      }
    }
  }
  const root = snapshot.root;
  if (!root || typeof root !== "object") {
    errors.push("root must be an object");
  } else {
    if (!isFiniteVec3(root.position_m) || !isFiniteVec3(root.velocity_mps)) {
      fault = "non-finite-pose-quaternion";
      errors.push("root position_m and velocity_mps must be finite vec3");
    }
    if (!isFiniteNumber(root.yaw_rad) || !isFiniteNumber(root.turnRate_radps)) {
      fault = "non-finite-pose-quaternion";
      errors.push("root yaw_rad and turnRate_radps must be finite numbers");
    }
    if (typeof root.grounded !== "boolean") errors.push("root.grounded must be boolean");
    if (!GAIT_KINDS.includes(root.gait)) errors.push(`invalid root.gait '${root.gait}'`);
    if (!JUMP_PHASES.includes(root.jumpPhase)) errors.push(`invalid root.jumpPhase '${root.jumpPhase}'`);
    if (!POSTURE_KINDS.includes(root.posture)) errors.push(`invalid root.posture '${root.posture}'`);
  }
  if (snapshot.jointLocalRotations !== undefined) {
    if (!snapshot.jointLocalRotations || typeof snapshot.jointLocalRotations !== "object") {
      errors.push("jointLocalRotations must be an object");
    } else {
      for (const [role, q] of Object.entries(snapshot.jointLocalRotations)) {
        if (!VRM_ROLE_SET.has(role)) errors.push(`unknown joint role '${role}'`);
        if (!isUnitQuat(q)) {
          fault = "non-finite-pose-quaternion";
          errors.push(`jointLocalRotations.${role} must be finite unit quaternion`);
        }
      }
    }
  }
  const qMeta = snapshot.quantizationApplied;
  if (!qMeta || typeof qMeta !== "object") {
    errors.push("quantizationApplied required");
  } else {
    if (!isFiniteNumber(qMeta.positionResolution_mm) || qMeta.positionResolution_mm < 0.1 || qMeta.positionResolution_mm > 50) {
      errors.push("quantizationApplied.positionResolution_mm out of range [0.1, 50]");
    }
    if (!QUAT_ENCODINGS.includes(qMeta.quaternionEncoding)) {
      errors.push(`invalid quantizationApplied.quaternionEncoding '${qMeta.quaternionEncoding}'`);
    }
    if (!Number.isInteger(qMeta.encodedBytes) || qMeta.encodedBytes < 1 || qMeta.encodedBytes > 4096) {
      errors.push("quantizationApplied.encodedBytes must be integer in [1, 4096]");
    }
  }
  return { ok: errors.length === 0, fault, errors };
}

export function validateExpressionDelta(delta) {
  const errors = [];
  if (!delta || typeof delta !== "object") {
    return { ok: false, fault: "invalid-expression-delta", errors: ["expressionDelta must be an object"] };
  }
  const handleHit = scanForbiddenHandles(delta, "expressionDelta");
  if (handleHit) {
    return { ok: false, fault: "forbidden-handle-leak", errors: [`forbidden handle at ${handleHit}`] };
  }
  if (delta.schemaRef !== EXPRESSION_SCHEMA) errors.push(`schemaRef must be '${EXPRESSION_SCHEMA}'`);
  if (!isFiniteNumber(delta.capturedAt_ms) || delta.capturedAt_ms < 0) errors.push("capturedAt_ms must be non-negative finite number");
  if (delta.expressionWeightBits !== 7 && delta.expressionWeightBits !== 8) {
    errors.push("expressionWeightBits must be 7 or 8");
  }
  if (!Number.isInteger(delta.encodedBytes) || delta.encodedBytes < 1 || delta.encodedBytes > 512) {
    errors.push("encodedBytes must be integer in [1, 512]");
  }
  if (delta.presetWeights !== undefined) {
    if (!delta.presetWeights || typeof delta.presetWeights !== "object") errors.push("presetWeights must be an object");
    else {
      for (const [k, v] of Object.entries(delta.presetWeights)) {
        if (!PRESET_SET.has(k)) errors.push(`unknown preset '${k}'`);
        if (!isFiniteNumber(v) || v < 0 || v > 1) errors.push(`presetWeights.${k} must be in [0, 1]`);
      }
    }
  }
  if (delta.visemeWeights !== undefined) {
    if (!delta.visemeWeights || typeof delta.visemeWeights !== "object") errors.push("visemeWeights must be an object");
    else {
      for (const [k, v] of Object.entries(delta.visemeWeights)) {
        if (!VISEME_SET.has(k)) errors.push(`unknown viseme '${k}'`);
        if (!isFiniteNumber(v) || v < 0 || v > 1) errors.push(`visemeWeights.${k} must be in [0, 1]`);
      }
    }
  }
  if (delta.lookAt !== undefined) {
    const la = delta.lookAt;
    if (!la || typeof la !== "object") errors.push("lookAt must be an object");
    else {
      if (!isFiniteNumber(la.yaw_deg) || la.yaw_deg < -90 || la.yaw_deg > 90) errors.push("lookAt.yaw_deg out of [-90, 90]");
      if (!isFiniteNumber(la.pitch_deg) || la.pitch_deg < -60 || la.pitch_deg > 60) errors.push("lookAt.pitch_deg out of [-60, 60]");
    }
  }
  return { ok: errors.length === 0, fault: errors.length ? "invalid-expression-delta" : null, errors };
}

export function buildPresenceCapabilities({ sessionMode = "live-world", transportMode = "world-server-ws", webRtcEnabled = false } = {}) {
  const isLocalPreview = sessionMode === "local-preview";
  const usesBroadcast = transportMode === "broadcast-channel-local-preview";
  if (isLocalPreview || usesBroadcast) {
    return {
      worldServerWebSocket: {
        status: transportMode === "world-server-ws" ? "supported" : "limited",
        level: isLocalPreview ? "not-used-in-local-preview" : "available",
        reason: isLocalPreview ? "Local preview runs isolated single-machine tab sync without a live world-server session" : undefined,
      },
      webRtcDataChannel: {
        status: "unavailable",
        level: "local-preview-only",
        reason: "Direct peer data channels are disabled in local-preview mode",
      },
      broadcastChannelLocalPreview: {
        status: isLocalPreview ? "supported" : "unavailable",
        level: isLocalPreview ? "single-machine-tabs" : "quarantined",
        reason: isLocalPreview ? undefined : "Same-browser preview channel is quarantined strictly inside sessionMode local-preview",
      },
      liveMultiMachine: {
        status: "unavailable",
        level: "single-machine-only",
        reason: "Same-browser local-preview transport never reaches remote machines; connect with sessionMode live-world and world-server-ws for multi-user sync",
      },
    };
  }
  return {
    worldServerWebSocket: { status: "supported", level: "authoritative-relay" },
    webRtcDataChannel: webRtcEnabled
      ? { status: "supported", level: "optional-unreliable-fastpath" }
      : { status: "limited", level: "fallback-to-ws", reason: "No direct peer data channel negotiated; world-server /presence relay active" },
    broadcastChannelLocalPreview: {
      status: "unavailable",
      level: "quarantined",
      reason: "Same-browser preview channel is disabled during live-world sessions",
    },
    liveMultiMachine: { status: "supported", level: "world-server-ws" },
  };
}
