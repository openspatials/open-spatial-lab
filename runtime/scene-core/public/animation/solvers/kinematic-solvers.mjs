// kinematic-solvers.mjs: pure-data "mover-driver/1" base-motion and "animation-solver/1" kinematic-IK modules.
// Stage 1: base-motion; Stage 2: ik.plant-feet (10), ik.reach-hands (20), ik.avoid-arms (30), ik.look-at (40).

import { transformPoint, decomposeTRS, composeTRS, IDENTITY_MAT4 } from '../../core/math.mjs';
import { SIDES, sideName } from '../../process/rig/roles.mjs';
import { SHOULDER_ASSIST_DEG } from '../../process/items/holds.mjs';
import { solveTwoBoneLeg, solveArmAvoid, segSegClosest } from '../drivers/humanoid/vendor/avatar-ik.mjs';
import {
  VRM_HUMANOID_66_ROLES,
  isFiniteNumber,
  isFiniteMat4,
  isFiniteVec3,
  isFiniteQuat,
  normalizeQuat,
  slerpQuat,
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
const CHAIN_ENTRIES = Object.freeze([
  Object.freeze({ parentJoint: -1 }),
  Object.freeze({ parentJoint: 0 }),
  Object.freeze({ parentJoint: 1 }),
  Object.freeze({ parentJoint: 2 }),
]);
const CHAIN_INDICES = Object.freeze({ up: 1, lo: 2, foot: 3, hand: 3 });
const LEG_CFG = Object.freeze({ maxExtendRatio: 0.9995, maxFootTiltRad: 0.6 });

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const vSub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const vAdd = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const vScale = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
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

function buildLocalsFromInput(rig, stepInput, context) {
  const locals = Array.isArray(context?.baseLocalMatrices) && context.baseLocalMatrices.length === rig.jointIds.length
    ? context.baseLocalMatrices.map((m) => m.slice())
    : rig.bindLocalMatrices.map((m) => m.slice());
  const indexById = new Map(rig.jointIds.map((id, i) => [id, i]));
  const roleMap = rig.roleMap ?? resolveRoleMap(rig.jointIds);
  const rots = {};
  for (const [role, jid] of Object.entries(roleMap)) {
    const idx = indexById.get(jid);
    if (idx !== undefined) {
      const inQ = stepInput?.inputPose?.jointLocalRotations?.[role];
      if (isFiniteQuat(inQ)) {
        const nq = normalizeQuat(inQ);
        rots[role] = nq;
        const trs = decomposeTRS(locals[idx]);
        locals[idx] = composeTRS(trs.translation, nq, trs.scale);
      } else {
        rots[role] = normalizeQuat(decomposeTRS(locals[idx]).quaternion);
      }
    }
  }
  return { locals, indexById, roleMap, rots };
}

function holderFrames(localMatrices, parentIndices) {
  const hm = computeWorldMatrices(IDENTITY_MAT4, localMatrices, parentIndices);
  const hp = new Array(hm.length);
  const hr = new Array(hm.length);
  for (let i = 0; i < hm.length; i++) {
    const trs = decomposeTRS(hm[i]);
    hp[i] = trs.translation;
    hr[i] = normalizeQuat(trs.quaternion);
  }
  return { hm, hp, hr };
}

function setLocalRotation(localMatrices, rots, role, jointIndex, newLocalQuat) {
  const nq = normalizeQuat(newLocalQuat);
  const trs = decomposeTRS(localMatrices[jointIndex]);
  localMatrices[jointIndex] = composeTRS(trs.translation, nq, trs.scale);
  if (role) rots[role] = nq;
}

function findRoleIndex(indexById, roleMap, role) {
  const mapped = roleMap?.[role] ?? role;
  return indexById.get(mapped) ?? -1;
}

function basisToQuat(xAxis, zForward) {
  const x = vNorm(xAxis);
  const zRaw = vSub(zForward, vScale(x, vDot(zForward, x)));
  const z = vLen(zRaw) > 1e-8 ? vNorm(zRaw) : vNorm(vCross(x, [0, 1, 0]));
  const y = vNorm(vCross(z, x));
  const m = [
    x[0], x[1], x[2], 0,
    y[0], y[1], y[2], 0,
    z[0], z[1], z[2], 0,
    0, 0, 0, 1,
  ];
  return normalizeQuat(decomposeTRS(m).quaternion);
}

function capsulesFromBoxLocal(min, max, share = 0.34) {
  const size = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
  if (size.some((s) => !(s > 1e-6))) return [];
  const long = size.indexOf(Math.max(...size));
  const [u, w] = [0, 1, 2].filter((i) => i !== long);
  const small = Math.min(size[u], size[w]);
  const r = small * share;
  const nU = Math.max(1, Math.ceil(size[u] / (2 * r)));
  const nW = Math.max(1, Math.ceil(size[w] / (2 * r)));
  const at = (lo, hi, n, i) => (n === 1 ? (lo + hi) * 0.5 : lo + r + ((hi - lo - 2 * r) * i) / (n - 1));
  const out = [];
  for (let i = 0; i < nU; i++) {
    for (let j = 0; j < nW; j++) {
      if (i > 0 && i < nU - 1 && j > 0 && j < nW - 1) continue;
      const a = [0, 0, 0], b = [0, 0, 0];
      a[u] = b[u] = at(min[u], max[u], nU, i);
      a[w] = b[w] = at(min[w], max[w], nW, j);
      a[long] = min[long] + r;
      b[long] = max[long] - r;
      out.push({ a, b, r });
    }
  }
  return out;
}

// Stage 1: "base-motion" ("driver.humanoid-clips" / pure-data base pose provider)
export function createBasePoseStage(options = {}) {
  const id = options.id ?? 'driver.humanoid-clips';
  const orderInStage = Number.isInteger(options.orderInStage) ? options.orderInStage : 0;
  const contract = options.contract ?? 'mover-driver/1';

  const baseRoles = {};
  for (const r of [
    'hips', 'spine', 'head',
    'leftUpperArm', 'leftLowerArm', 'leftHand',
    'rightUpperArm', 'rightLowerArm', 'rightHand',
    'leftUpperLeg', 'leftLowerLeg', 'leftFoot',
    'rightUpperLeg', 'rightLowerLeg', 'rightFoot',
  ]) {
    baseRoles[r] = { mode: 'slerp-blend', weight: 1.0, priority: 10 };
  }

  const authorityClaim = deepFreeze(options.authorityClaim ?? {
    roleSet: 'vrm-humanoid/1',
    rootAuthority: 'none',
    defaultMode: 'slerp-blend',
    roles: baseRoles,
  });

  const caps = deepFreeze({
    contract,
    id,
    stage: 'base-motion',
    roleSets: ['vrm-humanoid/1'],
    supportedBodyKinds: [...SUPPORTED_BODY_KINDS],
    deterministic: true,
    zeroRendererHandles: true,
    actions: options.actions ?? ['jump'],
    gaits: options.gaits ?? ['walk', 'jog'],
    speedRange_mps: options.speedRange_mps ?? [0.0, 5.4],
    features: {
      locomotionClipBlend: { status: 'supported' },
      stanceOverlays: { status: 'supported' },
    },
  });

  function makeBound(rig, _outerMesh, bindOpts = {}) {
    const evaluateMotion = typeof bindOpts.evaluate === 'function'
      ? bindOpts.evaluate
      : (typeof options.evaluate === 'function' ? options.evaluate : null);

    return Object.freeze({
      id,
      stage: 'base-motion',
      orderInStage,
      authorityClaim,
      capabilities: () => caps,
      restore() {},
      step(dt_s, stepInput, context) {
        const mask = cloneAuthorityMask(stepInput?.authorityMask);
        mask.defaultMode = 'slerp-blend';
        const outRotations = {};
        const changedRoles = [];

        for (const [role, q] of Object.entries(stepInput?.inputPose?.jointLocalRotations ?? {})) {
          if (VRM_ROLE_SET.has(role) && isFiniteQuat(q)) {
            outRotations[role] = normalizeQuat(q);
            mask.roles[role] = { mode: 'slerp-blend', weight: 1.0, ownerSolverId: id, priority: 10 };
          }
        }

        const overridePose = context?.stageOverride?.pose ?? bindOpts.basePose ?? options.basePose ?? null;
        let jointLocalMatrices = undefined;
        const refusedList = [];

        if (evaluateMotion) {
          const evalOut = evaluateMotion(dt_s, stepInput, { rig }) || {};
          if (evalOut.jointLocalRotations) {
            for (const [role, q] of Object.entries(evalOut.jointLocalRotations)) {
              if (VRM_ROLE_SET.has(role) && isFiniteQuat(q)) {
                outRotations[role] = normalizeQuat(q);
                changedRoles.push(role);
                mask.roles[role] = { mode: 'slerp-blend', weight: 1.0, ownerSolverId: id, priority: 10 };
              }
            }
          }
          if (evalOut.jointLocalMatrices) jointLocalMatrices = evalOut.jointLocalMatrices;
        } else if (overridePose && Array.isArray(overridePose.jointLocalMatrices)) {
          jointLocalMatrices = overridePose.jointLocalMatrices.map((m, idx) => {
            if (!isFiniteMat4(m)) {
              refusedList.push({ code: 'INVALID_BASE_POSE', detail: `Non-finite override matrix at joint ${idx}` });
              return context?.baseLocalMatrices?.[idx]?.slice() ?? [...IDENTITY_MAT4];
            }
            return Array.from(m);
          });
        }

        return {
          schema: 'animation-solver-step-output/1',
          solverId: id,
          stage: 'base-motion',
          refused: refusedList.length ? `${refusedList[0].code}: ${refusedList[0].detail}` : null,
          authorityMask: mask,
          jointLocalRotations: outRotations,
          ...(jointLocalMatrices ? { jointLocalMatrices } : {}),
          rootDelta: {
            mode: 'none',
            deltaTranslation_m: [0, 0, 0],
            deltaRotation: [0, 0, 0, 1],
          },
          report: {
            solverId: id,
            stage: 'base-motion',
            changedRoles,
          },
        };
      },
      dispose() {},
    });
  }

  const defaultBound = makeBound(null, null, options);
  return Object.freeze({
    schema: 'animation-solver/1',
    id,
    stage: 'base-motion',
    orderInStage,
    moduleContract: contract,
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
    restore: () => {},
    step: (dt_s, stepInput, ctx) => defaultBound.step(dt_s, stepInput, ctx),
    dispose: () => {},
  });
}

// Stage 2 (orderInStage: 10): "ik.plant-feet"
export function createFootPlantStage(options = {}) {
  const id = options.id ?? 'ik.plant-feet';
  const orderInStage = Number.isInteger(options.orderInStage) ? options.orderInStage : 10;
  const defaultSoleClearanceM = isFiniteNumber(options.soleClearanceM) ? options.soleClearanceM : 0;
  const pelvisMaxDropM = isFiniteNumber(options.pelvisMaxDropM) ? options.pelvisMaxDropM : 0.32;
  const pelvisRateMps = isFiniteNumber(options.pelvisRateMps) ? options.pelvisRateMps : 1.5;
  const alignSole = options.alignSole !== false;

  const authorityClaim = deepFreeze({
    roleSet: 'vrm-humanoid/1',
    rootAuthority: 'vertical-dip-only',
    defaultMode: 'pass-through',
    roles: {
      leftUpperLeg: { mode: 'exclusive', weight: 1.0, priority: 20 },
      leftLowerLeg: { mode: 'exclusive', weight: 1.0, priority: 20 },
      leftFoot: { mode: 'exclusive', weight: 1.0, priority: 20 },
      rightUpperLeg: { mode: 'exclusive', weight: 1.0, priority: 20 },
      rightLowerLeg: { mode: 'exclusive', weight: 1.0, priority: 20 },
      rightFoot: { mode: 'exclusive', weight: 1.0, priority: 20 },
    },
  });

  const caps = deepFreeze({
    contract: 'animation-solver/1',
    id,
    stage: 'kinematic-ik',
    roleSets: ['vrm-humanoid/1'],
    supportedBodyKinds: [...SUPPORTED_BODY_KINDS],
    deterministic: true,
    zeroRendererHandles: true,
    features: {
      twoBoneLegIk: { status: 'supported' },
      ankleSoleRoll: { status: 'supported' },
      strideStanceLock: { status: 'supported' },
    },
  });

  function makeBound(rig, _outerMesh, bindOpts = {}) {
    let pelvisDropM = 0;

    return Object.freeze({
      id,
      stage: 'kinematic-ik',
      orderInStage,
      authorityClaim,
      capabilities: () => caps,
      restore() {
        pelvisDropM = 0;
      },
      step(dt_s, stepInput, context) {
        const activeRig = rig ?? context?.rig;
        const { locals, indexById, roleMap, rots } = buildLocalsFromInput(activeRig, stepInput, context);
        const parentIndices = activeRig.parentIndices;
        const mask = cloneAuthorityMask(stepInput?.authorityMask);
        const rootMatrix = stepInput?.inputPose?.rootMatrix ?? IDENTITY_MAT4;
        const invRoot = invertMat4(rootMatrix);
        const rootRot = normalizeQuat(decomposeTRS(rootMatrix).quaternion);
        const invRootRot = qInv(rootRot);

        const gq = stepInput?.groundQuery;
        const normalWorld = isFiniteVec3(gq?.normal) && vLen(gq.normal) > 1e-9 ? vNorm(gq.normal) : [0, 1, 0];
        const rootFloorY = isFiniteNumber(gq?.rootFloorY_m)
          ? gq.rootFloorY_m
          : (isFiniteNumber(stepInput?.moverState?.floorY_m) ? stepInput.moverState.floorY_m : null);
        if (gq && (!isFiniteNumber(gq.leftFootFloorY_m ?? rootFloorY ?? 0) || !isFiniteNumber(gq.rightFootFloorY_m ?? rootFloorY ?? 0))) {
          return {
            schema: 'animation-solver-step-output/1',
            solverId: id,
            stage: 'kinematic-ik',
            refused: 'INVALID_GROUND: non-finite groundQuery floor height',
            authorityMask: mask,
            jointLocalRotations: rots,
            rootDelta: { mode: 'none', deltaTranslation_m: [0, 0, 0], deltaRotation: [0, 0, 0, 1] },
            report: { solverId: id, stage: 'kinematic-ik', changedRoles: [] },
          };
        }

        const stageOverride = context?.stageOverride ?? {};
        const clearance = isFiniteNumber(stageOverride.soleClearanceM)
          ? stageOverride.soleClearanceM
          : (isFiniteNumber(bindOpts.soleClearanceM) ? bindOpts.soleClearanceM : defaultSoleClearanceM);
        const plantSupport = stageOverride.plantSupport
          ?? bindOpts.plantSupport
          ?? options.plantSupport
          ?? (stepInput?.moverState?.grounded !== false && (stepInput?.gaitState?.supportWeight ?? 0) > 0);
        const enablePelvisDrop = (stageOverride.pelvisDrop ?? bindOpts.pelvisDrop ?? options.pelvisDrop) !== false;

        const legs = [];
        for (const s of SIDES) {
          const n = sideName(s);
          const upRole = `${n}UpperLeg`;
          const loRole = `${n}LowerLeg`;
          const footRole = `${n}Foot`;
          const up = findRoleIndex(indexById, roleMap, upRole);
          const lo = findRoleIndex(indexById, roleMap, loRole);
          const foot = findRoleIndex(indexById, roleMap, footRole);
          if (up >= 0 && lo >= 0 && foot >= 0) {
            legs.push({ side: s, upRole, loRole, footRole, up, lo, foot, parent: parentIndices[up] });
          }
        }

        let { hp, hr } = holderFrames(locals, parentIndices);
        const goals = [];
        for (const leg of legs) {
          const footWorld = transformPoint(rootMatrix, hp[leg.foot]);
          const sideFloorY = leg.side === 'l'
            ? (gq?.leftFootFloorY_m ?? rootFloorY)
            : (gq?.rightFootFloorY_m ?? rootFloorY);
          if (!isFiniteNumber(sideFloorY)) continue;
          const wantWorldY = sideFloorY + clearance;
          if (footWorld[1] < wantWorldY - 1e-5 || (plantSupport && Math.abs(footWorld[1] - wantWorldY) > 1e-5 && stepInput?.moverState?.phase !== 'air')) {
            const targetWorld = [footWorld[0], wantWorldY, footWorld[2]];
            const targetHolder = transformPoint(invRoot, targetWorld);
            const normalHolder = qRotate(invRootRot, normalWorld);
            goals.push({ leg, targetHolder, normalHolder });
          }
        }

        let activeDip = 0;
        if (enablePelvisDrop && goals.length > 0) {
          let neededDrop = 0;
          for (const g of goals) {
            const H = hp[g.leg.up], K = hp[g.leg.lo], A = hp[g.leg.foot];
            const reach = (vLen(vSub(K, H)) + vLen(vSub(A, K))) * LEG_CFG.maxExtendRatio;
            const dist = vLen(vSub(g.targetHolder, H));
            if (dist > reach && g.targetHolder[1] < H[1]) {
              neededDrop = Math.max(neededDrop, dist - reach);
            }
          }
          const targetDrop = clamp(neededDrop, 0, pelvisMaxDropM);
          const maxDelta = dt_s > 0 ? pelvisRateMps * dt_s : targetDrop;
          pelvisDropM = clamp(targetDrop, pelvisDropM - maxDelta, pelvisDropM + maxDelta);
          if (pelvisDropM > 1e-6) {
            activeDip = -pelvisDropM;
            for (const g of goals) {
              g.targetHolder = [g.targetHolder[0], g.targetHolder[1] + pelvisDropM, g.targetHolder[2]];
            }
          }
        } else {
          pelvisDropM = 0;
        }

        const changedRoles = [];
        let maxShortfall = 0;
        for (const g of goals) {
          const { leg, targetHolder, normalHolder } = g;
          const parentPos = leg.parent >= 0 ? hp[leg.parent] : [0, 0, 0];
          const parentRot = leg.parent >= 0 ? hr[leg.parent] : [0, 0, 0, 1];
          const wp = [parentPos, hp[leg.up], hp[leg.lo], hp[leg.foot]];
          const wr = [parentRot, hr[leg.up], hr[leg.lo], hr[leg.foot]];
          const chain = {
            ...CHAIN_INDICES,
            footUpLocal: vNorm(qRotate(qInv(wr[3]), [0, 1, 0])),
          };
          const solved = solveTwoBoneLeg(
            CHAIN_ENTRIES,
            chain,
            wr,
            wp,
            targetHolder,
            alignSole ? normalHolder : null,
            LEG_CFG,
          );
          if (!solved) continue;
          maxShortfall = Math.max(maxShortfall, solved.shortfall);
          setLocalRotation(locals, rots, leg.upRole, leg.up, solved.joints[0].rotation);
          setLocalRotation(locals, rots, leg.loRole, leg.lo, solved.joints[1].rotation);
          setLocalRotation(locals, rots, leg.footRole, leg.foot, solved.joints[2].rotation);
          changedRoles.push(leg.upRole, leg.loRole, leg.footRole);
          mask.roles[leg.upRole] = { mode: 'exclusive', weight: 1.0, ownerSolverId: id, priority: 20 };
          mask.roles[leg.loRole] = { mode: 'exclusive', weight: 1.0, ownerSolverId: id, priority: 20 };
          mask.roles[leg.footRole] = { mode: 'exclusive', weight: 1.0, ownerSolverId: id, priority: 20 };
          ({ hp, hr } = holderFrames(locals, parentIndices));
        }

        if (Math.abs(activeDip) > 1e-9) {
          mask.rootAuthority = 'vertical-dip-only';
        }

        return {
          schema: 'animation-solver-step-output/1',
          solverId: id,
          stage: 'kinematic-ik',
          refused: null,
          authorityMask: mask,
          jointLocalRotations: rots,
          rootDelta: Math.abs(activeDip) > 1e-9
            ? { mode: 'vertical-dip-only', deltaTranslation_m: [0, activeDip, 0], deltaRotation: [0, 0, 0, 1] }
            : { mode: 'none', deltaTranslation_m: [0, 0, 0], deltaRotation: [0, 0, 0, 1] },
          report: {
            solverId: id,
            stage: 'kinematic-ik',
            changedRoles: [...new Set(changedRoles)],
            shortfall_m: maxShortfall,
            dip_m: activeDip,
          },
        };
      },
      dispose() {
        pelvisDropM = 0;
      },
    });
  }

  const defaultBound = makeBound(null, null, options);
  return Object.freeze({
    schema: 'animation-solver/1',
    id,
    stage: 'kinematic-ik',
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
    restore: () => defaultBound.restore(),
    step: (dt_s, stepInput, ctx) => defaultBound.step(dt_s, stepInput, ctx),
    dispose: () => defaultBound.dispose(),
  });
}

// Stage 2 (orderInStage: 20): "ik.reach-hands"
export function createHandReachStage(options = {}) {
  const id = options.id ?? 'ik.reach-hands';
  const orderInStage = Number.isInteger(options.orderInStage) ? options.orderInStage : 20;
  const shoulderAssistDeg = isFiniteNumber(options.shoulderAssistDeg) ? options.shoulderAssistDeg : SHOULDER_ASSIST_DEG;

  const authorityClaim = deepFreeze({
    roleSet: 'vrm-humanoid/1',
    rootAuthority: 'none',
    defaultMode: 'pass-through',
    roles: {
      leftShoulder: { mode: 'slerp-blend', weight: 1.0, priority: 30 },
      leftUpperArm: { mode: 'exclusive', weight: 1.0, priority: 30 },
      leftLowerArm: { mode: 'exclusive', weight: 1.0, priority: 30 },
      leftHand: { mode: 'exclusive', weight: 1.0, priority: 30 },
      rightShoulder: { mode: 'slerp-blend', weight: 1.0, priority: 30 },
      rightUpperArm: { mode: 'exclusive', weight: 1.0, priority: 30 },
      rightLowerArm: { mode: 'exclusive', weight: 1.0, priority: 30 },
      rightHand: { mode: 'exclusive', weight: 1.0, priority: 30 },
    },
  });

  const caps = deepFreeze({
    contract: 'animation-solver/1',
    id,
    stage: 'kinematic-ik',
    roleSets: ['vrm-humanoid/1'],
    supportedBodyKinds: [...SUPPORTED_BODY_KINDS],
    deterministic: true,
    zeroRendererHandles: true,
    features: {
      twoBoneArmIk: { status: 'supported' },
      shoulderAssist: { status: 'supported' },
    },
  });

  function extractSideGoals(stepInput, bindOpts, context, rig) {
    const goals = { l: null, r: null };
    const refused = [];

    const itemContacts = Array.isArray(stepInput?.itemContacts) ? stepInput.itemContacts : [];
    for (const entry of itemContacts) {
      if (!entry || typeof entry !== 'object') continue;
      const w = entry.weight ?? 1.0;
      if (!isFiniteNumber(w) || w < 0 || w > 1) {
        refused.push(`INVALID_BLEND_WEIGHT: itemContact weight ${String(w)} outside [0, 1]`);
        continue;
      }
      if (w <= 0) continue;
      for (const s of SIDES) {
        const c = entry.contacts?.[s];
        if (!c) continue;
        if (!isFiniteVec3(c.point_m)) {
          refused.push(`INVALID_TARGET: non-finite itemContact point_m for side ${s}`);
          continue;
        }
        let rotHolder = null;
        if (isFiniteVec3(c.gripAxis) && isFiniteVec3(c.forwardAxis)) {
          const wantQ = basisToQuat(c.gripAxis, c.forwardAxis);
          const handSpec = rig?.hands?.[s];
          if (handSpec?.grip_frame?.knuckle_axis && handSpec?.grip_frame?.forward_axis) {
            const hasQ = basisToQuat(handSpec.grip_frame.knuckle_axis, handSpec.grip_frame.forward_axis);
            rotHolder = normalizeQuat(qMul(wantQ, qInv(hasQ)));
          } else {
            rotHolder = wantQ;
          }
        }
        const palmOffset = isFiniteVec3(rig?.hands?.[s]?.palm_m) && rotHolder
          ? qRotate(rotHolder, rig.hands[s].palm_m)
          : [0, 0, 0];
        const wristPoint = vSub(c.point_m, palmOffset);
        goals[s] = {
          position: wristPoint,
          rotation: rotHolder,
          weight: w,
          frame: c.frame ?? entry.frame ?? 'avatar-holder',
        };
      }
    }

    const stageOverride = context?.stageOverride ?? {};
    const targets = stageOverride.targets ?? bindOpts.targets ?? options.targets ?? null;
    if (targets && typeof targets === 'object') {
      const defaultFrame = stageOverride.frame ?? bindOpts.frame ?? options.frame ?? 'world';
      const defaultWeight = stageOverride.weight ?? bindOpts.weight ?? options.weight ?? 1.0;
      for (const s of SIDES) {
        const sideKey = sideName(s);
        const raw = targets[sideKey] ?? targets[s] ?? null;
        if (raw == null) continue;
        const isVec = Array.isArray(raw) || ArrayBuffer.isView(raw);
        const pos = isVec ? raw : (raw.position ?? raw.point_m);
        if (!isFiniteVec3(pos)) {
          refused.push(`INVALID_TARGET: invalid ${sideKey} hand target position`);
          continue;
        }
        const rw = !isVec && raw.weight !== undefined ? raw.weight : defaultWeight;
        if (!isFiniteNumber(rw) || rw < 0 || rw > 1) {
          refused.push(`INVALID_BLEND_WEIGHT: invalid ${sideKey} hand weight ${String(rw)}`);
          continue;
        }
        if (rw <= 0) continue;
        goals[s] = {
          position: [pos[0], pos[1], pos[2]],
          rotation: !isVec && isFiniteQuat(raw.rotation) ? normalizeQuat(raw.rotation) : null,
          weight: rw,
          frame: !isVec && raw.frame ? raw.frame : defaultFrame,
        };
      }
    }

    return { goals, refused };
  }

  function makeBound(rig, _outerMesh, bindOpts = {}) {
    return Object.freeze({
      id,
      stage: 'kinematic-ik',
      orderInStage,
      authorityClaim,
      capabilities: () => caps,
      restore() {},
      step(_dt_s, stepInput, context) {
        const activeRig = rig ?? context?.rig;
        const { locals, indexById, roleMap, rots } = buildLocalsFromInput(activeRig, stepInput, context);
        const parentIndices = activeRig.parentIndices;
        const mask = cloneAuthorityMask(stepInput?.authorityMask);
        const rootMatrix = stepInput?.inputPose?.rootMatrix ?? IDENTITY_MAT4;
        const invRoot = invertMat4(rootMatrix);
        const invRootRot = qInv(normalizeQuat(decomposeTRS(rootMatrix).quaternion));

        const { goals, refused } = extractSideGoals(stepInput, bindOpts, context, activeRig);
        if (refused.length > 0) {
          return {
            schema: 'animation-solver-step-output/1',
            solverId: id,
            stage: 'kinematic-ik',
            refused: refused[0],
            authorityMask: mask,
            jointLocalRotations: rots,
            rootDelta: { mode: 'none', deltaTranslation_m: [0, 0, 0], deltaRotation: [0, 0, 0, 1] },
            report: { solverId: id, stage: 'kinematic-ik', changedRoles: [] },
          };
        }

        let { hp, hr } = holderFrames(locals, parentIndices);
        const changedRoles = [];
        let maxShortfall = 0;

        for (const s of SIDES) {
          const goal = goals[s];
          if (!goal) continue;
          const sideKey = sideName(s);
          const shRole = `${sideKey}Shoulder`;
          const upRole = `${sideKey}UpperArm`;
          const loRole = `${sideKey}LowerArm`;
          const handRole = `${sideKey}Hand`;

          const shoulder = findRoleIndex(indexById, roleMap, shRole);
          const up = findRoleIndex(indexById, roleMap, upRole);
          const lo = findRoleIndex(indexById, roleMap, loRole);
          const hand = findRoleIndex(indexById, roleMap, handRole);
          if (up < 0 || lo < 0 || hand < 0) continue;

          const isHolder = goal.frame === 'holder' || goal.frame === 'avatar-holder';
          const targetHolder = isHolder ? goal.position : transformPoint(invRoot, goal.position);
          const targetRotHolder = goal.rotation
            ? (isHolder ? goal.rotation : normalizeQuat(qMul(invRootRot, goal.rotation)))
            : null;

          if (shoulder >= 0 && parentIndices[up] === shoulder && shoulderAssistDeg > 0) {
            const reach = (vLen(vSub(hp[lo], hp[up])) + vLen(vSub(hp[hand], hp[lo]))) * LEG_CFG.maxExtendRatio * 0.995;
            if (vLen(vSub(targetHolder, hp[up])) > reach) {
              const a0 = vSub(hp[up], hp[shoulder]);
              const toGoal = vSub(targetHolder, hp[shoulder]);
              const cross = vCross(a0, toGoal);
              const crossLen = vLen(cross);
              if (crossLen > 1e-9) {
                const axis = vScale(cross, 1 / crossLen);
                const limit = (shoulderAssistDeg * Math.PI) / 180;
                const gap = (ang) => {
                  const qTurn = axisAngleQuat(axis, ang);
                  const movedUp = vAdd(hp[shoulder], qRotate(qTurn, a0));
                  return vLen(vSub(targetHolder, movedUp)) - reach;
                };
                let loAng = 0;
                let hiAng = limit;
                if (gap(hiAng) <= 0) {
                  for (let iter = 0; iter < 12; iter++) {
                    const mid = (loAng + hiAng) * 0.5;
                    if (gap(mid) > 0) loAng = mid;
                    else hiAng = mid;
                  }
                } else {
                  hiAng = limit;
                }
                const qTurn = axisAngleQuat(axis, hiAng);
                const shParent = parentIndices[shoulder];
                const shParentRot = shParent >= 0 ? hr[shParent] : [0, 0, 0, 1];
                const solvedShLocal = qMul(qInv(shParentRot), qMul(qTurn, hr[shoulder]));
                const curShLocal = rots[shRole] ?? normalizeQuat(decomposeTRS(locals[shoulder]).quaternion);
                setLocalRotation(locals, rots, shRole, shoulder, slerpQuat(curShLocal, solvedShLocal, goal.weight));
                changedRoles.push(shRole);
                mask.roles[shRole] = { mode: 'slerp-blend', weight: goal.weight, ownerSolverId: id, priority: 30 };
                ({ hp, hr } = holderFrames(locals, parentIndices));
              }
            }
          }

          const upParent = parentIndices[up];
          const parentPos = upParent >= 0 ? hp[upParent] : [0, 0, 0];
          const parentRot = upParent >= 0 ? hr[upParent] : [0, 0, 0, 1];
          const wp = [parentPos, hp[up], hp[lo], hp[hand]];
          const wr = [parentRot, hr[up], hr[lo], hr[hand]];

          const solved = solveTwoBoneLeg(CHAIN_ENTRIES, CHAIN_INDICES, wr, wp, targetHolder, null, LEG_CFG);
          if (!solved) continue;
          maxShortfall = Math.max(maxShortfall, solved.shortfall);

          const upHolderRot = normalizeQuat(qMul(parentRot, solved.joints[0].rotation));
          const loHolderRot = normalizeQuat(qMul(upHolderRot, solved.joints[1].rotation));
          const wantedHandHolder = targetRotHolder ?? wr[3];
          const solvedHandLocal = normalizeQuat(qMul(qInv(loHolderRot), wantedHandHolder));

          const curUp = rots[upRole] ?? normalizeQuat(decomposeTRS(locals[up]).quaternion);
          const curLo = rots[loRole] ?? normalizeQuat(decomposeTRS(locals[lo]).quaternion);
          const curHand = rots[handRole] ?? normalizeQuat(decomposeTRS(locals[hand]).quaternion);

          setLocalRotation(locals, rots, upRole, up, slerpQuat(curUp, solved.joints[0].rotation, goal.weight));
          setLocalRotation(locals, rots, loRole, lo, slerpQuat(curLo, solved.joints[1].rotation, goal.weight));
          setLocalRotation(locals, rots, handRole, hand, slerpQuat(curHand, solvedHandLocal, goal.weight));
          changedRoles.push(upRole, loRole, handRole);

          mask.roles[upRole] = { mode: 'exclusive', weight: goal.weight, ownerSolverId: id, priority: 30 };
          mask.roles[loRole] = { mode: 'exclusive', weight: goal.weight, ownerSolverId: id, priority: 30 };
          mask.roles[handRole] = { mode: 'exclusive', weight: goal.weight, ownerSolverId: id, priority: 30 };
          ({ hp, hr } = holderFrames(locals, parentIndices));
        }

        return {
          schema: 'animation-solver-step-output/1',
          solverId: id,
          stage: 'kinematic-ik',
          refused: null,
          authorityMask: mask,
          jointLocalRotations: rots,
          rootDelta: { mode: 'none', deltaTranslation_m: [0, 0, 0], deltaRotation: [0, 0, 0, 1] },
          report: {
            solverId: id,
            stage: 'kinematic-ik',
            changedRoles: [...new Set(changedRoles)],
            shortfall_m: maxShortfall,
          },
        };
      },
      dispose() {},
    });
  }

  const defaultBound = makeBound(null, null, options);
  return Object.freeze({
    schema: 'animation-solver/1',
    id,
    stage: 'kinematic-ik',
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
    restore: () => {},
    step: (dt_s, stepInput, ctx) => defaultBound.step(dt_s, stepInput, ctx),
    dispose: () => {},
  });
}

// Stage 2 (orderInStage: 30): "ik.avoid-arms"
export function createArmAvoidStage(options = {}) {
  const id = options.id ?? 'ik.avoid-arms';
  const orderInStage = Number.isInteger(options.orderInStage) ? options.orderInStage : 30;
  const avoidIterations = Number.isInteger(options.avoidIterations) ? options.avoidIterations : 4;
  const clearIterations = Number.isInteger(options.clearIterations) ? options.clearIterations : 4;
  const avoidMarginM = isFiniteNumber(options.avoidMarginM) ? options.avoidMarginM : 0.015;
  const clearSkinM = isFiniteNumber(options.clearSkinM) ? options.clearSkinM : 0.004;
  const avoidMaxPushShare = isFiniteNumber(options.avoidMaxPushShare) ? options.avoidMaxPushShare : 0.85;
  const forearmRadiusM = isFiniteNumber(options.forearmRadiusM) ? options.forearmRadiusM : 0.04;
  const handRadiusM = isFiniteNumber(options.handRadiusM) ? options.handRadiusM : 0.045;

  const authorityClaim = deepFreeze({
    roleSet: 'vrm-humanoid/1',
    rootAuthority: 'none',
    defaultMode: 'pass-through',
    roles: {
      leftUpperArm: { mode: 'yield-if-claimed', weight: 1.0, priority: 25 },
      leftLowerArm: { mode: 'yield-if-claimed', weight: 1.0, priority: 25 },
      leftHand: { mode: 'yield-if-claimed', weight: 1.0, priority: 25 },
      rightUpperArm: { mode: 'yield-if-claimed', weight: 1.0, priority: 25 },
      rightLowerArm: { mode: 'yield-if-claimed', weight: 1.0, priority: 25 },
      rightHand: { mode: 'yield-if-claimed', weight: 1.0, priority: 25 },
    },
  });

  const caps = deepFreeze({
    contract: 'animation-solver/1',
    id,
    stage: 'kinematic-ik',
    roleSets: ['vrm-humanoid/1'],
    supportedBodyKinds: [...SUPPORTED_BODY_KINDS],
    deterministic: true,
    zeroRendererHandles: true,
    features: {
      outerMeshCapsuleClearance: { status: 'supported' },
      exactObbClearance: { status: 'supported' },
    },
  });

  function isArmClaimedUpstream(authorityMask, sideKey) {
    const roles = authorityMask?.roles;
    if (!roles) return false;
    for (const suffix of ['UpperArm', 'LowerArm', 'Hand']) {
      const claim = roles[`${sideKey}${suffix}`];
      if (claim && claim.mode === 'exclusive' && claim.weight > 0) {
        return true;
      }
    }
    return false;
  }

  function gatherHolderColliders(activeRig, hp, hr, rootMatrix, stepInput, boundOuterMesh, bindOpts, context) {
    const invRoot = invertMat4(rootMatrix);
    const invRootRot = qInv(normalizeQuat(decomposeTRS(rootMatrix).quaternion));
    const indexById = new Map(activeRig.jointIds.map((jid, i) => [jid, i]));
    const roleMap = activeRig.roleMap;
    const capsules = [];
    const obbs = [];
    const refused = [];

    const roleFrame = (roleName, jointId) => {
      let idx = -1;
      if (typeof jointId === 'string' && indexById.has(jointId)) idx = indexById.get(jointId);
      else if (typeof roleName === 'string') idx = findRoleIndex(indexById, roleMap, roleName);
      if (idx < 0) return null;
      const jid = activeRig.jointIds[idx];
      const restH = activeRig.restHolderRotations?.[jid] ?? [0, 0, 0, 1];
      return {
        origin: hp[idx],
        rot: normalizeQuat(qMul(hr[idx], qInv(restH))),
      };
    };

    const proxies = [
      ...(stepInput?.outerMesh?.colliderProxies ?? boundOuterMesh?.colliderProxies ?? []),
      ...(bindOpts.colliderProxies ?? options.colliderProxies ?? []),
    ];

    for (const proxy of proxies) {
      if (!proxy || typeof proxy !== 'object') continue;
      const shape = proxy.shape ?? proxy.type;
      const margin = isFiniteNumber(proxy.margin_m) ? proxy.margin_m : avoidMarginM;
      const rf = proxy.frame === 'role-rest-aligned' || proxy.role ? roleFrame(proxy.role, proxy.jointId) : null;
      const toHolderPt = (pt) => {
        if (rf) return vAdd(rf.origin, qRotate(rf.rot, pt));
        if (proxy.frame === 'world') return transformPoint(invRoot, pt);
        return [pt[0], pt[1], pt[2]];
      };
      const toHolderRot = (q) => {
        if (rf) return normalizeQuat(qMul(rf.rot, q));
        if (proxy.frame === 'world') return normalizeQuat(qMul(invRootRot, q));
        return normalizeQuat(q);
      };

      if (shape === 'capsule') {
        const aRaw = proxy.a_m ?? proxy.start_m ?? proxy.a;
        const bRaw = proxy.b_m ?? proxy.end_m ?? proxy.b;
        const r = proxy.radius_m ?? proxy.r ?? proxy.radius;
        if (!isFiniteVec3(aRaw) || !isFiniteVec3(bRaw) || !isFiniteNumber(r) || r <= 0) {
          refused.push('INVALID_CAPSULE: capsule colliderProxy requires finite endpoints and positive radius_m');
          continue;
        }
        capsules.push({ a: toHolderPt(aRaw), b: toHolderPt(bRaw), r, margin });
      } else if (shape === 'sphere') {
        const cRaw = proxy.center_m ?? proxy.center;
        const r = proxy.radius_m ?? proxy.r ?? proxy.radius;
        if (!isFiniteVec3(cRaw) || !isFiniteNumber(r) || r <= 0) {
          refused.push('INVALID_CAPSULE: sphere colliderProxy requires finite center_m and positive radius_m');
          continue;
        }
        const ch = toHolderPt(cRaw);
        capsules.push({ a: ch, b: ch, r, margin });
      } else if (shape === 'obb') {
        let minLocal;
        let maxLocal;
        let obbOrigin = rf ? rf.origin : [0, 0, 0];
        let obbRot = rf ? rf.rot : [0, 0, 0, 1];
        if (isFiniteVec3(proxy.min_m) && isFiniteVec3(proxy.max_m)) {
          minLocal = proxy.min_m;
          maxLocal = proxy.max_m;
          if (proxy.frame === 'world') {
            obbOrigin = transformPoint(invRoot, [0, 0, 0]);
            obbRot = invRootRot;
          }
        } else if (isFiniteVec3(proxy.center_m) && isFiniteVec3(proxy.halfExtents_m)) {
          const he = proxy.halfExtents_m;
          minLocal = [-he[0], -he[1], -he[2]];
          maxLocal = [he[0], he[1], he[2]];
          obbOrigin = toHolderPt(proxy.center_m);
          obbRot = toHolderRot(isFiniteQuat(proxy.rotation) ? proxy.rotation : [0, 0, 0, 1]);
        } else {
          refused.push('INVALID_CAPSULE: obb colliderProxy requires min_m/max_m or center_m/halfExtents_m');
          continue;
        }
        obbs.push({ origin: obbOrigin, rot: obbRot, invRot: qInv(obbRot), min: minLocal, max: maxLocal, margin });
        for (const sc of capsulesFromBoxLocal(minLocal, maxLocal)) {
          capsules.push({
            a: vAdd(obbOrigin, qRotate(obbRot, sc.a)),
            b: vAdd(obbOrigin, qRotate(obbRot, sc.b)),
            r: sc.r,
            margin,
          });
        }
      }
    }

    const stageOverride = context?.stageOverride ?? {};
    const extraCaps = stageOverride.capsules ?? bindOpts.capsules ?? options.capsules ?? [];
    if (Array.isArray(extraCaps)) {
      for (const cap of extraCaps) {
        const aRaw = cap?.a_m ?? cap?.start_m ?? cap?.a;
        const bRaw = cap?.b_m ?? cap?.end_m ?? cap?.b;
        const r = cap?.radius_m ?? cap?.r ?? cap?.radius;
        const margin = isFiniteNumber(cap?.margin_m) ? cap.margin_m : avoidMarginM;
        if (!cap || !isFiniteVec3(aRaw) || !isFiniteVec3(bRaw) || !isFiniteNumber(r) || r < 0) {
          refused.push('INVALID_CAPSULE: arm avoidance capsule requires finite endpoints and radius >= 0');
          continue;
        }
        const rf = cap.jointId || cap.role ? roleFrame(cap.role, cap.jointId) : null;
        if (rf) {
          capsules.push({
            a: vAdd(rf.origin, qRotate(rf.rot, aRaw)),
            b: vAdd(rf.origin, qRotate(rf.rot, bRaw)),
            r,
            margin,
          });
        } else if (cap.frame === 'world') {
          capsules.push({ a: transformPoint(invRoot, aRaw), b: transformPoint(invRoot, bRaw), r, margin });
        } else {
          capsules.push({ a: [...aRaw], b: [...bRaw], r, margin });
        }
      }
    }

    return { capsules, obbs, refused };
  }

  function evaluateWorstArmPenetration(side, S, E, W, capsules, obbs, foreR, handR) {
    const fHat = vNorm(vSub(W, E));
    const L2 = vLen(vSub(W, E));
    const tip = vAdd(W, vScale(fHat, handR));
    const lateralDefault = [side === 'l' ? 0.8 : -0.8, 0.05, 0.6];
    let worst = null;

    for (const cap of capsules) {
      const need = cap.r + foreR + cap.margin;
      const g = segSegClosest(E, tip, cap.a, cap.b);
      if (g.d < need) {
        const depth = need - g.d;
        const lever = clamp((g.t * (L2 + handR)) / Math.max(L2, 1e-4), 0, 1);
        let n = g.d > 1e-6 ? vScale(vSub(g.c1, g.c2), 1 / g.d) : vNorm(lateralDefault);
        // Prevent pushing an arm across the opposite side of a central torso capsule relative to its shoulder.
        const shoulderSide = vSub(S, g.c2);
        if (g.d < cap.r * 0.6 && vDot(n, shoulderSide) < -0.04) {
          n = vNorm(vAdd(vScale(vNorm(shoulderSide), 0.75), [0, 0, 0.65]));
        }
        const score = depth / Math.max(0.35, lever || 0.35);
        if (!worst || score > worst.score) {
          worst = { depth, n, lever, score };
        }
      }
      // Also check upper-arm midpoint-to-elbow so elbow never clips capsule interior.
      const gUp = segSegClosest(vAdd(S, vScale(vSub(E, S), 0.5)), E, cap.a, cap.b);
      if (gUp.d < need) {
        const depth = need - gUp.d;
        const n = gUp.d > 1e-6 ? vScale(vSub(gUp.c1, gUp.c2), 1 / gUp.d) : vNorm(lateralDefault);
        const score = depth / 0.35;
        if (!worst || score > worst.score) {
          worst = { depth, n, lever: 0, score };
        }
      }
    }

    const samples = [0, 0.25, 0.5, 0.75, 1.0];
    for (const obb of obbs) {
      const pad = foreR + obb.margin;
      for (const t of samples) {
        const pt = vAdd(E, vScale(vSub(tip, E), t));
        const q = qRotate(obb.invRot, vSub(pt, obb.origin));
        const faces = [
          q[0] - (obb.min[0] - pad),
          (obb.max[0] + pad) - q[0],
          q[1] - (obb.min[1] - pad),
          (obb.max[1] + pad) - q[1],
          q[2] - (obb.min[2] - pad),
          (obb.max[2] + pad) - q[2],
        ];
        const depth = Math.min(...faces);
        if (depth <= 0) continue;
        const k = faces.indexOf(depth);
        const localN = [
          k === 0 ? -1 : k === 1 ? 1 : 0,
          k === 2 ? -1 : k === 3 ? 1 : 0,
          k === 4 ? -1 : k === 5 ? 1 : 0,
        ];
        const n = qRotate(obb.rot, localN);
        const lever = clamp((t * (L2 + handR)) / Math.max(L2, 1e-4), 0, 1);
        const score = depth / Math.max(0.35, lever || 0.35);
        if (!worst || score > worst.score) {
          worst = { depth, n, lever, score };
        }
      }
    }
    return worst;
  }

  function applySolvedArmDirections(S, E0, W0, ENew, WNew, wr0, wr1, wr2, wr3) {
    const qUp = qFromUnitVectors(vNorm(vSub(E0, S)), vNorm(vSub(ENew, S)));
    const qLo = qFromUnitVectors(vNorm(qRotate(qUp, vSub(W0, E0))), vNorm(vSub(WNew, ENew)));
    const rotUpH = normalizeQuat(qMul(qUp, wr1));
    const rotLoH = normalizeQuat(qMul(qLo, qMul(qUp, wr2)));
    const upLocal = normalizeQuat(qMul(qInv(wr0), rotUpH));
    const loLocal = normalizeQuat(qMul(qInv(rotUpH), rotLoH));
    const handLocal = normalizeQuat(qMul(qInv(rotLoH), wr3));
    return { upLocal, loLocal, handLocal };
  }

  function makeBound(rig, boundOuterMesh, bindOpts = {}) {
    return Object.freeze({
      id,
      stage: 'kinematic-ik',
      orderInStage,
      authorityClaim,
      capabilities: () => caps,
      restore() {},
      step(_dt_s, stepInput, context) {
        const activeRig = rig ?? context?.rig;
        const { locals, indexById, roleMap, rots } = buildLocalsFromInput(activeRig, stepInput, context);
        const parentIndices = activeRig.parentIndices;
        const mask = cloneAuthorityMask(stepInput?.authorityMask);
        const rootMatrix = stepInput?.inputPose?.rootMatrix ?? IDENTITY_MAT4;
        let { hp, hr } = holderFrames(locals, parentIndices);

        const { capsules, obbs, refused } = gatherHolderColliders(
          activeRig,
          hp,
          hr,
          rootMatrix,
          stepInput,
          boundOuterMesh,
          bindOpts,
          context,
        );
        if (refused.length > 0 && capsules.length === 0 && obbs.length === 0) {
          return {
            schema: 'animation-solver-step-output/1',
            solverId: id,
            stage: 'kinematic-ik',
            refused: refused[0],
            authorityMask: mask,
            jointLocalRotations: rots,
            rootDelta: { mode: 'none', deltaTranslation_m: [0, 0, 0], deltaRotation: [0, 0, 0, 1] },
            report: { solverId: id, stage: 'kinematic-ik', changedRoles: [], push_m: 0, residual_m: 0 },
          };
        }
        if (capsules.length === 0 && obbs.length === 0) {
          return {
            schema: 'animation-solver-step-output/1',
            solverId: id,
            stage: 'kinematic-ik',
            refused: null,
            authorityMask: mask,
            jointLocalRotations: rots,
            rootDelta: { mode: 'none', deltaTranslation_m: [0, 0, 0], deltaRotation: [0, 0, 0, 1] },
            report: { solverId: id, stage: 'kinematic-ik', changedRoles: [], push_m: 0, residual_m: 0, pushM: 0, residualM: 0 },
          };
        }

        const foreR = isFiniteNumber(activeRig.measures?.forearm_radius_m) ? activeRig.measures.forearm_radius_m : forearmRadiusM;
        const changedRoles = [];
        let maxPushM = 0;
        let maxResidualM = 0;

        for (const s of SIDES) {
          const sideKey = sideName(s);
          // Yield-if-claimed: automatically skip any arm chain claimed exclusively upstream (e.g. held item).
          if (isArmClaimedUpstream(stepInput?.authorityMask, sideKey)) {
            continue;
          }

          const upRole = `${sideKey}UpperArm`;
          const loRole = `${sideKey}LowerArm`;
          const handRole = `${sideKey}Hand`;
          const up = findRoleIndex(indexById, roleMap, upRole);
          const lo = findRoleIndex(indexById, roleMap, loRole);
          const hand = findRoleIndex(indexById, roleMap, handRole);
          if (up < 0 || lo < 0 || hand < 0) continue;

          const handR = isFiniteNumber(activeRig.hands?.[s]?.hand_length_m)
            ? activeRig.hands[s].hand_length_m * 0.55
            : handRadiusM;
          const origWrist = hp[hand].slice();
          let armTouched = false;

          // Pass A: capsule segment solver
          if (capsules.length > 0) {
            const upParent = parentIndices[up];
            const parentPos = upParent >= 0 ? hp[upParent] : [0, 0, 0];
            const parentRot = upParent >= 0 ? hr[upParent] : [0, 0, 0, 1];
            const wp = [parentPos, hp[up], hp[lo], hp[hand]];
            const wr = [parentRot, hr[up], hr[lo], hr[hand]];
            const armLen = vLen(vSub(wp[2], wp[1])) + vLen(vSub(wp[3], wp[2]));
            const capsForSolve = capsules.map((c) => ({ a: c.a, b: c.b, r: c.r + (c.margin - avoidMarginM) }));
            const out = solveArmAvoid(
              CHAIN_ENTRIES,
              CHAIN_INDICES,
              wr,
              wp,
              capsForSolve,
              { foreR, handR },
              {
                avoidIterations,
                avoidMarginArm: avoidMarginM,
                avoidMaxPush: Math.max(avoidMaxPushShare * armLen, 0.45),
              },
            );
            if (out) {
              armTouched = true;
              const upH = normalizeQuat(qMul(parentRot, out.joints[0].rotation));
              const loH = normalizeQuat(qMul(upH, out.joints[1].rotation));
              const handLocal = normalizeQuat(qMul(qInv(loH), wr[3]));
              setLocalRotation(locals, rots, upRole, up, out.joints[0].rotation);
              setLocalRotation(locals, rots, loRole, lo, out.joints[1].rotation);
              setLocalRotation(locals, rots, handRole, hand, handLocal);
              ({ hp, hr } = holderFrames(locals, parentIndices));
            }
          }

          // Pass B: iterative exact capsule/sphere/OBB clearance across upper-arm, elbow, forearm, and hand
          for (let it = 0; it < clearIterations; it++) {
            const S = hp[up], E = hp[lo], W = hp[hand];
            const L1 = vLen(vSub(E, S));
            const L2 = vLen(vSub(W, E));
            if (!(L1 > 1e-6) || !(L2 > 1e-6)) break;

            const worst = evaluateWorstArmPenetration(s, S, E, W, capsules, obbs, foreR, handR);
            if (!worst || worst.depth <= 0) break;

            armTouched = true;
            const upParent = parentIndices[up];
            const parentPos = upParent >= 0 ? hp[upParent] : [0, 0, 0];
            const parentRot = upParent >= 0 ? hr[upParent] : [0, 0, 0, 1];
            const needMove = worst.depth + clearSkinM;

            let applied = false;
            if (worst.lever >= 0.35) {
              const targetW = vAdd(W, vScale(worst.n, needMove / worst.lever));
              const wp = [parentPos, S, E, W];
              const wr = [parentRot, hr[up], hr[lo], hr[hand]];
              const solved = solveTwoBoneLeg(CHAIN_ENTRIES, CHAIN_INDICES, wr, wp, targetW, null, LEG_CFG);
              if (solved) {
                const prevUp = locals[up], prevLo = locals[lo], prevHand = locals[hand];
                const upH = normalizeQuat(qMul(parentRot, solved.joints[0].rotation));
                const loH = normalizeQuat(qMul(upH, solved.joints[1].rotation));
                const handLocal = normalizeQuat(qMul(qInv(loH), wr[3]));
                setLocalRotation(locals, rots, upRole, up, solved.joints[0].rotation);
                setLocalRotation(locals, rots, loRole, lo, solved.joints[1].rotation);
                setLocalRotation(locals, rots, handRole, hand, handLocal);
                const trial = holderFrames(locals, parentIndices);
                const afterCheck = evaluateWorstArmPenetration(s, trial.hp[up], trial.hp[lo], trial.hp[hand], capsules, obbs, foreR, handR);
                if (!afterCheck || afterCheck.depth < worst.depth - 1e-4) {
                  hp = trial.hp;
                  hr = trial.hr;
                  applied = true;
                } else {
                  locals[up] = prevUp;
                  locals[lo] = prevLo;
                  locals[hand] = prevHand;
                }
              }
            }

            if (!applied) {
              // Direct upper-arm abduction/flexion + forearm outward clearance preserving exact bone lengths L1, L2.
              const elbowPush = worst.lever < 0.35 ? needMove * 1.15 : needMove * 0.85;
              const wristPush = needMove * 1.15;
              const EGoal = vAdd(S, vScale(vNorm(vSub(vAdd(E, vScale(worst.n, elbowPush)), S)), L1));
              const WShifted = vAdd(EGoal, vAdd(vSub(W, E), vScale(worst.n, wristPush)));
              const WGoal = vAdd(EGoal, vScale(vNorm(vSub(WShifted, EGoal)), L2));
              const { upLocal, loLocal, handLocal } = applySolvedArmDirections(
                S, E, W, EGoal, WGoal, parentRot, hr[up], hr[lo], hr[hand],
              );
              setLocalRotation(locals, rots, upRole, up, upLocal);
              setLocalRotation(locals, rots, loRole, lo, loLocal);
              setLocalRotation(locals, rots, handRole, hand, handLocal);
              ({ hp, hr } = holderFrames(locals, parentIndices));
            }
          }

          if (armTouched) {
            const finalDisplacement = vLen(vSub(hp[hand], origWrist));
            maxPushM = Math.max(maxPushM, finalDisplacement);
            const rem = evaluateWorstArmPenetration(s, hp[up], hp[lo], hp[hand], capsules, obbs, foreR, handR);
            if (rem && rem.depth > 0) maxResidualM = Math.max(maxResidualM, rem.depth);
            changedRoles.push(upRole, loRole, handRole);
            mask.roles[upRole] = { mode: 'yield-if-claimed', weight: 1.0, ownerSolverId: id, priority: 25 };
            mask.roles[loRole] = { mode: 'yield-if-claimed', weight: 1.0, ownerSolverId: id, priority: 25 };
            mask.roles[handRole] = { mode: 'yield-if-claimed', weight: 1.0, ownerSolverId: id, priority: 25 };
          }
        }

        return {
          schema: 'animation-solver-step-output/1',
          solverId: id,
          stage: 'kinematic-ik',
          refused: null,
          authorityMask: mask,
          jointLocalRotations: rots,
          rootDelta: { mode: 'none', deltaTranslation_m: [0, 0, 0], deltaRotation: [0, 0, 0, 1] },
          report: {
            solverId: id,
            stage: 'kinematic-ik',
            changedRoles: [...new Set(changedRoles)],
            push_m: maxPushM,
            residual_m: maxResidualM,
          },
        };
      },
      dispose() {},
    });
  }

  const defaultBound = makeBound(null, null, options);
  return Object.freeze({
    schema: 'animation-solver/1',
    id,
    stage: 'kinematic-ik',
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
    restore: () => {},
    step: (dt_s, stepInput, ctx) => defaultBound.step(dt_s, stepInput, ctx),
    dispose: () => {},
  });
}

// Stage 2 (orderInStage: 40): "ik.look-at"
export function createLookAtStage(options = {}) {
  const id = options.id ?? 'ik.look-at';
  const orderInStage = Number.isInteger(options.orderInStage) ? options.orderInStage : 40;
  const defaultMaxYawRad = isFiniteNumber(options.maxYawRad)
    ? options.maxYawRad
    : (isFiniteNumber(options.horizontalLimit_deg) ? (options.horizontalLimit_deg * Math.PI) / 180 : (70 * Math.PI) / 180);
  const defaultMaxPitchRad = isFiniteNumber(options.maxPitchRad)
    ? options.maxPitchRad
    : (isFiniteNumber(options.verticalLimit_deg) ? (options.verticalLimit_deg * Math.PI) / 180 : (45 * Math.PI) / 180);
  const defaultNeckShare = isFiniteNumber(options.neckShare) ? options.neckShare : 0.4;
  const defaultHeadShare = isFiniteNumber(options.headShare) ? options.headShare : 0.6;

  const authorityClaim = deepFreeze({
    roleSet: 'vrm-humanoid/1',
    rootAuthority: 'none',
    defaultMode: 'pass-through',
    roles: {
      neck: { mode: 'slerp-blend', weight: 0.4, priority: 20 },
      head: { mode: 'exclusive', weight: 1.0, priority: 20 },
    },
  });

  const caps = deepFreeze({
    contract: 'animation-solver/1',
    id,
    stage: 'kinematic-ik',
    roleSets: ['vrm-humanoid/1'],
    supportedBodyKinds: [...SUPPORTED_BODY_KINDS],
    deterministic: true,
    zeroRendererHandles: true,
    features: {
      headNeckConeGaze: { status: 'supported' },
    },
  });

  function makeBound(rig, _outerMesh, bindOpts = {}) {
    let savedTarget = bindOpts.target ?? options.target ?? null;

    return Object.freeze({
      id,
      stage: 'kinematic-ik',
      orderInStage,
      authorityClaim,
      capabilities: () => caps,
      restore(state = null) {
        if (!state) {
          savedTarget = bindOpts.target ?? options.target ?? null;
          return;
        }
        if (state.target !== undefined) savedTarget = state.target;
      },
      step(_dt_s, stepInput, context) {
        const activeRig = rig ?? context?.rig;
        const { locals, indexById, roleMap, rots } = buildLocalsFromInput(activeRig, stepInput, context);
        const parentIndices = activeRig.parentIndices;
        const mask = cloneAuthorityMask(stepInput?.authorityMask);
        const stageOverride = context?.stageOverride ?? {};

        const target = stageOverride.target ?? savedTarget;
        if (target === null || target === undefined) {
          return {
            schema: 'animation-solver-step-output/1',
            solverId: id,
            stage: 'kinematic-ik',
            refused: null,
            authorityMask: mask,
            jointLocalRotations: rots,
            rootDelta: { mode: 'none', deltaTranslation_m: [0, 0, 0], deltaRotation: [0, 0, 0, 1] },
            report: { solverId: id, stage: 'kinematic-ik', changedRoles: [] },
          };
        }

        if (!isFiniteVec3(target)) {
          return {
            schema: 'animation-solver-step-output/1',
            solverId: id,
            stage: 'kinematic-ik',
            refused: 'INVALID_TARGET: look-at target must be a finite [x, y, z] position',
            authorityMask: mask,
            jointLocalRotations: rots,
            rootDelta: { mode: 'none', deltaTranslation_m: [0, 0, 0], deltaRotation: [0, 0, 0, 1] },
            report: { solverId: id, stage: 'kinematic-ik', changedRoles: [] },
          };
        }

        const rawWeight = stageOverride.weight ?? bindOpts.weight ?? options.weight ?? 1.0;
        if (!isFiniteNumber(rawWeight) || rawWeight < 0 || rawWeight > 1) {
          return {
            schema: 'animation-solver-step-output/1',
            solverId: id,
            stage: 'kinematic-ik',
            refused: `INVALID_BLEND_WEIGHT: look-at weight ${String(rawWeight)} outside [0, 1]`,
            authorityMask: mask,
            jointLocalRotations: rots,
            rootDelta: { mode: 'none', deltaTranslation_m: [0, 0, 0], deltaRotation: [0, 0, 0, 1] },
            report: { solverId: id, stage: 'kinematic-ik', changedRoles: [] },
          };
        }
        if (rawWeight <= 0) {
          return {
            schema: 'animation-solver-step-output/1',
            solverId: id,
            stage: 'kinematic-ik',
            refused: null,
            authorityMask: mask,
            jointLocalRotations: rots,
            rootDelta: { mode: 'none', deltaTranslation_m: [0, 0, 0], deltaRotation: [0, 0, 0, 1] },
            report: { solverId: id, stage: 'kinematic-ik', changedRoles: [] },
          };
        }

        const neckIdx = findRoleIndex(indexById, roleMap, 'neck');
        const headIdx = findRoleIndex(indexById, roleMap, 'head');
        if (headIdx < 0 && neckIdx < 0) {
          return {
            schema: 'animation-solver-step-output/1',
            solverId: id,
            stage: 'kinematic-ik',
            refused: null,
            authorityMask: mask,
            jointLocalRotations: rots,
            rootDelta: { mode: 'none', deltaTranslation_m: [0, 0, 0], deltaRotation: [0, 0, 0, 1] },
            report: { solverId: id, stage: 'kinematic-ik', changedRoles: [] },
          };
        }

        let { hp, hr } = holderFrames(locals, parentIndices);
        const rootMatrix = stepInput?.inputPose?.rootMatrix ?? IDENTITY_MAT4;
        const invRoot = invertMat4(rootMatrix);
        const frame = stageOverride.frame ?? bindOpts.frame ?? options.frame ?? 'world';
        const targetHolder = frame === 'holder' || frame === 'avatar-holder'
          ? [...target]
          : transformPoint(invRoot, target);

        const aimOrigin = headIdx >= 0 ? hp[headIdx] : hp[neckIdx];
        const toTarget = vSub(targetHolder, aimOrigin);
        const dist = vLen(toTarget);
        if (dist <= 1e-6) {
          return {
            schema: 'animation-solver-step-output/1',
            solverId: id,
            stage: 'kinematic-ik',
            refused: null,
            authorityMask: mask,
            jointLocalRotations: rots,
            rootDelta: { mode: 'none', deltaTranslation_m: [0, 0, 0], deltaRotation: [0, 0, 0, 1] },
            report: { solverId: id, stage: 'kinematic-ik', changedRoles: [] },
          };
        }

        const maxYawRad = Math.max(
          0,
          isFiniteNumber(stageOverride.maxYawRad)
            ? stageOverride.maxYawRad
            : (isFiniteNumber(stageOverride.horizontalLimit_deg) ? (stageOverride.horizontalLimit_deg * Math.PI) / 180 : defaultMaxYawRad),
        );
        const maxPitchRad = Math.max(
          0,
          isFiniteNumber(stageOverride.maxPitchRad)
            ? stageOverride.maxPitchRad
            : (isFiniteNumber(stageOverride.verticalLimit_deg) ? (stageOverride.verticalLimit_deg * Math.PI) / 180 : defaultMaxPitchRad),
        );
        const dir = vScale(toTarget, 1 / dist);
        const rawYaw = Math.atan2(dir[0], dir[2]);
        const rawPitch = Math.asin(clamp(dir[1], -1, 1));
        const clampedYaw = clamp(rawYaw, -maxYawRad, maxYawRad);
        const clampedPitch = clamp(rawPitch, -maxPitchRad, maxPitchRad);

        const neckShare = neckIdx >= 0 ? clamp(stageOverride.neckShare ?? defaultNeckShare, 0, 1) : 0;
        const headShare = headIdx >= 0
          ? clamp(stageOverride.headShare ?? (neckIdx >= 0 ? defaultHeadShare : 1), 0, 1)
          : 0;

        const origHeadHolderRot = headIdx >= 0 ? hr[headIdx].slice() : null;
        const changedRoles = [];

        if (neckIdx >= 0 && neckShare > 0) {
          const yawNeck = clampedYaw * neckShare * rawWeight;
          const pitchNeck = clampedPitch * neckShare * rawWeight;
          const qDeltaNeck = qMul(axisAngleQuat([0, 1, 0], yawNeck), axisAngleQuat([1, 0, 0], -pitchNeck));
          const neckParent = parentIndices[neckIdx];
          const neckParentRot = neckParent >= 0 ? hr[neckParent] : [0, 0, 0, 1];
          const newNeckHolderRot = normalizeQuat(qMul(qDeltaNeck, hr[neckIdx]));
          setLocalRotation(locals, rots, 'neck', neckIdx, qMul(qInv(neckParentRot), newNeckHolderRot));
          changedRoles.push('neck');
          mask.roles.neck = { mode: 'slerp-blend', weight: neckShare * rawWeight, ownerSolverId: id, priority: 20 };
          ({ hp, hr } = holderFrames(locals, parentIndices));
        }

        if (headIdx >= 0 && headShare > 0) {
          const totalShare = neckShare + headShare;
          const yawTotal = clampedYaw * totalShare * rawWeight;
          const pitchTotal = clampedPitch * totalShare * rawWeight;
          const qDeltaTotal = qMul(axisAngleQuat([0, 1, 0], yawTotal), axisAngleQuat([1, 0, 0], -pitchTotal));
          const headParent = parentIndices[headIdx];
          const headParentRot = headParent >= 0 ? hr[headParent] : [0, 0, 0, 1];
          const newHeadHolderRot = normalizeQuat(qMul(qDeltaTotal, origHeadHolderRot));
          setLocalRotation(locals, rots, 'head', headIdx, qMul(qInv(headParentRot), newHeadHolderRot));
          changedRoles.push('head');
          mask.roles.head = { mode: 'exclusive', weight: rawWeight, ownerSolverId: id, priority: 20 };
        }

        const effectiveShare = headIdx >= 0 && headShare > 0 ? neckShare + headShare : (neckIdx >= 0 ? neckShare : 0);
        const yawDeg = Math.round(((clampedYaw * effectiveShare * rawWeight * 180) / Math.PI) * 1e6) / 1e6;
        const pitchDeg = Math.round(((clampedPitch * effectiveShare * rawWeight * 180) / Math.PI) * 1e6) / 1e6;
        const lookAtJointRots = {};
        if (neckIdx >= 0 && rots.neck) lookAtJointRots.neck = rots.neck;
        if (headIdx >= 0 && rots.head) lookAtJointRots.head = rots.head;

        return {
          schema: 'animation-solver-step-output/1',
          solverId: id,
          stage: 'kinematic-ik',
          refused: null,
          authorityMask: mask,
          jointLocalRotations: rots,
          rootDelta: { mode: 'none', deltaTranslation_m: [0, 0, 0], deltaRotation: [0, 0, 0, 1] },
          report: {
            solverId: id,
            stage: 'kinematic-ik',
            changedRoles,
            yaw_deg: yawDeg,
            pitch_deg: pitchDeg,
            jointLocalRotations: lookAtJointRots,
          },
        };
      },
      dispose() {
        savedTarget = null;
      },
    });
  }

  const defaultBound = makeBound(null, null, options);
  return Object.freeze({
    schema: 'animation-solver/1',
    id,
    stage: 'kinematic-ik',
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
