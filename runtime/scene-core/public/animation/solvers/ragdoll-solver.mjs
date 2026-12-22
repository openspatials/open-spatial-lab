// ragdoll-solver.mjs: deterministic Stage 3 "physics-ragdoll" ("physics.articulated-ragdoll", "animation-solver/1").
// Supports per-role ragdollBlendTargets [0..1], externalImpulses, worldColliders (plane/sphere/capsule/obb),
// outerMesh.colliderProxies self-collision, keyed rigid proxyTransforms, and poseSnapshot capture.

import { multiplyMat4, transformPoint, decomposeTRS, composeTRS, IDENTITY_MAT4 } from '../../core/math.mjs';
import { ROLE_AIM } from '../../process/rig/roles.mjs';
import {
  VRM_HUMANOID_66_ROLES,
  REGION_ROLES,
  isFiniteNumber,
  isFiniteVec3,
  isFiniteQuat,
  normalizeQuat,
  slerpQuat,
  blendMat4TRS,
  invertMat4,
  computeWorldMatrices,
  validateRigDescriptor,
  validateOuterMeshView,
  scanCommonInvariants,
  cloneAuthorityMask,
  deepFreeze,
  resolveRoleMap,
} from './pipeline.mjs';

const VRM_ROLE_SET = new Set(VRM_HUMANOID_66_ROLES);
const SUPPORTED_BODY_KINDS = Object.freeze(['glb-body', 'procedural-body', 'ragdoll-splat-body']);

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const vSub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const vAdd = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const vScale = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const vLerp = (a, b, t) => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
];
const vLen = (a) => Math.hypot(a[0], a[1], a[2]);
const vDot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const vCross = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const vNorm = (a) => {
  const l = vLen(a);
  return l > 1e-12 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 1, 0];
};
const qMul = (a, b) => [
  a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
  a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
  a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
  a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
];
const qInv = (q) => [-q[0], -q[1], -q[2], q[3]];
const qRotate = (q, v) => {
  const x = q[0], y = q[1], z = q[2], w = q[3];
  const tx = 2 * (y * v[2] - z * v[1]);
  const ty = 2 * (z * v[0] - x * v[2]);
  const tz = 2 * (x * v[1] - y * v[0]);
  return [
    v[0] + w * tx + (y * tz - z * ty),
    v[1] + w * ty + (z * tx - x * tz),
    v[2] + w * tz + (x * ty - y * tx),
  ];
};
const qFromUnitVectors = (a, b) => {
  const d = vDot(a, b);
  if (d > 0.999999) return [0, 0, 0, 1];
  if (d < -0.999999) {
    const fallback = Math.abs(a[0]) > 0.9 ? [0, 1, 0] : [1, 0, 0];
    const axis = vNorm(vCross(a, fallback));
    return [axis[0], axis[1], axis[2], 0];
  }
  const c = vCross(a, b);
  return normalizeQuat([c[0], c[1], c[2], 1 + d]);
};
const axisAngleQuat = (axis, angleRad) => {
  const half = angleRad * 0.5;
  const s = Math.sin(half);
  return normalizeQuat([axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(half)]);
};

function closestPointOnSegment(p, a, b) {
  const ab = vSub(b, a);
  const lenSq = vDot(ab, ab);
  if (lenSq <= 1e-12) return a.slice();
  const t = clamp(vDot(vSub(p, a), ab) / lenSq, 0, 1);
  return vAdd(a, vScale(ab, t));
}

function buildTopoOrder(n, parentIndices) {
  const order = [];
  const state = new Uint8Array(n);
  const visit = (j) => {
    if (state[j] !== 0) return;
    state[j] = 1;
    const p = parentIndices[j];
    if (p >= 0 && p < n) visit(p);
    state[j] = 2;
    order.push(j);
  };
  for (let j = 0; j < n; j++) visit(j);
  return order;
}

function parseWorldColliders(rawColliders, rootMatrix) {
  const valid = [];
  const refused = [];
  if (rawColliders == null) return { valid, refused };
  if (!Array.isArray(rawColliders)) {
    refused.push({ code: 'INVALID_COLLIDER', detail: 'worldColliders must be an array' });
    return { valid, refused };
  }
  const rootRot = normalizeQuat(decomposeTRS(rootMatrix).quaternion);

  for (let i = 0; i < rawColliders.length; i++) {
    const col = rawColliders[i];
    if (!col || typeof col !== 'object') {
      refused.push({ code: 'INVALID_COLLIDER', detail: `Collider[${i}] must be an object` });
      continue;
    }
    const shape = col.shape ?? col.type;
    const inHolder = col.frame === 'avatar-holder' || col.frame === 'holder';
    const toWorldPt = (pt) => (inHolder ? transformPoint(rootMatrix, pt) : [pt[0], pt[1], pt[2]]);
    const toWorldRot = (q) => (inHolder ? normalizeQuat(qMul(rootRot, q)) : normalizeQuat(q));

    if (shape === 'sphere') {
      const center = col.center_m ?? col.center;
      const radius = col.radius_m ?? col.radius ?? col.r;
      if (!isFiniteVec3(center) || !isFiniteNumber(radius) || radius <= 0) {
        refused.push({ code: 'INVALID_COLLIDER', detail: `Sphere collider[${i}] requires finite center and radius > 0` });
        continue;
      }
      valid.push({ shape: 'sphere', center: toWorldPt(center), radius });
    } else if (shape === 'capsule') {
      const a = col.a_m ?? col.start_m ?? col.a;
      const b = col.b_m ?? col.end_m ?? col.b;
      const radius = col.radius_m ?? col.radius ?? col.r;
      if (!isFiniteVec3(a) || !isFiniteVec3(b) || !isFiniteNumber(radius) || radius <= 0) {
        refused.push({ code: 'INVALID_COLLIDER', detail: `Capsule collider[${i}] requires finite endpoints and radius > 0` });
        continue;
      }
      valid.push({ shape: 'capsule', a: toWorldPt(a), b: toWorldPt(b), radius });
    } else if (shape === 'plane') {
      const normal = col.normal;
      const offset = col.offset_m ?? col.offset;
      if (!isFiniteVec3(normal) || vLen(normal) <= 1e-9 || !isFiniteNumber(offset)) {
        refused.push({ code: 'INVALID_COLLIDER', detail: `Plane collider[${i}] requires finite non-zero normal and offset` });
        continue;
      }
      const wNormal = inHolder ? qRotate(rootRot, vNorm(normal)) : vNorm(normal);
      const wPoint = inHolder ? transformPoint(rootMatrix, vScale(vNorm(normal), offset)) : vScale(wNormal, offset);
      valid.push({ shape: 'plane', normal: wNormal, offset: vDot(wNormal, wPoint) });
    } else if (shape === 'obb') {
      let center;
      let halfExtents;
      const rot = isFiniteQuat(col.rotation) ? col.rotation : [0, 0, 0, 1];
      if (isFiniteVec3(col.center_m ?? col.center) && isFiniteVec3(col.halfExtents_m ?? col.halfExtents)) {
        center = col.center_m ?? col.center;
        halfExtents = col.halfExtents_m ?? col.halfExtents;
      } else if (isFiniteVec3(col.min_m) && isFiniteVec3(col.max_m)) {
        center = vScale(vAdd(col.min_m, col.max_m), 0.5);
        halfExtents = vScale(vSub(col.max_m, col.min_m), 0.5);
      } else {
        refused.push({ code: 'INVALID_COLLIDER', detail: `OBB collider[${i}] requires center_m/halfExtents_m or min_m/max_m` });
        continue;
      }
      if (halfExtents.some((v) => !(v > 0))) {
        refused.push({ code: 'INVALID_COLLIDER', detail: `OBB collider[${i}] requires positive halfExtents` });
        continue;
      }
      const wRot = toWorldRot(rot);
      valid.push({ shape: 'obb', center: toWorldPt(center), halfExtents: [...halfExtents], rot: wRot, invRot: qInv(wRot) });
    } else {
      refused.push({ code: 'INVALID_COLLIDER', detail: `Unsupported collider[${i}] shape "${String(shape)}"` });
    }
  }
  return { valid, refused };
}

export function createRagdollSolver(options = {}) {
  const id = options.id ?? 'physics.articulated-ragdoll';
  const orderInStage = Number.isInteger(options.orderInStage) ? options.orderInStage : 0;
  const gravity = isFiniteVec3(options.gravity) ? [...options.gravity] : [0, -9.81, 0];
  const damping = isFiniteNumber(options.damping) ? clamp(options.damping, 0, 1) : 0.02;
  const substeps = Number.isInteger(options.substeps) && options.substeps > 0 ? options.substeps : 4;
  const constraintIterations = Number.isInteger(options.constraintIterations) && options.constraintIterations > 0
    ? options.constraintIterations
    : 6;
  const defaultFriction = isFiniteNumber(options.friction) ? clamp(options.friction, 0, 1) : 0.6;
  const defaultJointRadius = isFiniteNumber(options.jointRadius) && options.jointRadius > 0 ? options.jointRadius : 0.05;
  const torsoRadius = isFiniteNumber(options.torsoRadius) && options.torsoRadius > 0 ? options.torsoRadius : 0.09;
  const linkMassKg = isFiniteNumber(options.linkMass_kg) && options.linkMass_kg > 0 ? options.linkMass_kg : 2.5;
  const generalConeRad = ((isFiniteNumber(options.coneLimitDeg) ? options.coneLimitDeg : 75) * Math.PI) / 180;
  const torsoConeRad = ((isFiniteNumber(options.torsoConeDeg) ? options.torsoConeDeg : 55) * Math.PI) / 180;
  const rootLimbConeRad = ((isFiniteNumber(options.rootLimbConeDeg) ? options.rootLimbConeDeg : 110) * Math.PI) / 180;
  const shoulderConeRad = (22 * Math.PI) / 180;

  const claimRoles = {};
  for (const r of [
    'hips', 'spine', 'head',
    'leftUpperArm', 'leftLowerArm', 'leftHand',
    'rightUpperArm', 'rightLowerArm', 'rightHand',
    'leftUpperLeg', 'leftLowerLeg', 'leftFoot',
    'rightUpperLeg', 'rightLowerLeg', 'rightFoot',
  ]) {
    claimRoles[r] = { mode: 'pd-motor', weight: 0.0, priority: 40 };
  }

  const authorityClaim = deepFreeze({
    roleSet: 'vrm-humanoid/1',
    rootAuthority: 'ragdoll-3d',
    defaultMode: 'pd-motor',
    roles: claimRoles,
  });

  const caps = deepFreeze({
    contract: 'animation-solver/1',
    id,
    stage: 'physics-ragdoll',
    roleSets: ['vrm-humanoid/1'],
    supportedBodyKinds: [...SUPPORTED_BODY_KINDS],
    deterministic: true,
    zeroRendererHandles: true,
    features: {
      partialChainBlend: { status: 'supported' },
      fullBodyRagdoll: { status: 'supported' },
      rigidProxyOutput: { status: 'supported' },
      poseSnapshotRecovery: { status: 'supported' },
    },
  });

  function resolvePerJointWeights(activeRig, stepInput, bindOpts, context) {
    const n = activeRig.jointIds.length;
    const weights = new Float64Array(n);
    const activeRoleWeights = {};
    const refused = [];
    const indexById = new Map(activeRig.jointIds.map((jid, i) => [jid, i]));
    const roleMap = activeRig.roleMap;

    const stageOverride = context?.stageOverride ?? {};
    const blendTargets = stepInput?.ragdollBlendTargets && Object.keys(stepInput.ragdollBlendTargets).length > 0
      ? stepInput.ragdollBlendTargets
      : (stageOverride.ragdollBlendTargets ?? bindOpts.ragdollBlendTargets ?? options.ragdollBlendTargets ?? null);

    if (blendTargets && typeof blendTargets === 'object') {
      for (const [role, w] of Object.entries(blendTargets)) {
        if (!VRM_ROLE_SET.has(role)) {
          refused.push({ code: 'UNKNOWN_ROLE', detail: `Unknown role "${role}" in ragdollBlendTargets` });
          continue;
        }
        if (!isFiniteNumber(w) || w < 0 || w > 1) {
          refused.push({ code: 'INVALID_BLEND_WEIGHT', detail: `Blend weight ${String(w)} for role "${role}" outside [0, 1]` });
          continue;
        }
        const idx = indexById.get(roleMap[role] ?? role);
        if (idx !== undefined) {
          weights[idx] = w;
          if (w > 0) activeRoleWeights[role] = w;
        }
      }
      return { weights, activeRoleWeights, refused };
    }

    const maskSpec = stageOverride.mask ?? bindOpts.defaultMask ?? options.defaultMask ?? (
      (bindOpts.blendWeight !== undefined || bindOpts.region !== undefined || options.blendWeight !== undefined || options.region !== undefined)
        ? {
          region: stageOverride.region ?? bindOpts.region ?? options.region ?? 'fullBody',
          blendWeight: stageOverride.blendWeight ?? bindOpts.blendWeight ?? options.blendWeight ?? 0,
        }
        : null
    );

    if (!maskSpec) {
      return { weights, activeRoleWeights, refused };
    }

    const bw = maskSpec.blendWeight !== undefined ? maskSpec.blendWeight : 1.0;
    if (!isFiniteNumber(bw) || bw < 0 || bw > 1) {
      refused.push({ code: 'INVALID_BLEND_WEIGHT', detail: `Ragdoll blendWeight ${String(bw)} outside [0, 1]` });
      return { weights, activeRoleWeights, refused };
    }
    if (bw <= 0) {
      return { weights, activeRoleWeights, refused };
    }

    const regions = maskSpec.region !== undefined
      ? (Array.isArray(maskSpec.region) ? maskSpec.region : [maskSpec.region])
      : (maskSpec.joints ? [] : ['fullBody']);

    for (const reg of regions) {
      const rList = REGION_ROLES[reg];
      if (!rList) {
        refused.push({ code: 'UNKNOWN_REGION', detail: `Unknown region "${String(reg)}"` });
        continue;
      }
      for (const role of rList) {
        const idx = indexById.get(roleMap[role] ?? role);
        if (idx !== undefined) {
          weights[idx] = bw;
          activeRoleWeights[role] = bw;
        }
      }
      if (reg === 'fullBody') {
        weights.fill(bw);
      }
    }

    if (maskSpec.joints && typeof maskSpec.joints === 'object') {
      for (const [k, jw] of Object.entries(maskSpec.joints)) {
        if (!isFiniteNumber(jw) || jw < 0 || jw > 1) {
          refused.push({ code: 'INVALID_JOINT_WEIGHT', detail: `Joint weight ${String(jw)} for "${k}" outside [0, 1]` });
          continue;
        }
        const idx = indexById.get(roleMap[k] ?? k);
        if (idx === undefined) {
          refused.push({ code: 'UNKNOWN_JOINT', detail: `Unknown joint/role "${k}"` });
          continue;
        }
        weights[idx] = jw * bw;
        if (VRM_ROLE_SET.has(k) && weights[idx] > 0) activeRoleWeights[k] = weights[idx];
      }
    }

    for (const [role, jid] of Object.entries(roleMap)) {
      const idx = indexById.get(jid);
      if (idx !== undefined && weights[idx] > 0 && activeRoleWeights[role] === undefined) {
        activeRoleWeights[role] = weights[idx];
      }
    }

    return { weights, activeRoleWeights, refused };
  }

  function applyContactImpulse(pos, prevPos, normal, penetration, friction) {
    const pushed = vAdd(pos, vScale(normal, penetration));
    const disp = vSub(pushed, prevPos);
    const vn = vDot(disp, normal);
    let nextPrev = prevPos;
    if (vn > 0) {
      nextPrev = vAdd(nextPrev, vScale(normal, vn));
    }
    const rel = vSub(pushed, nextPrev);
    const tangent = vSub(rel, vScale(normal, vDot(rel, normal)));
    const keepTangent = 1 - friction * 0.35;
    const normalPart = Math.min(0, vDot(rel, normal));
    nextPrev = vSub(pushed, vAdd(vScale(tangent, keepTangent), vScale(normal, normalPart)));
    pos[0] = pushed[0]; pos[1] = pushed[1]; pos[2] = pushed[2];
    prevPos[0] = nextPrev[0]; prevPos[1] = nextPrev[1]; prevPos[2] = nextPrev[2];
  }

  function resolvePointAgainstCollider(pos, prevPos, rj, col, friction) {
    if (col.shape === 'sphere') {
      const diff = vSub(pos, col.center);
      const dist = vLen(diff);
      const minDist = col.radius + rj;
      if (dist < minDist) {
        const normal = dist > 1e-9 ? vScale(diff, 1 / dist) : [0, 1, 0];
        const pen = minDist - dist;
        applyContactImpulse(pos, prevPos, normal, pen, friction);
        return pen;
      }
    } else if (col.shape === 'capsule') {
      const cp = closestPointOnSegment(pos, col.a, col.b);
      const diff = vSub(pos, cp);
      const dist = vLen(diff);
      const minDist = col.radius + rj;
      if (dist < minDist) {
        const normal = dist > 1e-9 ? vScale(diff, 1 / dist) : [0, 1, 0];
        const pen = minDist - dist;
        applyContactImpulse(pos, prevPos, normal, pen, friction);
        return pen;
      }
    } else if (col.shape === 'plane') {
      const signed = vDot(col.normal, pos) - col.offset;
      if (signed < rj) {
        const pen = rj - signed;
        applyContactImpulse(pos, prevPos, col.normal, pen, friction);
        return pen;
      }
    } else if (col.shape === 'obb') {
      const pL = qRotate(col.invRot, vSub(pos, col.center));
      const he = col.halfExtents;
      const inside = Math.abs(pL[0]) <= he[0] && Math.abs(pL[1]) <= he[1] && Math.abs(pL[2]) <= he[2];
      if (inside) {
        const d0 = he[0] - Math.abs(pL[0]);
        const d1 = he[1] - Math.abs(pL[1]);
        const d2 = he[2] - Math.abs(pL[2]);
        let axis = 0;
        let minD = d0;
        if (d1 < minD) { axis = 1; minD = d1; }
        if (d2 < minD) { axis = 2; minD = d2; }
        const localN = [0, 0, 0];
        localN[axis] = pL[axis] >= 0 ? 1 : -1;
        const normal = qRotate(col.rot, localN);
        const pen = minD + rj;
        applyContactImpulse(pos, prevPos, normal, pen, friction);
        return pen;
      }
      const clamped = [
        clamp(pL[0], -he[0], he[0]),
        clamp(pL[1], -he[1], he[1]),
        clamp(pL[2], -he[2], he[2]),
      ];
      const deltaL = vSub(pL, clamped);
      const dist = vLen(deltaL);
      if (dist < rj) {
        const normal = dist > 1e-9 ? qRotate(col.rot, vScale(deltaL, 1 / dist)) : [0, 1, 0];
        const pen = rj - dist;
        applyContactImpulse(pos, prevPos, normal, pen, friction);
        return pen;
      }
    }
    return 0;
  }

  function makeBound(rig, boundOuterMesh, bindOpts = {}) {
    let rigState = null;
    let elapsedSimTimeS = 0;
    let snapshotCounter = 0;
    let requestSnapshotNext = Boolean(bindOpts.captureSnapshot ?? options.captureSnapshot);

    function initRigState(activeRig, jointWorldMatrices) {
      const n = activeRig.jointIds.length;
      const parentIndices = activeRig.parentIndices;
      const roleMap = activeRig.roleMap;
      const indexById = new Map(activeRig.jointIds.map((jid, i) => [jid, i]));
      const jointToRole = new Map();
      for (const [role, jid] of Object.entries(roleMap)) {
        const idx = indexById.get(jid);
        if (idx !== undefined && !jointToRole.has(idx)) jointToRole.set(idx, role);
      }

      const rootRoleIdx = roleMap.root !== undefined ? (indexById.get(roleMap.root) ?? -1) : -1;
      let hipsIdx = roleMap.hips !== undefined ? (indexById.get(roleMap.hips) ?? -1) : -1;
      if (hipsIdx < 0) {
        hipsIdx = parentIndices.findIndex((p, idx) => idx !== rootRoleIdx && (p < 0 || p === rootRoleIdx));
      }

      const x = new Array(n);
      const prevX = new Array(n);
      const lastKinPos = new Array(n);
      const initPos = new Array(n);
      const initRot = new Array(n);
      const radii = new Float64Array(n);
      const coneLimits = new Float64Array(n);

      const torsoSet = new Set(['hips', 'spine', 'chest', 'upperChest', 'head']);
      const spineConeSet = new Set(['spine', 'chest', 'upperChest', 'neck', 'head']);
      const rootLimbSet = new Set(['leftUpperArm', 'rightUpperArm', 'leftUpperLeg', 'rightUpperLeg']);
      const shoulderSet = new Set(['leftShoulder', 'rightShoulder']);

      for (let j = 0; j < n; j++) {
        const trs = decomposeTRS(jointWorldMatrices[j]);
        x[j] = trs.translation.slice();
        prevX[j] = trs.translation.slice();
        lastKinPos[j] = trs.translation.slice();
        initPos[j] = trs.translation.slice();
        initRot[j] = normalizeQuat(trs.quaternion);
        const role = jointToRole.get(j) ?? activeRig.jointIds[j];
        radii[j] = torsoSet.has(role) ? torsoRadius : defaultJointRadius;
        if (shoulderSet.has(role)) coneLimits[j] = shoulderConeRad;
        else if (spineConeSet.has(role)) coneLimits[j] = torsoConeRad;
        else if (rootLimbSet.has(role)) coneLimits[j] = rootLimbConeRad;
        else coneLimits[j] = generalConeRad;
      }

      const topoOrder = buildTopoOrder(n, parentIndices);
      const childrenOf = Array.from({ length: n }, () => []);
      const distanceEdges = [];
      const coneConstraints = [];

      for (let j = 0; j < n; j++) {
        const p = parentIndices[j];
        if (p >= 0 && p < n && p !== rootRoleIdx && j !== rootRoleIdx) {
          childrenOf[p].push(j);
          const seg = vSub(initPos[j], initPos[p]);
          const len = vLen(seg);
          if (len > 1e-5) {
            distanceEdges.push({ a: p, b: j, restLen: len });
            const restDirLocal = qRotate(qInv(initRot[p]), vScale(seg, 1 / len));
            coneConstraints.push({ parent: p, child: j, restLen: len, restDirLocal, maxAngle: coneLimits[j] });
          }
        }
      }

      const addBrace = (roleA, roleB) => {
        const jA = indexById.get(roleMap[roleA] ?? roleA) ?? -1;
        const jB = indexById.get(roleMap[roleB] ?? roleB) ?? -1;
        if (jA >= 0 && jB >= 0 && jA !== jB) {
          const len = vLen(vSub(initPos[jB], initPos[jA]));
          if (len > 1e-5) distanceEdges.push({ a: jA, b: jB, restLen: len });
        }
      };
      addBrace('leftUpperLeg', 'rightUpperLeg');
      addBrace('spine', 'leftUpperLeg');
      addBrace('spine', 'rightUpperLeg');
      addBrace('leftShoulder', 'rightShoulder');
      addBrace('leftUpperArm', 'rightUpperArm');

      const aimChild = new Int32Array(n).fill(-1);
      const lateralPairs = new Array(n).fill(null);
      for (let j = 0; j < n; j++) {
        const role = jointToRole.get(j) ?? activeRig.jointIds[j];
        const aimRole = ROLE_AIM[role];
        if (aimRole) {
          const cIdx = indexById.get(roleMap[aimRole] ?? aimRole);
          if (cIdx !== undefined && parentIndices[cIdx] === j && vLen(vSub(initPos[cIdx], initPos[j])) > 1e-5) {
            aimChild[j] = cIdx;
          }
        }
        if (aimChild[j] < 0 && role === 'hips') {
          const sIdx = indexById.get(roleMap.spine ?? 'spine');
          if (sIdx !== undefined && vLen(vSub(initPos[sIdx], initPos[j])) > 1e-5) aimChild[j] = sIdx;
        }
        if (aimChild[j] < 0 && childrenOf[j].length > 0) {
          const c = childrenOf[j].find((ch) => vLen(vSub(initPos[ch], initPos[j])) > 1e-5);
          if (c !== undefined) aimChild[j] = c;
        }
        if (role === 'hips') {
          const lLeg = indexById.get(roleMap.leftUpperLeg ?? 'leftUpperLeg') ?? -1;
          const rLeg = indexById.get(roleMap.rightUpperLeg ?? 'rightUpperLeg') ?? -1;
          if (lLeg >= 0 && rLeg >= 0) lateralPairs[j] = [lLeg, rLeg];
        } else if (role === 'upperChest' || role === 'chest') {
          const lArm = indexById.get(roleMap.leftShoulder ?? 'leftShoulder')
            ?? indexById.get(roleMap.leftUpperArm ?? 'leftUpperArm')
            ?? -1;
          const rArm = indexById.get(roleMap.rightShoulder ?? 'rightShoulder')
            ?? indexById.get(roleMap.rightUpperArm ?? 'rightUpperArm')
            ?? -1;
          if (lArm >= 0 && rArm >= 0) lateralPairs[j] = [lArm, rArm];
        }
      }

      return {
        key: activeRig.jointIds.join('\0'),
        n,
        indexById,
        jointToRole,
        rootRoleIdx,
        hipsIdx,
        topoOrder,
        x,
        prevX,
        lastKinPos,
        initPos,
        initRot,
        radii,
        distanceEdges,
        coneConstraints,
        aimChild,
        lateralPairs,
      };
    }

    function estimateJointRotations(state, weights, kinRot) {
      const { n, rootRoleIdx, topoOrder, x, initPos, initRot, aimChild, lateralPairs } = state;
      const worldRot = new Array(n);
      for (let j = 0; j < n; j++) {
        if (weights[j] <= 0 || j === rootRoleIdx) {
          worldRot[j] = kinRot[j].slice();
        }
      }
      for (const j of topoOrder) {
        if (weights[j] <= 0 || j === rootRoleIdx) continue;
        const c = aimChild[j];
        if (c >= 0) {
          const initVec = vSub(initPos[c], initPos[j]);
          const curVec = vSub(x[c], x[j]);
          if (vLen(initVec) > 1e-6 && vLen(curVec) > 1e-6) {
            const initDir = vNorm(initVec);
            const curDir = vNorm(curVec);
            const qSwing = qFromUnitVectors(initDir, curDir);
            let rot = normalizeQuat(qMul(qSwing, initRot[j]));
            const lat = lateralPairs[j];
            if (lat) {
              const initLat = qRotate(qSwing, vSub(initPos[lat[0]], initPos[lat[1]]));
              const curLat = vSub(x[lat[0]], x[lat[1]]);
              const initProj = vSub(initLat, vScale(curDir, vDot(initLat, curDir)));
              const curProj = vSub(curLat, vScale(curDir, vDot(curLat, curDir)));
              if (vLen(initProj) > 1e-5 && vLen(curProj) > 1e-5) {
                const qTwist = qFromUnitVectors(vNorm(initProj), vNorm(curProj));
                rot = normalizeQuat(qMul(qTwist, rot));
              }
            }
            worldRot[j] = rot;
            continue;
          }
        }
        worldRot[j] = initRot[j].slice();
      }
      return worldRot;
    }

    function buildSelfColliderList(activeRig, stepInput, kinPos, kinRot, weights) {
      const proxies = stepInput?.outerMesh?.colliderProxies ?? boundOuterMesh?.colliderProxies ?? [];
      const selfCols = [];
      for (const p of proxies) {
        if (!p || typeof p !== 'object' || !p.role) continue;
        const ownerIdx = rigState.indexById.get(activeRig.roleMap[p.role] ?? p.role);
        if (ownerIdx === undefined || weights[ownerIdx] > 0.5) continue;
        const jid = activeRig.jointIds[ownerIdx];
        const restH = activeRig.restHolderRotations?.[jid] ?? [0, 0, 0, 1];
        const wRot = normalizeQuat(qMul(kinRot[ownerIdx], qInv(restH)));
        const margin = isFiniteNumber(p.margin_m) ? p.margin_m : 0;
        if (p.shape === 'capsule' && isFiniteVec3(p.a_m) && isFiniteVec3(p.b_m) && isFiniteNumber(p.radius_m)) {
          selfCols.push({
            ownerIdx,
            shape: 'capsule',
            a: vAdd(kinPos[ownerIdx], qRotate(wRot, p.a_m)),
            b: vAdd(kinPos[ownerIdx], qRotate(wRot, p.b_m)),
            radius: p.radius_m + margin,
          });
        } else if (p.shape === 'sphere' && isFiniteVec3(p.center_m) && isFiniteNumber(p.radius_m)) {
          selfCols.push({
            ownerIdx,
            shape: 'sphere',
            center: vAdd(kinPos[ownerIdx], qRotate(wRot, p.center_m)),
            radius: p.radius_m + margin,
          });
        } else if (p.shape === 'obb' && isFiniteVec3(p.min_m) && isFiniteVec3(p.max_m)) {
          const cLocal = vScale(vAdd(p.min_m, p.max_m), 0.5);
          const he = vScale(vSub(p.max_m, p.min_m), 0.5).map((v) => v + margin);
          selfCols.push({
            ownerIdx,
            shape: 'obb',
            center: vAdd(kinPos[ownerIdx], qRotate(wRot, cLocal)),
            halfExtents: he,
            rot: wRot,
            invRot: qInv(wRot),
          });
        }
      }
      return selfCols;
    }

    return Object.freeze({
      id,
      stage: 'physics-ragdoll',
      orderInStage,
      authorityClaim,
      capabilities: () => caps,
      restore(state = null) {
        if (!state) {
          rigState = null;
          elapsedSimTimeS = 0;
          return;
        }
        if (state.reset === true) {
          rigState = null;
          elapsedSimTimeS = 0;
        }
        if (state.captureSnapshot === true) {
          requestSnapshotNext = true;
        }
      },
      step(dt_s, stepInput, context) {
        const activeRig = rig ?? context?.rig;
        const parentIndices = activeRig.parentIndices;
        const roleMap = activeRig.roleMap ?? resolveRoleMap(activeRig.jointIds);
        const hasBaseMatrices = Array.isArray(context?.baseLocalMatrices) && context.baseLocalMatrices.length === activeRig.jointIds.length;
        const upstreamLocals = hasBaseMatrices
          ? context.baseLocalMatrices.map((m) => m.slice())
          : activeRig.bindLocalMatrices.map((m) => m.slice());

        const indexById = new Map(activeRig.jointIds.map((jid, i) => [jid, i]));
        const rots = {};
        for (const [role, jid] of Object.entries(roleMap)) {
          const idx = indexById.get(jid);
          if (idx !== undefined) {
            const inQ = stepInput?.inputPose?.jointLocalRotations?.[role];
            if (isFiniteQuat(inQ)) {
              const nq = normalizeQuat(inQ);
              rots[role] = nq;
              if (!hasBaseMatrices) {
                const trs = decomposeTRS(upstreamLocals[idx]);
                upstreamLocals[idx] = composeTRS(trs.translation, nq, trs.scale);
              }
            } else {
              rots[role] = normalizeQuat(decomposeTRS(upstreamLocals[idx]).quaternion);
            }
          }
        }

        const rootMatrix = stepInput?.inputPose?.rootMatrix ?? IDENTITY_MAT4;
        const jointWorldMatrices = computeWorldMatrices(rootMatrix, upstreamLocals, parentIndices);
        const mask = cloneAuthorityMask(stepInput?.authorityMask);

        const rawColliders = context?.stageOverride?.colliders
          ?? stepInput?.worldColliders
          ?? bindOpts.colliders
          ?? options.colliders
          ?? [];
        const { valid: validColliders, refused: colliderRefusals } = parseWorldColliders(rawColliders, rootMatrix);
        const { weights, activeRoleWeights, refused: weightRefusals } = resolvePerJointWeights(activeRig, stepInput, bindOpts, context);
        const allRefusals = [...colliderRefusals, ...weightRefusals];

        const gq = stepInput?.groundQuery;
        const stageGroundY = context?.stageOverride?.groundY;
        let effectiveGroundY = null;
        if (stageGroundY !== undefined && stageGroundY !== null) {
          if (!isFiniteNumber(stageGroundY)) {
            allRefusals.push({ code: 'INVALID_GROUND', detail: `Invalid groundY (${String(stageGroundY)})` });
          } else {
            effectiveGroundY = stageGroundY;
          }
        } else if (gq && isFiniteNumber(gq.rootFloorY_m)) {
          effectiveGroundY = gq.rootFloorY_m;
        } else if (options.useGround !== false) {
          effectiveGroundY = isFiniteNumber(options.groundY) ? options.groundY : 0;
        }
        const groundNormal = isFiniteVec3(gq?.normal) && vLen(gq.normal) > 1e-9 ? vNorm(gq.normal) : [0, 1, 0];
        const friction = isFiniteNumber(gq?.friction) ? clamp(gq.friction, 0, 1) : defaultFriction;

        const key = activeRig.jointIds.join('\0');
        if (!rigState || rigState.key !== key) {
          rigState = initRigState({ ...activeRig, roleMap }, jointWorldMatrices);
        }

        let maxWeight = 0;
        for (let j = 0; j < weights.length; j++) {
          if (weights[j] > maxWeight) maxWeight = weights[j];
        }

        // Fast zero-weight pass-through: exact 0.0 matrix diff parity while keeping kinematic tracking warm.
        if (maxWeight <= 0) {
          for (let j = 0; j < rigState.n; j++) {
            const trs = decomposeTRS(jointWorldMatrices[j]);
            rigState.x[j] = trs.translation.slice();
            rigState.prevX[j] = trs.translation.slice();
            rigState.lastKinPos[j] = trs.translation.slice();
          }
          return {
            schema: 'animation-solver-step-output/1',
            solverId: id,
            stage: 'physics-ragdoll',
            refused: allRefusals.length > 0 ? `${allRefusals[0].code}: ${allRefusals[0].detail}` : null,
            authorityMask: mask,
            jointLocalRotations: rots,
            rootDelta: { mode: 'none', deltaTranslation_m: [0, 0, 0], deltaRotation: [0, 0, 0, 1] },
            report: {
              solverId: id,
              stage: 'physics-ragdoll',
              changedRoles: [],
              maxPenetration_m: 0,
              activeRagdollBlend: {},
              substeps: 0,
            },
          };
        }

        const n = rigState.n;
        const kinPos = new Array(n);
        const kinRot = new Array(n);
        const kinScale = new Array(n);
        for (let j = 0; j < n; j++) {
          const trs = decomposeTRS(jointWorldMatrices[j]);
          kinPos[j] = trs.translation;
          kinRot[j] = normalizeQuat(trs.quaternion);
          kinScale[j] = trs.scale;
        }

        const { x, prevX, lastKinPos, radii, distanceEdges, coneConstraints, rootRoleIdx, hipsIdx } = rigState;
        const invMass = new Float64Array(n);
        for (let j = 0; j < n; j++) {
          invMass[j] = weights[j] > 0 && j !== rootRoleIdx ? 1 : 0;
          if (invMass[j] === 0 && dt_s <= 0) {
            x[j] = kinPos[j].slice();
            prevX[j] = kinPos[j].slice();
          }
        }

        // Apply externalImpulses at step start
        const impulses = Array.isArray(stepInput?.externalImpulses) ? stepInput.externalImpulses : [];
        if (dt_s > 0 && impulses.length > 0) {
          const hImp = dt_s / substeps;
          for (const imp of impulses) {
            if (!imp || !VRM_ROLE_SET.has(imp.role) || !isFiniteVec3(imp.impulse_Ns)) continue;
            const j = rigState.indexById.get(roleMap[imp.role] ?? imp.role);
            if (j === undefined || invMass[j] === 0) continue;
            const dv = vScale(imp.impulse_Ns, hImp / linkMassKg);
            prevX[j] = vSub(prevX[j], dv);
            const child = rigState.aimChild[j];
            if (child >= 0 && invMass[child] > 0) {
              const offset = isFiniteVec3(imp.pointOffset_m) ? imp.pointOffset_m : [0, 0, 0];
              const leverGain = 1 + Math.min(1, vLen(offset) * 2);
              prevX[child] = vSub(prevX[child], vScale(dv, leverGain));
            }
          }
        }

        const selfColliders = buildSelfColliderList({ ...activeRig, roleMap }, stepInput, kinPos, kinRot, weights);
        let maxPenetrationM = 0;

        if (dt_s > 0) {
          elapsedSimTimeS += dt_s;
          const h = dt_s / substeps;
          const hSq = h * h;
          const dampKeep = 1 - damping;

          for (let sub = 0; sub < substeps; sub++) {
            const alpha = (sub + 1) / substeps;
            for (let j = 0; j < n; j++) {
              if (invMass[j] === 0) {
                const targetAnchor = vLerp(lastKinPos[j], kinPos[j], alpha);
                prevX[j] = x[j].slice();
                x[j] = targetAnchor;
              } else {
                const vx = (x[j][0] - prevX[j][0]) * dampKeep;
                const vy = (x[j][1] - prevX[j][1]) * dampKeep;
                const vz = (x[j][2] - prevX[j][2]) * dampKeep;
                prevX[j][0] = x[j][0];
                prevX[j][1] = x[j][1];
                prevX[j][2] = x[j][2];
                x[j][0] += vx + gravity[0] * hSq;
                x[j][1] += vy + gravity[1] * hSq;
                x[j][2] += vz + gravity[2] * hSq;
              }
            }

            for (let iter = 0; iter < constraintIterations; iter++) {
              for (let e = 0; e < distanceEdges.length; e++) {
                const { a, b, restLen } = distanceEdges[e];
                const wA = invMass[a];
                const wB = invMass[b];
                const wSum = wA + wB;
                if (wSum <= 0) continue;
                const delta = vSub(x[b], x[a]);
                const dist = vLen(delta);
                const dir = dist > 1e-9 ? vScale(delta, 1 / dist) : [0, -1, 0];
                const err = dist - restLen;
                const corr = vScale(dir, err / wSum);
                if (wA > 0) x[a] = vAdd(x[a], vScale(corr, wA));
                if (wB > 0) x[b] = vSub(x[b], vScale(corr, wB));
              }

              const estRot = estimateJointRotations(rigState, weights, kinRot);
              for (let c = 0; c < coneConstraints.length; c++) {
                const { parent, child, restLen, restDirLocal, maxAngle } = coneConstraints[c];
                const wP = invMass[parent];
                const wC = invMass[child];
                const wSum = wP + wC;
                if (wSum <= 0) continue;
                const seg = vSub(x[child], x[parent]);
                const segLen = vLen(seg);
                if (segLen <= 1e-9) continue;
                const curDir = vScale(seg, 1 / segLen);
                const refDir = vNorm(qRotate(estRot[parent], restDirLocal));
                const dot = clamp(vDot(refDir, curDir), -1, 1);
                const angle = Math.acos(dot);
                if (angle > maxAngle) {
                  const axisRaw = vCross(refDir, curDir);
                  const axis = vLen(axisRaw) > 1e-9 ? vNorm(axisRaw) : [1, 0, 0];
                  const clampedDir = qRotate(axisAngleQuat(axis, maxAngle), refDir);
                  const wantChild = vAdd(x[parent], vScale(clampedDir, restLen));
                  const diff = vSub(wantChild, x[child]);
                  const stiffness = 0.65;
                  if (wC > 0) x[child] = vAdd(x[child], vScale(diff, (wC / wSum) * stiffness));
                  if (wP > 0) x[parent] = vSub(x[parent], vScale(diff, (wP / wSum) * stiffness));
                }
              }

              for (let j = 0; j < n; j++) {
                if (invMass[j] === 0) continue;
                const rj = radii[j];

                if (effectiveGroundY !== null && x[j][1] < effectiveGroundY + rj) {
                  const pen = effectiveGroundY + rj - x[j][1];
                  applyContactImpulse(x[j], prevX[j], groundNormal, pen, friction);
                }

                for (let k = 0; k < validColliders.length; k++) {
                  resolvePointAgainstCollider(x[j], prevX[j], rj, validColliders[k], friction);
                }

                for (let sIdx = 0; sIdx < selfColliders.length; sIdx++) {
                  const scol = selfColliders[sIdx];
                  if (scol.ownerIdx === j || parentIndices[j] === scol.ownerIdx) continue;
                  resolvePointAgainstCollider(x[j], prevX[j], rj * 0.75, scol, friction);
                }
              }
            }
          }
        }

        // Measure post-solve residual penetration (0.0 when settled outside colliders)
        for (let j = 0; j < n; j++) {
          if (invMass[j] === 0) continue;
          const rj = radii[j];
          if (effectiveGroundY !== null && x[j][1] < effectiveGroundY + rj - 1e-4) {
            maxPenetrationM = Math.max(maxPenetrationM, effectiveGroundY + rj - x[j][1]);
          }
          for (const col of validColliders) {
            if (col.shape === 'sphere') {
              const d = vLen(vSub(x[j], col.center));
              if (d < col.radius + rj - 1e-4) maxPenetrationM = Math.max(maxPenetrationM, col.radius + rj - d);
            }
          }
        }

        for (let j = 0; j < n; j++) {
          lastKinPos[j] = kinPos[j].slice();
          if (invMass[j] === 0 && j !== rootRoleIdx) {
            x[j] = kinPos[j].slice();
          }
        }

        const worldRot = estimateJointRotations(rigState, weights, kinRot);
        for (const j of rigState.topoOrder) {
          if (weights[j] <= 0 || j === rootRoleIdx) continue;
          if (rigState.aimChild[j] < 0) {
            const p = parentIndices[j];
            if (p >= 0 && p !== rootRoleIdx) {
              const qParentDelta = qMul(worldRot[p], qInv(rigState.initRot[p]));
              worldRot[j] = normalizeQuat(qMul(qParentDelta, rigState.initRot[j]));
            }
          }
        }

        const hipsWeight = hipsIdx >= 0 ? weights[hipsIdx] : 0;
        const fullBodyRoot = options.driveRoot !== false && hipsWeight >= 0.999;

        let rootDelta = {
          mode: 'none',
          deltaTranslation_m: [0, 0, 0],
          deltaRotation: [0, 0, 0, 1],
        };
        const nextRootMatrix = rootMatrix.slice();
        if (fullBodyRoot && hipsIdx >= 0) {
          const hipsDelta = vSub(x[hipsIdx], kinPos[hipsIdx]);
          rootDelta = {
            mode: 'ragdoll-3d',
            deltaTranslation_m: hipsDelta,
            deltaRotation: [0, 0, 0, 1],
          };
          nextRootMatrix[12] += hipsDelta[0];
          nextRootMatrix[13] += hipsDelta[1];
          nextRootMatrix[14] += hipsDelta[2];
          mask.rootAuthority = 'ragdoll-3d';
          if (rootRoleIdx >= 0 && weights[rootRoleIdx] > 0) {
            x[rootRoleIdx] = [
              kinPos[rootRoleIdx][0] + hipsDelta[0],
              Math.max(effectiveGroundY ?? -Infinity, kinPos[rootRoleIdx][1] + hipsDelta[1]),
              kinPos[rootRoleIdx][2] + hipsDelta[2],
            ];
            prevX[rootRoleIdx] = x[rootRoleIdx].slice();
          }
        } else if (mask.rootAuthority === 'ragdoll-3d') {
          mask.rootAuthority = 'none';
        }

        const fullSimWorld = new Array(n);
        for (let j = 0; j < n; j++) {
          fullSimWorld[j] = weights[j] <= 0
            ? jointWorldMatrices[j].slice()
            : composeTRS(x[j], worldRot[j], kinScale[j]);
        }

        const jointLocalMatrices = new Array(n);
        const changedRoles = [];
        for (let j = 0; j < n; j++) {
          const w = weights[j];
          if (w <= 0) {
            jointLocalMatrices[j] = upstreamLocals[j].slice();
          } else {
            const p = parentIndices[j];
            const parentWorld = p >= 0 ? fullSimWorld[p] : nextRootMatrix;
            const fullRagdollLocal = multiplyMat4(invertMat4(parentWorld), fullSimWorld[j]);
            jointLocalMatrices[j] = w >= 1 ? fullRagdollLocal : blendMat4TRS(upstreamLocals[j], fullRagdollLocal, w);
            const role = rigState.jointToRole.get(j);
            if (role && VRM_ROLE_SET.has(role)) {
              const ragQuat = normalizeQuat(decomposeTRS(fullRagdollLocal).quaternion);
              rots[role] = w >= 1 ? ragQuat : slerpQuat(rots[role] ?? [0, 0, 0, 1], ragQuat, w);
              mask.roles[role] = { mode: 'pd-motor', weight: w, ownerSolverId: id, priority: 40 };
              changedRoles.push(role);
            }
          }
        }

        const finalWorld = computeWorldMatrices(nextRootMatrix, jointLocalMatrices, parentIndices);
        const invNextRoot = invertMat4(nextRootMatrix);
        const invNextRootRot = qInv(normalizeQuat(decomposeTRS(nextRootMatrix).quaternion));

        // Build keyed proxyTransforms ({ [proxyId]: { role, position_m, rotation, scale, localOrHolderMatrix } })
        const proxyTransforms = {};
        const proxyBindings = context?.stageOverride?.proxyRoles ?? bindOpts.proxyRoles ?? options.proxyRoles ?? null;
        if (proxyBindings && typeof proxyBindings === 'object') {
          for (const [proxyId, role] of Object.entries(proxyBindings)) {
            if (!VRM_ROLE_SET.has(role)) continue;
            const j = indexById.get(roleMap[role] ?? role);
            if (j === undefined) continue;
            const wTrs = decomposeTRS(finalWorld[j]);
            const holderPos = transformPoint(invNextRoot, wTrs.translation);
            const holderRot = normalizeQuat(qMul(invNextRootRot, normalizeQuat(wTrs.quaternion)));
            proxyTransforms[proxyId] = {
              role,
              position_m: holderPos,
              rotation: holderRot,
              scale: [1, 1, 1],
              localOrHolderMatrix: composeTRS(holderPos, holderRot, [1, 1, 1]),
            };
          }
        } else {
          for (let j = 0; j < n; j++) {
            if (weights[j] <= 0 || j === rootRoleIdx) continue;
            const role = rigState.jointToRole.get(j);
            if (!role || !VRM_ROLE_SET.has(role)) continue;
            const aim = rigState.aimChild[j];
            const wTrs = decomposeTRS(finalWorld[j]);
            let worldCenter = wTrs.translation;
            if (aim >= 0) {
              const aimTrs = decomposeTRS(finalWorld[aim]);
              worldCenter = vLerp(wTrs.translation, aimTrs.translation, 0.5);
            }
            const holderPos = transformPoint(invNextRoot, worldCenter);
            const holderRot = normalizeQuat(qMul(invNextRootRot, normalizeQuat(wTrs.quaternion)));
            const proxyId = `proxy-${role}`;
            proxyTransforms[proxyId] = {
              role,
              position_m: holderPos,
              rotation: holderRot,
              scale: [1, 1, 1],
              localOrHolderMatrix: composeTRS(holderPos, holderRot, [1, 1, 1]),
            };
          }
        }

        let poseSnapshot = null;
        if (requestSnapshotNext || context?.stageOverride?.captureSnapshot === true) {
          requestSnapshotNext = false;
          snapshotCounter += 1;
          poseSnapshot = {
            snapshotId: `ragdoll-snap-${snapshotCounter}`,
            capturedAt_s: Number(elapsedSimTimeS.toFixed(6)),
            jointLocalRotations: { ...rots },
          };
        }

        return {
          schema: 'animation-solver-step-output/1',
          solverId: id,
          stage: 'physics-ragdoll',
          refused: allRefusals.length > 0 ? `${allRefusals[0].code}: ${allRefusals[0].detail}` : null,
          authorityMask: mask,
          jointLocalRotations: rots,
          jointLocalMatrices,
          rootDelta,
          proxyTransforms,
          ...(poseSnapshot ? { poseSnapshot } : {}),
          report: {
            solverId: id,
            stage: 'physics-ragdoll',
            changedRoles: [...new Set(changedRoles)],
            maxPenetration_m: maxPenetrationM,
            activeRagdollBlend: activeRoleWeights,
            substeps,
          },
        };
      },
      dispose() {
        rigState = null;
      },
    });
  }

  const defaultBound = makeBound(null, null, options);
  return Object.freeze({
    schema: 'animation-solver/1',
    id,
    stage: 'physics-ragdoll',
    orderInStage,
    moduleContract: 'animation-solver/1',
    authorityClaim,
    capabilities: () => caps,
    bind(rig, outerMesh = null, bindOptions = {}) {
      const rigCheck = validateRigDescriptor(rig, { requireAll15Roles: bindOptions.allowPartialRig !== true });
      if (!rigCheck.ok) return { refused: rigCheck.refused };
      const meshCheck = validateOuterMeshView(outerMesh);
      if (!meshCheck.ok) return { refused: meshCheck.refused };
      const optLeak = scanCommonInvariants(bindOptions, '$.options').find((f) => f.code === 'THREE_OBJECT_LEAK');
      if (optLeak) return { refused: `${optLeak.code}: ${optLeak.detail}` };
      return makeBound({ ...rig, roleMap: rigCheck.roleMap }, outerMesh, { ...options, ...bindOptions });
    },
    restore: (s) => defaultBound.restore(s),
    step: (dt_s, stepInput, ctx) => defaultBound.step(dt_s, stepInput, ctx),
    dispose: () => defaultBound.dispose(),
  });
}
