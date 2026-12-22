// Portable Avatar Facial Expressions & 15-Viseme Lipsync Solver ("avatar-expression/1").
// Runs at Stage 4 ("secondary-deformation", solverId: "expr.face-mixer") of animation-solver-pipeline/1
// coordinated with Stage 2 ("ik.look-at"), driving all 3 modular body representations cleanly behind
// avatar-outer-mesh/0: glb-body (skinned-mesh morph targets / bone-jaw), procedural-body (stylized
// procedural morph channels), and ragdoll-splat-body (articulated-splat facial cage + expression envelope).
// Zero Three.js, DOM, XR, clock, random, network, or peer body-provider imports.

import { decomposeTRS } from "../../core/math.mjs";
import {
  isFiniteNumber,
  isFiniteVec3,
  isFiniteQuat,
  normalizeQuat,
  scanCommonInvariants,
  validateRigDescriptor,
  validateOuterMeshView,
  cloneAuthorityMask,
  deepFreeze,
} from "./pipeline.mjs";

export const AVATAR_EXPRESSION_SCHEMA = "avatar-expression/1";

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

export const ARKIT_52_CHANNELS = Object.freeze([
  "browDownLeft", "browDownRight", "browInnerUp", "browOuterUpLeft", "browOuterUpRight",
  "cheekPuff", "cheekSquintLeft", "cheekSquintRight",
  "eyeBlinkLeft", "eyeBlinkRight", "eyeLookDownLeft", "eyeLookDownRight",
  "eyeLookInLeft", "eyeLookInRight", "eyeLookOutLeft", "eyeLookOutRight",
  "eyeLookUpLeft", "eyeLookUpRight", "eyeSquintLeft", "eyeSquintRight",
  "eyeWideLeft", "eyeWideRight",
  "jawForward", "jawLeft", "jawOpen", "jawRight",
  "mouthClose", "mouthDimpleLeft", "mouthDimpleRight", "mouthFrownLeft", "mouthFrownRight",
  "mouthFunnel", "mouthLeft", "mouthLowerDownLeft", "mouthLowerDownRight",
  "mouthPressLeft", "mouthPressRight", "mouthPucker", "mouthRight",
  "mouthRollLower", "mouthRollUpper", "mouthShrugLower", "mouthShrugUpper",
  "mouthSmileLeft", "mouthSmileRight", "mouthStretchLeft", "mouthStretchRight",
  "mouthUpperUpLeft", "mouthUpperUpRight",
  "noseSneerLeft", "noseSneerRight",
  "tongueOut",
]);

export const EXPRESSION_MORPH_NAMES = Object.freeze([
  "Fcl_ALL_Neutral",
  "Fcl_ALL_Joy",
  "Fcl_ALL_Angry",
  "Fcl_ALL_Sorrow",
  "Fcl_ALL_Fun",
  "Fcl_ALL_Surprised",
  "Fcl_EYE_Close",
  "Fcl_EYE_Close_L",
  "Fcl_EYE_Close_R",
  "Fcl_MTH_A",
  "Fcl_MTH_I",
  "Fcl_MTH_U",
  "Fcl_MTH_E",
  "Fcl_MTH_O",
]);

export const SPLAT_CAGE_MORPH_NAMES = Object.freeze([
  "cage_happy",
  "cage_blink",
  "cage_jaw_open",
  "cage_mouth_narrow",
]);

export const DEFAULT_VISEME_MAP = deepFreeze({
  standard: "oculus-openxr-15",
  maxJawOpen_rad: 0.35,
  channels: {
    sil: { vrmVowelFallback: {}, jawOpenRatio: 0.0 },
    PP: { vrmVowelFallback: {}, jawOpenRatio: 0.0 },
    FF: { vrmVowelFallback: { ih: 0.25, ou: 0.15 }, jawOpenRatio: 0.15 },
    TH: { vrmVowelFallback: { ih: 0.35, aa: 0.2 }, jawOpenRatio: 0.25 },
    DD: { vrmVowelFallback: { ih: 0.4, ee: 0.2 }, jawOpenRatio: 0.3 },
    kk: { vrmVowelFallback: { ih: 0.3, aa: 0.35 }, jawOpenRatio: 0.35 },
    CH: { vrmVowelFallback: { ou: 0.45, ih: 0.3 }, jawOpenRatio: 0.3 },
    SS: { vrmVowelFallback: { ih: 0.5, ee: 0.25 }, jawOpenRatio: 0.15 },
    nn: { vrmVowelFallback: { ih: 0.35, ee: 0.15 }, jawOpenRatio: 0.2 },
    RR: { vrmVowelFallback: { ou: 0.35, ih: 0.3 }, jawOpenRatio: 0.3 },
    aa: { vrmVowelFallback: { aa: 1.0 }, jawOpenRatio: 0.9 },
    E: { vrmVowelFallback: { ee: 0.85, aa: 0.15 }, jawOpenRatio: 0.55 },
    I: { vrmVowelFallback: { ih: 0.9, ee: 0.1 }, jawOpenRatio: 0.35 },
    O: { vrmVowelFallback: { oh: 1.0 }, jawOpenRatio: 0.7 },
    U: { vrmVowelFallback: { ou: 1.0 }, jawOpenRatio: 0.4 },
  },
});

const BODY_KIND_TO_SCENE_REP = Object.freeze({
  "glb-body": "skinned-mesh",
  "procedural-body": "procedural-mesh",
  "ragdoll-splat-body": "articulated-splat",
});

const SUPPORTED_BODY_KINDS = Object.freeze(["glb-body", "procedural-body", "ragdoll-splat-body"]);
const PRESET_SET = Object.freeze(Object.fromEntries(CANONICAL_18_PRESETS.map((p) => [p, true])));
const VISEME_SET = Object.freeze(Object.fromEntries(CANONICAL_15_VISEMES.map((v) => [v, true])));
const ARKIT_SET = Object.freeze(Object.fromEntries(ARKIT_52_CHANNELS.map((c) => [c, true])));
const EMOTION_PRESETS = Object.freeze(["neutral", "happy", "angry", "sad", "relaxed", "surprised"]);
const BLINK_PRESETS = Object.freeze(["blink", "blinkLeft", "blinkRight"]);
const GAZE_PRESETS = Object.freeze(["lookUp", "lookDown", "lookLeft", "lookRight"]);
const VOWEL_PRESETS = Object.freeze(["aa", "ih", "ou", "ee", "oh"]);
const VALID_OVERRIDE_MODES = Object.freeze(["none", "blend", "block"]);
const VALID_FALLBACK_MODES = Object.freeze(["morph-targets", "bone-jaw", "splat-cage"]);
const VALID_LOOKAT_MODES = Object.freeze(["bone", "expression", "hybrid-bone-and-morph"]);
const VALID_BONE_FALLBACK_ROLES = Object.freeze(["head", "neck", "jaw", "leftEye", "rightEye"]);
const ARKIT_CONSENT_TOKEN = "sensor.face.blendshapes.derived";

const PRESET_TO_VRM_MORPH = Object.freeze({
  neutral: "Fcl_ALL_Neutral",
  happy: "Fcl_ALL_Joy",
  angry: "Fcl_ALL_Angry",
  sad: "Fcl_ALL_Sorrow",
  relaxed: "Fcl_ALL_Fun",
  surprised: "Fcl_ALL_Surprised",
  blink: "Fcl_EYE_Close",
  blinkLeft: "Fcl_EYE_Close_L",
  blinkRight: "Fcl_EYE_Close_R",
  aa: "Fcl_MTH_A",
  ih: "Fcl_MTH_I",
  ou: "Fcl_MTH_U",
  ee: "Fcl_MTH_E",
  oh: "Fcl_MTH_O",
});

const round6 = (x) => Math.round(x * 1e6) / 1e6;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const isPlainObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v) && !ArrayBuffer.isView(v);

function axisAngleQuat(axis, angleRad) {
  const half = angleRad * 0.5;
  const s = Math.sin(half);
  return normalizeQuat([axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(half)]).map(round6);
}

/**
 * Deterministic grapheme-to-15-viseme lipsync timeline generator for spoken text ("say" intents).
 * Emits a timed sequence of normalized 15-viseme segments with smooth phoneme transitions.
 */
export function textToVisemeTimeline(text, options = {}) {
  const clean = String(text ?? "").trim().toLowerCase();
  const phonemeDurationS = isFiniteNumber(options.phonemeDuration_s) && options.phonemeDuration_s > 0.02
    ? options.phonemeDuration_s
    : 0.11;
  const segments = [];
  let cursorS = 0;

  const pushSeg = (viseme, dur, peak = 0.92) => {
    segments.push({
      viseme: VISEME_SET[viseme] ? viseme : "sil",
      start_s: round6(cursorS),
      end_s: round6(cursorS + dur),
      peak: round6(clamp(peak, 0, 1)),
    });
    cursorS += dur;
  };

  if (!clean) {
    pushSeg("sil", phonemeDurationS, 0);
    return deepFreeze({ text: "", duration_s: round6(cursorS), segments });
  }

  pushSeg("sil", phonemeDurationS * 0.4, 0);
  let i = 0;
  while (i < clean.length) {
    const ch = clean[i];
    const two = clean.slice(i, i + 2);
    if (/\s/.test(ch)) {
      pushSeg("sil", phonemeDurationS * 0.55, 0);
      i += 1;
      continue;
    }
    if (two === "th") { pushSeg("TH", phonemeDurationS * 0.95); i += 2; continue; }
    if (two === "ch" || two === "sh") { pushSeg("CH", phonemeDurationS * 0.95); i += 2; continue; }
    if (two === "ng") { pushSeg("nn", phonemeDurationS * 0.85); i += 2; continue; }
    if (two === "oo" || two === "ou") { pushSeg("U", phonemeDurationS * 1.15); i += 2; continue; }
    if (two === "ee" || two === "ea") { pushSeg("I", phonemeDurationS * 1.1); i += 2; continue; }
    if (two === "oh" || two === "oa") { pushSeg("O", phonemeDurationS * 1.15); i += 2; continue; }

    if (ch === "p" || ch === "b" || ch === "m") pushSeg("PP", phonemeDurationS * 0.85);
    else if (ch === "f" || ch === "v") pushSeg("FF", phonemeDurationS * 0.85);
    else if (ch === "t" || ch === "d") pushSeg("DD", phonemeDurationS * 0.8);
    else if (ch === "k" || ch === "g" || ch === "c" || ch === "q") pushSeg("kk", phonemeDurationS * 0.85);
    else if (ch === "j") pushSeg("CH", phonemeDurationS * 0.9);
    else if (ch === "s" || ch === "z" || ch === "x") pushSeg("SS", phonemeDurationS * 0.9);
    else if (ch === "n") pushSeg("nn", phonemeDurationS * 0.8);
    else if (ch === "r" || ch === "l" || ch === "w") pushSeg("RR", phonemeDurationS * 0.85);
    else if (ch === "a") pushSeg("aa", phonemeDurationS * 1.2);
    else if (ch === "e") pushSeg("E", phonemeDurationS * 1.05);
    else if (ch === "i" || ch === "y") pushSeg("I", phonemeDurationS * 1.05);
    else if (ch === "o") pushSeg("O", phonemeDurationS * 1.2);
    else if (ch === "u") pushSeg("U", phonemeDurationS * 1.1);
    else if (ch === "h") pushSeg("aa", phonemeDurationS * 0.65, 0.45);
    i += 1;
  }
  pushSeg("sil", phonemeDurationS * 0.5, 0);

  return deepFreeze({
    text: String(text ?? ""),
    duration_s: round6(cursorS),
    segments,
  });
}

/**
 * Samples a normalized 15-viseme distribution (sum <= 1.0) at `time_s` with co-articulation crossfade.
 */
export function sampleVisemeTimeline(timeline, timeS, { loop = false } = {}) {
  if (!timeline || !Array.isArray(timeline.segments) || timeline.segments.length === 0 || !(timeline.duration_s > 0)) {
    return { sil: 1.0 };
  }
  const t = loop
    ? ((timeS % timeline.duration_s) + timeline.duration_s) % timeline.duration_s
    : clamp(timeS, 0, timeline.duration_s);

  let idx = timeline.segments.findIndex((s) => t >= s.start_s && t <= s.end_s);
  if (idx < 0) idx = timeline.segments.length - 1;
  const cur = timeline.segments[idx];
  const dur = Math.max(1e-4, cur.end_s - cur.start_s);
  const u = clamp((t - cur.start_s) / dur, 0, 1);

  const out = {};
  const addWeight = (v, w) => {
    if (w <= 1e-4) return;
    out[v] = round6((out[v] ?? 0) + w);
  };

  if (cur.viseme === "sil") {
    addWeight("sil", 1.0);
  } else {
    const blendZone = 0.25;
    if (u > 1 - blendZone && idx + 1 < timeline.segments.length) {
      const next = timeline.segments[idx + 1];
      const alpha = (u - (1 - blendZone)) / blendZone;
      addWeight(cur.viseme, cur.peak * (1 - alpha));
      if (next.viseme !== "sil") addWeight(next.viseme, next.peak * alpha);
    } else {
      addWeight(cur.viseme, cur.peak);
    }
  }

  let sum = 0;
  for (const w of Object.values(out)) sum += w;
  if (sum > 1.0) {
    for (const k of Object.keys(out)) out[k] = round6(out[k] / sum);
  }
  return out;
}

/**
 * Computes head/face anchor coordinates strictly from avatar-outer-mesh/0 (provider-blind).
 */
function inferHeadFaceAnchor(outerMesh) {
  const headRole = outerMesh?.binding?.roles?.head;
  const heightM = outerMesh?.landmarks?.measures_m?.height_m ?? 1.72;
  const neckPos = outerMesh?.binding?.roles?.neck?.restPosition_m ?? outerMesh?.landmarks?.cervicale_m ?? [0, heightM * 0.84, 0];
  const headBase = headRole?.restPosition_m ?? [0, heightM * 0.87, 0];

  const faceVerts = [];
  const positions = outerMesh?.geometry?.positions_m;
  const pvr = outerMesh?.wearRegionAssignment?.perVertexRegion;
  if (Array.isArray(positions) && Array.isArray(pvr) && positions.length === pvr.length) {
    for (let i = 0; i < positions.length; i++) {
      if (pvr[i] === "face") faceVerts.push(positions[i]);
    }
  }

  let minY = Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  let minX = Infinity;
  let maxX = -Infinity;
  for (const p of faceVerts) {
    if (p[0] < minX) minX = p[0];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] < minY) minY = p[1];
    if (p[1] > maxY) maxY = p[1];
    if (p[2] > maxZ) maxZ = p[2];
  }

  const headH = Math.max(0.16, heightM - headBase[1]);
  const faceMinY = Number.isFinite(minY) ? minY : headBase[1] + headH * 0.08;
  const faceMaxY = Number.isFinite(maxY) ? maxY : heightM - headH * 0.12;
  const faceSpanY = Math.max(0.08, faceMaxY - faceMinY);
  const faceHalfW = Number.isFinite(maxX) && Number.isFinite(minX) ? Math.max(0.055, (maxX - minX) * 0.5) : 0.075;
  const faceFrontZ = Number.isFinite(maxZ) ? maxZ : headBase[2] + 0.095;

  return {
    headBase,
    neckPos,
    heightM,
    faceMinY,
    faceMaxY,
    faceSpanY,
    faceHalfW,
    faceFrontZ,
    mouthCenter: [0, faceMinY + faceSpanY * 0.28, faceFrontZ],
    eyeCenterY: faceMinY + faceSpanY * 0.66,
    browCenterY: faceMinY + faceSpanY * 0.78,
    cheekCenterY: faceMinY + faceSpanY * 0.48,
  };
}

/**
 * Generates deterministic relative facial morph targets on any mesh geometry asset using ONLY
 * avatar-outer-mesh/0 head/face coordinates (provider-blind).
 */
function buildSyntheticMorphTarget(name, positionsFlat, anchor, amplitudeScale = 1.0) {
  const vCount = Math.floor(positionsFlat.length / 3);
  const deltaPos = new Array(3 * vCount).fill(0);
  const deltaNorm = new Array(3 * vCount).fill(0);
  const s = amplitudeScale;
  const { mouthCenter, eyeCenterY, browCenterY, cheekCenterY, faceHalfW, faceSpanY, faceFrontZ, headBase } = anchor;

  for (let v = 0; v < vCount; v++) {
    const x = positionsFlat[3 * v];
    const y = positionsFlat[3 * v + 1];
    const z = positionsFlat[3 * v + 2];

    if (y < headBase[1] - 0.03 || z < headBase[2] + 0.005) continue;
    const frontFactor = clamp((z - (headBase[2] + 0.005)) / Math.max(0.03, faceFrontZ - headBase[2]), 0, 1);
    if (frontFactor <= 0) continue;

    const absX = Math.abs(x);
    const signX = x >= 0 ? 1 : -1;
    const mouthDist = Math.hypot((x - mouthCenter[0]) / (faceHalfW * 0.62), (y - mouthCenter[1]) / (faceSpanY * 0.24));
    const lowerLipW = Math.exp(-Math.pow(mouthDist, 2)) * (y <= mouthCenter[1] + faceSpanY * 0.08 ? 1 : 0.25) * frontFactor;
    const mouthCornerW = Math.exp(-Math.pow((absX - faceHalfW * 0.34) / (faceHalfW * 0.28), 2) - Math.pow((y - mouthCenter[1]) / (faceSpanY * 0.2), 2)) * frontFactor;
    const cheekW = Math.exp(-Math.pow((absX - faceHalfW * 0.45) / (faceHalfW * 0.35), 2) - Math.pow((y - cheekCenterY) / (faceSpanY * 0.22), 2)) * frontFactor;
    const eyeW = Math.exp(-Math.pow((absX - faceHalfW * 0.34) / (faceHalfW * 0.28), 2) - Math.pow((y - eyeCenterY) / (faceSpanY * 0.14), 2)) * frontFactor;
    const eyeLeftW = x >= 0 ? eyeW : 0;
    const eyeRightW = x <= 0 ? eyeW : 0;
    const browW = Math.exp(-Math.pow((absX - faceHalfW * 0.30) / (faceHalfW * 0.35), 2) - Math.pow((y - browCenterY) / (faceSpanY * 0.15), 2)) * frontFactor;
    const innerBrowW = Math.exp(-Math.pow(absX / (faceHalfW * 0.26), 2) - Math.pow((y - browCenterY) / (faceSpanY * 0.15), 2)) * frontFactor;

    let dx = 0;
    let dy = 0;
    let dz = 0;

    if (name === "Fcl_ALL_Joy" || name === "expr_happy" || name === "cage_happy") {
      dx = signX * (0.011 * mouthCornerW + 0.008 * cheekW) * s;
      dy = (0.014 * mouthCornerW + 0.008 * cheekW - 0.004 * eyeW) * s;
      dz = (0.010 * cheekW + 0.006 * mouthCornerW) * s;
    } else if (name === "Fcl_ALL_Angry" || name === "expr_angry") {
      dx = -signX * 0.009 * browW * s;
      dy = (-0.015 * innerBrowW - 0.007 * browW - 0.006 * mouthCornerW) * s;
      dz = (0.012 * browW - 0.004 * lowerLipW) * s;
    } else if (name === "Fcl_ALL_Sorrow" || name === "expr_sad") {
      dx = -signX * 0.004 * mouthCornerW * s;
      dy = (0.012 * innerBrowW - 0.013 * mouthCornerW) * s;
      dz = (-0.005 * mouthCornerW + 0.004 * innerBrowW) * s;
    } else if (name === "Fcl_ALL_Fun" || name === "expr_relaxed") {
      dx = signX * 0.007 * mouthCornerW * s;
      dy = (0.007 * mouthCornerW - 0.005 * eyeW) * s;
      dz = 0.006 * cheekW * s;
    } else if (name === "Fcl_ALL_Surprised" || name === "expr_surprised") {
      dy = (0.016 * browW + 0.009 * eyeW - 0.016 * lowerLipW) * s;
      dz = (0.008 * browW + 0.009 * lowerLipW) * s;
    } else if (name === "Fcl_EYE_Close" || name === "expr_blink" || name === "cage_blink") {
      dy = -0.012 * eyeW * (y >= eyeCenterY ? 1 : -0.4) * s;
      dz = 0.005 * eyeW * s;
    } else if (name === "Fcl_EYE_Close_L") {
      dy = -0.012 * eyeLeftW * (y >= eyeCenterY ? 1 : -0.4) * s;
      dz = 0.005 * eyeLeftW * s;
    } else if (name === "Fcl_EYE_Close_R") {
      dy = -0.012 * eyeRightW * (y >= eyeCenterY ? 1 : -0.4) * s;
      dz = 0.005 * eyeRightW * s;
    } else if (name === "Fcl_MTH_A" || name === "expr_aa" || name === "cage_jaw_open") {
      dy = -0.026 * lowerLipW * s;
      dz = 0.012 * lowerLipW * s;
    } else if (name === "Fcl_MTH_I" || name === "expr_ih") {
      dx = signX * 0.014 * mouthCornerW * s;
      dy = -0.009 * lowerLipW * s;
      dz = 0.005 * mouthCornerW * s;
    } else if (name === "Fcl_MTH_U" || name === "expr_ou" || name === "cage_mouth_narrow") {
      dx = -signX * 0.015 * mouthCornerW * s;
      dy = -0.011 * lowerLipW * s;
      dz = 0.018 * (lowerLipW + mouthCornerW * 0.5) * s;
    } else if (name === "Fcl_MTH_E" || name === "expr_ee") {
      dx = signX * 0.012 * mouthCornerW * s;
      dy = -0.015 * lowerLipW * s;
      dz = 0.008 * lowerLipW * s;
    } else if (name === "Fcl_MTH_O" || name === "expr_oh") {
      dx = -signX * 0.010 * mouthCornerW * s;
      dy = -0.021 * lowerLipW * s;
      dz = 0.016 * lowerLipW * s;
    }

    deltaPos[3 * v] = round6(dx);
    deltaPos[3 * v + 1] = round6(dy);
    deltaPos[3 * v + 2] = round6(dz);
  }

  return { name, POSITION: deltaPos, NORMAL: deltaNorm };
}

function buildPresetTable(morphTargetNames, fallbackMode, options = {}) {
  const nameToIdx = new Map(morphTargetNames.map((n, idx) => [n, idx]));
  const findTarget = (candidates) => {
    for (const c of candidates) {
      if (nameToIdx.has(c)) return { targetName: c, targetIndex: nameToIdx.get(c) };
    }
    return null;
  };

  if (fallbackMode === "splat-cage") {
    const cageHappy = findTarget(["cage_happy"]);
    const cageBlink = findTarget(["cage_blink"]);
    const cageJaw = findTarget(["cage_jaw_open"]);
    const cageNarrow = findTarget(["cage_mouth_narrow"]);
    return {
      neutral: { group: "emotion", isBinary: false, overrideBlink: "none", overrideLookAt: "none", overrideMouth: "none" },
      happy: {
        group: "emotion",
        isBinary: false,
        mutuallyExclusive: true,
        overrideBlink: "none",
        overrideLookAt: "none",
        overrideMouth: "none",
        ...(cageHappy ? { morphBinds: [{ ...cageHappy, weight: 1.0 }] } : {}),
      },
      angry: {
        group: "emotion",
        isBinary: false,
        mutuallyExclusive: true,
        overrideBlink: "none",
        overrideLookAt: "none",
        overrideMouth: "none",
        ...(cageNarrow ? { morphBinds: [{ ...cageNarrow, weight: 0.45 }] } : {}),
      },
      sad: {
        group: "emotion",
        isBinary: false,
        mutuallyExclusive: true,
        overrideBlink: "none",
        overrideLookAt: "none",
        overrideMouth: "none",
        ...(cageBlink ? { morphBinds: [{ ...cageBlink, weight: 0.35 }] } : {}),
      },
      relaxed: {
        group: "emotion",
        isBinary: false,
        mutuallyExclusive: false,
        overrideBlink: "none",
        overrideLookAt: "none",
        overrideMouth: "none",
        ...(cageHappy ? { morphBinds: [{ ...cageHappy, weight: 0.5 }] } : {}),
      },
      surprised: {
        group: "emotion",
        isBinary: false,
        mutuallyExclusive: true,
        overrideBlink: "block",
        overrideLookAt: "none",
        overrideMouth: "none",
        ...(cageJaw ? { morphBinds: [{ ...cageJaw, weight: 0.65 }] } : {}),
      },
      blink: {
        group: "blink",
        isBinary: options.binaryBlink === true,
        overrideBlink: "none",
        overrideLookAt: "none",
        overrideMouth: "none",
        ...(cageBlink ? { morphBinds: [{ ...cageBlink, weight: 1.0 }] } : {}),
      },
      aa: {
        group: "mouth-vowel",
        isBinary: false,
        overrideBlink: "none",
        overrideLookAt: "none",
        overrideMouth: "none",
        ...(cageJaw ? { morphBinds: [{ ...cageJaw, weight: 0.9 }] } : {}),
      },
      ih: {
        group: "mouth-vowel",
        isBinary: false,
        overrideBlink: "none",
        overrideLookAt: "none",
        overrideMouth: "none",
        ...(cageJaw ? { morphBinds: [{ ...cageJaw, weight: 0.35 }] } : {}),
      },
      ou: {
        group: "mouth-vowel",
        isBinary: false,
        overrideBlink: "none",
        overrideLookAt: "none",
        overrideMouth: "none",
        ...(cageJaw && cageNarrow
          ? { morphBinds: [{ ...cageJaw, weight: 0.4 }, { ...cageNarrow, weight: 0.8 }] }
          : {}),
      },
      ee: {
        group: "mouth-vowel",
        isBinary: false,
        overrideBlink: "none",
        overrideLookAt: "none",
        overrideMouth: "none",
        ...(cageJaw ? { morphBinds: [{ ...cageJaw, weight: 0.55 }] } : {}),
      },
      oh: {
        group: "mouth-vowel",
        isBinary: false,
        overrideBlink: "none",
        overrideLookAt: "none",
        overrideMouth: "none",
        ...(cageJaw && cageNarrow
          ? { morphBinds: [{ ...cageJaw, weight: 0.7 }, { ...cageNarrow, weight: 0.55 }] }
          : {}),
      },
    };
  }

  const bindOne = (candidates, weight = 1.0) => {
    const hit = findTarget(candidates);
    return hit ? { morphBinds: [{ ...hit, weight }] } : {};
  };

  return {
    neutral: {
      group: "emotion",
      isBinary: false,
      mutuallyExclusive: false,
      overrideBlink: "none",
      overrideLookAt: "none",
      overrideMouth: "none",
      ...bindOne(["Fcl_ALL_Neutral", "neutral"]),
    },
    happy: {
      group: "emotion",
      isBinary: options.binaryEmotion === true,
      mutuallyExclusive: true,
      overrideBlink: options.happyOverrideBlink ?? "blend",
      overrideLookAt: "none",
      overrideMouth: options.happyOverrideMouth ?? "blend",
      ...bindOne(["Fcl_ALL_Joy", "expr_happy", "happy", "mouthSmile"]),
    },
    angry: {
      group: "emotion",
      isBinary: options.binaryEmotion === true,
      mutuallyExclusive: true,
      overrideBlink: "none",
      overrideLookAt: "none",
      overrideMouth: "none",
      ...bindOne(["Fcl_ALL_Angry", "expr_angry", "angry"]),
    },
    sad: {
      group: "emotion",
      isBinary: options.binaryEmotion === true,
      mutuallyExclusive: true,
      overrideBlink: "none",
      overrideLookAt: "none",
      overrideMouth: "none",
      ...bindOne(["Fcl_ALL_Sorrow", "expr_sad", "sad"]),
    },
    relaxed: {
      group: "emotion",
      isBinary: false,
      mutuallyExclusive: false,
      overrideBlink: "none",
      overrideLookAt: "none",
      overrideMouth: "none",
      ...bindOne(["Fcl_ALL_Fun", "expr_relaxed", "relaxed"]),
    },
    surprised: {
      group: "emotion",
      isBinary: options.binaryEmotion === true,
      mutuallyExclusive: true,
      overrideBlink: "block",
      overrideLookAt: "none",
      overrideMouth: "none",
      ...bindOne(["Fcl_ALL_Surprised", "expr_surprised", "surprised"]),
    },
    blink: {
      group: "blink",
      isBinary: options.binaryBlink === true,
      overrideBlink: "none",
      overrideLookAt: "none",
      overrideMouth: "none",
      ...bindOne(["Fcl_EYE_Close", "expr_blink", "blink"]),
    },
    blinkLeft: {
      group: "blink",
      isBinary: options.binaryBlink === true,
      overrideBlink: "none",
      overrideLookAt: "none",
      overrideMouth: "none",
      ...bindOne(["Fcl_EYE_Close_L", "expr_blink", "blinkLeft"]),
    },
    blinkRight: {
      group: "blink",
      isBinary: options.binaryBlink === true,
      overrideBlink: "none",
      overrideLookAt: "none",
      overrideMouth: "none",
      ...bindOne(["Fcl_EYE_Close_R", "expr_blink", "blinkRight"]),
    },
    lookUp: {
      group: "gaze",
      isBinary: false,
      overrideBlink: "none",
      overrideLookAt: "none",
      overrideMouth: "none",
      boneBinds: [
        { role: "leftEye", rotationDelta: axisAngleQuat([1, 0, 0], (-10 * Math.PI) / 180) },
        { role: "rightEye", rotationDelta: axisAngleQuat([1, 0, 0], (-10 * Math.PI) / 180) },
      ],
    },
    lookDown: {
      group: "gaze",
      isBinary: false,
      overrideBlink: "none",
      overrideLookAt: "none",
      overrideMouth: "none",
      boneBinds: [
        { role: "leftEye", rotationDelta: axisAngleQuat([1, 0, 0], (10 * Math.PI) / 180) },
        { role: "rightEye", rotationDelta: axisAngleQuat([1, 0, 0], (10 * Math.PI) / 180) },
      ],
    },
    lookLeft: {
      group: "gaze",
      isBinary: false,
      overrideBlink: "none",
      overrideLookAt: "none",
      overrideMouth: "none",
      boneBinds: [
        { role: "leftEye", rotationDelta: axisAngleQuat([0, 1, 0], (15 * Math.PI) / 180) },
        { role: "rightEye", rotationDelta: axisAngleQuat([0, 1, 0], (15 * Math.PI) / 180) },
      ],
    },
    lookRight: {
      group: "gaze",
      isBinary: false,
      overrideBlink: "none",
      overrideLookAt: "none",
      overrideMouth: "none",
      boneBinds: [
        { role: "leftEye", rotationDelta: axisAngleQuat([0, 1, 0], (-15 * Math.PI) / 180) },
        { role: "rightEye", rotationDelta: axisAngleQuat([0, 1, 0], (-15 * Math.PI) / 180) },
      ],
    },
    aa: {
      group: "mouth-vowel",
      isBinary: false,
      overrideBlink: "none",
      overrideLookAt: "none",
      overrideMouth: "none",
      ...bindOne(["Fcl_MTH_A", "expr_aa", "viseme_aa", "jawOpen"]),
    },
    ih: {
      group: "mouth-vowel",
      isBinary: false,
      overrideBlink: "none",
      overrideLookAt: "none",
      overrideMouth: "none",
      ...bindOne(["Fcl_MTH_I", "expr_ih", "viseme_I"]),
    },
    ou: {
      group: "mouth-vowel",
      isBinary: false,
      overrideBlink: "none",
      overrideLookAt: "none",
      overrideMouth: "none",
      ...bindOne(["Fcl_MTH_U", "expr_ou", "viseme_U"]),
    },
    ee: {
      group: "mouth-vowel",
      isBinary: false,
      overrideBlink: "none",
      overrideLookAt: "none",
      overrideMouth: "none",
      ...bindOne(["Fcl_MTH_E", "expr_ee", "viseme_E"]),
    },
    oh: {
      group: "mouth-vowel",
      isBinary: false,
      overrideBlink: "none",
      overrideLookAt: "none",
      overrideMouth: "none",
      ...bindOne(["Fcl_MTH_O", "expr_oh", "viseme_O"]),
    },
  };
}

/**
 * Provider-blind profile compiler consuming ONLY avatar-outer-mesh/0 metadata plus target geometry descriptors.
 */
export function compileExpressionProfileFromOuterMesh(outerMesh, options = {}) {
  const omCheck = validateOuterMeshView(outerMesh);
  if (!omCheck.ok) throw new TypeError(omCheck.refused);
  const bodyKind = outerMesh?.bodyKind;
  const sceneRepresentation = BODY_KIND_TO_SCENE_REP[bodyKind];
  if (!sceneRepresentation) {
    throw new TypeError(`UNSUPPORTED_BODY_KIND: unknown bodyKind ${JSON.stringify(bodyKind)}`);
  }
  const avatarId = outerMesh?.avatarId;
  if (typeof avatarId !== "string" || !avatarId || avatarId.includes("+")) {
    throw new TypeError(`INVALID_AVATAR_ID: ${JSON.stringify(avatarId)}`);
  }

  const morphTargetNames = Array.isArray(options.morphTargetNames) ? [...options.morphTargetNames] : [];
  const defaultFallback = bodyKind === "ragdoll-splat-body"
    ? "splat-cage"
    : (morphTargetNames.length > 0 ? "morph-targets" : "bone-jaw");
  const fallbackMode = VALID_FALLBACK_MODES.includes(options.fallbackMode) ? options.fallbackMode : defaultFallback;

  const targetGeometryKey = options.targetGeometryKey
    ?? (bodyKind === "ragdoll-splat-body" ? `splat/${avatarId}/proxy-cage-0` : `geom-${avatarId}-head`);

  const presets = options.presets ?? buildPresetTable(morphTargetNames, fallbackMode, options);
  const lookAt = {
    mode: VALID_LOOKAT_MODES.includes(options.lookAtMode)
      ? options.lookAtMode
      : (bodyKind === "ragdoll-splat-body" ? "bone" : "hybrid-bone-and-morph"),
    stage2SolverId: "ik.look-at",
    horizontalLimit_deg: isFiniteNumber(options.horizontalLimit_deg) ? clamp(options.horizontalLimit_deg, 0, 90) : (bodyKind === "ragdoll-splat-body" ? 40 : 45),
    verticalLimit_deg: isFiniteNumber(options.verticalLimit_deg) ? clamp(options.verticalLimit_deg, 0, 60) : (bodyKind === "ragdoll-splat-body" ? 20 : 25),
    headRole: "head",
    neckRole: "neck",
  };

  const anchor = inferHeadFaceAnchor(outerMesh);

  return deepFreeze({
    schema: AVATAR_EXPRESSION_SCHEMA,
    avatarId,
    recordSchemaRef: "avatar-record/1",
    sceneAvatarSchemaRef: "scene-avatar/1",
    solverPipelineSchemaRef: "animation-solver-pipeline/1",
    bodyKind,
    sceneRepresentation,
    fallbackMode,
    targetGeometryKey,
    morphTargetNames,
    presets,
    visemeMap: options.visemeMap ?? DEFAULT_VISEME_MAP,
    lookAt,
    inclusiveHooks: {
      aacSymbolTriggers: true,
      reducedFacialMotionSupport: true,
      carerCoPilotReadable: true,
    },
    layerName: options.layerName ?? "visitors",
    baseMorphWeights: Array.isArray(options.baseMorphWeights) ? [...options.baseMorphWeights] : morphTargetNames.map(() => 0),
    headRestPosition_m: anchor.headBase.map(round6),
  });
}

/**
 * Provider-blind Scene bundle preparation behind avatar-outer-mesh/0:
 * clones a modular avatar Scene bundle (from glb-body, procedural-body, or ragdoll-splat-body),
 * attaches expression morph targets onto the face/head geometry (preserving any authored GLB
 * targets or procedural athleticTone channel), and returns `{ bundle, expressionProfile, targetGeometryKey }`.
 */
export function prepareAvatarExpressionChannels(sceneBundle, outerMesh, options = {}) {
  const bundle = structuredClone({
    representation: sceneBundle.representation,
    bodyKind: sceneBundle.bodyKind,
    skeletonKey: sceneBundle.skeletonKey,
    ...(sceneBundle.generatedMeshKey ? { generatedMeshKey: sceneBundle.generatedMeshKey } : {}),
    ...(sceneBundle.splatAssetKey ? { splatAssetKey: sceneBundle.splatAssetKey } : {}),
    ...(sceneBundle.proxyCageMeshKey ? { proxyCageMeshKey: sceneBundle.proxyCageMeshKey } : {}),
    entity: sceneBundle.entity,
    initialPose: sceneBundle.initialPose,
    solverRig: sceneBundle.solverRig,
    ...(sceneBundle.ragdoll ? { ragdoll: sceneBundle.ragdoll } : {}),
    assets: sceneBundle.assets,
  });

  const anchor = inferHeadFaceAnchor(outerMesh);
  const bodyKind = outerMesh.bodyKind;
  let targetGeometryKey = null;
  let morphTargetNames = [];
  let baseMorphWeights = [];
  let restCagePositions = null;
  let cageMorphDeltas = null;

  if (bodyKind === "ragdoll-splat-body") {
    targetGeometryKey = bundle.proxyCageMeshKey ?? Object.keys(bundle.assets.geometries)[0];
    const cageGeom = bundle.assets.geometries[targetGeometryKey];
    const amp = isFiniteNumber(options.amplitudeScale) ? options.amplitudeScale : 1.45;
    const targets = SPLAT_CAGE_MORPH_NAMES.map((name) => buildSyntheticMorphTarget(name, cageGeom.attributes.POSITION, anchor, amp));
    cageGeom.dynamic = true;
    cageGeom.morphTargets = targets;
    cageGeom.morphWeights = targets.map(() => 0);
    morphTargetNames = targets.map((t) => t.name);
    baseMorphWeights = targets.map(() => 0);
    restCagePositions = Array.from(cageGeom.attributes.POSITION);
    cageMorphDeltas = targets.map((t) => t.POSITION);
  } else if (bodyKind === "procedural-body") {
    targetGeometryKey = bundle.generatedMeshKey ?? Object.keys(bundle.assets.geometries)[0];
    const geom = bundle.assets.geometries[targetGeometryKey];
    const existingTargets = Array.isArray(geom.morphTargets) ? [...geom.morphTargets] : [];
    const existingWeights = Array.isArray(geom.morphWeights) ? [...geom.morphWeights] : existingTargets.map(() => 0);
    const procExprNames = [
      "expr_happy",
      "expr_angry",
      "expr_sad",
      "expr_relaxed",
      "expr_surprised",
      "expr_blink",
      "expr_aa",
      "expr_ih",
      "expr_ou",
      "expr_ee",
      "expr_oh",
    ];
    const amp = isFiniteNumber(options.amplitudeScale) ? options.amplitudeScale : 1.35;
    for (const name of procExprNames) {
      if (!existingTargets.some((mt) => mt.name === name)) {
        existingTargets.push(buildSyntheticMorphTarget(name, geom.attributes.POSITION, anchor, amp));
        existingWeights.push(0);
      }
    }
    geom.dynamic = true;
    geom.morphTargets = existingTargets;
    geom.morphWeights = existingWeights;
    morphTargetNames = existingTargets.map((t) => t.name);
    baseMorphWeights = [...existingWeights];
  } else {
    // glb-body: prefer any primitive with authored morph targets; otherwise select the primitive with the most face vertices.
    const geomKeys = Object.keys(bundle.assets.geometries);
    targetGeometryKey = geomKeys.find((k) => Array.isArray(bundle.assets.geometries[k]?.morphTargets) && bundle.assets.geometries[k].morphTargets.length > 0)
      ?? geomKeys.reduce((best, k) => {
        const g = bundle.assets.geometries[k];
        const faceTris = (g?.triangleRegions ?? []).filter((r) => r === "face" || r === "head").length;
        const bestTris = best ? (bundle.assets.geometries[best]?.triangleRegions ?? []).filter((r) => r === "face" || r === "head").length : -1;
        return faceTris > bestTris ? k : best;
      }, geomKeys[0]);

    const geom = bundle.assets.geometries[targetGeometryKey];
    if (Array.isArray(geom.morphTargets) && geom.morphTargets.length > 0) {
      geom.dynamic = true;
      morphTargetNames = geom.morphTargets.map((t) => t.name);
      baseMorphWeights = Array.isArray(geom.morphWeights) ? [...geom.morphWeights] : morphTargetNames.map(() => 0);
    } else if (options.fallbackMode !== "bone-jaw") {
      const amp = isFiniteNumber(options.amplitudeScale) ? options.amplitudeScale : 1.2;
      const targets = EXPRESSION_MORPH_NAMES.map((name) => buildSyntheticMorphTarget(name, geom.attributes.POSITION, anchor, amp));
      geom.dynamic = true;
      geom.morphTargets = targets;
      geom.morphWeights = targets.map(() => 0);
      morphTargetNames = targets.map((t) => t.name);
      baseMorphWeights = targets.map(() => 0);
    }
  }

  const finalBaseWeights = Array.isArray(options.baseMorphWeights) && options.baseMorphWeights.length === morphTargetNames.length
    ? options.baseMorphWeights.map((w) => round6(clamp(isFiniteNumber(w) ? w : 0, 0, 1)))
    : baseMorphWeights;
  if (targetGeometryKey && bundle.assets.geometries[targetGeometryKey] && finalBaseWeights.length > 0) {
    bundle.assets.geometries[targetGeometryKey].morphWeights = [...finalBaseWeights];
  }

  const expressionProfile = compileExpressionProfileFromOuterMesh(outerMesh, {
    ...options,
    targetGeometryKey,
    morphTargetNames,
    baseMorphWeights: finalBaseWeights,
  });

  return {
    bundle,
    targetGeometryKey,
    expressionProfile,
    restCagePositions,
    cageMorphDeltas,
  };
}

/**
 * Validates an "avatar-expression/1" record against schema and semantic invariants
 * matching docs/engine/input-and-expressions/avatar-expression-1.schema.json and validate.py.
 */
export function validateAvatarExpressionDoc(doc) {
  const faults = scanCommonInvariants(doc, "$").map((f) => ({
    tag: f.code === "THREE_OBJECT_LEAK" ? "dom-event-leak" : f.tag,
    detail: f.detail,
  }));

  if (!isPlainObject(doc)) {
    faults.push({ tag: "schema-error", detail: "$: avatar-expression/1 record must be a plain object" });
    return { ok: false, faults };
  }
  if (doc.schema !== AVATAR_EXPRESSION_SCHEMA) {
    faults.push({ tag: "schema-error", detail: `$.schema: expected "${AVATAR_EXPRESSION_SCHEMA}"` });
  }
  if (typeof doc.avatarId !== "string" || !doc.avatarId || doc.avatarId.includes("+")) {
    faults.push({ tag: "schema-error", detail: `$.avatarId: invalid ${JSON.stringify(doc.avatarId)}` });
  }
  if (BODY_KIND_TO_SCENE_REP[doc.bodyKind] !== doc.sceneRepresentation) {
    faults.push({
      tag: "representation-mismatch",
      detail: `$.bodyKind ${JSON.stringify(doc.bodyKind)} must map to ${JSON.stringify(BODY_KIND_TO_SCENE_REP[doc.bodyKind])}, got ${JSON.stringify(doc.sceneRepresentation)}`,
    });
  }
  if (!VALID_FALLBACK_MODES.includes(doc.fallbackMode)) {
    faults.push({ tag: "schema-error", detail: `$.fallbackMode: invalid ${JSON.stringify(doc.fallbackMode)}` });
  }

  const morphNames = Array.isArray(doc.morphTargetNames) ? doc.morphTargetNames : [];
  const presets = isPlainObject(doc.presets) ? doc.presets : {};
  if (Object.keys(presets).length < 1) {
    faults.push({ tag: "schema-error", detail: "$.presets: must define at least 1 preset" });
  }
  for (const [pName, pDef] of Object.entries(presets)) {
    const pPath = `$.presets[${JSON.stringify(pName)}]`;
    if (!PRESET_SET[pName]) {
      faults.push({ tag: "unknown-preset", detail: `${pPath}: unknown preset name` });
      continue;
    }
    if (!isPlainObject(pDef)) {
      faults.push({ tag: "schema-error", detail: `${pPath}: must be an object` });
      continue;
    }
    for (const [idx, mb] of (pDef.morphBinds ?? []).entries()) {
      if (!isFiniteNumber(mb?.weight) || mb.weight < 0 || mb.weight > 1) {
        faults.push({ tag: "weight-out-of-range", detail: `${pPath}.morphBinds[${idx}].weight outside [0, 1]` });
      }
      if (morphNames.length > 0 && (mb.targetIndex < 0 || mb.targetIndex >= morphNames.length || morphNames[mb.targetIndex] !== mb.targetName)) {
        faults.push({ tag: "morph-target-mismatch", detail: `${pPath}.morphBinds[${idx}]: target ${mb.targetName}@${mb.targetIndex} mismatch` });
      }
    }
    for (const [idx, bb] of (pDef.boneBinds ?? []).entries()) {
      if (!VALID_BONE_FALLBACK_ROLES.includes(bb?.role)) {
        faults.push({ tag: "schema-error", detail: `${pPath}.boneBinds[${idx}].role: invalid` });
      }
      if (!isFiniteQuat(bb?.rotationDelta) || Math.abs(Math.hypot(...bb.rotationDelta) - 1) > 1e-3) {
        faults.push({ tag: "invalid-quaternion", detail: `${pPath}.boneBinds[${idx}].rotationDelta: invalid unit quaternion` });
      }
    }
  }

  const visemeMap = doc.visemeMap;
  const channels = isPlainObject(visemeMap?.channels) ? visemeMap.channels : {};
  if (visemeMap?.standard !== "oculus-openxr-15") {
    faults.push({ tag: "schema-error", detail: '$.visemeMap.standard: expected "oculus-openxr-15"' });
  }
  const chKeys = Object.keys(channels);
  if (chKeys.length !== 15 || !CANONICAL_15_VISEMES.every((v) => Object.hasOwn(channels, v))) {
    faults.push({ tag: "binary-sum-or-unknown-viseme", detail: "$.visemeMap.channels: must contain exact 15 Oculus/OpenXR visemes" });
  }

  if (doc.arkit52Bridge !== undefined) {
    const ar = doc.arkit52Bridge;
    if (!isPlainObject(ar) || typeof ar.enabled !== "boolean" || ar.requiresSensorConsentToken !== ARKIT_CONSENT_TOKEN) {
      faults.push({ tag: "unconsented-biometric-sensor", detail: "$.arkit52Bridge: invalid consent token" });
    } else if (isPlainObject(ar.activeChannels)) {
      for (const [ch, w] of Object.entries(ar.activeChannels)) {
        if (!ARKIT_SET[ch]) faults.push({ tag: "schema-error", detail: `$.arkit52Bridge.activeChannels[${ch}]: unknown channel` });
        if (!isFiniteNumber(w) || w < 0 || w > 1) faults.push({ tag: "weight-out-of-range", detail: `$.arkit52Bridge.activeChannels[${ch}] outside [0, 1]` });
      }
    }
  }

  const ev = doc.evaluation;
  if (!isPlainObject(ev)) {
    faults.push({ tag: "schema-error", detail: "$.evaluation: required" });
    return { ok: false, faults };
  }
  if (!isFiniteNumber(ev.dt_s) || ev.dt_s < 0 || ev.dt_s > 0.25) {
    faults.push({ tag: "weight-out-of-range", detail: `$.evaluation.dt_s: ${String(ev.dt_s)} outside [0.0, 0.25]` });
  }
  if (ev.solverStage !== "secondary-deformation" || ev.stageIndex !== 4 || ev.solverId !== "expr.face-mixer") {
    faults.push({ tag: "schema-error", detail: "$.evaluation: expected stage 4 secondary-deformation expr.face-mixer" });
  }

  const inPresets = isPlainObject(ev.inputPresetWeights) ? ev.inputPresetWeights : {};
  const effPresets = isPlainObject(ev.effectivePresetWeights) ? ev.effectivePresetWeights : {};
  const inVisemes = isPlainObject(ev.inputVisemeWeights) ? ev.inputVisemeWeights : {};

  for (const [label, map] of [["inputPresetWeights", inPresets], ["effectivePresetWeights", effPresets]]) {
    for (const [k, w] of Object.entries(map)) {
      if (!PRESET_SET[k]) faults.push({ tag: "unknown-preset", detail: `$.evaluation.${label}[${k}]: unknown preset` });
      if (!isFiniteNumber(w) || w < 0 || w > 1) faults.push({ tag: "weight-out-of-range", detail: `$.evaluation.${label}[${k}]: ${String(w)} outside [0.0, 1.0]` });
    }
  }

  let exclusiveEmotionSum = 0;
  for (const [k, w] of Object.entries(effPresets)) {
    const pDef = presets[k];
    if (pDef?.isBinary === true && isFiniteNumber(w)) {
      if (Math.abs(w) > 1e-6 && Math.abs(w - 1) > 1e-6) {
        faults.push({ tag: "binary-sum-or-unknown-viseme", detail: `$.evaluation.effectivePresetWeights[${k}]: isBinary preset has fractional weight ${w}` });
      }
    }
    if (pDef?.group === "emotion" && (pDef.mutuallyExclusive === true || pDef.isBinary === true) && isFiniteNumber(w)) {
      exclusiveEmotionSum += w;
    }
  }
  if (exclusiveEmotionSum > 1 + 1e-6) {
    faults.push({ tag: "binary-sum-or-unknown-viseme", detail: `$.evaluation.effectivePresetWeights: mutually exclusive emotion sum ${exclusiveEmotionSum.toFixed(3)} > 1.0` });
  }

  let visemeSum = 0;
  for (const [vName, w] of Object.entries(inVisemes)) {
    if (!VISEME_SET[vName]) {
      faults.push({ tag: "binary-sum-or-unknown-viseme", detail: `$.evaluation.inputVisemeWeights[${vName}]: unknown viseme` });
    }
    if (!isFiniteNumber(w) || w < 0 || w > 1) {
      faults.push({ tag: "weight-out-of-range", detail: `$.evaluation.inputVisemeWeights[${vName}]: ${String(w)} outside [0.0, 1.0]` });
    } else {
      visemeSum += w;
    }
  }
  if (visemeSum > 1 + 1e-6) {
    faults.push({ tag: "binary-sum-or-unknown-viseme", detail: `$.evaluation.inputVisemeWeights: active viseme weight sum ${visemeSum.toFixed(3)} > 1.0` });
  }

  if (isPlainObject(ev.stage2LookAtOutput)) {
    const s2 = ev.stage2LookAtOutput;
    const hLim = doc.lookAt?.horizontalLimit_deg ?? 45;
    const vLim = doc.lookAt?.verticalLimit_deg ?? 25;
    if (isFiniteNumber(s2.yaw_deg) && Math.abs(s2.yaw_deg) > hLim + 1e-6) {
      faults.push({ tag: "look-at-out-of-bounds", detail: `$.evaluation.stage2LookAtOutput.yaw_deg ${s2.yaw_deg} exceeds +/-${hLim}` });
    }
    if (isFiniteNumber(s2.pitch_deg) && Math.abs(s2.pitch_deg) > vLim + 1e-6) {
      faults.push({ tag: "look-at-out-of-bounds", detail: `$.evaluation.stage2LookAtOutput.pitch_deg ${s2.pitch_deg} exceeds +/-${vLim}` });
    }
    for (const [role, q] of Object.entries(s2.jointLocalRotations ?? {})) {
      if (!isFiniteQuat(q) || Math.abs(Math.hypot(...q) - 1) > 1e-3) {
        faults.push({ tag: "invalid-quaternion", detail: `$.evaluation.stage2LookAtOutput.jointLocalRotations[${role}]: invalid unit quaternion` });
      }
    }
  }

  const out = ev.output;
  if (!isPlainObject(out)) {
    faults.push({ tag: "schema-error", detail: "$.evaluation.output: required" });
  } else {
    if (out.attribute === "MORPH_WEIGHTS") {
      const mw = out.morphWeights;
      if (!Array.isArray(mw) || (morphNames.length > 0 && mw.length !== morphNames.length)) {
        faults.push({ tag: "morph-target-mismatch", detail: "$.evaluation.output.morphWeights length mismatch" });
      } else {
        mw.forEach((w, idx) => {
          if (!isFiniteNumber(w) || w < 0 || w > 1) {
            faults.push({ tag: "weight-out-of-range", detail: `$.evaluation.output.morphWeights[${idx}]: ${String(w)} outside [0.0, 1.0]` });
          }
        });
      }
    }
    if (out.jawBoneRotation !== undefined && (!isFiniteQuat(out.jawBoneRotation) || Math.abs(Math.hypot(...out.jawBoneRotation) - 1) > 1e-3)) {
      faults.push({ tag: "invalid-quaternion", detail: "$.evaluation.output.jawBoneRotation: invalid unit quaternion" });
    }
    if (out.headProxyTransform !== undefined) {
      const hp = out.headProxyTransform;
      if (hp.role !== "head" || !isFiniteVec3(hp.position_m) || !isFiniteQuat(hp.rotation) || !isFiniteVec3(hp.scale)) {
        faults.push({ tag: "invalid-quaternion", detail: "$.evaluation.output.headProxyTransform: invalid" });
      }
    }
  }

  return { ok: faults.length === 0, faults };
}

function projectArkit52ToPresets(activeChannels) {
  const out = {};
  const g = (k) => (isFiniteNumber(activeChannels[k]) ? clamp(activeChannels[k], 0, 1) : 0);
  const smile = (g("mouthSmileLeft") + g("mouthSmileRight")) * 0.5;
  const frown = (g("mouthFrownLeft") + g("mouthFrownRight")) * 0.5;
  const browDown = (g("browDownLeft") + g("browDownRight")) * 0.5;
  const eyeWide = (g("eyeWideLeft") + g("eyeWideRight")) * 0.5;
  const blinkL = g("eyeBlinkLeft");
  const blinkR = g("eyeBlinkRight");
  const jawOpen = g("jawOpen");
  const funnel = g("mouthFunnel");
  const pucker = g("mouthPucker");

  if (smile > 0.01) out.happy = round6(smile);
  if (browDown > 0.01) out.angry = round6(browDown);
  if (frown > 0.01) out.sad = round6(frown);
  if (eyeWide > 0.01 && g("browInnerUp") > 0.01) out.surprised = round6((eyeWide + g("browInnerUp")) * 0.5);
  if (blinkL > 0.01 && blinkR > 0.01) out.blink = round6(Math.min(blinkL, blinkR));
  else {
    if (blinkL > 0.01) out.blinkLeft = round6(blinkL);
    if (blinkR > 0.01) out.blinkRight = round6(blinkR);
  }
  if (jawOpen > 0.01) out.aa = round6(jawOpen);
  if (pucker > 0.01) out.ou = round6(pucker);
  if (funnel > 0.01) out.oh = round6(funnel);
  return out;
}

/**
 * Stage 4 ("secondary-deformation", solverId: "expr.face-mixer") animation-solver/1 module.
 * Blends 18 VRM presets + 15 Oculus/OpenXR visemes + consented ARKit-52 bridge + Stage 2 ik.look-at
 * into MORPH_WEIGHTS, bone-jaw rotation, or splat-cage vertex/proxy updates cleanly behind avatar-outer-mesh/0.
 */
export function createExpressionSolver(options = {}) {
  const id = options.id ?? "expr.face-mixer";
  const orderInStage = Number.isInteger(options.orderInStage) ? options.orderInStage : 10;

  const authorityClaim = deepFreeze({
    roleSet: "vrm-humanoid/1",
    rootAuthority: "none",
    defaultMode: "pass-through",
    roles: {},
  });

  const caps = deepFreeze({
    contract: "avatar-expression/1",
    id,
    stage: "secondary-deformation",
    roleSets: ["vrm-humanoid/1"],
    supportedBodyKinds: [...SUPPORTED_BODY_KINDS],
    deterministic: true,
    zeroRendererHandles: true,
    features: {
      vrm18Presets: { status: "supported" },
      oculus15Visemes: { status: "supported" },
      arkit52ConsentBridge: { status: "supported" },
      crossBodyFallback: { status: "supported" },
      stage2LookAtCoordination: { status: "supported" },
    },
  });

  function makeBound(rig, boundOuterMesh, bindOpts = {}) {
    let activeProfile = bindOpts.expressionProfile ?? options.expressionProfile ?? null;
    let restCagePositions = bindOpts.restCagePositions ?? options.restCagePositions ?? null;
    let cageMorphDeltas = bindOpts.cageMorphDeltas ?? options.cageMorphDeltas ?? null;
    let baseMorphWeights = Array.isArray(bindOpts.baseMorphWeights ?? options.baseMorphWeights)
      ? [...(bindOpts.baseMorphWeights ?? options.baseMorphWeights)]
      : null;

    let elapsedS = 0;
    let speechTimeline = null;
    let speechElapsedS = 0;
    const activeEnvelopes = new Map();

    const ensureProfile = (stepInput, stageOverride) => {
      if (stageOverride?.expressionProfile) return stageOverride.expressionProfile;
      if (activeProfile) return activeProfile;
      const om = stepInput?.outerMesh ?? boundOuterMesh;
      if (om && om.bodyKind && om.avatarId) {
        activeProfile = compileExpressionProfileFromOuterMesh(om, bindOpts);
        return activeProfile;
      }
      return compileExpressionProfileFromOuterMesh({
        schema: "avatar-outer-mesh/0",
        outerMeshId: "default-outer",
        avatarId: "default-avatar",
        bodyKind: "glb-body",
        binding: { roles: { head: { restPosition_m: [0, 1.56, 0] } } },
        landmarks: { measures_m: { height_m: 1.72 } },
      }, { fallbackMode: "bone-jaw" });
    };

    const makeRefusal = (mask, rots, reason) => ({
      schema: "animation-solver-step-output/1",
      solverId: id,
      stage: "secondary-deformation",
      refused: reason,
      authorityMask: mask,
      jointLocalRotations: rots,
      rootDelta: { mode: "none", deltaTranslation_m: [0, 0, 0], deltaRotation: [0, 0, 0, 1] },
      report: { solverId: id, stage: "secondary-deformation", changedRoles: [] },
    });

    return Object.freeze({
      id,
      stage: "secondary-deformation",
      orderInStage,
      authorityClaim,
      capabilities: () => caps,

      restore(state = null) {
        elapsedS = 0;
        speechTimeline = null;
        speechElapsedS = 0;
        activeEnvelopes.clear();
        if (state?.expressionProfile) activeProfile = state.expressionProfile;
        if (state?.restCagePositions) restCagePositions = state.restCagePositions;
        if (state?.cageMorphDeltas) cageMorphDeltas = state.cageMorphDeltas;
      },

      step(dtS, stepInput, context) {
        const outRotations = {};
        for (const [role, q] of Object.entries(stepInput?.inputPose?.jointLocalRotations ?? {})) {
          if (isFiniteQuat(q)) outRotations[role] = normalizeQuat(q);
        }
        const mask = cloneAuthorityMask(stepInput?.authorityMask ?? authorityClaim);
        const stageOverride = context?.stageOverride ?? {};
        const profile = ensureProfile(stepInput, stageOverride);

        elapsedS += Math.max(0, dtS);

        // 1. Ingest optional input-intent/1 frame (expressionIntents + say text -> 15-viseme timeline).
        const inputIntent = stageOverride.inputIntent ?? context?.inputIntent ?? null;
        if (inputIntent && typeof inputIntent === "object") {
          for (const ex of inputIntent.expressionIntents ?? []) {
            if (PRESET_SET[ex.preset] && isFiniteNumber(ex.weight)) {
              activeEnvelopes.set(ex.preset, {
                weight: clamp(ex.weight, 0, 1),
                remaining_s: isFiniteNumber(ex.duration_s) && ex.duration_s > 0 ? ex.duration_s : 1.0,
              });
            }
          }
          for (const ci of inputIntent.controllerIntents ?? []) {
            if (ci?.type === "say" && typeof ci.text === "string" && ci.text.trim()) {
              speechTimeline = textToVisemeTimeline(ci.text);
              speechElapsedS = 0;
            }
          }
        }
        if (typeof stageOverride.speakText === "string" && stageOverride.speakText.trim()) {
          if (!speechTimeline || speechTimeline.text !== stageOverride.speakText) {
            speechTimeline = textToVisemeTimeline(stageOverride.speakText);
            speechElapsedS = 0;
          }
        }

        // Advance active envelopes deterministically by dt_s.
        const mergedPresets = {};
        for (const [pName, env] of [...activeEnvelopes.entries()]) {
          mergedPresets[pName] = env.weight;
          env.remaining_s -= dtS;
          if (env.remaining_s <= 0) activeEnvelopes.delete(pName);
        }

        // 2. Consented ARKit-52 bridge (fail-closed if active without sensor.face.blendshapes.derived consent!).
        let arkitBridgeOut;
        if (stageOverride.arkit52 !== undefined) {
          const ar = stageOverride.arkit52;
          const consentStreams = inputIntent?.privacyEnvelope?.biometricStreams ?? [];
          const hasIntentConsent = consentStreams.some(
            (b) => b.signalClass === "face-blendshapes" && b.consentGranted === true && b.sensorToken === ARKIT_CONSENT_TOKEN,
          );
          const hasExplicitConsent = ar.consentGranted === true && ar.sensorToken === ARKIT_CONSENT_TOKEN;
          if (ar.enabled && !hasIntentConsent && !hasExplicitConsent) {
            return makeRefusal(mask, outRotations, `UNCONSENTED_BIOMETRIC: arkit52Bridge requires ${ARKIT_CONSENT_TOKEN} consent`);
          }
          if (ar.enabled && isPlainObject(ar.activeChannels)) {
            for (const [ch, w] of Object.entries(ar.activeChannels)) {
              if (!ARKIT_SET[ch]) return makeRefusal(mask, outRotations, `UNKNOWN_ARKIT_CHANNEL: ${ch}`);
              if (!isFiniteNumber(w) || w < 0 || w > 1) return makeRefusal(mask, outRotations, `WEIGHT_OUT_OF_RANGE: arkit52.${ch}=${String(w)}`);
            }
            const projected = projectArkit52ToPresets(ar.activeChannels);
            for (const [k, w] of Object.entries(projected)) {
              mergedPresets[k] = Math.max(mergedPresets[k] ?? 0, w);
            }
            arkitBridgeOut = {
              enabled: true,
              requiresSensorConsentToken: ARKIT_CONSENT_TOKEN,
              activeChannels: Object.fromEntries(Object.entries(ar.activeChannels).map(([k, v]) => [k, round6(v)])),
            };
          }
        }

        // 3. Direct inputPresetWeights & inputVisemeWeights validation (fail-closed, zero NaNs).
        if (isPlainObject(stageOverride.inputPresetWeights)) {
          for (const [k, w] of Object.entries(stageOverride.inputPresetWeights)) {
            if (!PRESET_SET[k]) {
              return makeRefusal(mask, outRotations, `UNKNOWN_PRESET: "${k}" is not in canonical 18 VRM presets`);
            }
            if (!isFiniteNumber(w) || w < 0 || w > 1) {
              return makeRefusal(mask, outRotations, `WEIGHT_OUT_OF_RANGE: inputPresetWeights["${k}"]=${String(w)} outside [0.0, 1.0]`);
            }
            mergedPresets[k] = round6(w);
          }
        }

        let inputVisemes = {};
        if (isPlainObject(stageOverride.inputVisemeWeights)) {
          let vSum = 0;
          for (const [v, w] of Object.entries(stageOverride.inputVisemeWeights)) {
            if (!VISEME_SET[v]) {
              return makeRefusal(mask, outRotations, `UNKNOWN_VISEME: "${v}" is outside Oculus/OpenXR 15-viseme set`);
            }
            if (!isFiniteNumber(w) || w < 0 || w > 1) {
              return makeRefusal(mask, outRotations, `WEIGHT_OUT_OF_RANGE: inputVisemeWeights["${v}"]=${String(w)} outside [0.0, 1.0]`);
            }
            vSum += w;
            inputVisemes[v] = round6(w);
          }
          if (vSum > 1 + 1e-6) {
            return makeRefusal(mask, outRotations, `VISEME_SUM_EXCEEDED: active viseme weight sum ${vSum.toFixed(3)} > 1.0`);
          }
        } else if (speechTimeline) {
          inputVisemes = sampleVisemeTimeline(speechTimeline, speechElapsedS, { loop: stageOverride.loopSpeech === true });
          speechElapsedS += dtS;
          if (!stageOverride.loopSpeech && speechElapsedS > speechTimeline.duration_s) {
            speechTimeline = null;
          }
        }

        // Deterministic periodic auto-blink when enabled and no explicit blink weight supplied.
        const autoBlink = stageOverride.autoBlink ?? bindOpts.autoBlink ?? options.autoBlink ?? false;
        if (autoBlink && mergedPresets.blink === undefined && mergedPresets.blinkLeft === undefined && mergedPresets.blinkRight === undefined) {
          const period = 4.0;
          const phase = elapsedS % period;
          if (phase >= 3.84 && phase <= 4.0) {
            const u = (phase - 3.84) / 0.16;
            mergedPresets.blink = round6(Math.sin(Math.PI * clamp(u, 0, 1)));
          }
        }

        // 4. Coordinate Stage 2 ik.look-at output -> gaze preset & stage2LookAtOutput.
        const s2Out = context?.stageOutputs?.["ik.look-at"] ?? stageOverride.stage2LookAtOutput ?? null;
        let stage2LookAtOutput;
        if (s2Out && typeof s2Out === "object") {
          const hLim = profile.lookAt?.horizontalLimit_deg ?? 45;
          const vLim = profile.lookAt?.verticalLimit_deg ?? 25;
          const rawYaw = s2Out.report?.yaw_deg ?? s2Out.yaw_deg ?? 0;
          const rawPitch = s2Out.report?.pitch_deg ?? s2Out.pitch_deg ?? 0;
          if (isFiniteNumber(rawYaw) && isFiniteNumber(rawPitch)) {
            const yawDeg = round6(clamp(rawYaw, -hLim, hLim));
            const pitchDeg = round6(clamp(rawPitch, -vLim, vLim));
            const jointLocalRotations = {};
            const srcRots = s2Out.report?.jointLocalRotations ?? s2Out.jointLocalRotations ?? {};
            for (const role of ["neck", "head", "leftEye", "rightEye"]) {
              if (isFiniteQuat(srcRots[role])) {
                jointLocalRotations[role] = normalizeQuat(srcRots[role]).map(round6);
              }
            }
            if (Object.keys(jointLocalRotations).length === 0) {
              jointLocalRotations.head = axisAngleQuat([0, 1, 0], (yawDeg * Math.PI) / 180);
            }
            stage2LookAtOutput = {
              solverId: "ik.look-at",
              stage: "kinematic-ik",
              stageIndex: 2,
              yaw_deg: yawDeg,
              pitch_deg: pitchDeg,
              jointLocalRotations,
            };
            // Derive subtle gaze expression weights when not explicitly overridden.
            if (profile.lookAt?.mode !== "bone" && !GAZE_PRESETS.some((g) => mergedPresets[g] !== undefined)) {
              if (yawDeg > 1) mergedPresets.lookLeft = round6(clamp(yawDeg / Math.max(1, hLim), 0, 1));
              else if (yawDeg < -1) mergedPresets.lookRight = round6(clamp(-yawDeg / Math.max(1, hLim), 0, 1));
              if (pitchDeg > 1) mergedPresets.lookUp = round6(clamp(pitchDeg / Math.max(1, vLim), 0, 1));
              else if (pitchDeg < -1) mergedPresets.lookDown = round6(clamp(-pitchDeg / Math.max(1, vLim), 0, 1));
            }
          }
        }

        // 5. Evaluate VRM isBinary quantization, mutual exclusivity, and overrideBlink / overrideLookAt / overrideMouth.
        const reducedMotion = stageOverride.reducedFacialMotion === true || bindOpts.reducedFacialMotion === true;
        const ampScale = reducedMotion ? 0.45 : 1.0;

        const effectivePresets = {};
        let exclusiveEmotionSum = 0;
        let blinkMul = 1.0;
        let lookAtMul = 1.0;
        let mouthMul = 1.0;

        for (const pName of EMOTION_PRESETS) {
          const rawW = mergedPresets[pName];
          if (rawW === undefined) continue;
          const pDef = profile.presets?.[pName];
          let effW = rawW * ampScale;
          if (pDef?.isBinary === true) {
            effW = rawW >= 0.5 ? 1.0 : 0.0;
          }
          effW = round6(clamp(effW, 0, 1));
          if (pDef?.mutuallyExclusive === true || pDef?.isBinary === true) {
            exclusiveEmotionSum += effW;
          }
          effectivePresets[pName] = effW;

          if (effW > 0 && pDef) {
            if (pDef.overrideBlink === "block") blinkMul = 0;
            else if (pDef.overrideBlink === "blend") blinkMul *= 1 - effW;
            if (pDef.overrideLookAt === "block") lookAtMul = 0;
            else if (pDef.overrideLookAt === "blend") lookAtMul *= 1 - effW;
            if (pDef.overrideMouth === "block") mouthMul = 0;
            else if (pDef.overrideMouth === "blend") mouthMul *= 1 - effW;
          }
        }

        if (exclusiveEmotionSum > 1 + 1e-6) {
          return makeRefusal(
            mask,
            outRotations,
            `EXCLUSIVE_EMOTION_SUM_EXCEEDED: mutually exclusive emotion sum ${exclusiveEmotionSum.toFixed(3)} > 1.0`,
          );
        }

        // Bilabial plosive "PP" presses lips closed (overrideMouth: "block" semantics per §5.2).
        const ppWeight = inputVisemes.PP ?? 0;
        if (ppWeight >= 0.5) mouthMul = 0;

        for (const bName of BLINK_PRESETS) {
          const rawW = mergedPresets[bName];
          if (rawW === undefined) continue;
          const pDef = profile.presets?.[bName];
          const w = pDef?.isBinary === true ? (rawW * blinkMul >= 0.5 ? 1.0 : 0.0) : round6(clamp(rawW * blinkMul, 0, 1));
          effectivePresets[bName] = w;
        }

        for (const gName of GAZE_PRESETS) {
          const rawW = mergedPresets[gName];
          if (rawW === undefined) continue;
          const pDef = profile.presets?.[gName];
          const w = pDef?.isBinary === true ? (rawW * lookAtMul >= 0.5 ? 1.0 : 0.0) : round6(clamp(rawW * lookAtMul, 0, 1));
          effectivePresets[gName] = w;
        }

        // Accumulate 15-viseme -> VRM-5 vowel fallback + explicit mouth-vowel preset weights.
        const vowelAccum = {};
        for (const vName of VOWEL_PRESETS) {
          if (mergedPresets[vName] !== undefined) {
            vowelAccum[vName] = (vowelAccum[vName] ?? 0) + mergedPresets[vName] * mouthMul * ampScale;
          }
        }

        const visChannels = profile.visemeMap?.channels ?? DEFAULT_VISEME_MAP.channels;
        const maxJawRad = profile.visemeMap?.maxJawOpen_rad ?? 0.35;
        let jawOpenSum = 0;
        let dominantViseme = "sil";
        let dominantVisemeWeight = 0;

        for (const [vName, w] of Object.entries(inputVisemes)) {
          const entry = visChannels[vName];
          if (!entry) continue;
          if (w > dominantVisemeWeight) {
            dominantVisemeWeight = w;
            dominantViseme = vName;
          }
          jawOpenSum += w * entry.jawOpenRatio;
          for (const [vowel, mixW] of Object.entries(entry.vrmVowelFallback ?? {})) {
            vowelAccum[vowel] = (vowelAccum[vowel] ?? 0) + w * mixW * mouthMul * ampScale;
          }
        }

        for (const [vowel, val] of Object.entries(vowelAccum)) {
          const clamped = round6(clamp(val, 0, 1));
          if (clamped > 0 || mergedPresets[vowel] !== undefined) {
            effectivePresets[vowel] = clamped;
          }
        }

        const jawOpenRad = round6(clamp(jawOpenSum * maxJawRad * mouthMul * ampScale, 0, maxJawRad));
        const jawBoneRotation = axisAngleQuat([1, 0, 0], jawOpenRad);

        // 6. Compile output across all 3 body representations cleanly behind avatar-outer-mesh/0.
        const morphNames = profile.morphTargetNames ?? [];
        const baseW = baseMorphWeights && baseMorphWeights.length === morphNames.length
          ? baseMorphWeights
          : (profile.baseMorphWeights?.length === morphNames.length ? profile.baseMorphWeights : morphNames.map(() => 0));
        const morphWeights = baseW.map((v) => round6(clamp(v, 0, 1)));

        // Reset expression-bound morph indices to 0 before accumulating, leaving non-expression channels (e.g. athleticTone) untouched.
        const exprMorphIndices = new Set();
        for (const pDef of Object.values(profile.presets ?? {})) {
          for (const mb of pDef.morphBinds ?? []) exprMorphIndices.add(mb.targetIndex);
        }
        for (const idx of exprMorphIndices) {
          if (idx >= 0 && idx < morphWeights.length) morphWeights[idx] = 0;
        }
        for (const [pName, w] of Object.entries(effectivePresets)) {
          const pDef = profile.presets?.[pName];
          if (!pDef?.morphBinds) continue;
          for (const mb of pDef.morphBinds) {
            if (mb.targetIndex >= 0 && mb.targetIndex < morphWeights.length) {
              morphWeights[mb.targetIndex] = round6(clamp(morphWeights[mb.targetIndex] + w * mb.weight, 0, 1));
            }
          }
        }

        const geometryUpdates = [];
        const outputBlock = {
          sceneWriteCall: profile.fallbackMode === "bone-jaw" ? "writePose" : "writeGeometry",
          layerName: stageOverride.layerName ?? profile.layerName ?? "visitors",
        };

        if (profile.fallbackMode === "morph-targets" && morphNames.length > 0) {
          outputBlock.geometryKey = profile.targetGeometryKey;
          outputBlock.attribute = "MORPH_WEIGHTS";
          outputBlock.morphWeights = morphWeights;
          geometryUpdates.push({
            geometryKey: profile.targetGeometryKey,
            attribute: "MORPH_WEIGHTS",
            values: morphWeights,
          });
        } else if (profile.fallbackMode === "splat-cage") {
          outputBlock.geometryKey = profile.targetGeometryKey;
          outputBlock.attribute = "MORPH_WEIGHTS";
          outputBlock.morphWeights = morphWeights;
          outputBlock.jawBoneRotation = jawBoneRotation;

          const headIdx = rig?.roleMap?.head ? rig.jointIds.indexOf(rig.roleMap.head) : -1;
          const headPos = profile.headRestPosition_m ?? [0, 1.52, 0];
          const headRot = stage2LookAtOutput?.jointLocalRotations?.head
            ?? (headIdx >= 0 && context?.baseLocalMatrices?.[headIdx]
              ? normalizeQuat(decomposeTRS(context.baseLocalMatrices[headIdx]).quaternion).map(round6)
              : [0, 0, 0, 1]);
          outputBlock.headProxyTransform = {
            role: "head",
            position_m: [...headPos],
            rotation: headRot,
            scale: [1, 1, 1],
          };

          if (morphNames.length > 0) {
            geometryUpdates.push({
              geometryKey: profile.targetGeometryKey,
              attribute: "MORPH_WEIGHTS",
              values: morphWeights,
            });
          }

          if (Array.isArray(restCagePositions) && Array.isArray(cageMorphDeltas) && cageMorphDeltas.length === morphWeights.length) {
            const deformed = new Array(restCagePositions.length);
            for (let i = 0; i < restCagePositions.length; i++) {
              let val = restCagePositions[i];
              for (let m = 0; m < morphWeights.length; m++) {
                const mw = morphWeights[m];
                if (mw > 0) val += mw * cageMorphDeltas[m][i];
              }
              deformed[i] = round6(val);
            }
            outputBlock.cagePositions_m = deformed;
            geometryUpdates.push({
              geometryKey: profile.targetGeometryKey,
              attribute: "POSITION",
              values: deformed,
            });
          }
        } else {
          outputBlock.jawBoneRotation = jawBoneRotation;
        }

        // Build complete schema-compliant avatar-expression/1 document for telemetry & validation.
        const expressionDoc = {
          schema: AVATAR_EXPRESSION_SCHEMA,
          avatarId: profile.avatarId,
          recordSchemaRef: "avatar-record/1",
          sceneAvatarSchemaRef: "scene-avatar/1",
          solverPipelineSchemaRef: "animation-solver-pipeline/1",
          bodyKind: profile.bodyKind,
          sceneRepresentation: profile.sceneRepresentation,
          fallbackMode: profile.fallbackMode,
          ...(profile.targetGeometryKey ? { targetGeometryKey: profile.targetGeometryKey } : {}),
          ...(morphNames.length > 0 ? { morphTargetNames: [...morphNames] } : {}),
          presets: profile.presets,
          visemeMap: profile.visemeMap,
          ...(arkitBridgeOut ? { arkit52Bridge: arkitBridgeOut } : {}),
          lookAt: profile.lookAt,
          inclusiveHooks: profile.inclusiveHooks,
          evaluation: {
            frameIndex: stepInput?.frameIndex ?? 0,
            dt_s: round6(dtS),
            solverStage: "secondary-deformation",
            stageIndex: 4,
            solverId: id,
            inputPresetWeights: Object.fromEntries(Object.entries(mergedPresets).map(([k, v]) => [k, round6(v)])),
            inputVisemeWeights: inputVisemes,
            effectivePresetWeights: effectivePresets,
            ...(stage2LookAtOutput ? { stage2LookAtOutput } : {}),
            output: outputBlock,
          },
        };

        const expressionEnvelope = {
          avatarId: profile.avatarId,
          bodyKind: profile.bodyKind,
          sceneRepresentation: profile.sceneRepresentation,
          fallbackMode: profile.fallbackMode,
          dominantViseme,
          dominantVisemeWeight: round6(dominantVisemeWeight),
          jawOpen_rad: jawOpenRad,
          lipRounding: round6(clamp((effectivePresets.ou ?? 0) + (effectivePresets.oh ?? 0) * 0.7, 0, 1)),
          smileBias: round6(clamp((effectivePresets.happy ?? 0) - (effectivePresets.sad ?? 0) * 0.6, -1, 1)),
          browTension: round6(clamp((effectivePresets.angry ?? 0) - (effectivePresets.surprised ?? 0) * 0.5, -1, 1)),
          blinkClosure: round6(clamp(Math.max(effectivePresets.blink ?? 0, effectivePresets.blinkLeft ?? 0, effectivePresets.blinkRight ?? 0), 0, 1)),
          lookAtYaw_deg: stage2LookAtOutput?.yaw_deg ?? 0,
          lookAtPitch_deg: stage2LookAtOutput?.pitch_deg ?? 0,
          effectivePresetWeights: effectivePresets,
          visemeWeights: inputVisemes,
        };

        return {
          schema: "animation-solver-step-output/1",
          solverId: id,
          stage: "secondary-deformation",
          refused: null,
          authorityMask: mask,
          jointLocalRotations: outRotations,
          rootDelta: { mode: "none", deltaTranslation_m: [0, 0, 0], deltaRotation: [0, 0, 0, 1] },
          ...(geometryUpdates.length > 0 ? { geometryUpdates } : {}),
          report: {
            solverId: id,
            stage: "secondary-deformation",
            changedRoles: [],
            expressionEnvelope,
            expressionDoc,
          },
        };
      },

      dispose() {
        speechTimeline = null;
        activeEnvelopes.clear();
      },
    });
  }

  const defaultBound = makeBound(null, null, options);
  return Object.freeze({
    schema: "animation-solver/1",
    id,
    stage: "secondary-deformation",
    orderInStage,
    moduleContract: AVATAR_EXPRESSION_SCHEMA,
    authorityClaim,
    capabilities: () => caps,
    bind(rig, outerMesh = null, bindOptions = {}) {
      const rigCheck = validateRigDescriptor(rig, { requireAll15Roles: bindOptions.allowPartialRig !== true });
      if (!rigCheck.ok) return { refused: rigCheck.refused };
      const meshCheck = validateOuterMeshView(outerMesh);
      if (!meshCheck.ok) return { refused: meshCheck.refused };
      const optLeak = scanCommonInvariants(bindOptions, "$.options").find((f) => f.code === "THREE_OBJECT_LEAK");
      if (optLeak) return { refused: `${optLeak.code}: ${optLeak.detail}` };
      return makeBound({ ...rig, roleMap: rigCheck.roleMap }, outerMesh, { ...options, ...bindOptions });
    },
    restore: (s) => defaultBound.restore(s),
    step: (dtS, stepInput, ctx) => defaultBound.step(dtS, stepInput, ctx),
    dispose: () => defaultBound.dispose(),
  });
}
