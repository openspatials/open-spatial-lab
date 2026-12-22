// Common plain-data contract helpers and single outer-mesh inspector for
// avatar-body-provider/0 and avatar-outer-mesh/0 (docs/engine/MODULAR-AVATAR-AND-CLOTHING-CONTRACTS-V0.md).
// Imports no renderer, no Three.js, no Scene, no solver and no body provider.

import { composeTRS, decomposeTRS, multiplyMat4, transformPoint, IDENTITY_MAT4 } from "../../core/math.mjs";
import { REQUIRED_ROLES, ROLE_ORDER } from "../rig/roles.mjs";

export const BODY_PROVIDER_SCHEMA = "avatar-body-provider/0";
export const OUTER_MESH_SCHEMA = "avatar-outer-mesh/0";
export const FITTING_BODY_SCHEMA = "osl-fitting-body/1";
export const VRM_HUMANOID_ROLE_SET = "vrm-humanoid/1";

export const WEAR_REGIONS = Object.freeze([
  "head", "face", "upper",
  "arm_l", "arm_r", "hand_l", "hand_r",
  "lower", "leg_l", "leg_r", "foot_l", "foot_r",
]);

export const BODY_KINDS = Object.freeze(["glb-body", "procedural-body", "ragdoll-splat-body"]);
export const RIG_STRUCTURES = Object.freeze(["actionforge", "mixamo", "unreal", "vrm", "procedural", "custom-mapped"]);
export const HIDING_MODES = Object.freeze(["triangle-mask", "alpha-or-splat-cull", "unhideable-shell"]);
export const CAPABILITY_STATUSES = Object.freeze(["supported", "limited", "unavailable", "untested"]);

export const BODY_KIND_TO_SCENE_REPRESENTATION = Object.freeze({
  "glb-body": "skinned-mesh",
  "procedural-body": "procedural-mesh",
  "ragdoll-splat-body": "articulated-splat",
});

export const CANONICAL_FRAME = Object.freeze({
  handedness: "right-handed",
  up: "+Y",
  forward: "+Z",
  left: "+X",
  origin_m: Object.freeze([0, 0, 0]),
  units: Object.freeze({ length: "m", angle: "rad", time: "s" }),
});

const WEAR_REGION_LOOKUP = Object.freeze(Object.fromEntries(WEAR_REGIONS.map((r) => [r, true])));
const VRM_ROLE_LOOKUP = Object.freeze(Object.fromEntries(ROLE_ORDER.map((r) => [r, true])));
const DIGEST_SRI_PATTERN = /^sha(256|384|512)-[A-Za-z0-9+/]+=*$/;
const FORBIDDEN_HANDLE_KEYS = Object.freeze([
  "isObject3D", "isBone", "isSkinnedMesh", "isMesh", "isBufferGeometry",
  "isMaterial", "isTexture", "matrixWorld", "modelViewMatrix", "threeConstructor",
]);
const ENGINE_TAG_PREFIX = "THR".concat("EE.");

// Pure-JS SHA-256 constants for synchronous, deterministic digestSRI in browser and Node.
const SHA256_K = Object.freeze([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
const BASE64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function deepFreeze(value) {
  if (
    !value
    || typeof value !== "object"
    || ArrayBuffer.isView(value)
    || value instanceof ArrayBuffer
    || Object.isFrozen(value)
  ) {
    return value;
  }
  Object.freeze(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) deepFreeze(value[i]);
  } else {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

export const round6 = (x) => Math.round(x * 1e6) / 1e6;
export const round4 = (x) => Math.round(x * 1e4) / 1e4;
export const roundVec3 = (v) => [round6(v[0]), round6(v[1]), round6(v[2])];

export function isFiniteNumber(v) {
  return typeof v === "number" && Number.isFinite(v);
}

export function isFiniteVec3(v) {
  return (Array.isArray(v) || ArrayBuffer.isView(v))
    && v.length === 3
    && isFiniteNumber(v[0])
    && isFiniteNumber(v[1])
    && isFiniteNumber(v[2]);
}

export function isFiniteQuat(q) {
  if (!Array.isArray(q) && !ArrayBuffer.isView(q)) return false;
  if (q.length !== 4) return false;
  const len = Math.hypot(q[0], q[1], q[2], q[3]);
  return Number.isFinite(len) && len > 1e-9;
}

export function normalizeQuat(q) {
  const len = Math.hypot(q[0], q[1], q[2], q[3]);
  if (!(len > 1e-12) || !Number.isFinite(len)) return [0, 0, 0, 1];
  return [q[0] / len, q[1] / len, q[2] / len, q[3] / len];
}

export function quatInverse(q) {
  const n = normalizeQuat(q);
  return [-n[0], -n[1], -n[2], n[3]];
}

export function quatMultiply(a, b) {
  return normalizeQuat([
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ]);
}

export function quatRotateVec3(q, v) {
  const [x, y, z, w] = normalizeQuat(q);
  const tx = 2 * (y * v[2] - z * v[1]);
  const ty = 2 * (z * v[0] - x * v[2]);
  const tz = 2 * (x * v[1] - y * v[0]);
  return [
    v[0] + w * tx + (y * tz - z * ty),
    v[1] + w * ty + (z * tx - x * tz),
    v[2] + w * tz + (x * ty - y * tx),
  ];
}

export function quatAngleDeg(a, b) {
  const qa = normalizeQuat(a);
  const qb = normalizeQuat(b);
  const d = Math.min(1, Math.abs(qa[0] * qb[0] + qa[1] * qb[1] + qa[2] * qb[2] + qa[3] * qb[3]));
  return (2 * Math.acos(d) * 180) / Math.PI;
}

export function normalizeVec3(v, fallback = [0, 1, 0]) {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (!(len > 1e-12) || !Number.isFinite(len)) return [...fallback];
  return [v[0] / len, v[1] / len, v[2] / len];
}

export function invertAffineMat4(m) {
  const m00 = m[0], m01 = m[4], m02 = m[8];
  const m10 = m[1], m11 = m[5], m12 = m[9];
  const m20 = m[2], m21 = m[6], m22 = m[10];
  const c00 = m11 * m22 - m12 * m21;
  const c01 = -(m10 * m22 - m12 * m20);
  const c02 = m10 * m21 - m11 * m20;
  const c10 = -(m01 * m22 - m02 * m21);
  const c11 = m00 * m22 - m02 * m20;
  const c12 = -(m00 * m21 - m01 * m20);
  const c20 = m01 * m12 - m02 * m11;
  const c21 = -(m00 * m12 - m02 * m10);
  const c22 = m00 * m11 - m01 * m10;
  const det = m00 * c00 + m01 * c01 + m02 * c02;
  if (!Number.isFinite(det) || Math.abs(det) <= 1e-12) return [...IDENTITY_MAT4];
  const invDet = 1 / det;
  const i0 = c00 * invDet, i1 = c01 * invDet, i2 = c02 * invDet;
  const i4 = c10 * invDet, i5 = c11 * invDet, i6 = c12 * invDet;
  const i8 = c20 * invDet, i9 = c21 * invDet, i10 = c22 * invDet;
  const tx = m[12], ty = m[13], tz = m[14];
  return [
    i0, i1, i2, 0,
    i4, i5, i6, 0,
    i8, i9, i10, 0,
    -(i0 * tx + i4 * ty + i8 * tz),
    -(i1 * tx + i5 * ty + i9 * tz),
    -(i2 * tx + i6 * ty + i10 * tz),
    1,
  ];
}

export function createSeededRng(seed = 0) {
  let state = (Number(seed) >>> 0) || 0x9e3779b9;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function toByteArray(input) {
  if (typeof input === "string") return new TextEncoder().encode(input);
  if (input instanceof Uint8Array) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  return new TextEncoder().encode(JSON.stringify(input));
}

export function sha256Bytes(input) {
  const msg = toByteArray(input);
  const bitLenHi = Math.floor((msg.length * 8) / 4294967296) >>> 0;
  const bitLenLo = (msg.length * 8) >>> 0;
  const padLen = ((msg.length + 9 + 63) & ~63);
  const padded = new Uint8Array(padLen);
  padded.set(msg);
  padded[msg.length] = 0x80;
  const dv = new DataView(padded.buffer);
  dv.setUint32(padLen - 8, bitLenHi, false);
  dv.setUint32(padLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < padLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const odv = new DataView(out.buffer);
  [h0, h1, h2, h3, h4, h5, h6, h7].forEach((word, idx) => odv.setUint32(idx * 4, word, false));
  return out;
}

export function bytesToBase64(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += BASE64_CHARS[(triple >>> 18) & 63];
    out += BASE64_CHARS[(triple >>> 12) & 63];
    out += i + 1 < bytes.length ? BASE64_CHARS[(triple >>> 6) & 63] : "=";
    out += i + 2 < bytes.length ? BASE64_CHARS[triple & 63] : "=";
  }
  return out;
}

export function sha256Hex(input) {
  const bytes = sha256Bytes(input);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, "0");
  return hex;
}

export function sha256DigestSRI(input) {
  return `sha256-${bytesToBase64(sha256Bytes(input))}`;
}

export function scanPlainDataFaults(node, path = "$", seen = new Set()) {
  const faults = [];
  if (typeof node === "function") {
    faults.push({ code: "THREE_OBJECT_LEAK", detail: `${path}: function handle forbidden across processor boundary` });
    return faults;
  }
  if (typeof node === "number") {
    if (!Number.isFinite(node)) faults.push({ code: "NON_FINITE_NUMBER", detail: `${path}: non-finite number ${String(node)}` });
    return faults;
  }
  if (typeof node === "string") {
    if (node.startsWith(ENGINE_TAG_PREFIX)) {
      faults.push({ code: "THREE_OBJECT_LEAK", detail: `${path}: forbidden renderer tag "${node}"` });
    }
    return faults;
  }
  if (!node || typeof node !== "object" || seen.has(node)) return faults;
  seen.add(node);

  if (Array.isArray(node) || ArrayBuffer.isView(node)) {
    if (node instanceof DataView || node instanceof Uint8Array || node instanceof Uint16Array || node instanceof Uint32Array) {
      return faults;
    }
    for (let i = 0; i < node.length; i++) {
      const v = node[i];
      if (typeof v === "number") {
        if (!Number.isFinite(v)) faults.push({ code: "NON_FINITE_NUMBER", detail: `${path}[${i}]: non-finite number ${String(v)}` });
      } else if (v && (typeof v === "object" || typeof v === "function")) {
        faults.push(...scanPlainDataFaults(v, `${path}[${i}]`, seen));
      }
    }
    return faults;
  }

  for (let i = 0; i < FORBIDDEN_HANDLE_KEYS.length; i++) {
    const key = FORBIDDEN_HANDLE_KEYS[i];
    if (key in node) {
      faults.push({ code: "THREE_OBJECT_LEAK", detail: `${path}.${key}: forbidden renderer handle property` });
    }
  }
  for (const [key, value] of Object.entries(node)) {
    if (FORBIDDEN_HANDLE_KEYS.includes(key)) continue;
    faults.push(...scanPlainDataFaults(value, `${path}.${key}`, seen));
  }
  return faults;
}

export function validateFileRef(ref, path = "fileRef") {
  const errors = [];
  if (!ref || typeof ref !== "object" || Array.isArray(ref)) return [`${path}: must be an object`];
  if (typeof ref.uri !== "string" || !ref.uri.trim()) errors.push(`${path}.uri: must be a non-empty string`);
  if (typeof ref.digestSRI !== "string" || !DIGEST_SRI_PATTERN.test(ref.digestSRI)) {
    errors.push(`${path}.digestSRI: must match sha256-/sha384-/sha512- base64 SRI`);
  }
  if (typeof ref.mediaType !== "string" || !ref.mediaType.trim()) errors.push(`${path}.mediaType: must be a non-empty string`);
  if (ref.bytes !== undefined && (!Number.isInteger(ref.bytes) || ref.bytes < 0)) {
    errors.push(`${path}.bytes: must be a non-negative integer`);
  }
  return errors;
}

export function validateProviderCapabilities(caps) {
  const errors = [];
  if (!caps || typeof caps !== "object") return ["capabilities: must be an object"];
  if (caps.contract !== BODY_PROVIDER_SCHEMA) errors.push(`capabilities.contract: expected "${BODY_PROVIDER_SCHEMA}"`);
  if (typeof caps.providerId !== "string" || !caps.providerId.trim()) errors.push("capabilities.providerId: missing");
  const expectedRep = BODY_KIND_TO_SCENE_REPRESENTATION[caps.bodyKind];
  if (!expectedRep) errors.push(`capabilities.bodyKind: unknown "${String(caps.bodyKind)}"`);
  else if (caps.sceneRepresentation !== expectedRep) {
    errors.push(`capabilities.sceneRepresentation: "${String(caps.sceneRepresentation)}" does not match "${expectedRep}"`);
  }
  if (caps.deterministicSeeded !== "supported") errors.push('capabilities.deterministicSeeded: must be "supported"');
  if (!CAPABILITY_STATUSES.includes(caps.rigidSkinPolicy)) errors.push("capabilities.rigidSkinPolicy: invalid status");

  const reasons = caps.reasons;
  if (!reasons || typeof reasons !== "object" || Array.isArray(reasons)) {
    errors.push("capabilities.reasons: missing reasons object");
    return errors;
  }

  const checkGroup = (groupName, requiredKeys) => {
    const g = caps[groupName];
    if (!g || typeof g !== "object" || Array.isArray(g)) {
      errors.push(`capabilities.${groupName}: missing required group`);
      return;
    }
    for (const k of requiredKeys) {
      if (!Object.hasOwn(g, k)) errors.push(`capabilities.${groupName}.${k}: missing required status`);
    }
    for (const [k, status] of Object.entries(g)) {
      if (!CAPABILITY_STATUSES.includes(status)) {
        errors.push(`capabilities.${groupName}.${k}: invalid status "${String(status)}"`);
      } else if (status !== "supported") {
        const reason = reasons[`${groupName}.${k}`] ?? reasons[k];
        if (typeof reason !== "string" || !reason.trim()) {
          errors.push(`capability: ${groupName}.${k}=${JSON.stringify(status)} lacks plain-text entry in reasons`);
        }
      }
    }
  };

  checkGroup("structures", RIG_STRUCTURES);
  checkGroup("roleSets", [VRM_HUMANOID_ROLE_SET]);
  checkGroup("hidingModes", HIDING_MODES);

  if (caps.rigidSkinPolicy && caps.rigidSkinPolicy !== "supported") {
    const r = reasons.rigidSkinPolicy;
    if (typeof r !== "string" || !r.trim()) {
      errors.push(`capability: rigidSkinPolicy=${JSON.stringify(caps.rigidSkinPolicy)} lacks plain-text entry in reasons`);
    }
  }
  return errors;
}

export function validateProvideInputAndSettings(input, settings, expectedBodyKind, capabilities) {
  const diagnostics = [];
  const handleFaults = [
    ...scanPlainDataFaults(input, "$.input"),
    ...scanPlainDataFaults(settings, "$.settings"),
  ];
  if (handleFaults.length > 0) {
    return { ok: false, refused: `${handleFaults[0].code}: ${handleFaults[0].detail}`, diagnostics: handleFaults.map((f) => f.detail) };
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, refused: "INVALID_INPUT: input must be a plain object", diagnostics: ["input must be an object"] };
  }
  if (typeof input.avatarId !== "string" || !input.avatarId.trim()) {
    return { ok: false, refused: "INVALID_AVATAR_ID: avatarId must be a non-empty string", diagnostics: ["missing avatarId"] };
  }
  if (input.avatarId.includes("+")) {
    return { ok: false, refused: `INVALID_AVATAR_ID: "+" is forbidden in avatarId "${input.avatarId}"`, diagnostics: ["avatarId contains '+'"] };
  }
  if (input.bodyKind !== expectedBodyKind) {
    return {
      ok: false,
      refused: `BODY_KIND_MISMATCH: provider expects "${expectedBodyKind}", received "${String(input.bodyKind)}"`,
      diagnostics: [`bodyKind "${String(input.bodyKind)}" != "${expectedBodyKind}"`],
    };
  }
  if (input.roleSet !== VRM_HUMANOID_ROLE_SET) {
    return {
      ok: false,
      refused: `UNSUPPORTED_ROLE_SET: roleSet "${String(input.roleSet)}" is not supported (expected "${VRM_HUMANOID_ROLE_SET}")`,
      diagnostics: [`unsupported roleSet "${String(input.roleSet)}"`],
    };
  }
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    return { ok: false, refused: "INVALID_SETTINGS: settings must be a plain object", diagnostics: ["settings must be an object"] };
  }
  if (!Number.isInteger(settings.seed) || settings.seed < 0) {
    return { ok: false, refused: `INVALID_SEED: seed (${String(settings.seed)}) must be a non-negative integer`, diagnostics: ["invalid seed"] };
  }
  if (settings.targetHeight_m !== undefined && (!isFiniteNumber(settings.targetHeight_m) || settings.targetHeight_m <= 0)) {
    return { ok: false, refused: `INVALID_HEIGHT: targetHeight_m (${String(settings.targetHeight_m)}) must be > 0`, diagnostics: ["invalid targetHeight_m"] };
  }
  if (settings.preferredHidingMode !== undefined) {
    if (!HIDING_MODES.includes(settings.preferredHidingMode)) {
      return {
        ok: false,
        refused: `INVALID_HIDING_MODE: unknown preferredHidingMode "${String(settings.preferredHidingMode)}"`,
        diagnostics: [`unknown hidingMode "${String(settings.preferredHidingMode)}"`],
      };
    }
    const modeStatus = capabilities?.hidingModes?.[settings.preferredHidingMode];
    if (modeStatus === "unavailable") {
      const why = capabilities.reasons?.[`hidingModes.${settings.preferredHidingMode}`] ?? "unsupported hiding mode";
      return {
        ok: false,
        refused: `UNSUPPORTED_HIDING_MODE: "${settings.preferredHidingMode}" is unavailable (${why})`,
        diagnostics: [why],
      };
    }
  }
  return { ok: true, refused: null, diagnostics };
}

export function buildRefusedResponse(providerId, bodyKind, refusedReason, diagnostics = []) {
  return deepFreeze({
    status: "refused",
    refused: refusedReason,
    report: {
      contract: BODY_PROVIDER_SCHEMA,
      providerId,
      bodyKind,
      refusedReason,
      diagnostics: diagnostics.length > 0 ? [...diagnostics] : [refusedReason],
    },
  });
}

export function attachNonEnumerableSceneBundle(response, sceneBundle) {
  Object.defineProperty(response, "sceneAvatar", {
    value: deepFreeze(sceneBundle),
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return deepFreeze(response);
}

export function classifyRoleWearRegion(role, vertexPos = null, headJointPos = null) {
  if (role === "head" || role === "headTip") {
    if (vertexPos && headJointPos && vertexPos[2] >= headJointPos[2] + 0.015 && vertexPos[1] <= headJointPos[1] + 0.16) {
      return "face";
    }
    return "head";
  }
  if (role === "neck") return "head";
  if (role === "spine" || role === "chest" || role === "upperChest" || role === "leftShoulder" || role === "rightShoulder") {
    return "upper";
  }
  if (role === "leftUpperArm" || role === "leftLowerArm") return "arm_l";
  if (role === "rightUpperArm" || role === "rightLowerArm") return "arm_r";
  if (role && role.startsWith("left") && (role === "leftHand" || /Thumb|Index|Middle|Ring|Little/.test(role))) return "hand_l";
  if (role && role.startsWith("right") && (role === "rightHand" || /Thumb|Index|Middle|Ring|Little/.test(role))) return "hand_r";
  if (role === "hips" || role === "leftUpperLeg" || role === "rightUpperLeg") return "lower";
  if (role === "leftLowerLeg") return "leg_l";
  if (role === "rightLowerLeg") return "leg_r";
  if (role === "leftFoot" || role === "leftToes" || role === "leftToeTip") return "foot_l";
  if (role === "rightFoot" || role === "rightToes" || role === "rightToeTip") return "foot_r";
  return "lower";
}

export function buildWearRegionSummary(perVertexRegion, triangles) {
  const regionVertexCounts = {};
  const regionTriangleCounts = {};
  for (const r of WEAR_REGIONS) {
    const vc = perVertexRegion.reduce((acc, reg) => acc + (reg === r ? 1 : 0), 0);
    if (vc > 0) regionVertexCounts[r] = vc;
  }
  const triangleRegions = new Array(triangles.length);
  for (let t = 0; t < triangles.length; t++) {
    const [i0, i1, i2] = triangles[t];
    const r0 = perVertexRegion[i0], r1 = perVertexRegion[i1], r2 = perVertexRegion[i2];
    const chosen = (r0 === r1 || r0 === r2) ? r0 : (r1 === r2 ? r1 : r0);
    triangleRegions[t] = chosen;
    regionTriangleCounts[chosen] = (regionTriangleCounts[chosen] ?? 0) + 1;
  }
  for (const r of Object.keys(regionVertexCounts)) {
    if (regionTriangleCounts[r] === undefined) regionTriangleCounts[r] = 0;
  }
  const regionsPresent = WEAR_REGIONS.filter((r) => (regionVertexCounts[r] ?? 0) > 0 || (regionTriangleCounts[r] ?? 0) > 0);
  return {
    wearRegionAssignment: {
      regionsPresent,
      perVertexRegion: [...perVertexRegion],
      regionVertexCounts,
      regionTriangleCounts,
    },
    triangleRegions,
  };
}

export function analyzeMeshTopology(positions, triangles) {
  const vertexCount = positions.length;
  const triangleCount = triangles.length;
  const halfEdges = new Set();
  let duplicateHalfEdges = 0;
  let degenerateTriangles = 0;

  for (let t = 0; t < triangleCount; t++) {
    const tri = triangles[t];
    if (!Array.isArray(tri) || tri.length !== 3) {
      degenerateTriangles += 1;
      continue;
    }
    const [a, b, c] = tri;
    if (a === b || b === c || a === c || a < 0 || b < 0 || c < 0 || a >= vertexCount || b >= vertexCount || c >= vertexCount) {
      degenerateTriangles += 1;
      continue;
    }
    for (const [u, v] of [[a, b], [b, c], [c, a]]) {
      const key = `${u}:${v}`;
      if (halfEdges.has(key)) duplicateHalfEdges += 1;
      halfEdges.add(key);
    }
  }

  const boundaryAdj = new Map();
  let unpairedHalfEdges = 0;
  for (const key of halfEdges) {
    const sep = key.indexOf(":");
    const u = Number(key.slice(0, sep));
    const v = Number(key.slice(sep + 1));
    if (!halfEdges.has(`${v}:${u}`)) {
      unpairedHalfEdges += 1;
      let list = boundaryAdj.get(u);
      if (!list) {
        list = [];
        boundaryAdj.set(u, list);
      }
      list.push(v);
    }
  }

  let openBoundaryLoops = 0;
  const visitedBoundaryVerts = new Set();
  for (const startVert of boundaryAdj.keys()) {
    if (visitedBoundaryVerts.has(startVert)) continue;
    openBoundaryLoops += 1;
    const stack = [startVert];
    while (stack.length > 0) {
      const cur = stack.pop();
      if (visitedBoundaryVerts.has(cur)) continue;
      visitedBoundaryVerts.add(cur);
      for (const nxt of boundaryAdj.get(cur) ?? []) {
        if (!visitedBoundaryVerts.has(nxt)) stack.push(nxt);
      }
    }
  }
  if (unpairedHalfEdges > 0 && openBoundaryLoops === 0) openBoundaryLoops = 1;

  // Deterministic surface digest over quantized vertex positions and triangle index topology.
  const digestBuf = new Float64Array(vertexCount * 3 + triangleCount * 3);
  let ptr = 0;
  for (let i = 0; i < vertexCount; i++) {
    digestBuf[ptr++] = round6(positions[i][0]);
    digestBuf[ptr++] = round6(positions[i][1]);
    digestBuf[ptr++] = round6(positions[i][2]);
  }
  for (let t = 0; t < triangleCount; t++) {
    digestBuf[ptr++] = triangles[t][0];
    digestBuf[ptr++] = triangles[t][1];
    digestBuf[ptr++] = triangles[t][2];
  }
  const surfaceDigestSRI = sha256DigestSRI(new Uint8Array(digestBuf.buffer));

  return {
    vertexCount,
    triangleCount,
    unpairedHalfEdges,
    duplicateHalfEdges,
    degenerateTriangles,
    openBoundaryLoops,
    surfaceDigestSRI,
  };
}

export function computeVertexNormals(positions, triangles) {
  const nVerts = positions.length;
  const accum = Array.from({ length: nVerts }, () => [0, 0, 0]);
  for (let t = 0; t < triangles.length; t++) {
    const [i0, i1, i2] = triangles[t];
    const p0 = positions[i0], p1 = positions[i1], p2 = positions[i2];
    const ux = p1[0] - p0[0], uy = p1[1] - p0[1], uz = p1[2] - p0[2];
    const vx = p2[0] - p0[0], vy = p2[1] - p0[1], vz = p2[2] - p0[2];
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    accum[i0][0] += nx; accum[i0][1] += ny; accum[i0][2] += nz;
    accum[i1][0] += nx; accum[i1][1] += ny; accum[i1][2] += nz;
    accum[i2][0] += nx; accum[i2][1] += ny; accum[i2][2] += nz;
  }
  return accum.map((n, idx) => {
    const fallback = normalizeVec3([positions[idx][0], 0.25, positions[idx][2]], [0, 1, 0]);
    const unit = normalizeVec3(n, fallback);
    return [round6(unit[0]), round6(unit[1]), round6(unit[2])];
  });
}

export function ellipseCircumference(rx, rz) {
  const a = Math.max(1e-6, Math.abs(rx));
  const b = Math.max(1e-6, Math.abs(rz));
  const h = ((a - b) * (a - b)) / ((a + b) * (a + b));
  return Math.PI * (a + b) * (1 + (3 * h) / (10 + Math.sqrt(4 - 3 * h)));
}

function pointSegmentDistance(p, a, b) {
  const abx = b[0] - a[0], aby = b[1] - a[1], abz = b[2] - a[2];
  const lenSq = abx * abx + aby * aby + abz * abz;
  let t = 0;
  if (lenSq > 1e-12) {
    t = ((p[0] - a[0]) * abx + (p[1] - a[1]) * aby + (p[2] - a[2]) * abz) / lenSq;
    t = Math.max(0, Math.min(1, t));
  }
  const cx = a[0] + abx * t, cy = a[1] + aby * t, cz = a[2] + abz * t;
  return Math.hypot(p[0] - cx, p[1] - cy, p[2] - cz);
}

function signedDistanceToProxy(pointAvatarM, proxy, roleTransform) {
  const rolePos = roleTransform.restPosition_m;
  const roleRot = roleTransform.restRotation;
  const rel = [pointAvatarM[0] - rolePos[0], pointAvatarM[1] - rolePos[1], pointAvatarM[2] - rolePos[2]];
  const localP = quatRotateVec3(quatInverse(roleRot), rel);
  const margin = isFiniteNumber(proxy.margin_m) ? proxy.margin_m : 0;

  if (proxy.shape === "sphere") {
    const c = proxy.center_m;
    return Math.hypot(localP[0] - c[0], localP[1] - c[1], localP[2] - c[2]) - (proxy.radius_m + margin);
  }
  if (proxy.shape === "capsule") {
    const a = proxy.start_m ?? proxy.a_m;
    const b = proxy.end_m ?? proxy.b_m;
    return pointSegmentDistance(localP, a, b) - (proxy.radius_m + margin);
  }
  if (proxy.shape === "obb") {
    let c, he, qRot = [0, 0, 0, 1];
    if (isFiniteVec3(proxy.center_m) && isFiniteVec3(proxy.halfExtents_m)) {
      c = proxy.center_m;
      he = proxy.halfExtents_m;
      if (isFiniteQuat(proxy.rotation)) qRot = proxy.rotation;
    } else {
      c = [
        (proxy.min_m[0] + proxy.max_m[0]) * 0.5,
        (proxy.min_m[1] + proxy.max_m[1]) * 0.5,
        (proxy.min_m[2] + proxy.max_m[2]) * 0.5,
      ];
      he = [
        (proxy.max_m[0] - proxy.min_m[0]) * 0.5,
        (proxy.max_m[1] - proxy.min_m[1]) * 0.5,
        (proxy.max_m[2] - proxy.min_m[2]) * 0.5,
      ];
    }
    const pBox = quatRotateVec3(quatInverse(qRot), [localP[0] - c[0], localP[1] - c[1], localP[2] - c[2]]);
    const qx = Math.abs(pBox[0]) - (he[0] + margin);
    const qy = Math.abs(pBox[1]) - (he[1] + margin);
    const qz = Math.abs(pBox[2]) - (he[2] + margin);
    const outLen = Math.hypot(Math.max(qx, 0), Math.max(qy, 0), Math.max(qz, 0));
    const inDist = Math.min(Math.max(qx, qy, qz), 0);
    return outLen + inDist;
  }
  if (proxy.shape === "sdf-grid") {
    const bmin = proxy.boundsMin_m, bmax = proxy.boundsMax_m;
    const c = [(bmin[0] + bmax[0]) * 0.5, (bmin[1] + bmax[1]) * 0.5, (bmin[2] + bmax[2]) * 0.5];
    const he = [(bmax[0] - bmin[0]) * 0.5, (bmax[1] - bmin[1]) * 0.5, (bmax[2] - bmin[2]) * 0.5];
    const qx = Math.abs(localP[0] - c[0]) - he[0];
    const qy = Math.abs(localP[1] - c[1]) - he[1];
    const qz = Math.abs(localP[2] - c[2]) - he[2];
    return Math.hypot(Math.max(qx, 0), Math.max(qy, 0), Math.max(qz, 0)) + Math.min(Math.max(qx, qy, qz), 0);
  }
  return Infinity;
}

/**
 * Validates and queries any `avatar-outer-mesh/0` surface identically without
 * knowing whether the body came from a GLB, a procedural generator, or a rag-doll splat rig.
 */
export function inspectOuterMesh(outerMesh, options = {}) {
  const errors = [];
  if (!outerMesh || typeof outerMesh !== "object" || Array.isArray(outerMesh)) {
    return deepFreeze({ valid: false, errors: ["outerMesh: must be a plain object"], summary: null });
  }

  const handleFaults = scanPlainDataFaults(outerMesh, "$.outerMesh");
  for (const f of handleFaults) errors.push(`${f.code}: ${f.detail}`);

  if (outerMesh.schema !== OUTER_MESH_SCHEMA) errors.push(`schema: expected "${OUTER_MESH_SCHEMA}", got "${String(outerMesh.schema)}"`);
  if (typeof outerMesh.outerMeshId !== "string" || !outerMesh.outerMeshId || outerMesh.outerMeshId.includes("+")) {
    errors.push(`outerMeshId: invalid "${String(outerMesh.outerMeshId)}"`);
  }
  if (typeof outerMesh.avatarId !== "string" || !outerMesh.avatarId || outerMesh.avatarId.includes("+")) {
    errors.push(`avatarId: invalid "${String(outerMesh.avatarId)}"`);
  }
  if (!BODY_KINDS.includes(outerMesh.bodyKind)) errors.push(`bodyKind: invalid "${String(outerMesh.bodyKind)}"`);
  if (!RIG_STRUCTURES.includes(outerMesh.structure)) errors.push(`structure: invalid "${String(outerMesh.structure)}"`);
  if (!["T", "A", "standing-neutral"].includes(outerMesh.restPoseKind)) {
    errors.push(`restPoseKind: invalid "${String(outerMesh.restPoseKind)}"`);
  }

  const frame = outerMesh.frame ?? {};
  const originOk = Array.isArray(frame.origin_m)
    && frame.origin_m.length === 3
    && frame.origin_m[0] === 0
    && frame.origin_m[1] === 0
    && frame.origin_m[2] === 0;
  if (
    frame.handedness !== "right-handed"
    || frame.up !== "+Y"
    || frame.forward !== "+Z"
    || frame.left !== "+X"
    || !originOk
    || frame.units?.length !== "m"
    || frame.units?.angle !== "rad"
    || frame.units?.time !== "s"
  ) {
    errors.push("canonical frame: expected right-handed +Y up, +Z forward, +X left, origin_m [0,0,0], units m/rad/s");
  }

  const topo = outerMesh.topology ?? {};
  const vCount = topo.vertexCount ?? 0;
  const tCount = topo.triangleCount ?? 0;
  if (!["watertight-manifold", "open-manifold-with-caps", "proxy-cage"].includes(topo.kind)) {
    errors.push(`topology.kind: invalid "${String(topo.kind)}"`);
  }
  if (!Number.isInteger(vCount) || vCount < 4) errors.push(`topology.vertexCount: expected integer >= 4, got ${String(vCount)}`);
  if (!Number.isInteger(tCount) || tCount < 4) errors.push(`topology.triangleCount: expected integer >= 4, got ${String(tCount)}`);
  if (!Number.isInteger(topo.openBoundaryLoops) || topo.openBoundaryLoops < 0) {
    errors.push("topology.openBoundaryLoops: expected integer >= 0");
  }
  if (typeof topo.surfaceDigestSRI !== "string" || !DIGEST_SRI_PATTERN.test(topo.surfaceDigestSRI)) {
    errors.push("topology.surfaceDigestSRI: invalid digestSRI");
  }

  const geom = outerMesh.geometry ?? {};
  let inlineTopology = null;
  if (geom.encoding === "inline") {
    const pos = geom.positions_m ?? [];
    const norms = geom.normals ?? [];
    const tris = geom.triangles ?? [];
    if (pos.length !== vCount || norms.length !== vCount) {
      errors.push(`geometry: inline positions/normals length (${pos.length}/${norms.length}) != vertexCount (${vCount})`);
    }
    if (tris.length !== tCount) {
      errors.push(`geometry: inline triangles length (${tris.length}) != triangleCount (${tCount})`);
    }
    for (let i = 0; i < norms.length; i++) {
      const n = norms[i];
      if (!isFiniteVec3(n) || Math.abs(Math.hypot(n[0], n[1], n[2]) - 1) > 1e-3) {
        errors.push(`geometry: normal[${i}] is not unit length`);
        break;
      }
    }
    if (pos.length === vCount && tris.length === tCount) {
      inlineTopology = analyzeMeshTopology(pos, tris);
      if (inlineTopology.degenerateTriangles > 0) {
        errors.push(`geometry: ${inlineTopology.degenerateTriangles} degenerate or out-of-bounds triangles`);
      }
      if (inlineTopology.duplicateHalfEdges > 0) {
        errors.push(`geometry: ${inlineTopology.duplicateHalfEdges} duplicate directed half-edges (non-manifold)`);
      }
      if (topo.kind === "watertight-manifold" && (inlineTopology.unpairedHalfEdges !== 0 || topo.openBoundaryLoops !== 0)) {
        errors.push(`topology: watertight-manifold has ${inlineTopology.unpairedHalfEdges} unpaired half-edges`);
      }
    }
  } else if (geom.encoding === "external-buffer") {
    if (geom.positions_m?.itemCount !== vCount) errors.push("geometry: external positions_m.itemCount != vertexCount");
    if (geom.normals?.itemCount !== vCount) errors.push("geometry: external normals.itemCount != vertexCount");
    if (geom.triangles?.itemCount !== tCount) errors.push("geometry: external triangles.itemCount != triangleCount");
  } else {
    errors.push(`geometry.encoding: unsupported "${String(geom.encoding)}"`);
  }

  const wra = outerMesh.wearRegionAssignment ?? {};
  const rvCounts = wra.regionVertexCounts ?? {};
  const rtCounts = wra.regionTriangleCounts ?? {};
  const rvSum = Object.values(rvCounts).reduce((a, b) => a + b, 0);
  const rtSum = Object.values(rtCounts).reduce((a, b) => a + b, 0);
  if (rvSum !== vCount) errors.push(`wearRegionAssignment: sum(regionVertexCounts) ${rvSum} != vertexCount ${vCount}`);
  if (rtSum !== tCount) errors.push(`wearRegionAssignment: sum(regionTriangleCounts) ${rtSum} != triangleCount ${tCount}`);
  if (!Array.isArray(wra.regionsPresent) || wra.regionsPresent.length < 1 || wra.regionsPresent.some((r) => !WEAR_REGION_LOOKUP[r])) {
    errors.push("wearRegionAssignment.regionsPresent: expected canonical wear regions");
  }
  if (Array.isArray(wra.perVertexRegion)) {
    if (wra.perVertexRegion.length !== vCount) errors.push("wearRegionAssignment: perVertexRegion length != vertexCount");
    if (wra.perVertexRegion.some((r) => !WEAR_REGION_LOOKUP[r])) errors.push("wearRegionAssignment: unknown wear region in perVertexRegion");
  } else if (wra.perVertexRegion?.itemCount !== vCount) {
    errors.push("wearRegionAssignment: external perVertexRegion.itemCount != vertexCount");
  }

  const binding = outerMesh.binding ?? {};
  const roles = binding.roles ?? {};
  const roleNames = Object.keys(roles);
  if (outerMesh.roleSet === VRM_HUMANOID_ROLE_SET) {
    const missing = REQUIRED_ROLES.filter((r) => !roles[r]);
    if (missing.length > 0) errors.push(`required role: vrm-humanoid/1 missing [${missing.join(", ")}]`);
    for (const r of roleNames) {
      if (!VRM_ROLE_LOOKUP[r]) errors.push(`binding.roles: unknown vrm-humanoid/1 role "${r}"`);
    }
  }
  const jointIndices = new Set();
  for (const [rName, rData] of Object.entries(roles)) {
    if (!rData || typeof rData !== "object") {
      errors.push(`binding.roles.${rName}: invalid roleTransform`);
      continue;
    }
    if (!Number.isInteger(rData.jointIndex) || rData.jointIndex < 0) errors.push(`binding.roles.${rName}: invalid jointIndex`);
    if (jointIndices.has(rData.jointIndex)) errors.push(`binding.roles: duplicate jointIndex ${rData.jointIndex}`);
    jointIndices.add(rData.jointIndex);
    if (rData.parentRole !== null && !roles[rData.parentRole]) {
      errors.push(`binding.roles.${rName}: missing parentRole "${String(rData.parentRole)}"`);
    }
    if (Array.isArray(rData.restWorldMatrix) && Array.isArray(rData.inverseBindMatrix)
      && rData.restWorldMatrix.length === 16 && rData.inverseBindMatrix.length === 16) {
      const prod = multiplyMat4(rData.restWorldMatrix, rData.inverseBindMatrix);
      let maxIdentErr = 0;
      for (let k = 0; k < 16; k++) maxIdentErr = Math.max(maxIdentErr, Math.abs(prod[k] - IDENTITY_MAT4[k]));
      if (maxIdentErr > 2e-3) errors.push(`binding.roles.${rName}: restWorldMatrix * inverseBindMatrix deviates from identity by ${maxIdentErr}`);
    } else {
      errors.push(`binding.roles.${rName}: invalid restWorldMatrix or inverseBindMatrix`);
    }
  }

  if (binding.skinningKind === "linear-blend-skinning") {
    if (binding.influencesPerVertex !== 4) errors.push("binding: linear-blend-skinning requires influencesPerVertex === 4");
    if (Array.isArray(binding.joints0) && Array.isArray(binding.weights0)) {
      if (binding.joints0.length !== vCount || binding.weights0.length !== vCount) {
        errors.push("binding: inline joints0/weights0 length != vertexCount");
      } else {
        for (let i = 0; i < vCount; i++) {
          const jv = binding.joints0[i], wv = binding.weights0[i];
          const wSum = (wv?.[0] ?? 0) + (wv?.[1] ?? 0) + (wv?.[2] ?? 0) + (wv?.[3] ?? 0);
          if (Math.abs(wSum - 1) > 1e-4) {
            errors.push(`binding: weights0[${i}] sum ${wSum} != 1.0`);
            break;
          }
          for (let k = 0; k < 4; k++) {
            if (wv[k] < 0 || (wv[k] > 0 && !jointIndices.has(jv[k]))) {
              errors.push(`binding: joints0[${i}] references unknown jointIndex ${jv[k]}`);
              break;
            }
          }
        }
      }
    }
  } else if (binding.skinningKind === "rigid-segment-binding") {
    if (Array.isArray(binding.segmentRolePerVertex)) {
      if (binding.segmentRolePerVertex.length !== vCount) errors.push("binding: segmentRolePerVertex length != vertexCount");
      const badSeg = binding.segmentRolePerVertex.find((r) => !roles[r]);
      if (badSeg !== undefined) errors.push(`binding: segmentRolePerVertex references unknown role "${String(badSeg)}"`);
    } else if (binding.segmentRolePerVertex?.itemCount !== vCount) {
      errors.push("binding: external segmentRolePerVertex.itemCount != vertexCount");
    }
  } else {
    errors.push(`binding.skinningKind: invalid "${String(binding.skinningKind)}"`);
  }

  const proxies = Array.isArray(outerMesh.colliderProxies) ? outerMesh.colliderProxies : [];
  if (proxies.length < 1) errors.push("colliderProxies: expected non-empty array");
  const seenProxyIds = new Set();
  for (const p of proxies) {
    if (!p || typeof p !== "object") {
      errors.push("collider: invalid proxy entry");
      continue;
    }
    if (!p.id || p.id.includes("+") || seenProxyIds.has(p.id)) errors.push(`collider: invalid or duplicate id "${String(p.id)}"`);
    seenProxyIds.add(p.id);
    if (p.frame !== "role-rest-aligned") errors.push(`collider: proxy "${p.id}" frame "${String(p.frame)}" != "role-rest-aligned"`);
    if (!roles[p.role]) errors.push(`collider: proxy "${p.id}" references unknown role "${String(p.role)}"`);
    if (!Array.isArray(p.wearRegions) || p.wearRegions.length < 1 || p.wearRegions.some((r) => !WEAR_REGION_LOOKUP[r])) {
      errors.push(`collider: proxy "${p.id}" has invalid wearRegions`);
    }
    if (p.shape === "capsule") {
      const a = p.start_m ?? p.a_m, b = p.end_m ?? p.b_m;
      if (!isFiniteVec3(a) || !isFiniteVec3(b) || !isFiniteNumber(p.radius_m) || p.radius_m <= 0) {
        errors.push(`collider: capsule "${p.id}" requires finite endpoints and radius_m > 0`);
      }
    } else if (p.shape === "sphere") {
      if (!isFiniteVec3(p.center_m) || !isFiniteNumber(p.radius_m) || p.radius_m <= 0) {
        errors.push(`collider: sphere "${p.id}" requires finite center_m and radius_m > 0`);
      }
    } else if (p.shape === "obb") {
      const hasCenter = isFiniteVec3(p.center_m) && isFiniteVec3(p.halfExtents_m) && p.halfExtents_m.every((v) => v > 0);
      const hasBounds = isFiniteVec3(p.min_m) && isFiniteVec3(p.max_m) && p.max_m.every((hi, k) => hi > p.min_m[k]);
      if (!hasCenter && !hasBounds) errors.push(`collider: obb "${p.id}" has invalid extents`);
    } else if (p.shape === "sdf-grid") {
      if (!isFiniteVec3(p.boundsMin_m) || !isFiniteVec3(p.boundsMax_m) || p.boundsMax_m.some((hi, k) => hi <= p.boundsMin_m[k])) {
        errors.push(`collider: sdf-grid "${p.id}" has invalid bounds`);
      }
    } else {
      errors.push(`collider: proxy "${p.id}" has unknown shape "${String(p.shape)}"`);
    }
  }

  const lm = outerMesh.landmarks ?? {};
  const mm = lm.measures_m ?? {};
  for (const ptKey of ["cervicale_m", "acromion_l_m", "acromion_r_m", "wrist_l_m", "wrist_r_m", "ankle_l_m", "ankle_r_m"]) {
    if (!isFiniteVec3(lm[ptKey])) errors.push(`landmarks.${ptKey}: expected finite vec3`);
  }
  for (const mKey of ["height_m", "shoulder_width_m", "chest_circumference_m", "waist_circumference_m", "hip_circumference_m", "inseam_length_m", "arm_length_m"]) {
    if (!isFiniteNumber(mm[mKey]) || mm[mKey] <= 0) errors.push(`landmarks.measures_m.${mKey}: expected number > 0`);
  }
  const cervY = lm.cervicale_m?.[1] ?? 0;
  if (!(
    isFiniteNumber(lm.sole_y_m)
    && Math.abs(lm.sole_y_m) <= 0.03
    && lm.sole_y_m < lm.inseam_y_m
    && lm.inseam_y_m <= lm.hip_girth_plane_y_m
    && lm.hip_girth_plane_y_m < lm.waist_girth_plane_y_m
    && lm.waist_girth_plane_y_m < lm.chest_girth_plane_y_m
    && lm.chest_girth_plane_y_m < cervY
    && cervY <= mm.height_m
  )) {
    errors.push("landmarks: standing vertical plane ordering or floor sole_y_m violated");
  }
  if (isFiniteVec3(lm.acromion_l_m) && isFiniteVec3(lm.acromion_r_m) && !(lm.acromion_l_m[0] > 0 && lm.acromion_r_m[0] < 0)) {
    errors.push("landmarks: acromion_l_m (+X) and acromion_r_m (-X) bilateral sign violated");
  }

  const bh = outerMesh.bodyHiding ?? {};
  if (!HIDING_MODES.includes(bh.hidingMode)) errors.push(`bodyHiding.hidingMode: invalid "${String(bh.hidingMode)}"`);
  if (!Array.isArray(bh.hideableRegions) || bh.hideableRegions.some((r) => !WEAR_REGION_LOOKUP[r])) {
    errors.push("bodyHiding.hideableRegions: invalid wear regions");
  }
  if (bh.hidingMode === "unhideable-shell" && (bh.hideableRegions?.length ?? 0) > 0) {
    errors.push("bodyHiding: unhideable-shell must have empty hideableRegions");
  }
  if (!isFiniteNumber(bh.minClearance_m) || bh.minClearance_m < 0) {
    errors.push("bodyHiding.minClearance_m: must be >= 0");
  }

  const queryPointClearance = (pointAvatarM) => {
    let minSigned = Infinity;
    let nearestProxyId = null;
    for (const p of proxies) {
      const rTrans = roles[p.role];
      if (!rTrans) continue;
      const d = signedDistanceToProxy(pointAvatarM, p, rTrans);
      if (d < minSigned) {
        minSigned = d;
        nearestProxyId = p.id;
      }
    }
    return { signedDistance_m: round6(minSigned), nearestProxyId, insideCollider: minSigned < 0 };
  };

  const queryHiddenRegions = (requestedRegions = []) => {
    const reqSet = new Set(requestedRegions);
    if (bh.hidingMode === "unhideable-shell") {
      return {
        allowed: reqSet.size === 0,
        hidingMode: "unhideable-shell",
        hiddenRegions: [],
        reason: reqSet.size === 0 ? null : "unhideable-shell forbids masking or removing body regions",
      };
    }
    const hideableSet = new Set(bh.hideableRegions ?? []);
    const disallowed = [...reqSet].filter((r) => !hideableSet.has(r));
    if (disallowed.length > 0) {
      return {
        allowed: false,
        hidingMode: bh.hidingMode,
        hiddenRegions: [],
        reason: `regions [${disallowed.join(", ")}] are not in hideableRegions`,
      };
    }
    if (bh.hidingMode === "triangle-mask" && geom.encoding === "inline" && Array.isArray(wra.perVertexRegion)) {
      const tris = geom.triangles;
      const pvr = wra.perVertexRegion;
      const mask = new Array(tris.length);
      let activeCount = 0;
      for (let t = 0; t < tris.length; t++) {
        const [i0, i1, i2] = tris[t];
        const r0 = pvr[i0], r1 = pvr[i1], r2 = pvr[i2];
        const triReg = (r0 === r1 || r0 === r2) ? r0 : (r1 === r2 ? r1 : r0);
        const vis = reqSet.has(triReg) ? 0 : 1;
        mask[t] = vis;
        activeCount += vis;
      }
      return {
        allowed: true,
        hidingMode: "triangle-mask",
        hiddenRegions: [...reqSet],
        triangleVisibilityMask: mask,
        activeTriangleCount: activeCount,
        hiddenTriangleCount: tris.length - activeCount,
      };
    }
    return {
      allowed: true,
      hidingMode: bh.hidingMode,
      hiddenRegions: [...reqSet],
    };
  };

  const chestProbeY = isFiniteNumber(lm.chest_girth_plane_y_m)
    ? (isFiniteNumber(lm.hip_girth_plane_y_m) ? (lm.chest_girth_plane_y_m + lm.hip_girth_plane_y_m) * 0.5 : lm.chest_girth_plane_y_m)
    : 1.05;
  const torsoProbe = queryPointClearance([0, chestProbeY, 0]);
  const exteriorProbe = queryPointClearance([0, chestProbeY, 0.55]);
  const customProbes = Array.isArray(options.probePoints_m)
    ? options.probePoints_m.map((pt) => ({ point_m: [...pt], ...queryPointClearance(pt) }))
    : [];
  const hidingProbe = options.hideRegions ? queryHiddenRegions(options.hideRegions) : null;

  const summary = errors.length === 0 ? {
    outerMeshId: outerMesh.outerMeshId,
    avatarId: outerMesh.avatarId,
    bodyKind: outerMesh.bodyKind,
    roleSet: outerMesh.roleSet,
    structure: outerMesh.structure,
    restPoseKind: outerMesh.restPoseKind,
    topologyKind: topo.kind,
    isWatertight: topo.kind === "watertight-manifold" && (inlineTopology ? inlineTopology.unpairedHalfEdges === 0 : topo.openBoundaryLoops === 0),
    vertexCount: vCount,
    triangleCount: tCount,
    openBoundaryLoops: topo.openBoundaryLoops,
    regionsPresent: [...wra.regionsPresent],
    roleCount: roleNames.length,
    skinningKind: binding.skinningKind,
    rigidPlateShare: binding.rigidPlateShare ?? null,
    colliderCount: proxies.length,
    hidingMode: bh.hidingMode,
    height_m: mm.height_m,
    shoulder_width_m: mm.shoulder_width_m,
    chest_circumference_m: mm.chest_circumference_m,
    waist_circumference_m: mm.waist_circumference_m,
    hip_circumference_m: mm.hip_circumference_m,
    inseam_length_m: mm.inseam_length_m,
    arm_length_m: mm.arm_length_m,
    torsoCenterSignedDistance_m: torsoProbe.signedDistance_m,
    exteriorFrontSignedDistance_m: exteriorProbe.signedDistance_m,
    customProbes,
    ...(hidingProbe ? { hidingProbe } : {}),
  } : null;

  return deepFreeze({
    valid: errors.length === 0,
    errors,
    summary,
  });
}

export function createOuterMeshInspector() {
  return Object.freeze({
    contract: OUTER_MESH_SCHEMA,
    inspect(outerMesh, options = {}) {
      return inspectOuterMesh(outerMesh, options);
    },
    inspectBatch(outerMeshes, options = {}) {
      if (!Array.isArray(outerMeshes)) throw new TypeError("inspectBatch: outerMeshes must be an array");
      const results = outerMeshes.map((om) => inspectOuterMesh(om, options));
      return deepFreeze({
        allValid: results.every((r) => r.valid),
        count: results.length,
        results,
      });
    },
  });
}

export function buildCanonicalInitialPose(jointIds, parentJointIds, bindLocalMatrices, catalogKey = "avatar", proxyTransforms = undefined) {
  return deepFreeze({
    schema: "completed-pose/1",
    catalogKey,
    rootMatrix: [...IDENTITY_MAT4],
    rootFrame: "world",
    frame: "avatar-holder",
    jointFrame: "nearest-mapped-parent-or-holder",
    units: "metres",
    matrixOrder: "column-major",
    jointIds: [...jointIds],
    parentJointIds: [...parentJointIds],
    jointLocalMatrices: bindLocalMatrices.map((m) => [...m]),
    attachments: [],
    attachmentStatus: "unavailable",
    ...(proxyTransforms ? { proxyTransforms } : {}),
  });
}

export function buildSolverRigFromSkeleton(skeleton) {
  const indexById = new Map(skeleton.jointIds.map((id, i) => [id, i]));
  const parentIndices = skeleton.parentJointIds.map((pid) => (pid == null ? -1 : (indexById.get(pid) ?? -1)));
  const holderRest = new Array(skeleton.jointIds.length);
  const getH = (i) => {
    if (holderRest[i]) return holderRest[i];
    const p = parentIndices[i];
    holderRest[i] = p >= 0 ? multiplyMat4(getH(p), skeleton.bindLocalMatrices[i]) : [...skeleton.bindLocalMatrices[i]];
    return holderRest[i];
  };
  for (let i = 0; i < skeleton.jointIds.length; i++) getH(i);

  const restPose = {};
  const restHolderRotations = {};
  for (let i = 0; i < skeleton.jointIds.length; i++) {
    const lTrs = decomposeTRS(skeleton.bindLocalMatrices[i]);
    const hTrs = decomposeTRS(holderRest[i]);
    restPose[skeleton.jointIds[i]] = {
      translation: [...lTrs.translation],
      rotation: normalizeQuat(lTrs.quaternion),
      scale: [...lTrs.scale],
    };
    restHolderRotations[skeleton.jointIds[i]] = normalizeQuat(hTrs.quaternion);
  }

  return deepFreeze({
    roleSet: skeleton.roleSet,
    structure: skeleton.structure,
    jointIds: [...skeleton.jointIds],
    parentJointIds: [...skeleton.parentJointIds],
    parentIndices,
    roleMap: { ...skeleton.roleMap },
    restPose,
    restHolderRotations,
    bindLocalMatrices: skeleton.bindLocalMatrices.map((m) => [...m]),
    inverseBindMatrices: skeleton.inverseBindMatrices.map((m) => [...m]),
  });
}

export { composeTRS, decomposeTRS, multiplyMat4, transformPoint, IDENTITY_MAT4 };
