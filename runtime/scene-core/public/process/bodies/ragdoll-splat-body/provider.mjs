// Module C: Articulated rag-doll physics + 3D Gaussian splat body provider ("osl-ragdoll-splat-provider/0").
// Couples 15 articulated rigid-body rag-doll segments and 14 joint constraints with a KHR_gaussian_splatting
// avatar splat asset ("rigid-proxies" / "cage-deform" / "joint-weights") and emits a closed "proxy-cage"
// avatar-outer-mesh/0 surface so clothing solvers and IK/rag-doll collision read it identically.
// Zero renderer imports, zero Three.js imports, zero peer body-provider imports.

import {
  BODY_PROVIDER_SCHEMA,
  OUTER_MESH_SCHEMA,
  FITTING_BODY_SCHEMA,
  VRM_HUMANOID_ROLE_SET,
  CANONICAL_FRAME,
  composeTRS,
  multiplyMat4,
  invertAffineMat4,
  round6,
  round4,
  roundVec3,
  deepFreeze,
  createSeededRng,
  sha256DigestSRI,
  validateProviderCapabilities,
  validateProvideInputAndSettings,
  validateFileRef,
  buildRefusedResponse,
  attachNonEnumerableSceneBundle,
  buildWearRegionSummary,
  analyzeMeshTopology,
  computeVertexNormals,
  ellipseCircumference,
  buildCanonicalInitialPose,
  buildSolverRigFromSkeleton,
} from "../outer-mesh.mjs";

const PROVIDER_ID = "osl-ragdoll-splat-provider/0";
const BODY_KIND = "ragdoll-splat-body";
const SCENE_REPRESENTATION = "articulated-splat";
const SUPPORTED_SPLAT_FORMATS = Object.freeze(["3dgs-ply", "spz", "ksplat", "gltf-khr-gaussian-splatting"]);
const SUPPORTED_BINDING_KINDS = Object.freeze([
  "rigid-bone-gaussians",
  "cage-deformed-gaussians",
  "joint-weights",
  "rigid-proxies",
  "cage-deform",
]);
const DEFAULT_HIDEABLE_REGIONS = Object.freeze(["upper", "arm_l", "arm_r", "lower", "leg_l", "leg_r"]);

const CAPABILITIES = deepFreeze({
  contract: BODY_PROVIDER_SCHEMA,
  providerId: PROVIDER_ID,
  bodyKind: BODY_KIND,
  sceneRepresentation: SCENE_REPRESENTATION,
  structures: {
    actionforge: "unavailable",
    mixamo: "unavailable",
    unreal: "unavailable",
    vrm: "supported",
    procedural: "limited",
    "custom-mapped": "supported",
  },
  roleSets: {
    [VRM_HUMANOID_ROLE_SET]: "supported",
  },
  hidingModes: {
    "triangle-mask": "unavailable",
    "alpha-or-splat-cull": "supported",
    "unhideable-shell": "supported",
  },
  deterministicSeeded: "supported",
  rigidSkinPolicy: "supported",
  reasons: {
    "structures.actionforge": "Rag-doll splat rigs map rigid bodies directly to vrm-humanoid/1 or custom-mapped segments.",
    "structures.mixamo": "Mixamo joint naming is not used by rigid-body splat captures.",
    "structures.unreal": "Unreal mannequin bone naming is not used by rigid-body splat captures.",
    "structures.procedural": "Supported only when paired with a synthesized proxy cage matching the splat capture bounds.",
    "hidingModes.triangle-mask": "Visual body is a 3D Gaussian splat cloud rather than a rendered triangle mesh; use alpha-or-splat-cull.",
  },
});

function buildArticulatedRagdollSegments(heightM, totalMassKg) {
  const s = heightM / 1.74;
  // 15 articulated rigid bodies covering all 15 REQUIRED_ROLES + 14 parent-child rag-doll joint links.
  const segments = [
    {
      proxyId: "proxy-hips", role: "hips", parentRole: null, region: "lower",
      jointPos: [0, 0.90 * s, 0], a: [0, 0.84 * s, 0], b: [0, 0.99 * s, 0],
      rx: 0.148 * s, rz: 0.108 * s, massShare: 0.16, rings: 7, perRing: 16,
      color: [0.22, 0.28, 0.42], splatScale: [0.044 * s, 0.038 * s, 0.038 * s],
      colliderShape: "obb", coneLimitDeg: 0,
    },
    {
      proxyId: "proxy-spine", role: "spine", parentRole: "hips", region: "upper",
      jointPos: [0, 1.02 * s, 0], a: [0, 1.01 * s, 0], b: [0, 1.44 * s, 0],
      rx: 0.162 * s, rz: 0.114 * s, massShare: 0.26, rings: 11, perRing: 18,
      color: [0.14, 0.56, 0.80], splatScale: [0.048 * s, 0.044 * s, 0.042 * s],
      colliderShape: "obb", coneLimitDeg: 45,
    },
    {
      proxyId: "proxy-head", role: "head", parentRole: "spine", region: "head",
      jointPos: [0, 1.50 * s, 0], a: [0, 1.51 * s, 0.008 * s], b: [0, 1.74 * s, 0.008 * s],
      rx: 0.094 * s, rz: 0.102 * s, massShare: 0.08, rings: 8, perRing: 16,
      color: [0.88, 0.68, 0.55], splatScale: [0.036 * s, 0.036 * s, 0.036 * s],
      colliderShape: "sphere", coneLimitDeg: 50,
    },
    {
      proxyId: "proxy-uarm-l", role: "leftUpperArm", parentRole: "spine", region: "arm_l",
      jointPos: [0.20 * s, 1.40 * s, 0], a: [0.20 * s, 1.40 * s, 0], b: [0.45 * s, 1.40 * s, 0],
      rx: 0.052 * s, rz: 0.050 * s, massShare: 0.035, rings: 7, perRing: 12,
      color: [0.18, 0.64, 0.86], splatScale: [0.040 * s, 0.030 * s, 0.030 * s],
      colliderShape: "capsule", coneLimitDeg: 95,
    },
    {
      proxyId: "proxy-larm-l", role: "leftLowerArm", parentRole: "leftUpperArm", region: "arm_l",
      jointPos: [0.47 * s, 1.40 * s, 0], a: [0.47 * s, 1.40 * s, 0], b: [0.69 * s, 1.40 * s, 0],
      rx: 0.043 * s, rz: 0.041 * s, massShare: 0.025, rings: 7, perRing: 11,
      color: [0.86, 0.66, 0.53], splatScale: [0.038 * s, 0.027 * s, 0.027 * s],
      colliderShape: "capsule", coneLimitDeg: 80,
    },
    {
      proxyId: "proxy-hand-l", role: "leftHand", parentRole: "leftLowerArm", region: "hand_l",
      jointPos: [0.71 * s, 1.40 * s, 0], a: [0.71 * s, 1.40 * s, 0], b: [0.80 * s, 1.40 * s, 0],
      rx: 0.036 * s, rz: 0.026 * s, massShare: 0.01, rings: 4, perRing: 9,
      color: [0.88, 0.68, 0.55], splatScale: [0.030 * s, 0.022 * s, 0.026 * s],
      colliderShape: "capsule", coneLimitDeg: 55,
    },
    {
      proxyId: "proxy-uarm-r", role: "rightUpperArm", parentRole: "spine", region: "arm_r",
      jointPos: [-0.20 * s, 1.40 * s, 0], a: [-0.20 * s, 1.40 * s, 0], b: [-0.45 * s, 1.40 * s, 0],
      rx: 0.052 * s, rz: 0.050 * s, massShare: 0.035, rings: 7, perRing: 12,
      color: [0.18, 0.64, 0.86], splatScale: [0.040 * s, 0.030 * s, 0.030 * s],
      colliderShape: "capsule", coneLimitDeg: 95,
    },
    {
      proxyId: "proxy-larm-r", role: "rightLowerArm", parentRole: "rightUpperArm", region: "arm_r",
      jointPos: [-0.47 * s, 1.40 * s, 0], a: [-0.47 * s, 1.40 * s, 0], b: [-0.69 * s, 1.40 * s, 0],
      rx: 0.043 * s, rz: 0.041 * s, massShare: 0.025, rings: 7, perRing: 11,
      color: [0.86, 0.66, 0.53], splatScale: [0.038 * s, 0.027 * s, 0.027 * s],
      colliderShape: "capsule", coneLimitDeg: 80,
    },
    {
      proxyId: "proxy-hand-r", role: "rightHand", parentRole: "rightLowerArm", region: "hand_r",
      jointPos: [-0.71 * s, 1.40 * s, 0], a: [-0.71 * s, 1.40 * s, 0], b: [-0.80 * s, 1.40 * s, 0],
      rx: 0.036 * s, rz: 0.026 * s, massShare: 0.01, rings: 4, perRing: 9,
      color: [0.88, 0.68, 0.55], splatScale: [0.030 * s, 0.022 * s, 0.026 * s],
      colliderShape: "capsule", coneLimitDeg: 55,
    },
    {
      proxyId: "proxy-uleg-l", role: "leftUpperLeg", parentRole: "hips", region: "lower",
      jointPos: [0.098 * s, 0.86 * s, 0], a: [0.098 * s, 0.86 * s, 0], b: [0.098 * s, 0.48 * s, 0],
      rx: 0.074 * s, rz: 0.074 * s, massShare: 0.10, rings: 8, perRing: 13,
      color: [0.25, 0.32, 0.46], splatScale: [0.036 * s, 0.046 * s, 0.036 * s],
      colliderShape: "capsule", coneLimitDeg: 95,
    },
    {
      proxyId: "proxy-lleg-l", role: "leftLowerLeg", parentRole: "leftUpperLeg", region: "leg_l",
      jointPos: [0.098 * s, 0.46 * s, 0], a: [0.098 * s, 0.46 * s, 0], b: [0.098 * s, 0.09 * s, 0],
      rx: 0.056 * s, rz: 0.056 * s, massShare: 0.06, rings: 8, perRing: 12,
      color: [0.28, 0.36, 0.52], splatScale: [0.033 * s, 0.044 * s, 0.033 * s],
      colliderShape: "capsule", coneLimitDeg: 85,
    },
    {
      proxyId: "proxy-foot-l", role: "leftFoot", parentRole: "leftLowerLeg", region: "foot_l",
      jointPos: [0.098 * s, 0.06 * s, 0], a: [0.098 * s, 0.035 * s, -0.03 * s], b: [0.098 * s, 0.028 * s, 0.13 * s],
      rx: 0.046 * s, rz: 0.034 * s, massShare: 0.02, rings: 5, perRing: 9,
      color: [0.78, 0.82, 0.90], splatScale: [0.032 * s, 0.026 * s, 0.040 * s],
      colliderShape: "capsule", coneLimitDeg: 50,
    },
    {
      proxyId: "proxy-uleg-r", role: "rightUpperLeg", parentRole: "hips", region: "lower",
      jointPos: [-0.098 * s, 0.86 * s, 0], a: [-0.098 * s, 0.86 * s, 0], b: [-0.098 * s, 0.48 * s, 0],
      rx: 0.074 * s, rz: 0.074 * s, massShare: 0.10, rings: 8, perRing: 13,
      color: [0.25, 0.32, 0.46], splatScale: [0.036 * s, 0.046 * s, 0.036 * s],
      colliderShape: "capsule", coneLimitDeg: 95,
    },
    {
      proxyId: "proxy-lleg-r", role: "rightLowerLeg", parentRole: "rightUpperLeg", region: "leg_r",
      jointPos: [-0.098 * s, 0.46 * s, 0], a: [-0.098 * s, 0.46 * s, 0], b: [-0.098 * s, 0.09 * s, 0],
      rx: 0.056 * s, rz: 0.056 * s, massShare: 0.06, rings: 8, perRing: 12,
      color: [0.28, 0.36, 0.52], splatScale: [0.033 * s, 0.044 * s, 0.033 * s],
      colliderShape: "capsule", coneLimitDeg: 85,
    },
    {
      proxyId: "proxy-foot-r", role: "rightFoot", parentRole: "rightLowerLeg", region: "foot_r",
      jointPos: [-0.098 * s, 0.06 * s, 0], a: [-0.098 * s, 0.035 * s, -0.03 * s], b: [-0.098 * s, 0.028 * s, 0.13 * s],
      rx: 0.046 * s, rz: 0.034 * s, massShare: 0.02, rings: 5, perRing: 9,
      color: [0.78, 0.82, 0.90], splatScale: [0.032 * s, 0.026 * s, 0.040 * s],
      colliderShape: "capsule", coneLimitDeg: 50,
    },
  ];

  return segments.map((seg, index) => ({
    ...seg,
    index,
    jointPos: roundVec3(seg.jointPos),
    a: roundVec3(seg.a),
    b: roundVec3(seg.b),
    mass_kg: round4(totalMassKg * seg.massShare),
  }));
}

/**
 * Builds a closed manifold proxy-cage outer shell around the 15 articulated rag-doll segments.
 * Each segment emits an 8-sided capped prism envelope (18 vertices, 32 manifold triangles)
 * slightly inflated (+4 mm) outside the Gaussian splat shell so clothing solvers collide cleanly.
 */
function buildClosedProxyCageShell(segments, heightM) {
  const positions = [];
  const triangles = [];
  const segmentRolePerVertex = [];
  const perVertexRegion = [];
  const sides = 8;
  const shellInflate = 1.04;
  let blendSeamVertices = 0;

  for (const seg of segments) {
    const dx = seg.b[0] - seg.a[0];
    const dy = seg.b[1] - seg.a[1];
    const dz = seg.b[2] - seg.a[2];
    const horizontalX = Math.abs(dx) > Math.abs(dy) && Math.abs(dx) > Math.abs(dz);
    const horizontalZ = Math.abs(dz) > Math.abs(dy) && Math.abs(dz) > Math.abs(dx);

    const rx = seg.rx * shellInflate;
    const rz = seg.rz * shellInflate;
    const rings = 3;
    const baseVert = positions.length;

    const pushVert = (pt, ringIdx) => {
      const clampedY = seg.role === "leftFoot" || seg.role === "rightFoot"
        ? (ringIdx === 0 && pt[1] < 0.01 ? 0 : Math.max(0, pt[1]))
        : Math.max(0, pt[1]);
      const p = [round6(pt[0]), round6(clampedY), round6(pt[2])];
      positions.push(p);
      segmentRolePerVertex.push(seg.role);
      if (seg.role === "head" && p[2] > seg.a[2] + 0.02 && p[1] < seg.b[1] - 0.04 * (heightM / 1.74)) {
        perVertexRegion.push("face");
      } else {
        perVertexRegion.push(seg.region);
      }
      if (ringIdx === 0 && seg.parentRole !== null) blendSeamVertices += 1;
    };

    // Start cap pole
    pushVert(seg.a, 0);
    // Rings along segment axis (oriented so outward normal points away from axis)
    const signFlip = horizontalX ? (dx < 0 ? -1 : 1) : (horizontalZ ? (dz < 0 ? -1 : 1) : (dy < 0 ? -1 : 1));
    for (let r = 0; r < rings; r++) {
      const t = (r + 0.5) / rings;
      const taper = seg.role === "head" ? Math.sin(Math.PI * (0.18 + 0.64 * t)) : (1 - 0.12 * t);
      const cx = seg.a[0] + dx * t;
      const cy = seg.a[1] + dy * t;
      const cz = seg.a[2] + dz * t;
      for (let k = 0; k < sides; k++) {
        const th = signFlip * (2 * Math.PI * k) / sides;
        const ct = Math.cos(th), st = Math.sin(th);
        if (horizontalX) pushVert([cx, cy + ct * rx * taper, cz + st * rz * taper], r);
        else if (horizontalZ) pushVert([cx + ct * rx * taper, cy + st * rz * taper, cz], r);
        else pushVert([cx + ct * rx * taper, cy, cz - st * rz * taper], r);
      }
    }
    // End cap pole
    const endPoleIdx = positions.length;
    pushVert(seg.role === "head" ? [seg.b[0], heightM, seg.b[2]] : seg.b, rings);

    // Start cap fan: [poleA, r0_k1, r0_k0]
    for (let k = 0; k < sides; k++) {
      const k2 = (k + 1) % sides;
      triangles.push([baseVert, baseVert + 1 + k2, baseVert + 1 + k]);
    }
    // Side bands
    for (let r = 0; r < rings - 1; r++) {
      const r0 = baseVert + 1 + r * sides;
      const r1 = baseVert + 1 + (r + 1) * sides;
      for (let k = 0; k < sides; k++) {
        const k2 = (k + 1) % sides;
        triangles.push(
          [r0 + k, r0 + k2, r1 + k2],
          [r0 + k, r1 + k2, r1 + k],
        );
      }
    }
    // End cap fan: [poleB, last_k0, last_k1]
    const lastRing = baseVert + 1 + (rings - 1) * sides;
    for (let k = 0; k < sides; k++) {
      const k2 = (k + 1) % sides;
      triangles.push([endPoleIdx, lastRing + k, lastRing + k2]);
    }
  }

  // Ensure at least one vertex rests cleanly on floor y = 0.0.
  let minIdx = 0;
  for (let i = 1; i < positions.length; i++) {
    if (positions[i][1] < positions[minIdx][1]) minIdx = i;
  }
  positions[minIdx][1] = 0;

  return { positions, triangles, segmentRolePerVertex, perVertexRegion, blendSeamVertices };
}

function synthesizeGaussianSplatCloud(segments, heightM, seed) {
  const rng = createSeededRng(seed);
  const POSITION = [];
  const ROTATION = [];
  const SCALE = [];
  const OPACITY = [];
  const SH_0 = [];
  const PROXY_INDEX = [];
  const splatRegions = [];

  for (let pIdx = 0; pIdx < segments.length; pIdx++) {
    const seg = segments[pIdx];
    const dx = seg.b[0] - seg.a[0];
    const dy = seg.b[1] - seg.a[1];
    const dz = seg.b[2] - seg.a[2];
    const horizontalX = Math.abs(dx) > Math.abs(dy) && Math.abs(dx) > Math.abs(dz);
    const horizontalZ = Math.abs(dz) > Math.abs(dy) && Math.abs(dz) > Math.abs(dx);

    for (let r = 0; r < seg.rings; r++) {
      const t = seg.rings === 1 ? 0.5 : r / (seg.rings - 1);
      const taper = seg.role === "head" ? Math.sin(Math.PI * (0.15 + 0.72 * t)) : (1 - 0.16 * t);
      const cx = seg.a[0] + dx * t;
      const cy = seg.a[1] + dy * t;
      const cz = seg.a[2] + dz * t;
      for (let k = 0; k < seg.perRing; k++) {
        const jitterAngle = (rng() - 0.5) * 0.08;
        const th = (2 * Math.PI * k) / seg.perRing + r * 0.27 + jitterAngle;
        const ct = Math.cos(th), st = Math.sin(th);
        let px, py, pz;
        if (horizontalX) {
          px = cx; py = cy + ct * seg.rx * taper; pz = cz + st * seg.rz * taper;
        } else if (horizontalZ) {
          px = cx + ct * seg.rx * taper; py = cy + st * seg.rz * taper; pz = cz;
        } else {
          px = cx + ct * seg.rx * taper; py = cy; pz = cz + st * seg.rz * taper;
        }
        py = Math.max(0.01, py);
        const shade = 0.78 + 0.22 * (0.5 + 0.5 * st) + (t - 0.5) * 0.07;
        POSITION.push(round6(px), round6(py), round6(pz));
        ROTATION.push(0, 0, 0, 1);
        SCALE.push(round6(seg.splatScale[0]), round6(seg.splatScale[1]), round6(seg.splatScale[2]));
        OPACITY.push(0.92);
        const isFace = seg.role === "head" && pz > seg.a[2] + 0.025 * (heightM / 1.74) && py < seg.b[1] - 0.04 * (heightM / 1.74);
        const cBase = isFace ? [0.92, 0.72, 0.59] : seg.color;
        SH_0.push(
          round6(Math.min(1, cBase[0] * shade)),
          round6(Math.min(1, cBase[1] * shade)),
          round6(Math.min(1, cBase[2] * shade)),
        );
        PROXY_INDEX.push(pIdx);
        splatRegions.push(isFace ? "face" : seg.region);
      }
    }
  }

  return {
    count: OPACITY.length,
    POSITION,
    ROTATION,
    SCALE,
    OPACITY,
    SH_0,
    PROXY_INDEX,
    splatRegions,
  };
}

export function createRagdollSplatBodyProvider() {
  const capErrors = validateProviderCapabilities(CAPABILITIES);
  if (capErrors.length > 0) {
    throw new Error(`Invalid capabilities on ${PROVIDER_ID}: ${capErrors.join("; ")}`);
  }

  function provide(input, settings, resources = {}) {
    const reqCheck = validateProvideInputAndSettings(input, settings, BODY_KIND, CAPABILITIES);
    if (!reqCheck.ok) {
      return buildRefusedResponse(PROVIDER_ID, BODY_KIND, reqCheck.refused, reqCheck.diagnostics);
    }
    const src = input.ragdollSplatSource;
    if (!src || typeof src !== "object") {
      return buildRefusedResponse(PROVIDER_ID, BODY_KIND, "MISSING_RAGDOLL_SPLAT_SOURCE: input.ragdollSplatSource is required");
    }
    const refErrors = [
      ...validateFileRef(src.splatAssetRef, "input.ragdollSplatSource.splatAssetRef"),
      ...validateFileRef(src.ragdollRigRef, "input.ragdollSplatSource.ragdollRigRef"),
      ...(src.proxyCageRef ? validateFileRef(src.proxyCageRef, "input.ragdollSplatSource.proxyCageRef") : []),
    ];
    if (refErrors.length > 0) {
      return buildRefusedResponse(PROVIDER_ID, BODY_KIND, `INVALID_SOURCE_REF: ${refErrors[0]}`, refErrors);
    }
    if (!SUPPORTED_SPLAT_FORMATS.includes(src.splatFormat)) {
      return buildRefusedResponse(PROVIDER_ID, BODY_KIND, `UNSUPPORTED_SPLAT_FORMAT: "${String(src.splatFormat)}"`);
    }
    if (!SUPPORTED_BINDING_KINDS.includes(src.bindingKind)) {
      return buildRefusedResponse(PROVIDER_ID, BODY_KIND, `UNSUPPORTED_BINDING_KIND: "${String(src.bindingKind)}"`);
    }
    if (src.totalMass_kg !== undefined && (!(typeof src.totalMass_kg === "number") || !Number.isFinite(src.totalMass_kg) || src.totalMass_kg <= 0)) {
      return buildRefusedResponse(PROVIDER_ID, BODY_KIND, `INVALID_MASS: totalMass_kg (${String(src.totalMass_kg)}) must be > 0`);
    }

    const naturalHeightM = resources?.naturalHeight_m ?? 1.74;
    const outputHeightM = settings.targetHeight_m ?? naturalHeightM;
    const totalMassKg = src.totalMass_kg ?? 72.0;
    const avatarSlug = input.avatarId;

    const segments = buildArticulatedRagdollSegments(outputHeightM, totalMassKg);
    const ragdollBodiesCount = segments.length;
    const ragdollJointsCount = segments.filter((seg) => seg.parentRole !== null).length;

    const jointIds = segments.map((s) => s.role);
    const parentJointIds = segments.map((s) => s.parentRole);
    const roleIndexMap = new Map(jointIds.map((r, i) => [r, i]));
    const roleMap = Object.fromEntries(jointIds.map((r) => [r, r]));

    const worldMatrices = segments.map((s) => composeTRS(s.jointPos, [0, 0, 0, 1], [1, 1, 1]));
    const inverseBindMatrices = worldMatrices.map((m) => invertAffineMat4(m).map(round6));
    const bindLocalMatrices = segments.map((s, i) => {
      if (s.parentRole === null) return [...worldMatrices[i]];
      const pIdx = roleIndexMap.get(s.parentRole);
      return multiplyMat4(inverseBindMatrices[pIdx], worldMatrices[i]).map(round6);
    });

    const roles = {};
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      roles[seg.role] = {
        jointIndex: i,
        parentRole: seg.parentRole,
        restPosition_m: [...seg.jointPos],
        restRotation: [0, 0, 0, 1],
        restWorldMatrix: [...worldMatrices[i]],
        inverseBindMatrix: [...inverseBindMatrices[i]],
      };
    }

    // Closed proxy-cage outer shell (avatar-outer-mesh/0)
    const cage = buildClosedProxyCageShell(segments, outputHeightM);
    const cageNormals = computeVertexNormals(cage.positions, cage.triangles);
    const topoInfo = analyzeMeshTopology(cage.positions, cage.triangles);
    const { wearRegionAssignment, triangleRegions } = buildWearRegionSummary(cage.perVertexRegion, cage.triangles);

    const colliderProxies = segments.map((seg) => {
      const jp = seg.jointPos;
      if (seg.colliderShape === "obb") {
        const cx = (seg.a[0] + seg.b[0]) * 0.5 - jp[0];
        const cy = (seg.a[1] + seg.b[1]) * 0.5 - jp[1];
        const cz = (seg.a[2] + seg.b[2]) * 0.5 - jp[2];
        const hy = Math.max(0.06, Math.abs(seg.b[1] - seg.a[1]) * 0.5);
        return {
          id: `ragdoll-${seg.proxyId}`,
          role: seg.role,
          frame: "role-rest-aligned",
          wearRegions: [seg.region],
          shape: "obb",
          center_m: roundVec3([cx, cy, cz]),
          halfExtents_m: roundVec3([seg.rx, hy, seg.rz]),
          rotation: [0, 0, 0, 1],
          min_m: roundVec3([cx - seg.rx, cy - hy, cz - seg.rz]),
          max_m: roundVec3([cx + seg.rx, cy + hy, cz + seg.rz]),
          margin_m: 0.006,
        };
      }
      if (seg.colliderShape === "sphere") {
        const cy = (seg.a[1] + seg.b[1]) * 0.5 - jp[1];
        return {
          id: `ragdoll-${seg.proxyId}`,
          role: seg.role,
          frame: "role-rest-aligned",
          wearRegions: ["head", "face"],
          shape: "sphere",
          center_m: roundVec3([0, cy, seg.a[2] - jp[2]]),
          radius_m: round4(Math.max(seg.rx, seg.rz)),
          margin_m: 0.005,
        };
      }
      const startLocal = roundVec3([seg.a[0] - jp[0], seg.a[1] - jp[1], seg.a[2] - jp[2]]);
      const endLocal = roundVec3([seg.b[0] - jp[0], seg.b[1] - jp[1], seg.b[2] - jp[2]]);
      return {
        id: `ragdoll-${seg.proxyId}`,
        role: seg.role,
        frame: "role-rest-aligned",
        wearRegions: [seg.region],
        shape: "capsule",
        start_m: startLocal,
        end_m: endLocal,
        a_m: startLocal,
        b_m: endLocal,
        radius_m: round4(Math.max(seg.rx, seg.rz)),
        margin_m: 0.005,
      };
    });

    const scaleS = outputHeightM / 1.74;
    const hipsSeg = segments[0], spineSeg = segments[1], headSeg = segments[2];
    const uArmL = segments[3], handL = segments[5], uArmR = segments[6], handR = segments[8];
    const uLegL = segments[9], footL = segments[11], footR = segments[14];

    const cervicaleY = round4(1.46 * scaleS);
    const chestPlaneY = round4(1.26 * scaleS);
    const waistPlaneY = round4(1.05 * scaleS);
    const hipPlaneY = round4(0.90 * scaleS);
    const inseamY = round4(0.79 * scaleS);

    const hidingMode = settings.preferredHidingMode ?? "alpha-or-splat-cull";
    const hideableRegions = hidingMode === "unhideable-shell"
      ? []
      : DEFAULT_HIDEABLE_REGIONS.filter((r) => wearRegionAssignment.regionsPresent.includes(r));

    const proxyCageMeshKey = `splat/${avatarSlug}/proxy-cage-0`;
    const outerMesh = {
      schema: OUTER_MESH_SCHEMA,
      outerMeshId: `${avatarSlug}-cage-0`,
      avatarId: avatarSlug,
      bodyKind: BODY_KIND,
      roleSet: VRM_HUMANOID_ROLE_SET,
      structure: "custom-mapped",
      restPoseKind: "T",
      frame: {
        handedness: CANONICAL_FRAME.handedness,
        up: CANONICAL_FRAME.up,
        forward: CANONICAL_FRAME.forward,
        left: CANONICAL_FRAME.left,
        origin_m: [...CANONICAL_FRAME.origin_m],
        units: { ...CANONICAL_FRAME.units },
      },
      topology: {
        kind: "proxy-cage",
        vertexCount: topoInfo.vertexCount,
        triangleCount: topoInfo.triangleCount,
        openBoundaryLoops: topoInfo.openBoundaryLoops,
        surfaceDigestSRI: topoInfo.surfaceDigestSRI,
      },
      geometry: {
        encoding: "inline",
        positions_m: cage.positions,
        normals: cageNormals,
        triangles: cage.triangles,
      },
      wearRegionAssignment,
      binding: {
        skinningKind: "rigid-segment-binding",
        blendSeamVertices: cage.blendSeamVertices,
        segmentRolePerVertex: cage.segmentRolePerVertex,
        roles,
      },
      colliderProxies,
      landmarks: {
        cervicale_m: [0, cervicaleY, round6(-0.055 * scaleS)],
        acromion_l_m: [...uArmL.jointPos],
        acromion_r_m: [...uArmR.jointPos],
        chest_girth_plane_y_m: chestPlaneY,
        waist_girth_plane_y_m: waistPlaneY,
        hip_girth_plane_y_m: hipPlaneY,
        inseam_y_m: inseamY,
        wrist_l_m: [...handL.jointPos],
        wrist_r_m: [...handR.jointPos],
        ankle_l_m: [...footL.jointPos],
        ankle_r_m: [...footR.jointPos],
        sole_y_m: 0,
        measures_m: {
          height_m: round4(outputHeightM),
          shoulder_width_m: round4(Math.abs(uArmL.jointPos[0] - uArmR.jointPos[0])),
          chest_circumference_m: round4(ellipseCircumference(spineSeg.rx, spineSeg.rz)),
          waist_circumference_m: round4(ellipseCircumference(spineSeg.rx * 0.84, spineSeg.rz * 0.84)),
          hip_circumference_m: round4(ellipseCircumference(hipsSeg.rx, hipsSeg.rz)),
          inseam_length_m: inseamY,
          arm_length_m: round4(Math.abs(handL.jointPos[0] - uArmL.jointPos[0])),
        },
      },
      bodyHiding: {
        hidingMode,
        hideableRegions,
        minClearance_m: 0.004,
      },
    };

    // Synthesize or adopt KHR_gaussian_splatting payload bound to the 15 rigid proxies.
    const splatCloud = resources?.splatCloud ?? synthesizeGaussianSplatCloud(segments, outputHeightM, settings.seed);
    const proxyIds = segments.map((s) => s.proxyId);
    const proxyRoles = Object.fromEntries(segments.map((s) => [s.proxyId, s.role]));
    const proxyRestInverseMatrices = segments.map((s) => invertAffineMat4(composeTRS(s.jointPos, [0, 0, 0, 1], [1, 1, 1])).map(round6));
    const restProxyTransforms = Object.fromEntries(
      segments.map((s, idx) => [
        s.proxyId,
        {
          role: s.role,
          position_m: [...s.jointPos],
          rotation: [0, 0, 0, 1],
          scale: [1, 1, 1],
          localOrHolderMatrix: [...worldMatrices[idx]],
        },
      ]),
    );

    // Map provider bindingKind to scene-avatar/1 binding.mode.
    const sceneBindingMode = (src.bindingKind === "joint-weights")
      ? "joint-weights"
      : ((src.bindingKind === "cage-deform" || src.bindingKind === "cage-deformed-gaussians")
        ? "cage-deform"
        : "rigid-proxies");

    const skeletonKey = `skel-${avatarSlug}`;
    const splatAssetKey = `splat-${avatarSlug}`;

    let splatBinding;
    let skeletonOrProxy;
    if (sceneBindingMode === "joint-weights") {
      const J0 = new Array(4 * splatCloud.count).fill(0);
      const W0 = new Array(4 * splatCloud.count).fill(0);
      for (let i = 0; i < splatCloud.count; i++) {
        J0[4 * i] = splatCloud.PROXY_INDEX[i];
        W0[4 * i] = 1;
      }
      splatBinding = { mode: "joint-weights", skeleton: skeletonKey, JOINTS_0: J0, WEIGHTS_0: W0 };
      skeletonOrProxy = { kind: "skeleton", skeleton: skeletonKey };
    } else if (sceneBindingMode === "cage-deform") {
      // Bind each Gaussian splat to the 4 nearest cage vertices of its rigid segment.
      const CAGE_INDICES = new Array(4 * splatCloud.count);
      const CAGE_WEIGHTS = new Array(4 * splatCloud.count);
      for (let sIdx = 0; sIdx < splatCloud.count; sIdx++) {
        const segRole = segments[splatCloud.PROXY_INDEX[sIdx]].role;
        const sx = splatCloud.POSITION[3 * sIdx], sy = splatCloud.POSITION[3 * sIdx + 1], sz = splatCloud.POSITION[3 * sIdx + 2];
        const near = [];
        for (let cv = 0; cv < cage.positions.length; cv++) {
          if (cage.segmentRolePerVertex[cv] !== segRole) continue;
          const cp = cage.positions[cv];
          const d = Math.hypot(sx - cp[0], sy - cp[1], sz - cp[2]);
          near.push([cv, 1 / Math.max(0.01, d * d)]);
        }
        near.sort((a, b) => b[1] - a[1]);
        const top4 = near.slice(0, 4);
        const wSum = top4.reduce((acc, [, w]) => acc + w, 0) || 1;
        for (let k = 0; k < 4; k++) {
          CAGE_INDICES[4 * sIdx + k] = top4[k]?.[0] ?? 0;
          CAGE_WEIGHTS[4 * sIdx + k] = round6((top4[k]?.[1] ?? 0) / wSum);
        }
      }
      splatBinding = {
        mode: "cage-deform",
        cageGeometry: proxyCageMeshKey,
        weightsPerSplat: 4,
        CAGE_INDICES,
        CAGE_WEIGHTS,
      };
      skeletonOrProxy = { kind: "cage", cageGeometry: proxyCageMeshKey };
    } else {
      splatBinding = {
        mode: "rigid-proxies",
        proxyIds,
        proxyRoles,
        PROXY_INDEX: splatCloud.PROXY_INDEX,
        proxyRestInverseMatrices,
      };
      skeletonOrProxy = { kind: "proxy-set", proxyIds };
    }

    const splatAsset = {
      type: "splat",
      kernel: "ellipse",
      colorSpace: "lin_rec709_display",
      scaleSpace: "linear",
      sortingMethod: "cameraDistance",
      count: splatCloud.count,
      splatRegions: splatCloud.splatRegions,
      attributes: {
        POSITION: splatCloud.POSITION,
        ROTATION: splatCloud.ROTATION,
        SCALE: splatCloud.SCALE,
        OPACITY: splatCloud.OPACITY,
        SH_0: splatCloud.SH_0,
      },
      binding: splatBinding,
    };

    // Cage mesh asset for optional wireframe visualization and cage-deform mode.
    const flatCagePos = new Array(3 * cage.positions.length);
    const flatCageNorm = new Array(3 * cageNormals.length);
    const flatCageJoints = new Array(4 * cage.positions.length).fill(0);
    const flatCageWeights = new Array(4 * cage.positions.length).fill(0);
    const flatCageIndices = new Array(3 * cage.triangles.length);
    for (let v = 0; v < cage.positions.length; v++) {
      flatCagePos[3 * v] = cage.positions[v][0];
      flatCagePos[3 * v + 1] = cage.positions[v][1];
      flatCagePos[3 * v + 2] = cage.positions[v][2];
      flatCageNorm[3 * v] = cageNormals[v][0];
      flatCageNorm[3 * v + 1] = cageNormals[v][1];
      flatCageNorm[3 * v + 2] = cageNormals[v][2];
      flatCageJoints[4 * v] = roleIndexMap.get(cage.segmentRolePerVertex[v]) ?? 0;
      flatCageWeights[4 * v] = 1;
    }
    for (let t = 0; t < cage.triangles.length; t++) {
      flatCageIndices[3 * t] = cage.triangles[t][0];
      flatCageIndices[3 * t + 1] = cage.triangles[t][1];
      flatCageIndices[3 * t + 2] = cage.triangles[t][2];
    }
    const cageGeomAsset = {
      type: "mesh",
      dynamic: true,
      mode: 4,
      attributes: {
        POSITION: flatCagePos,
        NORMAL: flatCageNorm,
        JOINTS_0: flatCageJoints,
        WEIGHTS_0: flatCageWeights,
      },
      indices: flatCageIndices,
      triangleRegions,
    };

    const skeletonAsset = {
      type: "skeleton",
      roleSet: VRM_HUMANOID_ROLE_SET,
      structure: "custom-mapped",
      dynamicBind: false,
      jointFrame: "nearest-mapped-parent-or-holder",
      matrixOrder: "column-major",
      units: "metres",
      jointIds,
      parentJointIds,
      roleMap,
      bindLocalMatrices,
      inverseBindMatrices,
    };

    const initialPose = buildCanonicalInitialPose(jointIds, parentJointIds, bindLocalMatrices, avatarSlug, restProxyTransforms);
    const entity = {
      id: `avatar-${avatarSlug}`,
      name: avatarSlug,
      parent: null,
      transform: { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
      components: {
        splat: {
          representation: SCENE_REPRESENTATION,
          bodyKind: BODY_KIND,
          asset: splatAssetKey,
          skeletonOrProxy,
          pose: initialPose,
        },
      },
    };

    const ragdollRigSpec = {
      totalMass_kg: round4(totalMassKg),
      bodies: segments.map((s) => ({
        proxyId: s.proxyId,
        role: s.role,
        parentRole: s.parentRole,
        mass_kg: s.mass_kg,
        coneLimit_deg: s.coneLimitDeg,
        restJoint_m: [...s.jointPos],
      })),
      solverOptions: {
        proxyRoles,
        linkMass_kg: round4(totalMassKg / ragdollBodiesCount),
        substeps: 4,
        constraintIterations: 6,
      },
    };

    const fullBodyRecord = {
      schema: FITTING_BODY_SCHEMA,
      id: avatarSlug,
      roleSet: VRM_HUMANOID_ROLE_SET,
      rig: {
        structure: "custom-mapped",
        role_source: "ragdoll-splat-segments",
        bones: ragdollBodiesCount,
        facing_yaw_rad: 0,
        drawn_scale: round6(outputHeightM / naturalHeightM),
        natural_height_m: round4(naturalHeightM),
        missing_roles: [],
        rest_pose_kind: "T",
      },
      roles: roleMap,
      measures: {
        ...outerMesh.landmarks.measures_m,
        hips_height_m: round4(hipsSeg.jointPos[1] - footL.jointPos[1]),
        standing_hips_height_m: round4(hipsSeg.jointPos[1]),
      },
      ragdoll: {
        totalMass_kg: ragdollRigSpec.totalMass_kg,
        bodiesCount: ragdollBodiesCount,
        jointsCount: ragdollJointsCount,
      },
    };
    const bodyJsonText = JSON.stringify(fullBodyRecord);
    const bodyDigestSRI = sha256DigestSRI(bodyJsonText);
    const outputDigestSRI = sha256DigestSRI(JSON.stringify(outerMesh));

    const sceneBundle = {
      representation: SCENE_REPRESENTATION,
      bodyKind: BODY_KIND,
      skeletonKey,
      splatAssetKey,
      proxyCageMeshKey,
      entity,
      initialPose,
      solverRig: buildSolverRigFromSkeleton(skeletonAsset),
      ragdoll: ragdollRigSpec,
      fullBodyRecord,
      assets: {
        skeletons: { [skeletonKey]: skeletonAsset },
        geometries: { [proxyCageMeshKey]: cageGeomAsset },
        materials: {},
        textures: {},
        images: {},
        splats: { [splatAssetKey]: splatAsset },
      },
    };

    const response = {
      status: "ok",
      sceneRepresentation: SCENE_REPRESENTATION,
      bodyRecord: {
        schema: FITTING_BODY_SCHEMA,
        id: avatarSlug,
        roleSet: VRM_HUMANOID_ROLE_SET,
        structure: "custom-mapped",
        height_m: round4(outputHeightM),
        fileRef: {
          uri: `memory://bodies/${avatarSlug}.body.json`,
          digestSRI: bodyDigestSRI,
          mediaType: "application/json",
          bytes: bodyJsonText.length,
        },
      },
      outerMesh,
      assets: {
        representation: SCENE_REPRESENTATION,
        splatAssetRef: {
          uri: src.splatAssetRef.uri,
          digestSRI: src.splatAssetRef.digestSRI,
          mediaType: src.splatAssetRef.mediaType,
          ...(src.splatAssetRef.bytes !== undefined ? { bytes: src.splatAssetRef.bytes } : {}),
        },
        splatCount: splatCloud.count,
        bindingKind: src.bindingKind,
        ragdollBodiesCount,
        ragdollJointsCount,
        proxyCageMeshKey,
      },
      report: {
        contract: BODY_PROVIDER_SCHEMA,
        providerId: PROVIDER_ID,
        bodyKind: BODY_KIND,
        sceneRepresentation: SCENE_REPRESENTATION,
        seed: settings.seed,
        naturalHeight_m: round4(naturalHeightM),
        outputHeight_m: round4(outputHeightM),
        settledToBindPose: true,
        maxSettle_deg: 0,
        maxSettle_m: 0,
        outputDigestSRI,
        warnings: [],
      },
    };

    return attachNonEnumerableSceneBundle(response, sceneBundle);
  }

  return Object.freeze({
    contract: BODY_PROVIDER_SCHEMA,
    providerId: PROVIDER_ID,
    bodyKind: BODY_KIND,
    capabilities: () => CAPABILITIES,
    provide,
    provideSceneAvatar(input, settings, resources = {}) {
      const result = provide(input, settings, resources);
      return result.status === "ok"
        ? deepFreeze({ status: "ok", providerResult: result, outerMesh: result.outerMesh, ...result.sceneAvatar })
        : result;
    },
  });
}
