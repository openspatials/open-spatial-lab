// pipeline.mjs: renderer-neutral 6-stage animation and physics solver pipeline ("animation-solver-pipeline/1").
// Stages: 0:restore -> 1:base-motion -> 2:kinematic-ik -> 3:physics-ragdoll -> 4:secondary-deformation -> 5:pose-output.

import { multiplyMat4, decomposeTRS, composeTRS, IDENTITY_MAT4 } from '../../core/math.mjs';
import {
  ROLE_ORDER,
  REQUIRED_ROLES,
  TORSO_ROLES,
  SIDES,
  sideName,
  HAND_SET,
  FOOT_SET,
  detectRig,
} from '../../process/rig/roles.mjs';

export const STAGE_ORDER = Object.freeze([
  'restore',
  'base-motion',
  'kinematic-ik',
  'physics-ragdoll',
  'secondary-deformation',
  'pose-output',
]);

export const SOLVER_STAGES = STAGE_ORDER;

export const STAGE_NAME_TO_INDEX = Object.freeze({
  restore: 0,
  'base-motion': 1,
  'kinematic-ik': 2,
  'physics-ragdoll': 3,
  'secondary-deformation': 4,
  'pose-output': 5,
});

export const REQUIRED_STAGE_INDICES = Object.freeze([0, 1, 5]);
export const VRM_HUMANOID_66_ROLES = Object.freeze([...ROLE_ORDER]);
export const REQUIRED_15_ROLES = Object.freeze([...REQUIRED_ROLES]);

const VRM_ROLE_SET = new Set(VRM_HUMANOID_66_ROLES);
const SUPPORTED_BODY_KINDS = Object.freeze(['glb-body', 'procedural-body', 'ragdoll-splat-body']);
const BODY_KIND_SET = new Set(SUPPORTED_BODY_KINDS);
const VALID_AUTHORITY_MODES = new Set([
  'exclusive',
  'slerp-blend',
  'pd-motor',
  'additive',
  'yield-if-claimed',
  'read-only',
]);
const VALID_ROOT_AUTHORITIES = new Set(['none', 'vertical-dip-only', 'ragdoll-3d']);
const FORBIDDEN_HANDLE_KEYS = new Set([
  'isObject3D',
  'isBone',
  'isSkinnedMesh',
  'isMesh',
  'isBufferGeometry',
  'isMaterial',
  'isTexture',
  'matrixWorld',
  'modelViewMatrix',
  'threeConstructor',
]);
const ENGINE_TAG_PREFIX = ['THR', 'EE.'].join('');

export const REGION_ROLES = Object.freeze((() => {
  const freeze = (list) => Object.freeze([...new Set(list)]);
  const armRoles = (s) => {
    const n = sideName(s);
    return freeze([`${n}Shoulder`, `${n}UpperArm`, `${n}LowerArm`, ...HAND_SET(s)]);
  };
  const legRoles = (s) => {
    const n = sideName(s);
    return freeze([`${n}UpperLeg`, `${n}LowerLeg`, ...FOOT_SET(s)]);
  };
  return {
    fullBody: freeze(ROLE_ORDER),
    upperBody: freeze([
      'spine', 'chest', 'upperChest', 'neck', 'head', 'headTip',
      ...SIDES.flatMap((s) => armRoles(s)),
    ]),
    lowerBody: freeze([
      'hips',
      ...SIDES.flatMap((s) => legRoles(s)),
    ]),
    torso: freeze(TORSO_ROLES),
    headNeck: freeze(['neck', 'head', 'headTip']),
    leftArm: armRoles('l'),
    rightArm: armRoles('r'),
    leftLeg: legRoles('l'),
    rightLeg: legRoles('r'),
  };
})());

export function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

export function isFiniteMat4(m) {
  if (!Array.isArray(m) && !ArrayBuffer.isView(m)) return false;
  if (m.length !== 16) return false;
  for (let i = 0; i < 16; i++) {
    if (typeof m[i] !== 'number' || !Number.isFinite(m[i])) return false;
  }
  return true;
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
  for (let i = 0; i < 4; i++) {
    if (!isFiniteNumber(q[i])) return false;
  }
  const len = Math.hypot(q[0], q[1], q[2], q[3]);
  return len > 1e-9 && Number.isFinite(len);
}

export function normalizeQuat(q) {
  if (!Array.isArray(q) && !ArrayBuffer.isView(q)) return [0, 0, 0, 1];
  const len = Math.hypot(q[0], q[1], q[2], q[3]);
  if (!(len > 1e-12) || !Number.isFinite(len)) return [0, 0, 0, 1];
  return [q[0] / len, q[1] / len, q[2] / len, q[3] / len];
}

export function slerpQuat(a, b, t) {
  const qa = normalizeQuat(a);
  let qb = normalizeQuat(b);
  let dot = qa[0] * qb[0] + qa[1] * qb[1] + qa[2] * qb[2] + qa[3] * qb[3];
  if (dot < 0) {
    dot = -dot;
    qb = [-qb[0], -qb[1], -qb[2], -qb[3]];
  }
  if (dot > 0.9995) {
    return normalizeQuat([
      qa[0] + (qb[0] - qa[0]) * t,
      qa[1] + (qb[1] - qa[1]) * t,
      qa[2] + (qb[2] - qa[2]) * t,
      qa[3] + (qb[3] - qa[3]) * t,
    ]);
  }
  const theta0 = Math.acos(Math.min(1, dot));
  const theta = theta0 * t;
  const sinTheta0 = Math.sin(theta0);
  const s0 = Math.cos(theta) - (dot * Math.sin(theta)) / sinTheta0;
  const s1 = Math.sin(theta) / sinTheta0;
  return normalizeQuat([
    s0 * qa[0] + s1 * qb[0],
    s0 * qa[1] + s1 * qb[1],
    s0 * qa[2] + s1 * qb[2],
    s0 * qa[3] + s1 * qb[3],
  ]);
}

export function blendMat4TRS(mA, mB, t) {
  const a = decomposeTRS(mA);
  const b = decomposeTRS(mB);
  const translation = [
    a.translation[0] + (b.translation[0] - a.translation[0]) * t,
    a.translation[1] + (b.translation[1] - a.translation[1]) * t,
    a.translation[2] + (b.translation[2] - a.translation[2]) * t,
  ];
  const scale = [
    a.scale[0] + (b.scale[0] - a.scale[0]) * t,
    a.scale[1] + (b.scale[1] - a.scale[1]) * t,
    a.scale[2] + (b.scale[2] - a.scale[2]) * t,
  ];
  const quaternion = slerpQuat(a.quaternion, b.quaternion, t);
  return composeTRS(translation, quaternion, scale);
}

export function invertMat4(m) {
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

export function deepFreeze(val) {
  if (!val || typeof val !== 'object' || Object.isFrozen(val)) return val;
  Object.freeze(val);
  if (Array.isArray(val)) {
    for (let i = 0; i < val.length; i++) deepFreeze(val[i]);
  } else if (!ArrayBuffer.isView(val)) {
    for (const k of Object.keys(val)) deepFreeze(val[k]);
  }
  return val;
}

export function scanCommonInvariants(node, path = '$', seen = new Set()) {
  const faults = [];
  if (typeof node === 'number') {
    if (!Number.isFinite(node)) {
      faults.push({ code: 'NON_FINITE_NUMBER', tag: 'non-finite-number', detail: `${path}: non-finite number ${String(node)}` });
    }
    return faults;
  }
  if (!node || typeof node !== 'object') return faults;
  if (seen.has(node)) return faults;
  seen.add(node);

  if (Array.isArray(node) || ArrayBuffer.isView(node)) {
    for (let i = 0; i < node.length; i++) {
      const v = node[i];
      if (typeof v === 'number') {
        if (!Number.isFinite(v)) {
          faults.push({ code: 'NON_FINITE_NUMBER', tag: 'non-finite-number', detail: `${path}[${i}]: non-finite number ${String(v)}` });
        }
      } else if (v && typeof v === 'object') {
        faults.push(...scanCommonInvariants(v, `${path}[${i}]`, seen));
      }
    }
    return faults;
  }

  for (const key of FORBIDDEN_HANDLE_KEYS) {
    if (key in node) {
      faults.push({
        code: 'THREE_OBJECT_LEAK',
        tag: 'three-object-leak',
        detail: `${path}.${key}: forbidden renderer handle property`,
      });
    }
  }

  for (const [k, v] of Object.entries(node)) {
    const sub = `${path}.${k}`;
    if (FORBIDDEN_HANDLE_KEYS.has(k)) continue;
    if (typeof v === 'string' && v.startsWith(ENGINE_TAG_PREFIX)) {
      faults.push({
        code: 'THREE_OBJECT_LEAK',
        tag: 'three-object-leak',
        detail: `${sub}: forbidden renderer constructor tag "${v}"`,
      });
    } else if (typeof v === 'number') {
      if (!Number.isFinite(v)) {
        faults.push({ code: 'NON_FINITE_NUMBER', tag: 'non-finite-number', detail: `${sub}: non-finite number ${String(v)}` });
      }
    } else if (v && typeof v === 'object') {
      faults.push(...scanCommonInvariants(v, sub, seen));
    }
  }
  return faults;
}

export function resolveRoleMap(jointIds, roleToJoint = null) {
  if (roleToJoint && typeof roleToJoint === 'object') return { ...roleToJoint };
  const have = new Set(jointIds);
  const direct = {};
  for (const role of ROLE_ORDER) {
    if (have.has(role)) direct[role] = role;
  }
  if (REQUIRED_ROLES.every((r) => Boolean(direct[r]))) return direct;
  const detected = detectRig(jointIds);
  return detected ? { ...detected.roles } : direct;
}

export function computeWorldMatrices(rootMatrix, localMatrices, parentIndices) {
  const n = localMatrices.length;
  const out = new Array(n);
  const state = new Uint8Array(n);
  const visit = (j) => {
    if (state[j] === 2) return out[j];
    if (state[j] === 1) {
      out[j] = multiplyMat4(rootMatrix, localMatrices[j]);
      state[j] = 2;
      return out[j];
    }
    state[j] = 1;
    const p = parentIndices[j];
    const parentWorld = p >= 0 && p < n ? visit(p) : rootMatrix;
    out[j] = multiplyMat4(parentWorld, localMatrices[j]);
    state[j] = 2;
    return out[j];
  };
  for (let j = 0; j < n; j++) visit(j);
  return out;
}

export function validateRigDescriptor(rig, { requireAll15Roles = true } = {}) {
  if (!rig || typeof rig !== 'object') {
    return { ok: false, refused: 'INVALID_RIG: rig descriptor must be an object' };
  }
  const handleFaults = scanCommonInvariants(rig, '$.rig');
  const leak = handleFaults.find((f) => f.code === 'THREE_OBJECT_LEAK');
  if (leak) return { ok: false, refused: `${leak.code}: ${leak.detail}` };
  const nonFinite = handleFaults.find((f) => f.code === 'NON_FINITE_NUMBER');
  if (nonFinite) return { ok: false, refused: `NON_FINITE_POSE: ${nonFinite.detail}` };

  if (!Array.isArray(rig.jointIds) || rig.jointIds.length === 0 || !rig.jointIds.every((id) => typeof id === 'string' && id.length > 0)) {
    return { ok: false, refused: 'INVALID_RIG: rig.jointIds must be a non-empty string array' };
  }
  if (!Array.isArray(rig.parentJointIds) || rig.parentJointIds.length !== rig.jointIds.length) {
    return { ok: false, refused: 'INVALID_RIG: rig.parentJointIds must match rig.jointIds length' };
  }
  const jointSet = new Set(rig.jointIds);
  const parentMap = new Map(rig.jointIds.map((id, idx) => [id, rig.parentJointIds[idx]]));
  for (const id of rig.jointIds) {
    const seen = new Set();
    let cur = id;
    while (cur != null) {
      if (!jointSet.has(cur)) return { ok: false, refused: `INVALID_RIG: unknown parentJointId "${cur}"` };
      if (seen.has(cur)) return { ok: false, refused: `INVALID_RIG: cycle detected at joint "${id}"` };
      seen.add(cur);
      cur = parentMap.get(cur) ?? null;
    }
  }

  const roleSet = rig.roleSet ?? 'vrm-humanoid/1';
  const roleMap = resolveRoleMap(rig.jointIds, rig.roleMap ?? null);
  if (roleSet === 'vrm-humanoid/1') {
    for (const [role, jid] of Object.entries(roleMap)) {
      if (!VRM_ROLE_SET.has(role)) {
        return { ok: false, refused: `UNKNOWN_ROLE: unknown role "${role}" in rig.roleMap` };
      }
      if (!jointSet.has(jid)) {
        return { ok: false, refused: `INVALID_RIG: role "${role}" maps to missing joint "${jid}"` };
      }
    }
    if (requireAll15Roles) {
      const missing = REQUIRED_15_ROLES.filter((r) => !roleMap[r]);
      if (missing.length > 0) {
        return { ok: false, refused: `MISSING_REQUIRED_ROLES: rig missing required roles [${missing.join(', ')}]` };
      }
    }
  }

  return { ok: true, refused: null, roleMap };
}

export function validateOuterMeshView(outerMesh) {
  if (outerMesh == null) return { ok: true, refused: null };
  if (typeof outerMesh !== 'object' || Array.isArray(outerMesh)) {
    return { ok: false, refused: 'INVALID_OUTER_MESH: outerMesh must be a plain object' };
  }
  const handleFaults = scanCommonInvariants(outerMesh, '$.outerMesh');
  const leak = handleFaults.find((f) => f.code === 'THREE_OBJECT_LEAK');
  if (leak) return { ok: false, refused: `${leak.code}: ${leak.detail}` };
  const nonFinite = handleFaults.find((f) => f.code === 'NON_FINITE_NUMBER');
  if (nonFinite) return { ok: false, refused: `INVALID_OUTER_MESH: ${nonFinite.detail}` };

  if (outerMesh.bodyKind !== undefined && !BODY_KIND_SET.has(outerMesh.bodyKind)) {
    return { ok: false, refused: `UNSUPPORTED_BODY_KIND: "${String(outerMesh.bodyKind)}"` };
  }
  return { ok: true, refused: null };
}

export function rigFromPose(pose, options = {}) {
  const jointIds = Array.from(pose.jointIds);
  const parentJointIds = Array.from(pose.parentJointIds);
  const bindLocalMatrices = pose.jointLocalMatrices.map((m) => Array.from(m));
  const indexById = new Map(jointIds.map((id, i) => [id, i]));
  const parentIndices = parentJointIds.map((pid) => (pid == null ? -1 : (indexById.get(pid) ?? -1)));
  const holderRestMatrices = computeWorldMatrices(IDENTITY_MAT4, bindLocalMatrices, parentIndices);
  const restPose = {};
  const restHolderRotations = {};
  for (let i = 0; i < jointIds.length; i++) {
    const trs = decomposeTRS(bindLocalMatrices[i]);
    const hTrs = decomposeTRS(holderRestMatrices[i]);
    restPose[jointIds[i]] = {
      translation: trs.translation,
      rotation: normalizeQuat(trs.quaternion),
      scale: trs.scale,
    };
    restHolderRotations[jointIds[i]] = normalizeQuat(hTrs.quaternion);
  }
  const roleMap = resolveRoleMap(jointIds, options.roleMap ?? options.roleToJoint ?? null);
  return {
    roleSet: options.roleSet ?? 'vrm-humanoid/1',
    structure: options.structure ?? 'custom-mapped',
    jointIds,
    parentJointIds,
    parentIndices,
    roleMap,
    restPose,
    restHolderRotations,
    bindLocalMatrices,
    inverseBindMatrices: holderRestMatrices.map((m) => invertMat4(m)),
    ...(options.hands ? { hands: options.hands } : {}),
    ...(options.feet ? { feet: options.feet } : {}),
    ...(options.measures ? { measures: options.measures } : {}),
  };
}

export function validateAuthorityClaimObject(claim, stageName = null, path = '$.authorityMask') {
  const faults = [];
  if (!claim || typeof claim !== 'object' || Array.isArray(claim)) {
    faults.push({ code: 'INVALID_MASK', tag: 'authority-conflict', detail: `${path}: authorityMask must be an object` });
    return faults;
  }
  const roleSet = claim.roleSet ?? 'vrm-humanoid/1';
  const rootAuth = claim.rootAuthority ?? 'none';
  if (!VALID_ROOT_AUTHORITIES.has(rootAuth)) {
    faults.push({ code: 'SOLVER_AUTHORITY_CONFLICT', tag: 'authority-conflict', detail: `${path}.rootAuthority: invalid "${String(rootAuth)}"` });
  } else if (rootAuth === 'ragdoll-3d' && stageName !== null && stageName !== 'physics-ragdoll') {
    faults.push({
      code: 'SOLVER_AUTHORITY_CONFLICT',
      tag: 'authority-conflict',
      detail: `${path}: only physics-ragdoll may claim ragdoll-3d rootAuthority (got stage "${stageName}")`,
    });
  }

  const roles = claim.roles ?? {};
  if (typeof roles !== 'object' || Array.isArray(roles)) {
    faults.push({ code: 'INVALID_MASK', tag: 'authority-conflict', detail: `${path}.roles: must be an object` });
    return faults;
  }
  for (const [roleName, rc] of Object.entries(roles)) {
    if (roleSet === 'vrm-humanoid/1' && !VRM_ROLE_SET.has(roleName)) {
      faults.push({
        code: 'UNKNOWN_ROLE',
        tag: 'authority-conflict',
        detail: `${path}.roles: unknown role "${roleName}"`,
      });
    }
    if (!rc || typeof rc !== 'object') {
      faults.push({ code: 'INVALID_MASK', tag: 'authority-conflict', detail: `${path}.roles.${roleName}: invalid claim` });
      continue;
    }
    if (!VALID_AUTHORITY_MODES.has(rc.mode)) {
      faults.push({
        code: 'SOLVER_AUTHORITY_CONFLICT',
        tag: 'authority-conflict',
        detail: `${path}.roles.${roleName}: invalid mode "${String(rc.mode)}"`,
      });
    }
    if (!isFiniteNumber(rc.weight) || rc.weight < 0 || rc.weight > 1) {
      faults.push({
        code: 'INVALID_BLEND_WEIGHT',
        tag: 'blend-out-of-range',
        detail: `${path}.roles.${roleName}.weight: ${String(rc.weight)} outside [0, 1]`,
      });
    }
  }
  return faults;
}

export function validatePipelineDescriptor(doc) {
  const faults = scanCommonInvariants(doc, '$');
  if (!doc || typeof doc !== 'object') {
    faults.push({ code: 'SOLVER_STAGE_ORDER', tag: 'wrong-stage-order', detail: 'Pipeline descriptor must be an object' });
    return { ok: false, faults };
  }
  const stages = doc.stages;
  if (!Array.isArray(stages) || stages.length === 0) {
    faults.push({ code: 'SOLVER_STAGE_ORDER', tag: 'wrong-stage-order', detail: '$.stages must be a non-empty array' });
    return { ok: false, faults };
  }

  const seenStageIndices = new Set();
  const seenIds = new Set();
  const exclusiveByStage = new Map();
  let enabledRagdollCount = 0;
  let lastStageIdx = -1;
  let lastOrderInStage = -1;

  for (let i = 0; i < stages.length; i++) {
    const st = stages[i];
    const stPath = `$.stages[${i}]`;
    if (!st || typeof st !== 'object') {
      faults.push({ code: 'SOLVER_STAGE_ORDER', tag: 'wrong-stage-order', detail: `${stPath}: invalid stage descriptor` });
      continue;
    }
    const sName = st.stage;
    const expectedIdx = STAGE_NAME_TO_INDEX[sName];
    const sIdx = st.stageIndex !== undefined ? st.stageIndex : expectedIdx;
    const orderIn = Number.isInteger(st.orderInStage) && st.orderInStage >= 0 ? st.orderInStage : 0;

    if (expectedIdx === undefined || sIdx !== expectedIdx) {
      faults.push({
        code: 'SOLVER_STAGE_ORDER',
        tag: 'wrong-stage-order',
        detail: `${stPath}: stage "${String(sName)}" must have stageIndex ${String(expectedIdx)}, got ${String(sIdx)}`,
      });
    }

    if (typeof sIdx === 'number') {
      if (sIdx < lastStageIdx || (sIdx === lastStageIdx && orderIn < lastOrderInStage)) {
        faults.push({
          code: 'SOLVER_STAGE_ORDER',
          tag: 'wrong-stage-order',
          detail: `${stPath}: stage ordering (${sIdx}, ${orderIn}) regressed after (${lastStageIdx}, ${lastOrderInStage})`,
        });
      }
      lastStageIdx = sIdx;
      lastOrderInStage = orderIn;
      if (st.enabled !== false) {
        seenStageIndices.add(sIdx);
        if (sIdx === 3) {
          enabledRagdollCount += 1;
          if (enabledRagdollCount > 1) {
            faults.push({
              code: 'SOLVER_STAGE_ORDER',
              tag: 'wrong-stage-order',
              detail: `${stPath}: physics-ragdoll allows at most 1 enabled solver`,
            });
          }
        }
      }
    }

    const solverId = st.solverId ?? st.id ?? '';
    if (!solverId || typeof solverId !== 'string') {
      faults.push({ code: 'INVALID_SOLVER_ID', tag: 'capability-mismatch', detail: `${stPath}: missing solverId` });
    } else if (seenIds.has(solverId)) {
      faults.push({ code: 'SOLVER_DUPLICATE_ID', tag: 'capability-mismatch', detail: `${stPath}: duplicate solverId "${solverId}"` });
    } else {
      seenIds.add(solverId);
    }

    if (st.capabilities) {
      if (st.capabilities.stage !== sName || st.capabilities.id !== solverId) {
        faults.push({
          code: 'CAPABILITY_MISMATCH',
          tag: 'capability-mismatch',
          detail: `${stPath}: capabilities id/stage must match stage descriptor`,
        });
      }
      if (st.capabilities.deterministic !== true || st.capabilities.zeroRendererHandles !== true) {
        faults.push({
          code: 'CAPABILITY_MISMATCH',
          tag: 'capability-mismatch',
          detail: `${stPath}: capabilities must declare deterministic: true and zeroRendererHandles: true`,
        });
      }
    }

    const claim = st.authorityClaim;
    if (claim) {
      faults.push(...validateAuthorityClaimObject(claim, sName, `${stPath}.authorityClaim`));
      if (st.enabled !== false && typeof sIdx === 'number') {
        let stageExcl = exclusiveByStage.get(sIdx);
        if (!stageExcl) {
          stageExcl = new Map();
          exclusiveByStage.set(sIdx, stageExcl);
        }
        for (const [roleName, rc] of Object.entries(claim.roles ?? {})) {
          if (rc && rc.mode === 'exclusive' && rc.weight === 1.0) {
            const prevOwner = stageExcl.get(roleName);
            if (prevOwner !== undefined && prevOwner !== solverId) {
              faults.push({
                code: 'SOLVER_AUTHORITY_CONFLICT',
                tag: 'authority-conflict',
                detail: `${stPath}: overlapping exclusive weight=1.0 claim on role "${roleName}" between "${prevOwner}" and "${solverId}"`,
              });
            } else {
              stageExcl.set(roleName, solverId);
            }
          }
        }
      }
    }
  }

  for (const reqIdx of REQUIRED_STAGE_INDICES) {
    const reqName = STAGE_ORDER[reqIdx];
    if (!seenStageIndices.has(reqIdx)) {
      faults.push({
        code: 'SOLVER_STAGE_ORDER',
        tag: 'wrong-stage-order',
        detail: `$.stages: required stage ${reqIdx}:${reqName} missing or disabled`,
      });
    }
  }

  return { ok: faults.length === 0, faults };
}

export function validateStepExchange(doc) {
  const faults = scanCommonInvariants(doc, '$');
  if (!doc || typeof doc !== 'object') {
    faults.push({ code: 'INVALID_STEP_EXCHANGE', tag: 'blend-out-of-range', detail: 'Document must be an object' });
    return { ok: false, faults };
  }
  const stepIn = doc.stepInput ?? {};
  const stepOut = doc.stepOutput ?? {};
  const dt_s = stepIn.dt_s;
  if (!isFiniteNumber(dt_s) || dt_s < 0.0 || dt_s > 0.25) {
    faults.push({
      code: 'INVALID_DT',
      tag: 'blend-out-of-range',
      detail: `$.stepInput.dt_s: ${String(dt_s)} must be finite in [0.0, 0.25]`,
    });
  }

  for (const [roleName, w] of Object.entries(stepIn.ragdollBlendTargets ?? {})) {
    if (!VRM_ROLE_SET.has(roleName)) {
      faults.push({
        code: 'UNKNOWN_ROLE',
        tag: 'authority-conflict',
        detail: `$.stepInput.ragdollBlendTargets: unknown role "${roleName}"`,
      });
    }
    if (!isFiniteNumber(w) || w < 0.0 || w > 1.0) {
      faults.push({
        code: 'INVALID_BLEND_WEIGHT',
        tag: 'blend-out-of-range',
        detail: `$.stepInput.ragdollBlendTargets.${roleName}: ${String(w)} outside [0, 1]`,
      });
    }
  }

  if (stepIn.authorityMask) {
    faults.push(...validateAuthorityClaimObject(stepIn.authorityMask, null, '$.stepInput.authorityMask'));
  }
  if (stepOut.authorityMask) {
    faults.push(...validateAuthorityClaimObject(stepOut.authorityMask, stepOut.stage ?? null, '$.stepOutput.authorityMask'));
  }

  for (const [roleName, q] of Object.entries(stepIn.inputPose?.jointLocalRotations ?? {})) {
    if (!VRM_ROLE_SET.has(roleName)) {
      faults.push({ code: 'UNKNOWN_ROLE', tag: 'authority-conflict', detail: `$.stepInput.inputPose: unknown role "${roleName}"` });
    }
    if (!isFiniteQuat(q) || Math.abs(Math.hypot(q[0], q[1], q[2], q[3]) - 1.0) > 1e-3) {
      faults.push({ code: 'INVALID_QUATERNION', tag: 'invalid-quaternion', detail: `$.stepInput.inputPose.jointLocalRotations.${roleName}: invalid unit quaternion` });
    }
  }

  for (const [roleName, q] of Object.entries(stepOut.jointLocalRotations ?? {})) {
    if (!VRM_ROLE_SET.has(roleName)) {
      faults.push({ code: 'UNKNOWN_ROLE', tag: 'authority-conflict', detail: `$.stepOutput.jointLocalRotations: unknown role "${roleName}"` });
    }
    if (!isFiniteQuat(q) || Math.abs(Math.hypot(q[0], q[1], q[2], q[3]) - 1.0) > 1e-3) {
      faults.push({ code: 'INVALID_QUATERNION', tag: 'invalid-quaternion', detail: `$.stepOutput.jointLocalRotations.${roleName}: invalid unit quaternion` });
    }
  }

  const rd = stepOut.rootDelta;
  if (rd && typeof rd === 'object') {
    const dtVec = rd.deltaTranslation_m ?? [0, 0, 0];
    if (!isFiniteVec3(dtVec)) {
      faults.push({ code: 'NON_FINITE_POSE', tag: 'non-finite-number', detail: '$.stepOutput.rootDelta.deltaTranslation_m must be finite vec3' });
    } else if (rd.mode === 'none' && (Math.abs(dtVec[0]) > 1e-9 || Math.abs(dtVec[1]) > 1e-9 || Math.abs(dtVec[2]) > 1e-9)) {
      faults.push({ code: 'ROOT_AUTHORITY_VIOLATION', tag: 'root-authority-violation', detail: "rootDelta mode 'none' must have zero deltaTranslation_m" });
    } else if (rd.mode === 'vertical-dip-only' && (Math.abs(dtVec[0]) > 1e-9 || Math.abs(dtVec[2]) > 1e-9)) {
      faults.push({ code: 'ROOT_AUTHORITY_VIOLATION', tag: 'root-authority-violation', detail: 'kinematic vertical-dip-only must never move floor XZ' });
    } else if (rd.mode === 'ragdoll-3d') {
      const hipsW = stepOut.authorityMask?.roles?.hips?.weight ?? 0;
      if (stepOut.stage !== 'physics-ragdoll' || hipsW < 0.999) {
        faults.push({ code: 'ROOT_AUTHORITY_VIOLATION', tag: 'root-authority-violation', detail: 'ragdoll-3d requires physics-ragdoll with full hips authority' });
      }
    }
  }

  return { ok: faults.length === 0, faults };
}

export function resolveJointAuthorityMask(jointIds, maskSpec, roleToJoint = null) {
  if (!Array.isArray(jointIds)) throw new TypeError('resolveJointAuthorityMask: jointIds must be an array');
  const weights = new Float64Array(jointIds.length);
  const refused = [];
  if (maskSpec == null) {
    weights.fill(1);
    return { weights, refused };
  }
  if (typeof maskSpec !== 'object' || Array.isArray(maskSpec)) {
    refused.push({ code: 'INVALID_MASK', detail: 'Mask specification must be an object' });
    return { weights, refused };
  }

  if (maskSpec.roles && typeof maskSpec.roles === 'object') {
    const rolesMap = resolveRoleMap(jointIds, roleToJoint);
    const indexById = new Map(jointIds.map((id, i) => [id, i]));
    for (const [roleName, rc] of Object.entries(maskSpec.roles)) {
      if (!VRM_ROLE_SET.has(roleName)) {
        refused.push({ code: 'UNKNOWN_ROLE', detail: `Unknown role "${roleName}" in authorityMask` });
        continue;
      }
      const w = rc?.weight;
      if (!isFiniteNumber(w) || w < 0 || w > 1) {
        refused.push({ code: 'INVALID_BLEND_WEIGHT', detail: `Role "${roleName}" weight ${String(w)} outside [0, 1]` });
        continue;
      }
      const idx = indexById.get(rolesMap[roleName] ?? roleName);
      if (idx !== undefined) weights[idx] = w;
    }
    return { weights, refused };
  }

  let blendWeight = 1;
  if (maskSpec.blendWeight !== undefined) {
    const bw = maskSpec.blendWeight;
    if (!isFiniteNumber(bw)) {
      refused.push({ code: 'INVALID_BLEND_WEIGHT', detail: `Non-finite blendWeight: ${String(bw)}` });
      blendWeight = 0;
    } else if (bw < 0 || bw > 1) {
      refused.push({ code: 'INVALID_BLEND_WEIGHT', detail: `Out-of-range blendWeight ${bw}; clamped to [0, 1]` });
      blendWeight = Math.min(1, Math.max(0, bw));
    } else {
      blendWeight = bw;
    }
  }

  const indexById = new Map(jointIds.map((id, i) => [id, i]));
  const roles = resolveRoleMap(jointIds, roleToJoint);

  if (maskSpec.region === undefined && maskSpec.joints === undefined) {
    weights.fill(1);
  } else if (maskSpec.region !== undefined) {
    const regions = Array.isArray(maskSpec.region) ? maskSpec.region : [maskSpec.region];
    for (const region of regions) {
      if (typeof region !== 'string' || !Object.hasOwn(REGION_ROLES, region)) {
        refused.push({ code: 'UNKNOWN_REGION', detail: `Unknown solver region preset: ${String(region)}` });
        continue;
      }
      if (region === 'fullBody') {
        weights.fill(1);
        continue;
      }
      for (const role of REGION_ROLES[region]) {
        const jointId = roles?.[role] ?? role;
        const idx = indexById.get(jointId);
        if (idx !== undefined) weights[idx] = 1;
      }
    }
  }

  if (maskSpec.joints !== undefined) {
    if (typeof maskSpec.joints !== 'object' || maskSpec.joints === null || Array.isArray(maskSpec.joints)) {
      refused.push({ code: 'INVALID_MASK_JOINTS', detail: 'mask.joints must be a plain object mapping joint IDs to weights' });
    } else {
      for (const [key, rawWeight] of Object.entries(maskSpec.joints)) {
        let idx = indexById.get(key);
        if (idx === undefined && roles?.[key] !== undefined) {
          idx = indexById.get(roles[key]);
        }
        if (idx === undefined) {
          refused.push({ code: VRM_ROLE_SET.has(key) ? 'UNKNOWN_JOINT' : 'UNKNOWN_ROLE', detail: `Unknown joint/role in solver mask: ${key}` });
          continue;
        }
        if (!isFiniteNumber(rawWeight)) {
          refused.push({ code: 'INVALID_JOINT_WEIGHT', detail: `Non-finite weight for joint ${key}: ${String(rawWeight)}` });
          weights[idx] = 0;
          continue;
        }
        if (rawWeight < 0 || rawWeight > 1) {
          refused.push({ code: 'INVALID_JOINT_WEIGHT', detail: `Out-of-range weight ${rawWeight} for joint ${key}; clamped to [0, 1]` });
          weights[idx] = Math.min(1, Math.max(0, rawWeight));
        } else {
          weights[idx] = rawWeight;
        }
      }
    }
  }

  for (let i = 0; i < weights.length; i++) {
    const scaled = weights[i] * blendWeight;
    weights[i] = scaled === 0 ? 0 : scaled;
  }
  return { weights, refused };
}

export function cloneAuthorityMask(mask) {
  const roles = {};
  for (const [r, c] of Object.entries(mask?.roles ?? {})) {
    roles[r] = {
      mode: c.mode,
      weight: c.weight,
      ...(c.ownerSolverId ? { ownerSolverId: c.ownerSolverId } : {}),
      ...(c.priority !== undefined ? { priority: c.priority } : {}),
    };
  }
  return {
    roleSet: mask?.roleSet ?? 'vrm-humanoid/1',
    rootAuthority: mask?.rootAuthority ?? 'none',
    ...(mask?.defaultMode ? { defaultMode: mask.defaultMode } : { defaultMode: 'pass-through' }),
    roles,
  };
}

// Stage 0: "restore" ("core.restore-baseline")
export function createRestoreStage(options = {}) {
  const id = options.id ?? 'core.restore-baseline';
  const orderInStage = Number.isInteger(options.orderInStage) ? options.orderInStage : 0;
  const preserveInputPose = options.preserveInputPose !== false;
  const defaultRecoveryDurationS = isFiniteNumber(options.recoveryDuration_s) && options.recoveryDuration_s > 0
    ? options.recoveryDuration_s
    : 0.35;

  const authorityClaim = Object.freeze({
    roleSet: 'vrm-humanoid/1',
    rootAuthority: 'none',
    defaultMode: 'pass-through',
    roles: Object.freeze({}),
  });

  const caps = deepFreeze({
    contract: 'animation-solver/1',
    id,
    stage: 'restore',
    roleSets: ['vrm-humanoid/1'],
    supportedBodyKinds: [...SUPPORTED_BODY_KINDS],
    deterministic: true,
    zeroRendererHandles: true,
    features: {
      baselineRestore: { status: 'supported' },
      poseSnapshotBlend: { status: 'supported' },
    },
  });

  function makeBound(rig, _outerMesh, bindOpts = {}) {
    let activeSnapshot = bindOpts.poseSnapshot ?? options.poseSnapshot ?? null;
    let recoveryElapsedS = 0;
    let recoveryDurationS = isFiniteNumber(bindOpts.recoveryDuration_s) && bindOpts.recoveryDuration_s > 0
      ? bindOpts.recoveryDuration_s
      : defaultRecoveryDurationS;
    let explicitSnapshotAlpha = isFiniteNumber(bindOpts.snapshotBlend) ? bindOpts.snapshotBlend : null;

    const restRotations = {};
    if (rig) {
      const roleMap = rig.roleMap ?? resolveRoleMap(rig.jointIds);
      for (const [role, jid] of Object.entries(roleMap)) {
        const rest = rig.restPose?.[jid];
        if (rest?.rotation) {
          restRotations[role] = normalizeQuat(rest.rotation);
        } else {
          const idx = rig.jointIds.indexOf(jid);
          if (idx >= 0 && rig.bindLocalMatrices?.[idx]) {
            restRotations[role] = normalizeQuat(decomposeTRS(rig.bindLocalMatrices[idx]).quaternion);
          }
        }
      }
    }

    return Object.freeze({
      id,
      stage: 'restore',
      orderInStage,
      authorityClaim,
      capabilities: () => caps,
      restore(state = null) {
        if (!state) {
          activeSnapshot = null;
          recoveryElapsedS = 0;
          explicitSnapshotAlpha = null;
          return;
        }
        if (state.poseSnapshot !== undefined) {
          activeSnapshot = state.poseSnapshot;
          recoveryElapsedS = 0;
        } else if (state.jointLocalRotations) {
          activeSnapshot = state;
          recoveryElapsedS = 0;
        }
        if (isFiniteNumber(state.recoveryDuration_s) && state.recoveryDuration_s > 0) {
          recoveryDurationS = state.recoveryDuration_s;
        }
        if (state.snapshotBlend !== undefined) {
          explicitSnapshotAlpha = isFiniteNumber(state.snapshotBlend)
            ? Math.min(1, Math.max(0, state.snapshotBlend))
            : null;
        }
      },
      step(dt_s, stepInput) {
        const inputRotations = stepInput?.inputPose?.jointLocalRotations ?? {};
        const useBaselineOnly = bindOpts.resetToRest === true || options.resetToRest === true || !preserveInputPose;
        const outRotations = {};
        const baseSource = useBaselineOnly ? restRotations : { ...restRotations, ...inputRotations };
        for (const [role, q] of Object.entries(baseSource)) {
          if (VRM_ROLE_SET.has(role) && isFiniteQuat(q)) {
            outRotations[role] = normalizeQuat(q);
          }
        }

        const changedRoles = [];
        if (activeSnapshot && activeSnapshot.jointLocalRotations) {
          let snapshotWeight = 0;
          if (explicitSnapshotAlpha !== null) {
            snapshotWeight = 1 - explicitSnapshotAlpha;
          } else {
            recoveryElapsedS += Math.max(0, dt_s);
            const progress = Math.min(1, recoveryElapsedS / recoveryDurationS);
            snapshotWeight = 1 - progress;
            if (progress >= 1) activeSnapshot = null;
          }
          if (snapshotWeight > 0) {
            for (const [role, snapQ] of Object.entries(activeSnapshot.jointLocalRotations)) {
              if (!VRM_ROLE_SET.has(role) || !isFiniteQuat(snapQ)) continue;
              const targetQ = outRotations[role] ?? [0, 0, 0, 1];
              outRotations[role] = slerpQuat(targetQ, normalizeQuat(snapQ), snapshotWeight);
              changedRoles.push(role);
            }
          }
        }

        return {
          schema: 'animation-solver-step-output/1',
          solverId: id,
          stage: 'restore',
          refused: null,
          authorityMask: cloneAuthorityMask(stepInput?.authorityMask ?? authorityClaim),
          jointLocalRotations: outRotations,
          rootDelta: {
            mode: 'none',
            deltaTranslation_m: [0, 0, 0],
            deltaRotation: [0, 0, 0, 1],
          },
          report: {
            solverId: id,
            stage: 'restore',
            changedRoles,
          },
        };
      },
      dispose() {
        activeSnapshot = null;
      },
    });
  }

  const defaultBound = makeBound(null, null, options);
  return Object.freeze({
    schema: 'animation-solver/1',
    id,
    stage: 'restore',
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
    step: (dt_s, stepInput) => defaultBound.step(dt_s, stepInput),
    dispose: () => defaultBound.dispose(),
  });
}

// Stage 4: "secondary-deformation" ("secondary.cloth-and-cage-hook")
export function createSecondaryDeformationStage(options = {}) {
  const id = options.id ?? 'secondary.cloth-and-cage-hook';
  const orderInStage = Number.isInteger(options.orderInStage) ? options.orderInStage : 0;
  const moduleContract = options.moduleContract ?? 'clothing-solver/0';

  const authorityClaim = Object.freeze({
    roleSet: 'vrm-humanoid/1',
    rootAuthority: 'none',
    defaultMode: 'pass-through',
    roles: Object.freeze({}),
  });

  const caps = deepFreeze({
    contract: moduleContract,
    id,
    stage: 'secondary-deformation',
    roleSets: ['vrm-humanoid/1'],
    supportedBodyKinds: [...SUPPORTED_BODY_KINDS],
    deterministic: true,
    zeroRendererHandles: true,
    features: {
      realtimeClothHook: {
        status: typeof options.evaluate === 'function' ? 'supported' : 'limited',
        ...(typeof options.evaluate === 'function'
          ? {}
          : { reason: 'Hook slot defined in MOVER-CONTRACTS-V1; concrete realtime clothing solver plugs in via evaluate callback.' }),
      },
      splatCageDeform: {
        status: 'supported',
      },
    },
  });

  function makeBound(rig, outerMesh, bindOpts = {}) {
    let hookState = bindOpts.initialState ?? null;
    const evaluateFn = typeof bindOpts.evaluate === 'function'
      ? bindOpts.evaluate
      : (typeof options.evaluate === 'function' ? options.evaluate : null);
    let pendingUpdates = Array.isArray(bindOpts.geometryUpdates ?? options.geometryUpdates)
      ? (bindOpts.geometryUpdates ?? options.geometryUpdates)
      : null;

    return Object.freeze({
      id,
      stage: 'secondary-deformation',
      orderInStage,
      authorityClaim,
      capabilities: () => caps,
      restore(state = null) {
        hookState = state?.hookState ?? null;
        if (state && Array.isArray(state.geometryUpdates)) {
          pendingUpdates = state.geometryUpdates;
        }
      },
      step(dt_s, stepInput) {
        const outRotations = {};
        for (const [role, q] of Object.entries(stepInput?.inputPose?.jointLocalRotations ?? {})) {
          if (VRM_ROLE_SET.has(role) && isFiniteQuat(q)) outRotations[role] = normalizeQuat(q);
        }
        const mask = cloneAuthorityMask(stepInput?.authorityMask ?? authorityClaim);
        const changedRoles = [];
        const geometryUpdates = [];

        const rawResult = evaluateFn
          ? evaluateFn(dt_s, stepInput, { rig, outerMesh: stepInput?.outerMesh ?? outerMesh, state: hookState })
          : (pendingUpdates ? { geometryUpdates: pendingUpdates } : null);

        if (rawResult && typeof rawResult === 'object') {
          const leak = scanCommonInvariants(rawResult, '$.secondaryOutput').find((f) => f.code === 'THREE_OBJECT_LEAK');
          if (leak) {
            return {
              schema: 'animation-solver-step-output/1',
              solverId: id,
              stage: 'secondary-deformation',
              refused: `${leak.code}: ${leak.detail}`,
              authorityMask: mask,
              jointLocalRotations: outRotations,
              rootDelta: { mode: 'none', deltaTranslation_m: [0, 0, 0], deltaRotation: [0, 0, 0, 1] },
              report: { solverId: id, stage: 'secondary-deformation', changedRoles: [] },
            };
          }
          if (rawResult.nextState !== undefined) hookState = rawResult.nextState;

          if (rawResult.jointLocalRotations && typeof rawResult.jointLocalRotations === 'object') {
            for (const [role, q] of Object.entries(rawResult.jointLocalRotations)) {
              if (!VRM_ROLE_SET.has(role) || !isFiniteQuat(q)) continue;
              outRotations[role] = normalizeQuat(q);
              changedRoles.push(role);
              mask.roles[role] = { mode: 'slerp-blend', weight: 1.0, ownerSolverId: id, priority: 50 };
            }
          }

          if (Array.isArray(rawResult.geometryUpdates)) {
            for (const u of rawResult.geometryUpdates) {
              if (
                u
                && typeof u.geometryKey === 'string'
                && u.geometryKey.length > 0
                && (u.attribute === 'POSITION' || u.attribute === 'NORMAL' || u.attribute === 'MORPH_WEIGHTS')
                && (Array.isArray(u.values) || ArrayBuffer.isView(u.values))
                && u.values.length > 0
              ) {
                const vals = Array.from(u.values);
                if (vals.every(isFiniteNumber)) {
                  geometryUpdates.push({
                    geometryKey: u.geometryKey,
                    attribute: u.attribute,
                    values: vals,
                  });
                }
              }
            }
          }
        }

        return {
          schema: 'animation-solver-step-output/1',
          solverId: id,
          stage: 'secondary-deformation',
          refused: null,
          authorityMask: mask,
          jointLocalRotations: outRotations,
          rootDelta: {
            mode: 'none',
            deltaTranslation_m: [0, 0, 0],
            deltaRotation: [0, 0, 0, 1],
          },
          ...(geometryUpdates.length > 0 ? { geometryUpdates } : {}),
          report: {
            solverId: id,
            stage: 'secondary-deformation',
            changedRoles,
          },
        };
      },
      dispose() {
        hookState = null;
        pendingUpdates = null;
      },
    });
  }

  const defaultBound = makeBound(null, null, options);
  return Object.freeze({
    schema: 'animation-solver/1',
    id,
    stage: 'secondary-deformation',
    orderInStage,
    moduleContract,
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
    step: (dt_s, stepInput) => defaultBound.step(dt_s, stepInput),
    dispose: () => defaultBound.dispose(),
  });
}

// Stage 5: "pose-output" ("core.pose-assembler")
export function createPoseOutputStage(options = {}) {
  const id = options.id ?? 'core.pose-assembler';
  const orderInStage = Number.isInteger(options.orderInStage) ? options.orderInStage : 0;

  const authorityClaim = Object.freeze({
    roleSet: 'vrm-humanoid/1',
    rootAuthority: 'none',
    defaultMode: 'pass-through',
    roles: Object.freeze({}),
  });

  const caps = deepFreeze({
    contract: 'animation-solver/1',
    id,
    stage: 'pose-output',
    roleSets: ['vrm-humanoid/1'],
    supportedBodyKinds: [...SUPPORTED_BODY_KINDS],
    deterministic: true,
    zeroRendererHandles: true,
    features: {
      completedPoseV1: { status: 'supported' },
      avatarRender1Compat: { status: 'supported' },
    },
  });

  function makeBound(_rig, _outerMesh) {
    return Object.freeze({
      id,
      stage: 'pose-output',
      orderInStage,
      authorityClaim,
      capabilities: () => caps,
      restore() {},
      step(_dt_s, stepInput) {
        const outRotations = {};
        for (const [role, q] of Object.entries(stepInput?.inputPose?.jointLocalRotations ?? {})) {
          if (VRM_ROLE_SET.has(role) && isFiniteQuat(q)) outRotations[role] = normalizeQuat(q);
        }
        return {
          schema: 'animation-solver-step-output/1',
          solverId: id,
          stage: 'pose-output',
          refused: null,
          authorityMask: cloneAuthorityMask(stepInput?.authorityMask ?? authorityClaim),
          jointLocalRotations: outRotations,
          rootDelta: {
            mode: 'none',
            deltaTranslation_m: [0, 0, 0],
            deltaRotation: [0, 0, 0, 1],
          },
          report: {
            solverId: id,
            stage: 'pose-output',
            changedRoles: [],
          },
        };
      },
      dispose() {},
    });
  }

  const defaultBound = makeBound(null, null);
  return Object.freeze({
    schema: 'animation-solver/1',
    id,
    stage: 'pose-output',
    orderInStage,
    moduleContract: 'animation-solver/1',
    authorityClaim,
    capabilities: () => caps,
    bind(rig, outerMesh = null, bindOptions = {}) {
      const rigCheck = validateRigDescriptor(rig, { requireAll15Roles: bindOptions.allowPartialRig !== true });
      if (!rigCheck.ok) return { refused: rigCheck.refused };
      const meshCheck = validateOuterMeshView(outerMesh);
      if (!meshCheck.ok) return { refused: meshCheck.refused };
      return makeBound({ ...rig, roleMap: rigCheck.roleMap }, outerMesh);
    },
    restore: () => {},
    step: (dt_s, stepInput) => defaultBound.step(dt_s, stepInput),
    dispose: () => {},
  });
}

function defaultStepInputValues(rawInput, dtArg, currentRootMatrix, roleRotations, outerMeshView, currentMask) {
  const moverState = rawInput?.moverState ?? {
    position_m: [currentRootMatrix[12], currentRootMatrix[13], currentRootMatrix[14]],
    yaw_rad: 0,
    speed_mps: 0,
    vy_mps: 0,
    turnRate_radps: 0,
    grounded: true,
    phase: 'none',
    phaseTime_s: 0,
    timeToContact_s: 0,
    floorY_m: isFiniteNumber(rawInput?.groundY) ? rawInput.groundY : 0,
  };
  const floorY = isFiniteNumber(rawInput?.groundY)
    ? rawInput.groundY
    : (isFiniteNumber(moverState?.floorY_m) ? moverState.floorY_m : 0);
  const groundQuery = rawInput?.groundQuery && typeof rawInput.groundQuery === 'object'
    ? rawInput.groundQuery
    : {
      rootFloorY_m: floorY,
      leftFootFloorY_m: floorY,
      rightFootFloorY_m: floorY,
      normal: [0, 1, 0],
      friction: 0.8,
    };
  const gaitState = rawInput?.gaitState ?? {
    slot: (moverState?.speed_mps ?? 0) > 0.05 ? 'walk' : 'idle',
    rate: 1.0,
    strideSpeed_mps: moverState?.speed_mps ?? 0,
    supportWeight: 1.0,
    toeFloorHeight_m: { l: 0.018, r: 0.018 },
  };
  const outerMesh = rawInput?.outerMesh ?? outerMeshView ?? {
    schemaRef: 'avatar-outer-mesh/0',
    outerMeshId: 'default-outer-mesh',
    bodyKind: 'glb-body',
    hidingMode: 'triangle-mask',
    colliderProxies: [],
  };

  return {
    schema: 'animation-solver-step-input/1',
    frameIndex: Number.isInteger(rawInput?.frameIndex) && rawInput.frameIndex >= 0 ? rawInput.frameIndex : 0,
    dt_s: dtArg,
    moverState,
    gaitState,
    groundQuery,
    worldColliders: rawInput?.worldColliders ?? rawInput?.colliders ?? [],
    outerMesh,
    itemContacts: rawInput?.itemContacts ?? [],
    ragdollBlendTargets: rawInput?.ragdollBlendTargets ?? {},
    externalImpulses: rawInput?.externalImpulses ?? [],
    authorityMask: currentMask,
    inputPose: {
      rootMatrix: currentRootMatrix.slice(),
      jointLocalRotations: { ...roleRotations },
    },
  };
}

function assembleCompletedPose({
  basePose,
  rig,
  rootMatrix,
  jointLocalMatrices,
  attachments,
  proxyTransforms,
  geometryUpdates,
  authorityMask,
  strictSchemaOnly = false,
}) {
  const authoritySummary = {};
  for (const [role, rc] of Object.entries(authorityMask?.roles ?? {})) {
    if (VRM_ROLE_SET.has(role) && rc?.ownerSolverId && rc.weight > 0) {
      authoritySummary[role] = rc.ownerSolverId;
    }
  }
  const clonedProxies = {};
  if (proxyTransforms && typeof proxyTransforms === 'object' && !Array.isArray(proxyTransforms)) {
    for (const [pid, p] of Object.entries(proxyTransforms)) {
      if (
        p
        && VRM_ROLE_SET.has(p.role)
        && isFiniteVec3(p.position_m)
        && isFiniteQuat(p.rotation)
        && isFiniteVec3(p.scale)
        && isFiniteMat4(p.localOrHolderMatrix)
      ) {
        clonedProxies[pid] = {
          role: p.role,
          position_m: Array.from(p.position_m),
          rotation: normalizeQuat(p.rotation),
          scale: Array.from(p.scale),
          localOrHolderMatrix: Array.from(p.localOrHolderMatrix),
        };
      }
    }
  }

  const poseOut = {
    schema: 'completed-pose/1',
    ...( !strictSchemaOnly && basePose?.catalogKey !== undefined ? { catalogKey: basePose.catalogKey } : {} ),
    rootMatrix: Array.from(rootMatrix),
    rootFrame: 'world',
    frame: 'avatar-holder',
    jointFrame: 'nearest-mapped-parent-or-holder',
    units: 'metres',
    matrixOrder: 'column-major',
    jointIds: Array.from(rig.jointIds),
    parentJointIds: Array.from(rig.parentJointIds),
    jointLocalMatrices: jointLocalMatrices.map((m) => Array.from(m)),
    attachments: Array.isArray(attachments) ? attachments.map((a) => ({ ...a })) : [],
    ...( !strictSchemaOnly && basePose?.attachmentStatus !== undefined ? { attachmentStatus: basePose.attachmentStatus } : {} ),
    proxyTransforms: clonedProxies,
    ...( !strictSchemaOnly || geometryUpdates.length > 0
      ? { geometryUpdates: geometryUpdates.map((g) => ({ geometryKey: g.geometryKey, attribute: g.attribute, values: Array.from(g.values) })) }
      : {} ),
    authoritySummary,
  };
  return deepFreeze(poseOut);
}

export function createSolverPipeline(stagesOrConfig, options = {}) {
  const configObj = Array.isArray(stagesOrConfig)
    ? { ...options, stages: stagesOrConfig }
    : (stagesOrConfig && typeof stagesOrConfig === 'object' ? { ...options, ...stagesOrConfig } : null);

  if (!configObj || !Array.isArray(configObj.stages) || configObj.stages.length === 0) {
    throw new TypeError('createSolverPipeline: stages must be a non-empty array');
  }

  const leakFaults = scanCommonInvariants(
    { pipelineId: configObj.pipelineId, moverKind: configObj.moverKind, options: configObj.options ?? {} },
    '$.pipeline',
  );
  const cfgLeak = leakFaults.find((f) => f.code === 'THREE_OBJECT_LEAK');
  if (cfgLeak) {
    throw new TypeError(`${cfgLeak.code}: ${cfgLeak.detail}`);
  }

  const normalizedEntries = configObj.stages.map((entry, idx) => {
    if (!entry || typeof entry !== 'object') {
      throw new TypeError(`createSolverPipeline: stage[${idx}] must be an object`);
    }
    const mod = entry.module ?? entry;
    const caps = typeof mod.capabilities === 'function' ? mod.capabilities() : entry.capabilities;
    if (!caps || typeof caps !== 'object') {
      throw new TypeError(`createSolverPipeline: stage[${idx}] must expose capabilities()`);
    }
    const stageName = entry.stage ?? mod.stage ?? caps.stage;
    const expectedIdx = STAGE_NAME_TO_INDEX[stageName];
    const stageIndex = entry.stageIndex !== undefined ? entry.stageIndex : expectedIdx;
    const orderInStage = Number.isInteger(entry.orderInStage)
      ? entry.orderInStage
      : (Number.isInteger(mod.orderInStage) ? mod.orderInStage : 0);
    const solverId = entry.solverId ?? mod.id ?? caps.id;
    const moduleContract = entry.moduleContract ?? mod.moduleContract ?? caps.contract ?? 'animation-solver/1';
    const enabled = entry.enabled !== false;
    const authorityClaim = entry.authorityClaim ?? mod.authorityClaim ?? {
      roleSet: 'vrm-humanoid/1',
      rootAuthority: 'none',
      defaultMode: 'pass-through',
      roles: {},
    };
    const normalizedCaps = {
      contract: caps.contract ?? moduleContract,
      id: caps.id ?? solverId,
      stage: caps.stage ?? stageName,
      roleSets: caps.roleSets ?? ['vrm-humanoid/1'],
      supportedBodyKinds: caps.supportedBodyKinds ?? [...SUPPORTED_BODY_KINDS],
      deterministic: caps.deterministic,
      zeroRendererHandles: caps.zeroRendererHandles ?? true,
      features: caps.features ?? { execute: { status: 'supported' } },
      ...(caps.actions ? { actions: caps.actions } : {}),
      ...(caps.gaits ? { gaits: caps.gaits } : {}),
      ...(caps.speedRange_mps ? { speedRange_mps: caps.speedRange_mps } : {}),
    };
    return {
      mod,
      stageOptions: entry.options ?? {},
      descriptor: {
        stageIndex,
        stage: stageName,
        orderInStage,
        solverId,
        moduleContract,
        enabled,
        authorityClaim: cloneAuthorityMask(authorityClaim),
        capabilities: normalizedCaps,
        ...(entry.options ? { options: entry.options } : {}),
      },
    };
  });

  const pipelineDoc = {
    schema: 'animation-solver-pipeline/1',
    pipelineId: configObj.pipelineId ?? 'humanoid-solver-pipeline-v1',
    moverKind: configObj.moverKind ?? 'humanoid',
    roleSet: configObj.roleSet ?? 'vrm-humanoid/1',
    frameStep: 6,
    externalContracts: {
      bodyProvider: 'avatar-body-provider/0',
      outerMesh: 'avatar-outer-mesh/0',
      clothingSolver: 'clothing-solver/0',
    },
    stages: normalizedEntries.map((e) => e.descriptor),
  };

  const validation = validatePipelineDescriptor(pipelineDoc);
  if (!validation.ok) {
    const blendErr = validation.faults.find((f) => f.code === 'INVALID_BLEND_WEIGHT');
    if (blendErr) {
      throw new RangeError(`${blendErr.code}: ${blendErr.detail}`);
    }
    const primary = validation.faults.find((f) => f.code === 'SOLVER_STAGE_ORDER' || f.code === 'SOLVER_AUTHORITY_CONFLICT')
      ?? validation.faults[0];
    throw new TypeError(`${primary.code}: ${primary.detail}`);
  }

  const frozenDoc = deepFreeze(JSON.parse(JSON.stringify(pipelineDoc)));
  const frozenCaps = deepFreeze({
    ...JSON.parse(JSON.stringify(pipelineDoc)),
    kind: 'solver-pipeline',
    stageOrder: [...STAGE_ORDER],
  });

  function instantiateBound(rig, outerMesh = null, bindOptions = {}) {
    const rigCheck = validateRigDescriptor(rig, { requireAll15Roles: bindOptions.allowPartialRig !== true });
    if (!rigCheck.ok) return { refused: rigCheck.refused };
    const meshCheck = validateOuterMeshView(outerMesh);
    if (!meshCheck.ok) return { refused: meshCheck.refused };
    const optLeak = scanCommonInvariants(bindOptions, '$.bindOptions').find((f) => f.code === 'THREE_OBJECT_LEAK');
    if (optLeak) return { refused: `${optLeak.code}: ${optLeak.detail}` };

    const indexById = new Map(rig.jointIds.map((id, i) => [id, i]));
    const parentIndices = rig.parentJointIds.map((pid) => (pid == null ? -1 : (indexById.get(pid) ?? -1)));
    const bindMatrices = Array.isArray(rig.bindLocalMatrices) && rig.bindLocalMatrices.length === rig.jointIds.length
      ? rig.bindLocalMatrices.map((m) => Array.from(m))
      : rig.jointIds.map((jid) => {
        const rp = rig.restPose?.[jid];
        return composeTRS(rp?.translation ?? [0, 0, 0], normalizeQuat(rp?.rotation ?? [0, 0, 0, 1]), rp?.scale ?? [1, 1, 1]);
      });
    const holderRestMatrices = computeWorldMatrices(IDENTITY_MAT4, bindMatrices, parentIndices);
    const restPose = {};
    const restHolderRotations = {};
    for (let i = 0; i < rig.jointIds.length; i++) {
      const jid = rig.jointIds[i];
      const trs = decomposeTRS(bindMatrices[i]);
      const hTrs = decomposeTRS(holderRestMatrices[i]);
      restPose[jid] = rig.restPose?.[jid] ?? {
        translation: trs.translation,
        rotation: normalizeQuat(trs.quaternion),
        scale: trs.scale,
      };
      restHolderRotations[jid] = rig.restHolderRotations?.[jid] ?? normalizeQuat(hTrs.quaternion);
    }

    const enrichedRig = {
      ...rig,
      roleMap: rigCheck.roleMap,
      parentIndices,
      bindLocalMatrices: bindMatrices,
      restPose,
      restHolderRotations,
    };

    const boundStages = [];
    for (const entry of normalizedEntries) {
      if (!entry.descriptor.enabled) {
        boundStages.push({ entry, bound: null });
        continue;
      }
      if (typeof entry.mod.bind === 'function') {
        const res = entry.mod.bind(enrichedRig, outerMesh, { ...entry.stageOptions, ...(bindOptions.stageOptions?.[entry.descriptor.solverId] ?? {}) });
        if (res && typeof res.refused === 'string') {
          return { refused: res.refused };
        }
        boundStages.push({ entry, bound: res });
      } else {
        boundStages.push({ entry, bound: entry.mod });
      }
    }

    let boundOuterMesh = outerMesh;
    let frameCounter = 0;

    return Object.freeze({
      schema: 'animation-solver-pipeline/1',
      capabilities: () => frozenCaps,
      toPipelineDocument: () => frozenDoc,

      restore(state = null) {
        for (const { bound } of boundStages) {
          if (bound && typeof bound.restore === 'function') {
            bound.restore(state?.[bound.id] ?? state);
          } else if (bound && typeof bound.reset === 'function') {
            bound.reset();
          }
        }
      },

      reset() {
        for (const { bound } of boundStages) {
          if (bound && typeof bound.restore === 'function') bound.restore(null);
          else if (bound && typeof bound.reset === 'function') bound.reset();
        }
      },

      dispose() {
        for (const { bound } of boundStages) {
          if (bound && typeof bound.dispose === 'function') bound.dispose();
        }
      },

      step(arg0, arg1) {
        let dt_s;
        let rawInput;
        if (typeof arg0 === 'object' && arg0 !== null && arg1 === undefined) {
          rawInput = arg0;
          dt_s = rawInput.dt_s !== undefined ? rawInput.dt_s : rawInput.dt;
        } else {
          dt_s = arg0;
          rawInput = arg1 ?? {};
        }

        const refused = [];
        const reports = {};
        const stageOutputs = {};

        const basePose = rawInput?.pose ?? null;
        const baseRootMatrix = isFiniteMat4(rawInput?.inputPose?.rootMatrix)
          ? Array.from(rawInput.inputPose.rootMatrix)
          : (isFiniteMat4(basePose?.rootMatrix)
            ? Array.from(basePose.rootMatrix)
            : (isFiniteVec3(rawInput?.moverState?.position_m)
              ? composeTRS(rawInput.moverState.position_m, [0, Math.sin((rawInput.moverState.yaw_rad ?? 0) * 0.5), 0, Math.cos((rawInput.moverState.yaw_rad ?? 0) * 0.5)], [1, 1, 1])
              : [...IDENTITY_MAT4]));

        let currentLocalMatrices = Array.isArray(basePose?.jointLocalMatrices)
          && basePose.jointLocalMatrices.length === enrichedRig.jointIds.length
          && basePose.jointLocalMatrices.every(isFiniteMat4)
          ? basePose.jointLocalMatrices.map((m) => Array.from(m))
          : enrichedRig.bindLocalMatrices.map((m) => Array.from(m));

        const currentRoleRotations = {};
        for (const [role, jid] of Object.entries(enrichedRig.roleMap)) {
          const idx = indexById.get(jid);
          if (idx !== undefined) {
            currentRoleRotations[role] = normalizeQuat(decomposeTRS(currentLocalMatrices[idx]).quaternion);
          }
        }
        if (rawInput?.inputPose?.jointLocalRotations && typeof rawInput.inputPose.jointLocalRotations === 'object') {
          for (const [role, q] of Object.entries(rawInput.inputPose.jointLocalRotations)) {
            if (!VRM_ROLE_SET.has(role)) {
              refused.push({ stage: 'pipeline', code: 'UNKNOWN_ROLE', tag: 'authority-conflict', detail: `Unknown role "${role}" in inputPose` });
              continue;
            }
            if (!isFiniteQuat(q)) {
              refused.push({ stage: 'pipeline', code: 'NON_FINITE_POSE', tag: 'non-finite-number', detail: `Invalid quaternion for role "${role}" in inputPose` });
              continue;
            }
            const nq = normalizeQuat(q);
            currentRoleRotations[role] = nq;
            const idx = indexById.get(enrichedRig.roleMap[role]);
            if (idx !== undefined) {
              const trs = decomposeTRS(currentLocalMatrices[idx]);
              currentLocalMatrices[idx] = composeTRS(trs.translation, nq, trs.scale);
            }
          }
        }

        let currentAuthorityMask = cloneAuthorityMask(rawInput?.authorityMask ?? {
          roleSet: 'vrm-humanoid/1',
          rootAuthority: 'none',
          defaultMode: 'pass-through',
          roles: {},
        });

        // Step-level pre-guards: engine handles, dt_s in [0, 0.25], ragdollBlendTargets, authorityMask.
        const handleCheck = scanCommonInvariants(rawInput, '$.stepInput');
        for (const hf of handleCheck) {
          if (hf.code === 'THREE_OBJECT_LEAK') {
            refused.push({ stage: 'pipeline', ...hf });
          }
        }

        if (!isFiniteNumber(dt_s) || dt_s < 0.0 || dt_s > 0.25) {
          refused.push({
            stage: 'pipeline',
            code: 'INVALID_DT',
            tag: 'blend-out-of-range',
            detail: `dt_s (${String(dt_s)}) must be a finite number in [0.0, 0.25]`,
          });
        }

        if (rawInput?.ragdollBlendTargets && typeof rawInput.ragdollBlendTargets === 'object') {
          for (const [role, w] of Object.entries(rawInput.ragdollBlendTargets)) {
            if (!VRM_ROLE_SET.has(role)) {
              refused.push({
                stage: 'pipeline',
                code: 'UNKNOWN_ROLE',
                tag: 'authority-conflict',
                detail: `Unknown role "${role}" in ragdollBlendTargets`,
              });
            } else if (!isFiniteNumber(w) || w < 0.0 || w > 1.0) {
              refused.push({
                stage: 'pipeline',
                code: 'INVALID_BLEND_WEIGHT',
                tag: 'blend-out-of-range',
                detail: `ragdollBlendTargets["${role}"] (${String(w)}) must be finite in [0.0, 1.0]`,
              });
            }
          }
        }

        if (rawInput?.authorityMask) {
          for (const f of validateAuthorityClaimObject(rawInput.authorityMask, null, '$.stepInput.authorityMask')) {
            refused.push({ stage: 'pipeline', ...f });
          }
        }

        if (rawInput?.outerMesh !== undefined) {
          const omCheck = validateOuterMeshView(rawInput.outerMesh);
          if (!omCheck.ok) {
            refused.push({ stage: 'pipeline', code: 'INVALID_OUTER_MESH', detail: omCheck.refused });
          } else {
            boundOuterMesh = rawInput.outerMesh;
          }
        }

        // Hard refusal on step-level invariants: preserve clean baseline pose with zero NaNs.
        if (refused.some((r) => r.code === 'INVALID_DT' || r.code === 'THREE_OBJECT_LEAK' || r.code === 'UNKNOWN_ROLE' || r.code === 'INVALID_BLEND_WEIGHT' || r.code === 'INVALID_OUTER_MESH')) {
          const safeCompleted = assembleCompletedPose({
            basePose,
            rig: enrichedRig,
            rootMatrix: baseRootMatrix,
            jointLocalMatrices: currentLocalMatrices,
            attachments: basePose?.attachments ?? rawInput?.attachments ?? [],
            proxyTransforms: {},
            geometryUpdates: [],
            authorityMask: currentAuthorityMask,
            strictSchemaOnly: rawInput?.strictSchema === true,
          });
          const worldMats = computeWorldMatrices(baseRootMatrix, currentLocalMatrices, parentIndices);
          return {
            completedPose: safeCompleted,
            pose: safeCompleted,
            jointWorldMatrices: worldMats,
            proxyTransforms: {},
            geometryUpdates: safeCompleted.geometryUpdates ?? [],
            poseSnapshot: null,
            stageOutputs,
            refused,
            reports,
          };
        }

        let currentRootMatrix = baseRootMatrix.slice();
        const latestProxyTransforms = {};
        const latestGeometryUpdates = [];
        let latestPoseSnapshot = null;
        const stageInputsMap = rawInput?.stageInputs && typeof rawInput.stageInputs === 'object' ? rawInput.stageInputs : {};
        const frameIndex = Number.isInteger(rawInput?.frameIndex) ? rawInput.frameIndex : frameCounter++;

        for (const { entry, bound } of boundStages) {
          const desc = entry.descriptor;
          if (!desc.enabled || !bound) {
            reports[desc.solverId] = { skipped: true, reason: 'disabled' };
            continue;
          }
          const perStageOverride = stageInputsMap[desc.solverId];
          if (perStageOverride?.enabled === false) {
            reports[desc.solverId] = { skipped: true, reason: 'disabled' };
            continue;
          }

          let stageMaskWeights = null;
          if (perStageOverride?.mask !== undefined) {
            const maskRes = resolveJointAuthorityMask(enrichedRig.jointIds, perStageOverride.mask, enrichedRig.roleMap);
            for (const mr of maskRes.refused) refused.push({ stage: desc.solverId, ...mr });
            stageMaskWeights = maskRes.weights;
          }

          const stepInput = defaultStepInputValues(
            { ...rawInput, frameIndex },
            dt_s,
            currentRootMatrix,
            currentRoleRotations,
            boundOuterMesh,
            cloneAuthorityMask(currentAuthorityMask),
          );

          const upstreamRoot = currentRootMatrix.slice();
          const upstreamLocals = currentLocalMatrices.map((m) => m.slice());
          const upstreamRots = { ...currentRoleRotations };

          const stepOut = bound.step(dt_s, stepInput, {
            baseLocalMatrices: upstreamLocals,
            stageOverride: perStageOverride ?? null,
            rig: enrichedRig,
            stageOutputs,
            inputIntent: rawInput?.inputIntent ?? null,
          });

          if (!stepOut || typeof stepOut !== 'object') continue;
          stageOutputs[desc.solverId] = stepOut;

          const outLeaks = scanCommonInvariants(stepOut, `$.stageOutputs["${desc.solverId}"]`);
          const leakHit = outLeaks.find((f) => f.code === 'THREE_OBJECT_LEAK');
          if (leakHit) {
            refused.push({ stage: desc.solverId, ...leakHit });
            continue;
          }

          if (typeof stepOut.refused === 'string' && stepOut.refused.length > 0) {
            const codeMatch = /^([A-Z0-9_]+):/.exec(stepOut.refused);
            refused.push({
              stage: desc.solverId,
              code: codeMatch ? codeMatch[1] : 'STAGE_REFUSED',
              detail: stepOut.refused,
            });
            if (stepOut.report) reports[desc.solverId] = stepOut.report;
            continue;
          }
          if (Array.isArray(stepOut.refused)) {
            for (const rItem of stepOut.refused) refused.push({ stage: desc.solverId, ...rItem });
          }
          if (stepOut.report !== undefined) reports[desc.solverId] = stepOut.report;

          // Validate & apply rootDelta (strict floor-XZ non-mutation in kinematic stages).
          if (stepOut.rootDelta && typeof stepOut.rootDelta === 'object') {
            const rd = stepOut.rootDelta;
            const dTrans = rd.deltaTranslation_m ?? [0, 0, 0];
            const dRot = rd.deltaRotation ?? [0, 0, 0, 1];
            if (!isFiniteVec3(dTrans) || !isFiniteQuat(dRot)) {
              refused.push({
                stage: desc.solverId,
                code: 'NON_FINITE_POSE',
                detail: 'Stage emitted non-finite rootDelta; reverted to upstream rootMatrix',
              });
            } else if (rd.mode === 'none') {
              if (Math.abs(dTrans[0]) > 1e-9 || Math.abs(dTrans[1]) > 1e-9 || Math.abs(dTrans[2]) > 1e-9) {
                refused.push({
                  stage: desc.solverId,
                  code: 'ROOT_AUTHORITY_VIOLATION',
                  tag: 'root-authority-violation',
                  detail: `Stage "${desc.solverId}" emitted non-zero rootDelta under mode "none"`,
                });
              }
            } else if (rd.mode === 'vertical-dip-only') {
              const kinematicAllowed = desc.stage === 'kinematic-ik';
              if (!kinematicAllowed || Math.abs(dTrans[0]) > 1e-9 || Math.abs(dTrans[2]) > 1e-9) {
                refused.push({
                  stage: desc.solverId,
                  code: 'ROOT_AUTHORITY_VIOLATION',
                  tag: 'root-authority-violation',
                  detail: `Stage "${desc.solverId}" attempted floor XZ root mutation [${dTrans.join(', ')}] under vertical-dip-only`,
                });
              } else if (Math.abs(dTrans[1]) > 0) {
                currentRootMatrix = upstreamRoot.slice();
                currentRootMatrix[13] += dTrans[1];
              }
            } else if (rd.mode === 'ragdoll-3d') {
              const hipsWeight = stepOut.authorityMask?.roles?.hips?.weight ?? 0;
              const maskHipsAllowed = stageMaskWeights
                ? ((indexById.get(enrichedRig.roleMap.hips) !== undefined ? stageMaskWeights[indexById.get(enrichedRig.roleMap.hips)] : 0) >= 0.999)
                : true;
              if (desc.stage !== 'physics-ragdoll' || hipsWeight < 0.999 || !maskHipsAllowed) {
                refused.push({
                  stage: desc.solverId,
                  code: 'ROOT_AUTHORITY_VIOLATION',
                  tag: 'root-authority-violation',
                  detail: `Stage "${desc.solverId}" attempted ragdoll-3d root mutation without full physics-ragdoll hips authority`,
                });
              } else {
                const rTrs = decomposeTRS(upstreamRoot);
                const nextT = [
                  rTrs.translation[0] + dTrans[0],
                  rTrs.translation[1] + dTrans[1],
                  rTrs.translation[2] + dTrans[2],
                ];
                const nRot = normalizeQuat(dRot);
                const isIdentityRot = Math.abs(nRot[0]) < 1e-9 && Math.abs(nRot[1]) < 1e-9 && Math.abs(nRot[2]) < 1e-9 && Math.abs(Math.abs(nRot[3]) - 1) < 1e-9;
                if (isIdentityRot && Math.abs(dTrans[0]) === 0 && Math.abs(dTrans[1]) === 0 && Math.abs(dTrans[2]) === 0) {
                  currentRootMatrix = upstreamRoot;
                } else if (isIdentityRot) {
                  currentRootMatrix = upstreamRoot.slice();
                  currentRootMatrix[12] = nextT[0];
                  currentRootMatrix[13] = nextT[1];
                  currentRootMatrix[14] = nextT[2];
                } else {
                  const baseQ = normalizeQuat(rTrs.quaternion);
                  const mulQ = normalizeQuat([
                    nRot[3] * baseQ[0] + nRot[0] * baseQ[3] + nRot[1] * baseQ[2] - nRot[2] * baseQ[1],
                    nRot[3] * baseQ[1] - nRot[0] * baseQ[2] + nRot[1] * baseQ[3] + nRot[2] * baseQ[0],
                    nRot[3] * baseQ[2] + nRot[0] * baseQ[1] - nRot[1] * baseQ[0] + nRot[2] * baseQ[3],
                    nRot[3] * baseQ[3] - nRot[0] * baseQ[0] - nRot[1] * baseQ[1] - nRot[2] * baseQ[2],
                  ]);
                  currentRootMatrix = composeTRS(nextT, mulQ, rTrs.scale);
                }
              }
            } else {
              refused.push({
                stage: desc.solverId,
                code: 'ROOT_AUTHORITY_VIOLATION',
                tag: 'root-authority-violation',
                detail: `Unknown rootDelta mode "${String(rd.mode)}"`,
              });
            }
          }

          // Apply explicit jointLocalMatrices (when provided, e.g. base-motion full rig or physics-ragdoll)
          const explicitlyUpdatedJoints = new Set();
          if (stepOut.jointLocalMatrices && typeof stepOut.jointLocalMatrices === 'object') {
            if (Array.isArray(stepOut.jointLocalMatrices)) {
              if (stepOut.jointLocalMatrices.length !== enrichedRig.jointIds.length) {
                refused.push({
                  stage: desc.solverId,
                  code: 'INVALID_STAGE_POSE',
                  detail: 'Stage jointLocalMatrices array length mismatch; reverted to upstream',
                });
              } else {
                for (let j = 0; j < enrichedRig.jointIds.length; j++) {
                  const cand = stepOut.jointLocalMatrices[j];
                  if (!isFiniteMat4(cand)) {
                    refused.push({
                      stage: desc.solverId,
                      code: 'NON_FINITE_POSE',
                      detail: `Stage emitted non-finite matrix for joint "${enrichedRig.jointIds[j]}"`,
                    });
                    currentLocalMatrices[j] = upstreamLocals[j];
                    continue;
                  }
                  const w = stageMaskWeights ? stageMaskWeights[j] : 1;
                  if (w <= 0) {
                    currentLocalMatrices[j] = upstreamLocals[j];
                  } else if (w >= 1) {
                    currentLocalMatrices[j] = Array.from(cand);
                    explicitlyUpdatedJoints.add(j);
                  } else {
                    currentLocalMatrices[j] = blendMat4TRS(upstreamLocals[j], cand, w);
                    explicitlyUpdatedJoints.add(j);
                  }
                }
              }
            } else {
              for (const [jid, cand] of Object.entries(stepOut.jointLocalMatrices)) {
                const j = indexById.get(jid);
                if (j === undefined) continue;
                if (!isFiniteMat4(cand)) {
                  refused.push({
                    stage: desc.solverId,
                    code: 'NON_FINITE_POSE',
                    detail: `Stage emitted non-finite matrix for joint "${jid}"`,
                  });
                  continue;
                }
                const w = stageMaskWeights ? stageMaskWeights[j] : 1;
                if (w <= 0) continue;
                currentLocalMatrices[j] = w >= 1 ? Array.from(cand) : blendMat4TRS(upstreamLocals[j], cand, w);
                explicitlyUpdatedJoints.add(j);
              }
            }
          }

          // Apply jointLocalRotations for changed roles (preserving exact untouched matrices for 0.0 parity).
          const changedRoleSet = Array.isArray(stepOut.report?.changedRoles)
            ? new Set(stepOut.report.changedRoles)
            : null;
          if (stepOut.jointLocalRotations && typeof stepOut.jointLocalRotations === 'object') {
            for (const [role, q] of Object.entries(stepOut.jointLocalRotations)) {
              if (!VRM_ROLE_SET.has(role)) {
                refused.push({
                  stage: desc.solverId,
                  code: 'UNKNOWN_ROLE',
                  tag: 'authority-conflict',
                  detail: `Stage emitted unknown role "${role}" in jointLocalRotations`,
                });
                continue;
              }
              if (!isFiniteQuat(q)) {
                refused.push({
                  stage: desc.solverId,
                  code: 'NON_FINITE_POSE',
                  detail: `Stage emitted non-finite quaternion for role "${role}"`,
                });
                continue;
              }
              const jid = enrichedRig.roleMap[role];
              const j = jid !== undefined ? indexById.get(jid) : undefined;
              const w = j !== undefined && stageMaskWeights ? stageMaskWeights[j] : 1;
              if (w <= 0) {
                currentRoleRotations[role] = upstreamRots[role] ?? [0, 0, 0, 1];
                continue;
              }

              const nq = normalizeQuat(q);
              const prevQ = upstreamRots[role];
              const roleChanged = changedRoleSet
                ? changedRoleSet.has(role)
                : (!prevQ || Math.hypot(nq[0] - prevQ[0], nq[1] - prevQ[1], nq[2] - prevQ[2], nq[3] - prevQ[3]) > 1e-12);

              if (!roleChanged) {
                if (j !== undefined && explicitlyUpdatedJoints.has(j)) {
                  currentRoleRotations[role] = normalizeQuat(decomposeTRS(currentLocalMatrices[j]).quaternion);
                }
                continue;
              }

              const blendedQ = w >= 1 ? nq : slerpQuat(prevQ ?? [0, 0, 0, 1], nq, w);
              currentRoleRotations[role] = blendedQ;
              if (j !== undefined && !explicitlyUpdatedJoints.has(j)) {
                const trs = decomposeTRS(currentLocalMatrices[j]);
                currentLocalMatrices[j] = composeTRS(trs.translation, blendedQ, trs.scale);
              }
            }
          } else {
            for (const j of explicitlyUpdatedJoints) {
              for (const [role, jid] of Object.entries(enrichedRig.roleMap)) {
                if (indexById.get(jid) === j) {
                  currentRoleRotations[role] = normalizeQuat(decomposeTRS(currentLocalMatrices[j]).quaternion);
                }
              }
            }
          }

          if (stepOut.authorityMask && typeof stepOut.authorityMask === 'object') {
            const maskFaults = validateAuthorityClaimObject(stepOut.authorityMask, desc.stage, `$.stageOutputs["${desc.solverId}"].authorityMask`);
            if (maskFaults.length > 0) {
              for (const mf of maskFaults) refused.push({ stage: desc.solverId, ...mf });
            } else {
              currentAuthorityMask = cloneAuthorityMask(stepOut.authorityMask);
            }
          }

          if (stepOut.proxyTransforms && typeof stepOut.proxyTransforms === 'object' && !Array.isArray(stepOut.proxyTransforms)) {
            for (const [pid, proxy] of Object.entries(stepOut.proxyTransforms)) {
              if (
                proxy
                && VRM_ROLE_SET.has(proxy.role)
                && isFiniteVec3(proxy.position_m)
                && isFiniteQuat(proxy.rotation)
                && isFiniteVec3(proxy.scale)
                && isFiniteMat4(proxy.localOrHolderMatrix)
              ) {
                latestProxyTransforms[pid] = proxy;
              } else {
                refused.push({
                  stage: desc.solverId,
                  code: 'NON_FINITE_PROXY',
                  detail: `Invalid proxyTransform "${pid}"`,
                });
              }
            }
          }

          if (Array.isArray(stepOut.geometryUpdates)) {
            for (const gu of stepOut.geometryUpdates) {
              if (
                gu
                && typeof gu.geometryKey === 'string'
                && (gu.attribute === 'POSITION' || gu.attribute === 'NORMAL' || gu.attribute === 'MORPH_WEIGHTS')
                && Array.isArray(gu.values)
                && gu.values.every(isFiniteNumber)
              ) {
                latestGeometryUpdates.push(gu);
              }
            }
          }

          if (stepOut.poseSnapshot && typeof stepOut.poseSnapshot === 'object') {
            latestPoseSnapshot = stepOut.poseSnapshot;
          }
        }

        const completedPose = assembleCompletedPose({
          basePose,
          rig: enrichedRig,
          rootMatrix: currentRootMatrix,
          jointLocalMatrices: currentLocalMatrices,
          attachments: basePose?.attachments ?? rawInput?.attachments ?? [],
          proxyTransforms: latestProxyTransforms,
          geometryUpdates: latestGeometryUpdates,
          authorityMask: currentAuthorityMask,
          strictSchemaOnly: rawInput?.strictSchema === true,
        });

        const jointWorldMatrices = computeWorldMatrices(currentRootMatrix, currentLocalMatrices, parentIndices);
        return {
          completedPose,
          pose: completedPose,
          jointWorldMatrices,
          proxyTransforms: completedPose.proxyTransforms,
          geometryUpdates: completedPose.geometryUpdates ?? [],
          poseSnapshot: latestPoseSnapshot,
          authorityMask: currentAuthorityMask,
          stageOutputs,
          refused,
          reports,
        };
      },
    });
  }

  let autoBound = null;
  let autoBoundKey = null;
  if (configObj.rig) {
    const initial = instantiateBound(configObj.rig, configObj.outerMesh ?? null, configObj);
    if (initial.refused) {
      throw new TypeError(initial.refused);
    }
    autoBound = initial;
    autoBoundKey = configObj.rig.jointIds.join('\0');
  }

  return Object.freeze({
    schema: 'animation-solver-pipeline/1',
    capabilities: () => frozenCaps,
    toPipelineDocument: () => frozenDoc,
    bind: (rig, outerMesh = null, bindOptions = {}) => instantiateBound(rig, outerMesh, bindOptions),
    restore(state = null) {
      autoBound?.restore(state);
    },
    reset() {
      autoBound?.reset();
    },
    dispose() {
      autoBound?.dispose();
      autoBound = null;
      autoBoundKey = null;
    },
    step(arg0, arg1) {
      const rawInput = typeof arg0 === 'object' && arg0 !== null && arg1 === undefined ? arg0 : (arg1 ?? {});
      if (!autoBound || (rawInput?.pose?.jointIds && rawInput.pose.jointIds.join('\0') !== autoBoundKey)) {
        if (!rawInput?.pose && !rawInput?.rig) {
          throw new TypeError('pipeline.step requires a bound rig or an input pose');
        }
        const derivedRig = rawInput.rig ?? rigFromPose(rawInput.pose, {
          roleToJoint: rawInput.roleToJoint ?? configObj.roleToJoint ?? null,
        });
        const res = instantiateBound(derivedRig, rawInput.outerMesh ?? configObj.outerMesh ?? null, {
          allowPartialRig: rawInput.allowPartialRig ?? configObj.allowPartialRig ?? false,
        });
        if (res.refused) {
          throw new TypeError(res.refused);
        }
        autoBound = res;
        autoBoundKey = derivedRig.jointIds.join('\0');
      }
      return autoBound.step(arg0, arg1);
    },
  });
}
