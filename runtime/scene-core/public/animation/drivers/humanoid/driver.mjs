// driver.mjs: the humanoid motion driver ("mover-driver/1", docs/engine/MOVER-CONTRACTS-V1.md).
// Evaluates locomotion clips and stance overlays via AvatarMotion + SolverStack inside drivers/humanoid/,
// keeping all Three.js Bone reads/writes strictly inside this folder while composing cleanly with the
// renderer-neutral 6-stage "animation-solver-pipeline/1" (0:restore .. 5:pose-output).

import { AvatarMotion } from './avatar-motion.mjs';
import { SolverStack } from './solvers.mjs';
import {
  STAGE_NAME_TO_INDEX,
  createSolverPipeline,
  createRestoreStage,
  createBasePoseStage,
  createRagdollSolver,
  createPoseOutputStage,
} from '../../solvers/index.mjs';

const JUMP_SLOTS = ['jumpStart', 'jumpLoop', 'jumpLand'];
const SUPPORTED_BODY_KINDS = Object.freeze(['glb-body', 'procedural-body', 'ragdoll-splat-body']);

function isSolverStage(value) {
  return Boolean(value && typeof value === 'object' && typeof value.capabilities === 'function' && typeof value.step === 'function');
}

function stageIndexOf(stage) {
  const stName = stage?.stage ?? stage?.capabilities?.()?.stage;
  return STAGE_NAME_TO_INDEX[stName] ?? -1;
}

export function humanoidDriverCapabilities(clipSet, tuning, solverPipelineCaps = null) {
  const actions = JUMP_SLOTS.every((s) => clipSet?.clips?.[s]) ? ['jump'] : [];
  const maxSpeed = tuning && Number.isFinite(tuning.jogSpeed) && Number.isFinite(tuning.maxRate) && tuning.jogRate > 0
    ? (tuning.jogSpeed * tuning.maxRate) / tuning.jogRate
    : 5.4;
  return {
    contract: 'mover-driver/1',
    id: 'driver.humanoid-clips',
    kind: 'humanoid',
    stage: 'base-motion',
    roleSets: ['vrm-humanoid/1'],
    supportedBodyKinds: [...SUPPORTED_BODY_KINDS],
    deterministic: true,
    zeroRendererHandles: true,
    actions,
    gaits: ['walk', 'jog'],
    speedRange_mps: [0, maxSpeed],
    features: {
      locomotionClipBlend: { status: 'supported' },
      stanceOverlays: { status: 'supported' },
    },
    solverPipeline: solverPipelineCaps,
  };
}

function buildRagdollStageInput(baseSpec, stepSpec) {
  const merged = {
    ...(baseSpec && typeof baseSpec === 'object' && !isSolverStage(baseSpec) ? baseSpec : {}),
    ...(stepSpec && typeof stepSpec === 'object' && !isSolverStage(stepSpec) ? stepSpec : {}),
  };
  if (stepSpec === false || (stepSpec === undefined && baseSpec === false)) {
    return { enabled: false, ragdollBlendTargets: null };
  }
  const baseMask = merged.mask && typeof merged.mask === 'object' ? merged.mask : {};
  const effectiveBlend = merged.blendWeight !== undefined ? merged.blendWeight : (baseMask.blendWeight ?? 1);
  const mask = {
    ...(merged.region !== undefined ? { region: merged.region } : {}),
    ...(merged.joints !== undefined ? { joints: merged.joints } : {}),
    ...baseMask,
    blendWeight: effectiveBlend,
  };
  if (mask.region === undefined && mask.joints === undefined) {
    mask.region = 'fullBody';
  }
  const out = { mask };
  if (merged.enabled !== undefined) out.enabled = merged.enabled;
  if (merged.colliders !== undefined) out.colliders = merged.colliders;
  if (merged.groundY !== undefined) out.groundY = merged.groundY;
  if (merged.groundQuery !== undefined) out.groundQuery = merged.groundQuery;
  if (merged.captureSnapshot !== undefined) out.captureSnapshot = merged.captureSnapshot;
  if (merged.proxyRoles !== undefined) out.proxyRoles = merged.proxyRoles;
  return {
    stageInput: out,
    ragdollBlendTargets: merged.ragdollBlendTargets ?? null,
    effectiveBlend,
  };
}

function composeDriverPipeline(extraStages, ragdollOption, driverCaps) {
  const byStage = new Map([[0, []], [1, []], [2, []], [3, []], [4, []], [5, []]]);
  for (const s of extraStages) {
    const idx = stageIndexOf(s);
    if (idx < 0) {
      // Preserve out-of-range/invalid stage entries so createSolverPipeline reports the exact stage error.
      byStage.get(2).push(s);
    } else {
      byStage.get(idx).push(s);
    }
  }

  if (byStage.get(0).length === 0) {
    byStage.get(0).push(createRestoreStage());
  }
  if (byStage.get(1).length === 0) {
    byStage.get(1).push(createBasePoseStage({
      id: 'driver.humanoid-clips',
      contract: 'mover-driver/1',
      actions: driverCaps.actions,
      gaits: driverCaps.gaits,
      speedRange_mps: driverCaps.speedRange_mps,
    }));
  }

  let ragdollStageId = null;
  if (ragdollOption) {
    const ragdollStage = isSolverStage(ragdollOption)
      ? ragdollOption
      : createRagdollSolver(typeof ragdollOption === 'object' ? ragdollOption : {});
    ragdollStageId = ragdollStage.capabilities().id;
    const alreadyPresent = byStage.get(3).some((s) => s.capabilities()?.id === ragdollStageId);
    if (!alreadyPresent) byStage.get(3).push(ragdollStage);
  } else if (byStage.get(3).length > 0) {
    ragdollStageId = byStage.get(3)[0].capabilities().id;
  }

  if (byStage.get(5).length === 0) {
    byStage.get(5).push(createPoseOutputStage());
  }

  const ordered = [
    ...byStage.get(0),
    ...byStage.get(1),
    ...byStage.get(2),
    ...byStage.get(3),
    ...byStage.get(4),
    ...byStage.get(5),
  ];

  return {
    pipeline: createSolverPipeline(ordered),
    ragdollStageId,
  };
}

export function createHumanoidMotionStage({ body, clipSet, tuning, readPose }) {
  if (typeof readPose !== 'function') {
    throw new TypeError('createHumanoidMotionStage requires a readPose(body) function');
  }
  const motion = new AvatarMotion(body, clipSet, tuning);
  const solvers = clipSet?.body ? new SolverStack(body, clipSet.body) : null;
  const baseCaps = humanoidDriverCapabilities(clipSet, tuning, null);

  return createBasePoseStage({
    id: 'driver.humanoid-clips',
    contract: 'mover-driver/1',
    actions: baseCaps.actions,
    gaits: baseCaps.gaits,
    speedRange_mps: baseCaps.speedRange_mps,
    evaluate(dt_s, stepInput) {
      const ms = stepInput?.moverState ?? {};
      const legacyState = {
        speed: ms.speed_mps ?? 0,
        vy: ms.vy_mps ?? 0,
        turnRate: ms.turnRate_radps ?? 0,
        grounded: ms.grounded !== false,
        phase: ms.phase ?? 'none',
        crouchTime: 0.1,
        timeToContact: ms.timeToContact_s ?? 0,
        floorY: ms.floorY_m ?? 0,
      };
      body.holder.updateMatrixWorld(true);
      solvers?.restore();
      motion.update(dt_s, legacyState);
      solvers?.run({ dt: dt_s, floorY: legacyState.floorY });
      body.holder.updateMatrixWorld(true);
      const evaluated = readPose(body);
      return evaluated ? { jointLocalMatrices: evaluated.jointLocalMatrices } : {};
    },
  });
}

export function bind(
  body,
  clipSet,
  tuning,
  style = null,
  { readPose = null, ragdoll = null, solverStages = [], outerMesh = null } = {},
) {
  if (readPose !== null && typeof readPose !== 'function') throw new TypeError('readPose must be a function');
  if (!Array.isArray(solverStages)) throw new TypeError('solverStages must be an array');

  let motion = new AvatarMotion(body, clipSet, tuning);
  let solvers = clipSet.body ? new SolverStack(body, clipSet.body) : null;
  let reader = readPose;
  let lastDiagnostics = null;
  const baseCaps = humanoidDriverCapabilities(clipSet, tuning, null);

  let pipelineState = (ragdoll !== null || solverStages.length > 0)
    ? composeDriverPipeline(solverStages, ragdoll, baseCaps)
    : null;

  const driver = {
    style,
    get motion() { return motion; },
    get solvers() { return solvers; },
    get pipeline() { return pipelineState ? pipelineState.pipeline : null; },
    get lastDiagnostics() { return lastDiagnostics; },

    step(dt, moverState, actions) {
      if (!motion) throw new Error('the driver was disposed');
      if (Array.isArray(actions)) motion.setOverlays(actions);
      body.holder.updateMatrixWorld(true);
      solvers?.restore();
      motion.update(dt, moverState);
      const floorY = Number(moverState?.floorY ?? moverState?.floorY_m) || 0;
      solvers?.run({ dt, floorY });
      if (!reader) return null;
      body.holder.updateMatrixWorld(true);
      const evaluatedPose = reader(body);

      const stepRagdoll = moverState?.ragdoll;
      if (!pipelineState && stepRagdoll) {
        pipelineState = composeDriverPipeline(solverStages, stepRagdoll, baseCaps);
      }
      if (!pipelineState || !evaluatedPose) return evaluatedPose;

      const stageInputs = { ...(moverState?.stageInputs || {}) };
      let ragdollBlendTargets = moverState?.ragdollBlendTargets ?? {};
      if (pipelineState.ragdollStageId && (ragdoll !== null || stepRagdoll !== undefined)) {
        const built = buildRagdollStageInput(ragdoll, stepRagdoll);
        stageInputs[pipelineState.ragdollStageId] = {
          ...built.stageInput,
          ...(stageInputs[pipelineState.ragdollStageId] || {}),
        };
        if (built.ragdollBlendTargets) {
          ragdollBlendTargets = built.ragdollBlendTargets;
        }
      }

      const rawColliders = moverState?.worldColliders
        ?? moverState?.colliders
        ?? (typeof ragdoll === 'object' && ragdoll?.colliders ? ragdoll.colliders : []);
      const effectiveGroundY = moverState?.floorY !== undefined || moverState?.floorY_m !== undefined
        ? floorY
        : (typeof ragdoll === 'object' && ragdoll?.groundY !== undefined ? ragdoll.groundY : floorY);

      const gait = motion.footPlantState?.();
      const moverStateV1 = {
        position_m: Array.isArray(moverState?.position_m)
          ? moverState.position_m
          : [evaluatedPose.rootMatrix[12], evaluatedPose.rootMatrix[13], evaluatedPose.rootMatrix[14]],
        yaw_rad: Number(moverState?.yaw_rad ?? moverState?.yaw) || 0,
        speed_mps: Math.max(0, Number(moverState?.speed_mps ?? moverState?.speed) || 0),
        vy_mps: Number(moverState?.vy_mps ?? moverState?.vy) || 0,
        turnRate_radps: Number(moverState?.turnRate_radps ?? moverState?.turnRate) || 0,
        grounded: moverState?.grounded !== false,
        phase: moverState?.phase ?? 'none',
        phaseTime_s: Math.max(0, Number(moverState?.phaseTime_s) || 0),
        timeToContact_s: Math.max(0, Number(moverState?.timeToContact_s ?? moverState?.timeToContact) || 0),
        floorY_m: effectiveGroundY,
      };
      const gaitState = {
        slot: gait?.slot ?? (moverStateV1.speed_mps > 0.05 ? 'walk' : 'idle'),
        rate: Math.max(0, Number(gait?.rate) || 1.0),
        strideSpeed_mps: Math.max(0, Number(gait?.speed_mps ?? moverStateV1.speed_mps) || 0),
        supportWeight: Math.min(1, Math.max(0, Number(gait?.support_weight ?? 1.0))),
      };
      const groundQuery = moverState?.groundQuery && typeof moverState.groundQuery === 'object'
        ? moverState.groundQuery
        : {
          rootFloorY_m: effectiveGroundY,
          leftFootFloorY_m: effectiveGroundY,
          rightFootFloorY_m: effectiveGroundY,
          normal: [0, 1, 0],
          friction: 0.8,
        };

      const out = pipelineState.pipeline.step(dt, {
        pose: evaluatedPose,
        moverState: moverStateV1,
        gaitState,
        groundQuery,
        worldColliders: rawColliders,
        ...(moverState?.outerMesh ?? outerMesh ? { outerMesh: moverState?.outerMesh ?? outerMesh } : {}),
        itemContacts: moverState?.itemContacts ?? [],
        ragdollBlendTargets,
        externalImpulses: moverState?.externalImpulses ?? [],
        stageInputs,
        roleToJoint: clipSet.body?.roles ?? null,
        allowPartialRig: true,
      });

      lastDiagnostics = {
        refused: out.refused,
        reports: out.reports,
        proxyTransforms: out.proxyTransforms,
        poseSnapshot: out.poseSnapshot,
      };
      return out.completedPose;
    },

    capabilities() {
      return humanoidDriverCapabilities(
        clipSet,
        tuning,
        pipelineState ? pipelineState.pipeline.capabilities() : null,
      );
    },

    dispose() {
      if (!motion) return;
      motion.mixer.stopAllAction();
      motion.mixer.uncacheRoot(motion.mixer.getRoot());
      solvers?.setCarry(null);
      pipelineState?.pipeline.dispose();
      pipelineState = null;
      lastDiagnostics = null;
      motion = null;
      solvers = null;
      reader = null;
    },
  };
  return driver;
}
