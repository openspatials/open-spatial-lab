// Conformance checks and planted faults for the 6-stage "animation-solver-pipeline/1" contract.
//   node src/solver-pipeline-kit-check.mjs
// Verifies canonical 6-stage ordering, kinematic IK stages (including yield-if-claimed and exact forearm-torso
// clearance), mover-driver/1 parity, partial-body rag-doll authority masks & conflict detection, full-body rag-doll
// collider settling + proxyTransforms + poseSnapshot recovery + determinism, explicit input refusal without NaNs,
// and strict renderer neutrality + Stage 4 secondary-deformation geometryUpdates under animation/solvers/.

import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { nodeChecks } from '../tools/behavior/node-checks.mjs';
import { composeTRS, decomposeTRS } from '../runtime/scene-core/public/core/math.mjs';
import { segSegClosest } from '../runtime/scene-core/public/animation/drivers/humanoid/vendor/avatar-ik.mjs';
import {
  STAGE_ORDER,
  SOLVER_STAGES,
  STAGE_NAME_TO_INDEX,
  VRM_HUMANOID_66_ROLES,
  REGION_ROLES,
  validatePipelineDescriptor,
  validateStepExchange,
  rigFromPose,
  resolveJointAuthorityMask,
  createRestoreStage,
  createBasePoseStage,
  createFootPlantStage,
  createHandReachStage,
  createArmAvoidStage,
  createLookAtStage,
  createRagdollSolver,
  createSecondaryDeformationStage,
  createPoseOutputStage,
  createDefaultHumanoidStages,
  createSolverPipeline,
  createSolverPipelineFromDescriptor,
} from '../runtime/scene-core/public/animation/solvers/index.mjs';
import { bind as bindHumanoidDriver } from '../runtime/scene-core/public/animation/drivers/humanoid/driver.mjs';
import { createTuning, Locomotion } from '../runtime/scene-core/public/navigation/humanoid/locomotion.mjs';
import {
  loadAvatarLibrary,
  createAvatarInstance,
  nodeReadBytes,
  nodeReadJson,
} from '../web/avatar/runtime/clip-library.mjs';
import { readEvaluatedAvatarPose } from '../web/evaluated-avatar-pose.mjs';

const CODE = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SOLVERS_DIR = join(CODE, 'runtime', 'scene-core', 'public', 'animation', 'solvers');

function locateAvatarMethodsDir() {
  const candidates = [
    process.env.OSL_AVATAR_METHODS_DIR,
    resolve(CODE, 'docs', 'engine', 'avatar-methods'),
    resolve(CODE, '..', '..', '..', 'docs', 'engine', 'avatar-methods'),
  ].filter(Boolean);
  const nm = join(CODE, 'node_modules');
  if (existsSync(nm)) {
    candidates.push(resolve(realpathSync(nm), '..', '..', '..', '..', 'docs', 'engine', 'avatar-methods'));
  }
  return candidates.find((dir) => existsSync(join(dir, 'mover-solvers-1.schema.json'))) ?? null;
}

const AVATAR_METHODS_DIR = locateAvatarMethodsDir();

// Node stub for WebP avatar textures during headless rig evaluation.
const blankTexture = () => {
  const t = new THREE.Texture({ width: 1, height: 1, data: new Uint8Array([128, 128, 128, 255]) });
  t.flipY = false;
  return t;
};
globalThis.self ??= globalThis;
const origParse = GLTFLoader.prototype.parse;
GLTFLoader.prototype.parse = function (...args) {
  this.register(() => ({ name: 'EXT_texture_webp', loadTexture: () => Promise.resolve(blankTexture()) }));
  return origParse.apply(this, args);
};

const vSub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const vLen = (a) => Math.hypot(a[0], a[1], a[2]);
const vNorm = (a) => {
  const l = vLen(a);
  return l > 1e-12 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 1, 0];
};
const vCross = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const vDot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const qNorm = (q) => {
  const l = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
  return [q[0] / l, q[1] / l, q[2] / l, q[3] / l];
};
const qInv = (q) => [-q[0], -q[1], -q[2], q[3]];
const qMul = (a, b) => [
  a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
  a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
  a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
  a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
];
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
  if (d < -0.999999) return [0, 1, 0, 0];
  const c = vCross(a, b);
  return qNorm([c[0], c[1], c[2], 1 + d]);
};

// Pure-data 20-joint humanoid rig fixture in completed-pose/1 layout (+Y up, +Z forward, metres).
// Preserves anatomical limb segment lengths and uses pure joint rotations for crossing-arm poses.
function createHumanoidPoseFixture({
  rootOffset = [0, 0, 0],
  rightArmForearmForward = false,
  leftArmForearmForward = false,
} = {}) {
  const spec = [
    ['hips', null, [0, 0.94, 0]],
    ['spine', 'hips', [0, 0.14, 0]],
    ['chest', 'spine', [0, 0.15, 0]],
    ['upperChest', 'chest', [0, 0.14, 0]],
    ['neck', 'upperChest', [0, 0.11, 0]],
    ['head', 'neck', [0, 0.10, 0]],
    ['leftShoulder', 'upperChest', [0.07, 0.06, 0]],
    ['leftUpperArm', 'leftShoulder', [0.11, 0, 0]],
    ['leftLowerArm', 'leftUpperArm', [0.27, 0, 0.02]],
    ['leftHand', 'leftLowerArm', [0.25, 0, 0.02]],
    ['rightShoulder', 'upperChest', [-0.07, 0.06, 0]],
    ['rightUpperArm', 'rightShoulder', [-0.11, 0, 0]],
    ['rightLowerArm', 'rightUpperArm', [-0.27, 0, 0.02]],
    ['rightHand', 'rightLowerArm', [-0.25, 0, 0.02]],
    ['leftUpperLeg', 'hips', [0.10, -0.04, 0]],
    ['leftLowerLeg', 'leftUpperLeg', [0, -0.42, 0.02]],
    ['leftFoot', 'leftLowerLeg', [0, -0.42, -0.02]],
    ['rightUpperLeg', 'hips', [-0.10, -0.04, 0]],
    ['rightLowerLeg', 'rightUpperLeg', [0, -0.42, 0.02]],
    ['rightFoot', 'rightLowerLeg', [0, -0.42, -0.02]],
  ];

  const rotations = Object.fromEntries(spec.map(([id]) => [id, [0, 0, 0, 1]]));
  if (rightArmForearmForward) {
    // Rotate full-length right arm into a hand-over-chest pose invading torso collider at z=0.04.
    const restUpDir = vNorm([-0.27, 0, 0.02]);
    const wantUpDir = vNorm([-0.06, -0.255, 0.06]);
    const qUp = qFromUnitVectors(restUpDir, wantUpDir);
    const restLoDir = vNorm([-0.25, 0, 0.02]);
    const wantLoDir = vNorm([0.21, 0.135, -0.01]);
    const qLoWorld = qFromUnitVectors(restLoDir, wantLoDir);
    rotations.rightUpperArm = qUp;
    rotations.rightLowerArm = qNorm(qMul(qInv(qUp), qLoWorld));
  }
  if (leftArmForearmForward) {
    const restUpDir = vNorm([0.27, 0, 0.02]);
    const wantUpDir = vNorm([0.06, -0.255, 0.06]);
    const qUp = qFromUnitVectors(restUpDir, wantUpDir);
    const restLoDir = vNorm([0.25, 0, 0.02]);
    const wantLoDir = vNorm([-0.21, 0.135, -0.01]);
    const qLoWorld = qFromUnitVectors(restLoDir, wantLoDir);
    rotations.leftUpperArm = qUp;
    rotations.leftLowerArm = qNorm(qMul(qInv(qUp), qLoWorld));
  }

  return {
    schema: 'completed-pose/1',
    catalogKey: 'fixture-humanoid',
    rootMatrix: composeTRS(rootOffset, [0, 0, 0, 1], [1, 1, 1]),
    rootFrame: 'world',
    frame: 'avatar-holder',
    jointFrame: 'nearest-mapped-parent-or-holder',
    units: 'metres',
    matrixOrder: 'column-major',
    jointIds: spec.map(([id]) => id),
    parentJointIds: spec.map(([, parent]) => parent),
    jointLocalMatrices: spec.map(([id, , t]) => composeTRS(t, rotations[id], [1, 1, 1])),
    attachments: [],
    attachmentStatus: 'unavailable',
  };
}

const maxMatDiff = (a, b) => {
  let d = 0;
  for (let i = 0; i < 16; i++) d = Math.max(d, Math.abs(a[i] - b[i]));
  return d;
};

const maxPoseDiff = (poseA, poseB) => {
  let d = maxMatDiff(poseA.rootMatrix, poseB.rootMatrix);
  for (let j = 0; j < poseA.jointLocalMatrices.length; j++) {
    d = Math.max(d, maxMatDiff(poseA.jointLocalMatrices[j], poseB.jointLocalMatrices[j]));
  }
  return d;
};

const worldPosOf = (result, id) => {
  const idx = result.pose.jointIds.indexOf(id);
  assert.ok(idx >= 0, `missing joint ${id}`);
  const m = result.jointWorldMatrices[idx];
  return [m[12], m[13], m[14]];
};

const dist3 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

const { check, finish } = nodeChecks('solver-pipeline-kit');

await check('stage-ordering', '6-stage canonical order (0:restore..5:pose-output) holds and invalid ordering throws SOLVER_STAGE_ORDER', () => {
  assert.deepEqual(
    STAGE_ORDER,
    ['restore', 'base-motion', 'kinematic-ik', 'physics-ragdoll', 'secondary-deformation', 'pose-output'],
  );
  assert.deepEqual(SOLVER_STAGES, STAGE_ORDER);
  assert.equal(STAGE_NAME_TO_INDEX['pose-output'], 5);
  assert.equal(VRM_HUMANOID_66_ROLES.length, 66);
  assert.ok(REGION_ROLES.rightArm.includes('rightUpperArm') && REGION_ROLES.lowerBody.includes('hips'));

  const pipeline = createSolverPipeline(createDefaultHumanoidStages());
  const caps = pipeline.capabilities();
  assert.equal(caps.schema, 'animation-solver-pipeline/1');
  assert.equal(caps.frameStep, 6);
  assert.deepEqual(caps.stageOrder, STAGE_ORDER);
  assert.equal(caps.stages.length, 9);

  const pose = createHumanoidPoseFixture();
  const out = pipeline.step(1 / 60, { pose, groundY: 0 });
  assert.equal(out.completedPose.schema, 'completed-pose/1');
  assert.ok(Object.isFrozen(out.completedPose));
  assert.equal(out.completedPose.jointLocalMatrices.length, pose.jointIds.length);
  assert.equal(out.refused.length, 0);

  if (AVATAR_METHODS_DIR) {
    const posDoc = JSON.parse(readFileSync(join(AVATAR_METHODS_DIR, 'fixture-solver-pipeline-humanoid.json'), 'utf8'));
    const posValid = validatePipelineDescriptor(posDoc);
    assert.ok(posValid.ok, `fixture-solver-pipeline-humanoid.json failed validation: ${JSON.stringify(posValid.faults)}`);
    const fromDoc = createSolverPipelineFromDescriptor(posDoc);
    assert.equal(fromDoc.capabilities().stages.length, 9);

    const badOrderDoc = JSON.parse(readFileSync(join(AVATAR_METHODS_DIR, 'bad-solver-wrong-stage-order.json'), 'utf8'));
    const badOrderCheck = validatePipelineDescriptor(badOrderDoc);
    assert.ok(!badOrderCheck.ok && badOrderCheck.faults.some((f) => f.code === 'SOLVER_STAGE_ORDER' && f.tag === 'wrong-stage-order'));
    assert.throws(
      () => createSolverPipelineFromDescriptor(badOrderDoc),
      (err) => err instanceof TypeError && /SOLVER_STAGE_ORDER/.test(err.message),
      'bad-solver-wrong-stage-order.json must throw SOLVER_STAGE_ORDER',
    );
  }

  // Regressed stageIndex (physics-ragdoll before base-motion)
  assert.throws(
    () => createSolverPipeline([
      createRestoreStage(),
      createRagdollSolver(),
      createBasePoseStage(),
      createPoseOutputStage(),
    ]),
    (err) => err instanceof TypeError && /SOLVER_STAGE_ORDER/.test(err.message),
    'physics-ragdoll before base-motion must throw SOLVER_STAGE_ORDER',
  );

  // Regressed orderInStage within kinematic-ik (30 before 10)
  assert.throws(
    () => createSolverPipeline([
      createRestoreStage(),
      createBasePoseStage(),
      createArmAvoidStage(),
      createFootPlantStage(),
      createPoseOutputStage(),
    ]),
    (err) => err instanceof TypeError && /SOLVER_STAGE_ORDER/.test(err.message),
    'regressed orderInStage in kinematic-ik must throw SOLVER_STAGE_ORDER',
  );

  // Missing required stage (missing Stage 0: restore or Stage 5: pose-output)
  assert.throws(
    () => createSolverPipeline([createBasePoseStage(), createPoseOutputStage()]),
    (err) => err instanceof TypeError && /SOLVER_STAGE_ORDER/.test(err.message),
    'missing restore stage must throw SOLVER_STAGE_ORDER',
  );
  assert.throws(
    () => createSolverPipeline([createRestoreStage(), createBasePoseStage()]),
    (err) => err instanceof TypeError && /SOLVER_STAGE_ORDER/.test(err.message),
    'missing pose-output stage must throw SOLVER_STAGE_ORDER',
  );
});

await check('kinematic-ik-stages', 'plant-feet vertical-dip, reach-hands itemContacts, avoid-arms yield-if-claimed & >=0.175m clearance, and look-at cone pass', () => {
  const basePose = createHumanoidPoseFixture();
  const rig = rigFromPose(createHumanoidPoseFixture());

  // 1. plant-feet lifts feet onto raised floor AND dips pelvis vertically with zero XZ drift on low floor.
  const footPipeline = createSolverPipeline([
    createRestoreStage(),
    createBasePoseStage(),
    createFootPlantStage({ soleClearanceM: 0 }),
    createPoseOutputStage(),
  ]);
  const planted = footPipeline.step(1 / 60, {
    pose: basePose,
    groundQuery: { rootFloorY_m: 0.24, leftFootFloorY_m: 0.24, rightFootFloorY_m: 0.24, normal: [0, 1, 0], friction: 0.8 },
  });
  const lFootAfter = worldPosOf(planted, 'leftFoot');
  const rFootAfter = worldPosOf(planted, 'rightFoot');
  assert.ok(Math.abs(lFootAfter[1] - 0.24) < 2e-3, `left foot did not plant on raised floor: ${lFootAfter[1]}`);
  assert.ok(Math.abs(rFootAfter[1] - 0.24) < 2e-3, `right foot did not plant on raised floor: ${rFootAfter[1]}`);

  const dipped = footPipeline.step(0.1, {
    pose: basePose,
    groundQuery: { rootFloorY_m: -0.10, leftFootFloorY_m: -0.10, rightFootFloorY_m: -0.10, normal: [0, 1, 0], friction: 0.8 },
  });
  const footStageOut = dipped.stageOutputs['ik.plant-feet'];
  assert.equal(footStageOut.rootDelta.mode, 'vertical-dip-only');
  assert.equal(footStageOut.rootDelta.deltaTranslation_m[0], 0, 'plant-feet must keep floor X delta zero');
  assert.equal(footStageOut.rootDelta.deltaTranslation_m[2], 0, 'plant-feet must keep floor Z delta zero');
  assert.ok(footStageOut.rootDelta.deltaTranslation_m[1] < -0.02, 'expected vertical pelvis dip on low floor');

  // 2. reach-hands solves itemContacts grip target and claims right arm exclusively.
  const gripTarget = [-0.30, 1.28, 0.34];
  const reachPipeline = createSolverPipeline([
    createRestoreStage(),
    createBasePoseStage(),
    createHandReachStage(),
    createPoseOutputStage(),
  ]);
  const reached = reachPipeline.step(1 / 60, {
    pose: basePose,
    itemContacts: [
      {
        itemId: 'equip-lantern',
        mode: 'held',
        anchorRole: 'rightHand',
        weight: 1.0,
        contacts: {
          r: { point_m: gripTarget, gripAxis: [1, 0, 0], forwardAxis: [0, 0, 1] },
        },
      },
    ],
  });
  const rHandPos = worldPosOf(reached, 'rightHand');
  assert.ok(dist3(rHandPos, gripTarget) < 5e-3, `right hand missed itemContact target: error ${dist3(rHandPos, gripTarget)}`);
  assert.equal(reached.authorityMask.roles.rightUpperArm.mode, 'exclusive');
  assert.equal(reached.authorityMask.roles.rightUpperArm.ownerSolverId, 'ik.reach-hands');

  // 3a. avoid-arms pushes free crossing forearm outside torso capsule (>= 0.175 m clearance).
  const crossingPose = createHumanoidPoseFixture({ rightArmForearmForward: true });
  const torsoCap = {
    id: 'proxy-torso-cap',
    role: 'hips',
    frame: 'role-rest-aligned',
    shape: 'capsule',
    a_m: [0, 0.31, 0.04],
    b_m: [0, 0.68, 0.04],
    radius_m: 0.14,
    margin_m: 0.015,
  };
  const outerMesh = {
    schemaRef: 'avatar-outer-mesh/0',
    outerMeshId: 'humanoid-outer-0',
    bodyKind: 'glb-body',
    hidingMode: 'triangle-mask',
    colliderProxies: [
      torsoCap,
      {
        id: 'proxy-head-sphere',
        role: 'head',
        frame: 'role-rest-aligned',
        shape: 'sphere',
        center_m: [0, 0.08, 0],
        radius_m: 0.10,
        margin_m: 0.012,
      },
    ],
  };

  const avoidPipeline = createSolverPipeline([
    createRestoreStage(),
    createBasePoseStage(),
    createArmAvoidStage({ forearmRadiusM: 0.04, handRadiusM: 0.04 }),
    createPoseOutputStage(),
  ], { rig, outerMesh });

  const avoided = avoidPipeline.step(1 / 60, { pose: crossingPose, outerMesh });
  assert.ok(
    avoided.reports['ik.avoid-arms'].push_m > 0.02,
    `expected arm avoidance push > 2 cm, got ${avoided.reports['ik.avoid-arms'].push_m}`,
  );
  const elbowAfter = worldPosOf(avoided, 'rightLowerArm');
  const handAfter = worldPosOf(avoided, 'rightHand');
  const clearance = segSegClosest(elbowAfter, handAfter, [0, 1.25, 0.04], [0, 1.62, 0.04]).d;
  assert.ok(
    clearance >= 0.175,
    `forearm still inside torso capsule: clearance ${clearance} < 0.175`,
  );

  // 3b. Cross-stage yield-if-claimed: held right arm stays on grip while free crossing left arm is pushed clear.
  const bothCrossingPose = createHumanoidPoseFixture({ leftArmForearmForward: true });
  const obbOuterMesh = {
    schemaRef: 'avatar-outer-mesh/0',
    outerMeshId: 'humanoid-outer-obb',
    bodyKind: 'glb-body',
    hidingMode: 'triangle-mask',
    colliderProxies: [
      torsoCap,
      {
        id: 'proxy-torso-obb',
        role: 'chest',
        frame: 'role-rest-aligned',
        shape: 'obb',
        min_m: [-0.16, -0.10, -0.10],
        max_m: [0.16, 0.22, 0.12],
        margin_m: 0.012,
      },
    ],
  };
  const handoffPipeline = createSolverPipeline([
    createRestoreStage(),
    createBasePoseStage(),
    createHandReachStage(),
    createArmAvoidStage({ forearmRadiusM: 0.04, handRadiusM: 0.04 }),
    createPoseOutputStage(),
  ], { rig, outerMesh: obbOuterMesh });

  // Place held grip near torso so avoid-arms WOULD push right arm if it failed to yield to reach-hands.
  const closeHoldPoint = [-0.11, 1.32, 0.14];
  const handoffOut = handoffPipeline.step(1 / 60, {
    pose: bothCrossingPose,
    outerMesh: obbOuterMesh,
    itemContacts: [
      {
        itemId: 'equip-tablet',
        mode: 'held',
        anchorRole: 'rightHand',
        weight: 1.0,
        contacts: { r: { point_m: closeHoldPoint, gripAxis: [1, 0, 0], forwardAxis: [0, 0, 1] } },
      },
    ],
  });
  const heldRightHand = worldPosOf(handoffOut, 'rightHand');
  assert.ok(dist3(heldRightHand, closeHoldPoint) < 5e-3, 'avoid-arms failed to yield held right arm');
  assert.equal(handoffOut.completedPose.authoritySummary.rightHand, 'ik.reach-hands');
  assert.equal(handoffOut.completedPose.authoritySummary.leftHand, 'ik.avoid-arms');
  const lElbowAfter = worldPosOf(handoffOut, 'leftLowerArm');
  const lHandAfter = worldPosOf(handoffOut, 'leftHand');
  const leftClearance = segSegClosest(lElbowAfter, lHandAfter, [0, 1.25, 0.04], [0, 1.62, 0.04]).d;
  assert.ok(leftClearance >= 0.175, `free left forearm still inside torso capsule: ${leftClearance}`);

  // 4. look-at distributes gaze across neck (0.4) + head (1.0) and clamps cone limits.
  const maxYawRad = (55 * Math.PI) / 180;
  const maxPitchRad = (35 * Math.PI) / 180;
  const lookPipeline = createSolverPipeline([
    createRestoreStage(),
    createBasePoseStage(),
    createLookAtStage({ maxYawRad, maxPitchRad, neckShare: 0.4, headShare: 0.6 }),
    createPoseOutputStage(),
  ]);
  const frontLook = lookPipeline.step(1 / 60, {
    pose: basePose,
    stageInputs: { 'ik.look-at': { target: [1.2, 1.75, 2.0] } },
  });
  const neckRot = decomposeTRS(frontLook.jointWorldMatrices[frontLook.pose.jointIds.indexOf('neck')]).quaternion;
  const headRot = decomposeTRS(frontLook.jointWorldMatrices[frontLook.pose.jointIds.indexOf('head')]).quaternion;
  const neckFwd = qRotate(neckRot, [0, 0, 1]);
  const headFwd = qRotate(headRot, [0, 0, 1]);
  assert.ok(neckFwd[0] > 0.1 && headFwd[0] > neckFwd[0], 'neck and head must share positive yaw toward +X target');

  const rearLook = lookPipeline.step(1 / 60, {
    pose: basePose,
    stageInputs: { 'ik.look-at': { target: [3.0, 5.0, -3.0] } },
  });
  const clampedHeadRot = decomposeTRS(rearLook.jointWorldMatrices[rearLook.pose.jointIds.indexOf('head')]).quaternion;
  const clampedFwd = qRotate(clampedHeadRot, [0, 0, 1]);
  const headYaw = Math.atan2(clampedFwd[0], clampedFwd[2]);
  const headPitch = Math.asin(Math.max(-1, Math.min(1, clampedFwd[1])));
  assert.ok(Math.abs(headYaw) <= maxYawRad + 1e-3, `look-at cone limit exceeded on yaw: ${headYaw} > ${maxYawRad}`);
  assert.ok(Math.abs(headPitch) <= maxPitchRad + 1e-3, `look-at cone limit exceeded on pitch: ${headPitch} > ${maxPitchRad}`);
});

await check('humanoid-driver-parity', 'mover-driver/1 + 6-stage pipeline matches baseline at 0.0 matrix diff for zero rag-doll weight and blends smoothly', async () => {
  const preparedUrl = join(CODE, 'web', 'assets', 'actionforge', 'characters', 'adam', 'adam.avatar.json');
  const library = await loadAvatarLibrary({
    readBytes: nodeReadBytes(readFileSync),
    readJson: nodeReadJson((p) => readFileSync(p, 'utf8')),
    url: preparedUrl,
  });
  const tuning = createTuning(library.data);
  const loco = new Locomotion(tuning);

  const instBaseline = createAvatarInstance(library);
  const instZeroRag = createAvatarInstance(library);
  const readPose = (inst) => readEvaluatedAvatarPose({ instance: inst, catalogKey: 'adam' });

  const driverBase = bindHumanoidDriver(instBaseline, library, tuning, null, { readPose });
  const driverZero = bindHumanoidDriver(instZeroRag, library, tuning, null, {
    readPose,
    ragdoll: { blendWeight: 0 },
  });

  const caps = driverBase.capabilities();
  assert.equal(caps.contract, 'mover-driver/1');
  assert.equal(caps.id, 'driver.humanoid-clips');
  assert.equal(caps.stage, 'base-motion');
  assert.deepEqual(caps.roleSets, ['vrm-humanoid/1']);
  assert.deepEqual(caps.supportedBodyKinds, ['glb-body', 'procedural-body', 'ragdoll-splat-body']);
  assert.equal(caps.deterministic, true);
  assert.equal(caps.zeroRendererHandles, true);
  assert.equal(caps.solverPipeline, null);
  assert.equal(driverZero.capabilities().solverPipeline.schema, 'animation-solver-pipeline/1');
  assert.equal(driverBase.solvers.capabilities().id, 'humanoid-ik-stack');

  let worstZeroDiff = 0;
  for (let frame = 0; frame < 60; frame++) {
    loco.update(1 / 60, { forward: 1, right: 0, jog: false, jump: false, cameraYaw: 0 });
    const state = loco.motionState();
    const poseA = driverBase.step(1 / 60, state);
    const poseB = driverZero.step(1 / 60, state);
    assert.equal(poseB.schema, 'completed-pose/1');
    worstZeroDiff = Math.max(worstZeroDiff, maxPoseDiff(poseA, poseB));
  }
  assert.equal(worstZeroDiff, 0, `zero-weight parity diff must be 0.0 across 60 frames, got ${worstZeroDiff}`);

  const runAtBlend = (blendWeight) => {
    const inst = createAvatarInstance(library);
    inst.holder.position.set(0, 0.6, 0);
    const drv = bindHumanoidDriver(inst, library, tuning, null, {
      readPose,
      ragdoll: { region: 'fullBody', blendWeight, groundY: 0 },
    });
    const standing = new Locomotion(tuning).motionState();
    let pose = null;
    for (let i = 0; i < 20; i++) pose = drv.step(1 / 60, { ...standing, floorY: 0 });
    drv.dispose();
    return pose;
  };

  const pose0 = runAtBlend(0);
  const poseHalf = runAtBlend(0.5);
  const poseFull = runAtBlend(1);
  const diffHalf = maxPoseDiff(pose0, poseHalf);
  const diffFull = maxPoseDiff(pose0, poseFull);
  assert.ok(diffHalf > 0.01 && diffFull > diffHalf, `expected smooth blend progression (0 -> 0.5: ${diffHalf}, 0 -> 1.0: ${diffFull})`);

  driverBase.dispose();
  driverZero.dispose();
});

await check('partial-authority-mask', 'Partial-body limp arm rag-doll with externalImpulses preserves kinematic legs/held hand at 0.0 diff and rejects SOLVER_AUTHORITY_CONFLICT', () => {
  if (AVATAR_METHODS_DIR) {
    const stepDoc = JSON.parse(readFileSync(join(AVATAR_METHODS_DIR, 'fixture-solver-step-partial-ragdoll.json'), 'utf8'));
    const stepCheck = validateStepExchange(stepDoc);
    assert.ok(stepCheck.ok, `fixture-solver-step-partial-ragdoll.json failed validation: ${JSON.stringify(stepCheck.faults)}`);

    const conflictDoc = JSON.parse(readFileSync(join(AVATAR_METHODS_DIR, 'bad-solver-authority-conflict.json'), 'utf8'));
    const conflictCheck = validatePipelineDescriptor(conflictDoc);
    assert.ok(!conflictCheck.ok && conflictCheck.faults.some((f) => f.code === 'SOLVER_AUTHORITY_CONFLICT' && f.tag === 'authority-conflict'));
    assert.throws(
      () => createSolverPipelineFromDescriptor(conflictDoc),
      (err) => err instanceof TypeError && /SOLVER_AUTHORITY_CONFLICT/.test(err.message),
      'bad-solver-authority-conflict.json must throw SOLVER_AUTHORITY_CONFLICT',
    );
  }

  // Runtime duplicate exclusive weight=1.0 claim in same stage must throw SOLVER_AUTHORITY_CONFLICT
  assert.throws(
    () => createSolverPipeline([
      createRestoreStage(),
      createBasePoseStage(),
      createHandReachStage({ id: 'ik.reach-primary', orderInStage: 10 }),
      createHandReachStage({ id: 'ik.reach-duplicate', orderInStage: 20 }),
      createPoseOutputStage(),
    ]),
    (err) => err instanceof TypeError && /SOLVER_AUTHORITY_CONFLICT/.test(err.message),
    'overlapping exclusive weight=1.0 claims must throw SOLVER_AUTHORITY_CONFLICT',
  );

  // Partial-body rag-doll: left arm limp + impulse while legs plant and right hand holds item
  const upstreamPose = createHumanoidPoseFixture({ rootOffset: [1.5, 0, -3.0] });
  const itemContacts = [
    {
      itemId: 'equip-lantern',
      mode: 'held',
      anchorRole: 'rightHand',
      weight: 1.0,
      contacts: { r: { point_m: [-0.30, 1.18, 0.28], gripAxis: [1, 0, 0], forwardAxis: [0, 0, 1] } },
    },
  ];
  const groundQuery = { rootFloorY_m: 0.08, leftFootFloorY_m: 0.08, rightFootFloorY_m: 0.08, normal: [0, 1, 0], friction: 0.8 };

  const makePipe = () => createSolverPipeline([
    createRestoreStage(),
    createBasePoseStage(),
    createFootPlantStage(),
    createHandReachStage(),
    createRagdollSolver(),
    createPoseOutputStage(),
  ]);

  const kinOnlyPipe = makePipe();
  const partialRagPipe = makePipe();

  let kinRes = null;
  let partialRes = null;
  for (let i = 0; i < 24; i++) {
    kinRes = kinOnlyPipe.step(1 / 60, {
      pose: upstreamPose,
      groundQuery,
      itemContacts,
      ragdollBlendTargets: { hips: 0, leftShoulder: 0, leftUpperArm: 0, leftLowerArm: 0, leftHand: 0 },
    });
    partialRes = partialRagPipe.step(1 / 60, {
      pose: upstreamPose,
      groundQuery,
      itemContacts,
      ragdollBlendTargets: {
        hips: 0.0,
        spine: 0.0,
        leftShoulder: 0.5,
        leftUpperArm: 0.85,
        leftLowerArm: 1.0,
        leftHand: 1.0,
        rightUpperArm: 0.0,
        rightLowerArm: 0.0,
        rightHand: 0.0,
        leftUpperLeg: 0.0,
        leftLowerLeg: 0.0,
        leftFoot: 0.0,
        rightUpperLeg: 0.0,
        rightLowerLeg: 0.0,
        rightFoot: 0.0,
      },
      externalImpulses: i === 0
        ? [{ role: 'leftLowerArm', impulse_Ns: [0.6, -2.5, -1.2], pointOffset_m: [0.12, 0, 0] }]
        : [],
    });
  }

  const lHandKin = worldPosOf(kinRes, 'leftHand');
  const lHandRag = worldPosOf(partialRes, 'leftHand');
  assert.ok(lHandKin[1] - lHandRag[1] > 0.12, `expected limp leftHand to drop > 12 cm, dropped ${lHandKin[1] - lHandRag[1]}`);

  const ragOut = partialRes.stageOutputs['physics.articulated-ragdoll'];
  assert.equal(ragOut.rootDelta.mode, 'none', 'partial rag-doll must keep rootDelta mode none');
  assert.equal(maxMatDiff(partialRes.pose.rootMatrix, kinRes.pose.rootMatrix), 0, 'rootMatrix drifted during partial rag-doll');

  const unmaskedJoints = [
    'hips', 'spine', 'chest', 'head',
    'rightUpperArm', 'rightLowerArm', 'rightHand',
    'leftUpperLeg', 'leftLowerLeg', 'leftFoot',
    'rightUpperLeg', 'rightLowerLeg', 'rightFoot',
  ];
  for (const jid of unmaskedJoints) {
    const idx = upstreamPose.jointIds.indexOf(jid);
    assert.equal(
      maxMatDiff(partialRes.pose.jointLocalMatrices[idx], kinRes.pose.jointLocalMatrices[idx]),
      0,
      `unmasked joint ${jid} mutated during partial-body rag-doll`,
    );
  }
  assert.equal(partialRes.completedPose.authoritySummary.leftLowerArm, 'physics.articulated-ragdoll');
  assert.equal(partialRes.completedPose.authoritySummary.rightHand, 'ik.reach-hands');
  assert.equal(partialRes.completedPose.authoritySummary.leftFoot, 'ik.plant-feet');
});

await check('ragdoll-ground-and-collider', 'Full-body rag-doll settles above ground and outside sphere/capsule colliders with keyed proxyTransforms, snapshot recovery, and 0.0 determinism', () => {
  const dropPose = createHumanoidPoseFixture({ rootOffset: [0, 1.5, 0] });
  const worldColliders = [
    { id: 'world-floor', frame: 'world', shape: 'plane', normal: [0, 1, 0], offset_m: 0.0 },
    { id: 'world-boulder', frame: 'world', shape: 'sphere', center_m: [0, 0.35, 0], radius_m: 0.30 },
    { id: 'world-rail', frame: 'world', shape: 'capsule', a_m: [-0.45, 0.18, 0.42], b_m: [0.45, 0.18, 0.42], radius_m: 0.12 },
  ];
  const fullRagTargets = Object.fromEntries(
    dropPose.jointIds.map((jid) => [jid, 1.0]),
  );
  const proxyRoles = {
    'proxy-pelvis': 'hips',
    'proxy-torso': 'spine',
    'proxy-head': 'head',
    'proxy-arm-l': 'leftUpperArm',
    'proxy-arm-r': 'rightUpperArm',
    'proxy-leg-l': 'leftUpperLeg',
    'proxy-leg-r': 'rightUpperLeg',
  };
  const dtSeq = Array.from({ length: 120 }, (_, i) => (i % 3 === 0 ? 1 / 55 : 1 / 60));

  const runSimulation = () => {
    const pipe = createSolverPipeline([
      createRestoreStage(),
      createBasePoseStage(),
      createRagdollSolver({ proxyRoles }),
      createPoseOutputStage(),
    ]);
    let out = null;
    for (let i = 0; i < dtSeq.length; i++) {
      out = pipe.step(dtSeq[i], {
        frameIndex: i,
        pose: dropPose,
        groundQuery: { rootFloorY_m: 0, leftFootFloorY_m: 0, rightFootFloorY_m: 0, normal: [0, 1, 0], friction: 0.8 },
        worldColliders,
        ragdollBlendTargets: fullRagTargets,
        stageInputs: {
          'physics.articulated-ragdoll': { captureSnapshot: i === dtSeq.length - 1 },
        },
      });
    }
    return out;
  };

  const runA = runSimulation();
  const runB = runSimulation();

  const initialHipsY = 1.5 + 0.94;
  const settledHipsY = worldPosOf(runA, 'hips')[1];
  assert.ok(settledHipsY < initialHipsY - 0.8, `rag-doll did not fall under gravity: hipsY=${settledHipsY}`);
  assert.equal(runA.stageOutputs['physics.articulated-ragdoll'].rootDelta.mode, 'ragdoll-3d');

  const sphere = worldColliders[1];
  const rail = worldColliders[2];
  for (let j = 0; j < runA.pose.jointIds.length; j++) {
    const m = runA.jointWorldMatrices[j];
    const p = [m[12], m[13], m[14]];
    assert.ok(p[1] >= 0.04, `joint ${runA.pose.jointIds[j]} penetrated groundY=0: y=${p[1]}`);
    const dSphere = dist3(p, sphere.center_m);
    assert.ok(
      dSphere >= sphere.radius_m + 0.04,
      `sphere collider penetration at ${runA.pose.jointIds[j]}: dist=${dSphere} < ${sphere.radius_m + 0.04}`,
    );
    const dRail = segSegClosest(p, p, rail.a_m, rail.b_m).d;
    assert.ok(
      dRail >= rail.radius_m + 0.04,
      `capsule collider penetration at ${runA.pose.jointIds[j]}: dist=${dRail} < ${rail.radius_m + 0.04}`,
    );
  }

  // Keyed proxyTransforms check (driving ragdoll-splat-body rigid-proxies)
  const proxiesA = runA.completedPose.proxyTransforms;
  for (const [proxyId, expectedRole] of Object.entries(proxyRoles)) {
    const entry = proxiesA[proxyId];
    assert.ok(entry, `missing keyed proxyTransform ${proxyId}`);
    assert.equal(entry.role, expectedRole);
    assert.equal(entry.position_m.length, 3);
    assert.equal(entry.rotation.length, 4);
    assert.deepEqual(entry.scale, [1, 1, 1]);
    assert.ok(entry.localOrHolderMatrix.every(Number.isFinite));
  }

  // PoseSnapshot capture + Stage 0 smooth get-up recovery
  assert.ok(runA.poseSnapshot && runA.poseSnapshot.snapshotId, 'expected poseSnapshot on rag-doll settle');
  const recoveryPipe = createSolverPipeline([
    createRestoreStage({ recoveryDuration_s: 0.4 }),
    createBasePoseStage(),
    createPoseOutputStage(),
  ]);
  const standingPose = createHumanoidPoseFixture();
  // Seed baseline then restore from ragdoll snapshot
  recoveryPipe.step(0, { pose: standingPose });
  recoveryPipe.restore({ 'core.restore-baseline': { poseSnapshot: runA.poseSnapshot, snapshotBlend: 0.0 } });
  const recStart = recoveryPipe.step(0, { pose: standingPose }).completedPose;
  recoveryPipe.restore({ 'core.restore-baseline': { poseSnapshot: runA.poseSnapshot, snapshotBlend: 0.5 } });
  const recMid = recoveryPipe.step(0, { pose: standingPose }).completedPose;
  recoveryPipe.restore({ 'core.restore-baseline': { poseSnapshot: runA.poseSnapshot, snapshotBlend: 1.0 } });
  const recDone = recoveryPipe.step(0, { pose: standingPose }).completedPose;
  assert.ok(maxPoseDiff(recStart, standingPose) > maxPoseDiff(recMid, standingPose), 'snapshot recovery should move closer to kinematic pose at 0.5');
  assert.ok(maxPoseDiff(recDone, standingPose) < 1e-6, 'snapshot recovery at 1.0 must match standing kinematic pose');

  // Bit-identical determinism across independent runs
  assert.equal(maxPoseDiff(runA.completedPose, runB.completedPose), 0, 'independent rag-doll runs must match at 0.0 pose diff');
  for (const proxyId of Object.keys(proxyRoles)) {
    assert.equal(
      maxMatDiff(proxiesA[proxyId].localOrHolderMatrix, runB.completedPose.proxyTransforms[proxyId].localOrHolderMatrix),
      0,
      `proxyTransform ${proxyId} differed across deterministic runs`,
    );
  }
});

await check('explicit-refusal', 'Negative/NaN/excessive dt_s, unknown roles, out-of-range weights, kinematic XZ root drift, engine handles, and partial rigs are refused without NaNs', () => {
  if (AVATAR_METHODS_DIR) {
    const badBlendDoc = JSON.parse(readFileSync(join(AVATAR_METHODS_DIR, 'bad-solver-blend-out-of-range.json'), 'utf8'));
    const badBlendCheck = validateStepExchange(badBlendDoc);
    assert.ok(!badBlendCheck.ok && badBlendCheck.faults.some((f) => f.tag === 'blend-out-of-range'));
  }

  const pose = createHumanoidPoseFixture();
  const rogueXzKinematicStage = {
    schema: 'animation-solver/1',
    id: 'ik.rogue-xz-root',
    stage: 'kinematic-ik',
    orderInStage: 50,
    capabilities: () => ({
      contract: 'animation-solver/1',
      id: 'ik.rogue-xz-root',
      stage: 'kinematic-ik',
      roleSets: ['vrm-humanoid/1'],
      supportedBodyKinds: ['glb-body'],
      deterministic: true,
      zeroRendererHandles: true,
      features: { rogueRoot: { status: 'supported' } },
    }),
    step: (_dt, stepInput) => ({
      schema: 'animation-solver-step-output/1',
      solverId: 'ik.rogue-xz-root',
      stage: 'kinematic-ik',
      refused: null,
      authorityMask: stepInput.authorityMask,
      jointLocalRotations: { ...stepInput.inputPose.jointLocalRotations, hips: [NaN, 0, 0, 1] },
      rootDelta: { mode: 'vertical-dip-only', deltaTranslation_m: [0.35, -0.02, -0.18], deltaRotation: [0, 0, 0, 1] },
      report: { solverId: 'ik.rogue-xz-root', stage: 'kinematic-ik', changedRoles: ['hips'] },
    }),
  };

  const pipeline = createSolverPipeline([
    createRestoreStage(),
    createBasePoseStage(),
    createLookAtStage(),
    rogueXzKinematicStage,
    createRagdollSolver(),
    createPoseOutputStage(),
  ]);

  const resNegDt = pipeline.step(-0.016, { pose });
  const resNanDt = pipeline.step(Number.NaN, { pose });
  const resInfDt = pipeline.step(Number.POSITIVE_INFINITY, { pose });
  const resBigDt = pipeline.step(0.5, { pose });
  const resBadRole = pipeline.step(1 / 60, { pose, ragdollBlendTargets: { leftTentacleTip: 0.5 } });
  const resBadWeight = pipeline.step(1 / 60, { pose, ragdollBlendTargets: { leftUpperArm: 1.45 } });
  const resEngineLeak = pipeline.step(1 / 60, { pose, leakyNode: { isObject3D: true } });
  const resXzAndNan = pipeline.step(1 / 60, {
    pose,
    worldColliders: [{ id: 'bad', frame: 'world', shape: 'tesseract' }],
    stageInputs: { 'ik.look-at': { target: [NaN, 1, 2] } },
  });

  assert.ok(resNegDt.refused.some((r) => r.code === 'INVALID_DT'), 'negative dt_s must produce INVALID_DT');
  assert.ok(resNanDt.refused.some((r) => r.code === 'INVALID_DT'), 'NaN dt_s must produce INVALID_DT');
  assert.ok(resInfDt.refused.some((r) => r.code === 'INVALID_DT'), 'Infinity dt_s must produce INVALID_DT');
  assert.ok(resBigDt.refused.some((r) => r.code === 'INVALID_DT'), 'dt_s > 0.25 must produce INVALID_DT');
  assert.ok(resBadRole.refused.some((r) => r.code === 'UNKNOWN_ROLE'), 'unknown role must produce UNKNOWN_ROLE');
  assert.ok(resBadWeight.refused.some((r) => r.code === 'INVALID_BLEND_WEIGHT'), 'weight > 1 must produce INVALID_BLEND_WEIGHT');
  assert.ok(resEngineLeak.refused.some((r) => r.code === 'THREE_OBJECT_LEAK'), 'isObject3D handle must produce THREE_OBJECT_LEAK');

  const stageCodes = new Set(resXzAndNan.refused.map((r) => r.code));
  assert.ok(stageCodes.has('ROOT_AUTHORITY_VIOLATION'), 'kinematic floor XZ delta must produce ROOT_AUTHORITY_VIOLATION');
  assert.ok(stageCodes.has('NON_FINITE_POSE'), 'NaN quaternion must produce NON_FINITE_POSE');
  assert.ok(stageCodes.has('INVALID_TARGET'), 'NaN look-at target must produce INVALID_TARGET');
  assert.ok(stageCodes.has('INVALID_COLLIDER'), 'unsupported collider shape must produce INVALID_COLLIDER');
  assert.equal(resXzAndNan.completedPose.rootMatrix[12], pose.rootMatrix[12], 'refused kinematic XZ delta leaked into rootMatrix X');
  assert.equal(resXzAndNan.completedPose.rootMatrix[14], pose.rootMatrix[14], 'refused kinematic XZ delta leaked into rootMatrix Z');

  for (const res of [resNegDt, resNanDt, resInfDt, resBigDt, resBadRole, resBadWeight, resEngineLeak, resXzAndNan]) {
    assert.ok(res.completedPose.rootMatrix.every(Number.isFinite), 'rootMatrix contains non-finite value');
    for (const m of res.completedPose.jointLocalMatrices) {
      assert.ok(m.every(Number.isFinite), 'jointLocalMatrices contains non-finite value');
    }
  }

  // Missing required role refusal on bind()
  const fullRig = rigFromPose(pose);
  const brokenRig = {
    ...fullRig,
    jointIds: fullRig.jointIds.filter((id) => id !== 'rightFoot'),
    parentJointIds: fullRig.parentJointIds.filter((_, idx) => fullRig.jointIds[idx] !== 'rightFoot'),
    roleMap: Object.fromEntries(Object.entries(fullRig.roleMap).filter(([r]) => r !== 'rightFoot')),
  };
  const bindRes = createFootPlantStage().bind(brokenRig, null);
  assert.ok(typeof bindRes.refused === 'string' && /MISSING_REQUIRED_ROLES/.test(bindRes.refused), 'missing rightFoot must refuse bind');

  const leakBindRes = createRagdollSolver().bind({ ...fullRig, leakedBone: { isBone: true } }, null);
  assert.ok(typeof leakBindRes.refused === 'string' && /THREE_OBJECT_LEAK/.test(leakBindRes.refused), 'isBone leak must refuse bind');

  const directMask = resolveJointAuthorityMask(pose.jointIds, { region: 'unknownRegion', joints: { badJoint: 0.5 }, blendWeight: -0.3 });
  assert.ok(directMask.refused.some((r) => r.code === 'UNKNOWN_REGION'));
  assert.ok(directMask.refused.some((r) => r.code === 'INVALID_BLEND_WEIGHT'));
});

await check('renderer-neutrality', 'Every file under animation/solvers/ has zero renderer/scene/navigation/web imports, zero THREE or clock/random globals, and Stage 4 emits geometryUpdates cleanly', () => {
  const walkSolvers = (dir) => readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? walkSolvers(full) : /\.m?js$/.test(name) ? [full] : [];
  });
  const solverFiles = walkSolvers(SOLVERS_DIR);
  for (const expected of ['pipeline.mjs', 'kinematic-solvers.mjs', 'ragdoll-solver.mjs', 'index.mjs']) {
    assert.ok(existsSync(join(SOLVERS_DIR, expected)), `missing solver file ${expected}`);
  }

  const allowedTargets = new Set([
    'core/math.mjs',
    'core/matrix.mjs',
    'process/rig/roles.mjs',
    'process/rig/rig.mjs',
    'process/items/holds.mjs',
    'animation/drivers/humanoid/vendor/avatar-ik.mjs',
  ]);
  const engineRoot = join(CODE, 'runtime', 'scene-core', 'public');
  const importPattern = /\b(?:import|export)\s+(?:[^"';]*?\s+from\s*)?["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)|\brequire\s*\(\s*["']([^"']+)["']\s*\)/g;

  for (const fullPath of solverFiles) {
    const rel = relative(engineRoot, fullPath).split('\\').join('/');
    const source = readFileSync(fullPath, 'utf8');
    const codeNoComments = source
      .split('\n')
      .filter((line) => !/^\s*\/\//.test(line))
      .join('\n');
    assert.doesNotMatch(codeNoComments, /\bTHREE\b/, `${rel} references global THREE`);
    assert.doesNotMatch(codeNoComments, /\bDate\.now\b|\bperformance\.now\b|\brequestAnimationFrame\b|\bMath\.random\b/, `${rel} uses clock/timer/unseeded-random global`);
    assert.doesNotMatch(codeNoComments, /\bfetch\s*\(|\bwindow\b|\bdocument\b/, `${rel} uses network or DOM globals`);

    const specifiers = [...codeNoComments.matchAll(importPattern)].map((m) => m[1] ?? m[2] ?? m[3]);
    for (const spec of specifiers) {
      assert.doesNotMatch(spec, /^three(\/|$)/i, `${rel} imports three specifier "${spec}"`);
      assert.ok(spec.startsWith('.'), `${rel} imports non-relative module "${spec}"`);
      const resolved = relative(engineRoot, resolve(dirname(fullPath), spec)).split('\\').join('/');
      assert.ok(
        resolved.startsWith('animation/solvers/') || allowedTargets.has(resolved),
        `${rel} imports disallowed target "${resolved}"`,
      );
    }
  }

  // Stage 4 secondary-deformation hook emits geometryUpdates cleanly into frozen completed-pose/1
  const pose = createHumanoidPoseFixture();
  const secondaryPipe = createSolverPipeline([
    createRestoreStage(),
    createBasePoseStage(),
    createSecondaryDeformationStage({
      evaluate(_dt_s, stepInput) {
        const spineRot = stepInput.inputPose.jointLocalRotations.spine ?? [0, 0, 0, 1];
        return {
          geometryUpdates: [
            { geometryKey: 'geom-proc-tunic', attribute: 'POSITION', values: [0.0, 1.12, 0.14 + spineRot[0], 0.12, 1.12, 0.14] },
            { geometryKey: 'geom-proc-tunic', attribute: 'NORMAL', values: [0, 0, 1, 0, 0, 1] },
            { geometryKey: 'geom-proc-body', attribute: 'MORPH_WEIGHTS', values: [0.35, 0.1] },
          ],
        };
      },
    }),
    createPoseOutputStage(),
  ]);

  const secOut = secondaryPipe.step(1 / 60, { pose });
  assert.equal(secOut.completedPose.schema, 'completed-pose/1');
  assert.ok(Object.isFrozen(secOut.completedPose));
  assert.equal(secOut.completedPose.geometryUpdates.length, 3);
  assert.equal(secOut.completedPose.geometryUpdates[0].geometryKey, 'geom-proc-tunic');
  assert.equal(secOut.completedPose.geometryUpdates[0].attribute, 'POSITION');
  assert.deepEqual(secOut.completedPose.geometryUpdates[2].values, [0.35, 0.1]);
});

const fault = (statement, name, file, find, replace, expect) => ({
  statement,
  name,
  expect,
  edits: [{ file, find, replace }],
});

await finish({
  checkFile: 'src/solver-pipeline-kit-check.mjs',
  faults: [
    fault(
      'stage-ordering',
      'stage ordering regression guard disabled',
      'runtime/scene-core/public/animation/solvers/pipeline.mjs',
      'if (sIdx < lastStageIdx || (sIdx === lastStageIdx && orderIn < lastOrderInStage)) {',
      'if (false && (sIdx < lastStageIdx || (sIdx === lastStageIdx && orderIn < lastOrderInStage))) {',
      /SOLVER_STAGE_ORDER/,
    ),
    fault(
      'kinematic-ik-stages',
      'arm-avoidance collider clearance skipped',
      'runtime/scene-core/public/animation/solvers/kinematic-solvers.mjs',
      'if (capsules.length === 0 && obbs.length === 0) {',
      'if (true || (capsules.length === 0 && obbs.length === 0)) {',
      /arm avoidance|forearm still inside/,
    ),
    fault(
      'humanoid-driver-parity',
      'zero rag-doll weight leaks into humanoid pose',
      'runtime/scene-core/public/animation/drivers/humanoid/driver.mjs',
      'const effectiveBlend = merged.blendWeight !== undefined ? merged.blendWeight : (baseMask.blendWeight ?? 1);',
      'const effectiveBlend = Math.max(0.25, merged.blendWeight ?? 1);',
      /zero-weight parity diff/,
    ),
    fault(
      'partial-authority-mask',
      'overlapping exclusive authority conflict check disabled',
      'runtime/scene-core/public/animation/solvers/pipeline.mjs',
      'if (prevOwner !== undefined && prevOwner !== solverId) {',
      'if (false && prevOwner !== undefined && prevOwner !== solverId) {',
      /SOLVER_AUTHORITY_CONFLICT/,
    ),
    fault(
      'ragdoll-ground-and-collider',
      'sphere collider contact projection skipped',
      'runtime/scene-core/public/animation/solvers/ragdoll-solver.mjs',
      "if (col.shape === 'sphere') {",
      "if (false && col.shape === 'sphere') {",
      /sphere collider penetration/,
    ),
    fault(
      'explicit-refusal',
      'invalid dt_s refusal omitted',
      'runtime/scene-core/public/animation/solvers/pipeline.mjs',
      "          refused.push({\n            stage: 'pipeline',\n            code: 'INVALID_DT',",
      "          refused.push({\n            stage: 'pipeline',\n            code: 'SKIPPED_DT',",
      /INVALID_DT/,
    ),
    fault(
      'renderer-neutrality',
      'solver barrel references THREE global',
      'runtime/scene-core/public/animation/solvers/index.mjs',
      "import { createRagdollSolver } from './ragdoll-solver.mjs';",
      "import { createRagdollSolver } from './ragdoll-solver.mjs';\nexport const _badRef = globalThis.THREE;",
      /THREE/,
    ),
  ],
});
