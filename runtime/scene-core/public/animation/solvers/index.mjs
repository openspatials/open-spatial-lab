// index.mjs: public entry point for the renderer-neutral 6-stage animation and physics solver pipeline.

import {
  STAGE_ORDER,
  SOLVER_STAGES,
  STAGE_NAME_TO_INDEX,
  REQUIRED_STAGE_INDICES,
  VRM_HUMANOID_66_ROLES,
  REQUIRED_15_ROLES,
  REGION_ROLES,
  scanCommonInvariants,
  validateRigDescriptor,
  validateOuterMeshView,
  validatePipelineDescriptor,
  validateStepExchange,
  rigFromPose,
  resolveRoleMap,
  resolveJointAuthorityMask,
  createRestoreStage,
  createSecondaryDeformationStage,
  createPoseOutputStage,
  createSolverPipeline,
} from './pipeline.mjs';
import {
  createBasePoseStage,
  createFootPlantStage,
  createHandReachStage,
  createArmAvoidStage,
  createLookAtStage,
} from './kinematic-solvers.mjs';
import { createRagdollSolver } from './ragdoll-solver.mjs';
import {
  AVATAR_EXPRESSION_SCHEMA,
  CANONICAL_18_PRESETS,
  CANONICAL_15_VISEMES,
  ARKIT_52_CHANNELS,
  EXPRESSION_MORPH_NAMES,
  SPLAT_CAGE_MORPH_NAMES,
  DEFAULT_VISEME_MAP,
  textToVisemeTimeline,
  sampleVisemeTimeline,
  compileExpressionProfileFromOuterMesh,
  prepareAvatarExpressionChannels,
  validateAvatarExpressionDoc,
  createExpressionSolver,
} from './expression-solver.mjs';

export {
  STAGE_ORDER,
  SOLVER_STAGES,
  STAGE_NAME_TO_INDEX,
  REQUIRED_STAGE_INDICES,
  VRM_HUMANOID_66_ROLES,
  REQUIRED_15_ROLES,
  REGION_ROLES,
  scanCommonInvariants,
  validateRigDescriptor,
  validateOuterMeshView,
  validatePipelineDescriptor,
  validateStepExchange,
  rigFromPose,
  resolveRoleMap,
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
  createSolverPipeline,
  AVATAR_EXPRESSION_SCHEMA,
  CANONICAL_18_PRESETS,
  CANONICAL_15_VISEMES,
  ARKIT_52_CHANNELS,
  EXPRESSION_MORPH_NAMES,
  SPLAT_CAGE_MORPH_NAMES,
  DEFAULT_VISEME_MAP,
  textToVisemeTimeline,
  sampleVisemeTimeline,
  compileExpressionProfileFromOuterMesh,
  prepareAvatarExpressionChannels,
  validateAvatarExpressionDoc,
  createExpressionSolver,
};

const BUILTIN_FACTORIES = Object.freeze({
  'core.restore-baseline': createRestoreStage,
  'driver.humanoid-clips': createBasePoseStage,
  'ik.plant-feet': createFootPlantStage,
  'ik.reach-hands': createHandReachStage,
  'ik.avoid-arms': createArmAvoidStage,
  'ik.look-at': createLookAtStage,
  'physics.articulated-ragdoll': createRagdollSolver,
  'secondary.cloth-and-cage-hook': createSecondaryDeformationStage,
  'expr.face-mixer': createExpressionSolver,
  'core.pose-assembler': createPoseOutputStage,
});

export function createDefaultHumanoidStages(options = {}) {
  return [
    createRestoreStage(options.restore ?? {}),
    options.baseMotionStage ?? createBasePoseStage(options.baseMotion ?? {}),
    createFootPlantStage(options.plantFeet ?? {}),
    createHandReachStage(options.reachHands ?? {}),
    createArmAvoidStage(options.avoidArms ?? {}),
    createLookAtStage(options.lookAt ?? {}),
    createRagdollSolver(options.ragdoll ?? {}),
    createSecondaryDeformationStage(options.secondary ?? {}),
    ...(options.expression ? [createExpressionSolver(options.expression === true ? {} : options.expression)] : []),
    createPoseOutputStage(options.poseOutput ?? {}),
  ];
}

export function createSolverPipelineFromDescriptor(doc, customRegistry = {}) {
  const check = validatePipelineDescriptor(doc);
  if (!check.ok) {
    const blendErr = check.faults.find((f) => f.code === 'INVALID_BLEND_WEIGHT');
    if (blendErr) {
      throw new RangeError(`${blendErr.code}: ${blendErr.detail}`);
    }
    const primary = check.faults.find((f) => f.code === 'SOLVER_STAGE_ORDER' || f.code === 'SOLVER_AUTHORITY_CONFLICT')
      ?? check.faults[0];
    throw new TypeError(`${primary.code}: ${primary.detail}`);
  }
  const registry = { ...BUILTIN_FACTORIES, ...customRegistry };
  const stages = doc.stages.map((st) => {
    const factory = registry[st.solverId];
    const mod = factory
      ? factory({ id: st.solverId, orderInStage: st.orderInStage, ...(st.options ?? {}) })
      : {
        schema: st.moduleContract ?? 'animation-solver/1',
        id: st.solverId,
        stage: st.stage,
        orderInStage: st.orderInStage,
        moduleContract: st.moduleContract ?? 'animation-solver/1',
        authorityClaim: st.authorityClaim,
        capabilities: () => st.capabilities,
        restore() {},
        step(_dt_s, stepInput) {
          return {
            schema: 'animation-solver-step-output/1',
            solverId: st.solverId,
            stage: st.stage,
            refused: null,
            authorityMask: stepInput.authorityMask,
            jointLocalRotations: { ...stepInput.inputPose.jointLocalRotations },
            rootDelta: { mode: 'none', deltaTranslation_m: [0, 0, 0], deltaRotation: [0, 0, 0, 1] },
            report: { solverId: st.solverId, stage: st.stage, changedRoles: [] },
          };
        },
        dispose() {},
      };
    return {
      module: mod,
      stageIndex: st.stageIndex,
      stage: st.stage,
      orderInStage: st.orderInStage,
      solverId: st.solverId,
      moduleContract: st.moduleContract,
      enabled: st.enabled,
      authorityClaim: st.authorityClaim,
      capabilities: st.capabilities,
      ...(st.options ? { options: st.options } : {}),
    };
  });
  return createSolverPipeline({
    pipelineId: doc.pipelineId,
    moverKind: doc.moverKind,
    roleSet: doc.roleSet,
    stages,
  });
}
