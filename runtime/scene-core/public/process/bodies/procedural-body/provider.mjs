// Module B: Procedural parametric humanoid body provider ("osl-parametric-humanoid/0", avatar-body-provider/0).
// Synthesizes a Genus-0 closed watertight humanoid manifold, vrm-humanoid/1 skeleton, smooth 4-bone LBS weights,
// 12 canonical wear regions, ISO 18825-1 landmarks, collider proxies and dynamic scene-avatar/1 geometry.
// Zero renderer imports, zero Three.js imports, zero peer body-provider imports.

import {
  BODY_PROVIDER_SCHEMA,
  OUTER_MESH_SCHEMA,
  FITTING_BODY_SCHEMA,
  VRM_HUMANOID_ROLE_SET,
  CANONICAL_FRAME,
  composeTRS,
  multiplyMat4,
  IDENTITY_MAT4,
  invertAffineMat4,
  normalizeQuat,
  quatInverse,
  quatRotateVec3,
  round6,
  round4,
  roundVec3,
  deepFreeze,
  createSeededRng,
  sha256DigestSRI,
  validateProviderCapabilities,
  validateProvideInputAndSettings,
  buildRefusedResponse,
  attachNonEnumerableSceneBundle,
  classifyRoleWearRegion,
  buildWearRegionSummary,
  analyzeMeshTopology,
  computeVertexNormals,
  ellipseCircumference,
  buildCanonicalInitialPose,
  buildSolverRigFromSkeleton,
} from "../outer-mesh.mjs";

const PROVIDER_ID = "osl-parametric-humanoid/0";
const BODY_KIND = "procedural-body";
const SCENE_REPRESENTATION = "procedural-mesh";
const DEFAULT_HIDEABLE_REGIONS = Object.freeze(["upper", "arm_l", "arm_r", "lower", "leg_l", "leg_r", "foot_l", "foot_r"]);

export const PROCEDURAL_BODY_PRESETS = deepFreeze({
  "petite-sprinter": {
    height_m: 1.56,
    shoulder_width_m: 0.35,
    chest_circumference_m: 0.82,
    waist_circumference_m: 0.66,
    hip_circumference_m: 0.88,
    inseam_length_m: 0.71,
    arm_length_m: 0.50,
    musculature: 0.38,
    bodyMassBias: -0.35,
    subdivisionLevel: 1,
    restPoseKind: "T",
  },
  "tall-swimmer": {
    height_m: 1.92,
    shoulder_width_m: 0.49,
    chest_circumference_m: 1.08,
    waist_circumference_m: 0.79,
    hip_circumference_m: 0.98,
    inseam_length_m: 0.91,
    arm_length_m: 0.65,
    musculature: 0.85,
    bodyMassBias: 0.05,
    subdivisionLevel: 1,
    restPoseKind: "T",
  },
  "broad-powerlifter": {
    height_m: 1.76,
    shoulder_width_m: 0.47,
    chest_circumference_m: 1.18,
    waist_circumference_m: 1.04,
    hip_circumference_m: 1.14,
    inseam_length_m: 0.78,
    arm_length_m: 0.56,
    musculature: 0.75,
    bodyMassBias: 0.65,
    subdivisionLevel: 1,
    restPoseKind: "T",
  },
});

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
    procedural: "supported",
    "custom-mapped": "unavailable",
  },
  roleSets: {
    [VRM_HUMANOID_ROLE_SET]: "supported",
  },
  hidingModes: {
    "triangle-mask": "supported",
    "alpha-or-splat-cull": "supported",
    "unhideable-shell": "supported",
  },
  deterministicSeeded: "supported",
  rigidSkinPolicy: "supported",
  reasons: {
    "structures.actionforge": "Procedural generator synthesizes canonical vrm-humanoid/1 and procedural joint hierarchies directly.",
    "structures.mixamo": "Procedural generator does not emit Mixamo-prefixed bone names.",
    "structures.unreal": "Procedural generator emits canonical role names rather than UE mannequin bone names.",
    "structures.custom-mapped": "No external bone map is required for native parametric generation.",
  },
});

const PROCEDURAL_ROLES_SPEC = Object.freeze([
  ["root", null],
  ["hips", "root"],
  ["spine", "hips"],
  ["chest", "spine"],
  ["upperChest", "chest"],
  ["neck", "upperChest"],
  ["head", "neck"],
  ["leftShoulder", "upperChest"],
  ["leftUpperArm", "leftShoulder"],
  ["leftLowerArm", "leftUpperArm"],
  ["leftHand", "leftLowerArm"],
  ["rightShoulder", "upperChest"],
  ["rightUpperArm", "rightShoulder"],
  ["rightLowerArm", "rightUpperArm"],
  ["rightHand", "rightLowerArm"],
  ["leftUpperLeg", "hips"],
  ["leftLowerLeg", "leftUpperLeg"],
  ["leftFoot", "leftLowerLeg"],
  ["leftToes", "leftFoot"],
  ["rightUpperLeg", "hips"],
  ["rightLowerLeg", "rightUpperLeg"],
  ["rightFoot", "rightLowerLeg"],
  ["rightToes", "rightFoot"],
]);

function solveRadiiForCircumference(targetCircM, aspectRatioXz = 1.32) {
  // Ramanujan approximation scales linearly with uniform factor: C(k*aspect, k) = k * C(aspect, 1).
  const unitCirc = ellipseCircumference(aspectRatioXz, 1);
  const rz = Math.max(0.055, targetCircM / unitCirc);
  const rx = rz * aspectRatioXz;
  return { rx, rz };
}

/**
 * Constructs a single connected Genus-0 quad mesh humanoid by topological face extrusions
 * from one central pelvis block. Every extrusion replaces 1 oriented quad with 5 oriented quads,
 * guaranteeing 0 boundary edges and 0 duplicate half-edges before and after subdivision.
 */
function buildGenusZeroHumanoidQuadMesh(dims) {
  const vertices = [];
  const vertRoles = [];
  let quads = [];

  const addV = (p, role) => {
    const idx = vertices.length;
    vertices.push([p[0], p[1], p[2]]);
    vertRoles.push(role);
    return idx;
  };

  // Seed cube: central pelvis block around [x: -cHalf..+cHalf, y: inseamY..hipTopY, z: -pRz..+pRz].
  // Outward CCW winding when viewed from outside (+Z front, +Y up, +X left).
  const { cHalf, hipOuterX, inseamY, hipMidY, hipTopY, pRz } = dims;
  const pelvisTopX = Math.max(cHalf * 1.6, Math.min(hipOuterX * 0.86, dims.waistRx * 0.96));
  const v0 = addV([-cHalf, inseamY, pRz], "hips");  // front-bottom-right
  const v1 = addV([cHalf, inseamY, pRz], "hips");   // front-bottom-left
  const v2 = addV([pelvisTopX, hipTopY, pRz * 0.96], "hips");   // front-top-left
  const v3 = addV([-pelvisTopX, hipTopY, pRz * 0.96], "hips");  // front-top-right
  const v4 = addV([-cHalf, inseamY, -pRz], "hips"); // back-bottom-right
  const v5 = addV([cHalf, inseamY, -pRz], "hips");  // back-bottom-left
  const v6 = addV([pelvisTopX, hipTopY, -pRz * 0.96], "hips");  // back-top-left
  const v7 = addV([-pelvisTopX, hipTopY, -pRz * 0.96], "hips"); // back-top-right

  quads.push(
    { verts: [v0, v1, v2, v3], tag: "pelvis-front" },
    { verts: [v5, v4, v7, v6], tag: "pelvis-back" },
    { verts: [v3, v2, v6, v7], tag: "pelvis-top" },
    { verts: [v4, v5, v1, v0], tag: "pelvis-crotch" },
    { verts: [v1, v5, v6, v2], tag: "pelvis-left" },
    { verts: [v4, v0, v3, v7], tag: "pelvis-right" },
  );

  const extrudeQuadByTag = (tag, mapPointFn, newRole, sideTagPrefix, capTag) => {
    const qIdx = quads.findIndex((q) => q.tag === tag);
    if (qIdx < 0) throw new Error(`Missing quad tag ${tag}`);
    const [a, b, c, d] = quads[qIdx].verts;
    const ua = addV(mapPointFn(vertices[a], 0), newRole);
    const ub = addV(mapPointFn(vertices[b], 1), newRole);
    const uc = addV(mapPointFn(vertices[c], 2), newRole);
    const ud = addV(mapPointFn(vertices[d], 3), newRole);
    quads.splice(
      qIdx,
      1,
      { verts: [a, b, ub, ua], tag: `${sideTagPrefix}-s0` },
      { verts: [b, c, uc, ub], tag: `${sideTagPrefix}-s1` },
      { verts: [c, d, ud, uc], tag: `${sideTagPrefix}-s2` },
      { verts: [d, a, ua, ud], tag: `${sideTagPrefix}-s3` },
      { verts: [ua, ub, uc, ud], tag: capTag },
    );
  };

  // Extrude left (+X) and right (-X) hip blocks so left & right legs separate cleanly across the crotch.
  extrudeQuadByTag(
    "pelvis-left",
    (p) => [hipOuterX, p[1] === inseamY ? hipMidY - (hipTopY - hipMidY) * 0.85 : hipTopY * 0.985, p[2] * 0.90],
    "leftUpperLeg",
    "hip-l",
    "hip-l-outer",
  );
  // In pelvis-left [v1(bottom,+Z), v5(bottom,-Z), v6(top,-Z), v2(top,+Z)]:
  // s0 = [v1, v5, ub, ua] is the bottom (-Y) face of the left hip block!
  extrudeQuadByTag(
    "pelvis-right",
    (p) => [-hipOuterX, p[1] === inseamY ? hipMidY - (hipTopY - hipMidY) * 0.85 : hipTopY * 0.985, p[2] * 0.90],
    "rightUpperLeg",
    "hip-r",
    "hip-r-outer",
  );
  // In pelvis-right [v4(bottom,-Z), v0(bottom,+Z), v3(top,+Z), v7(top,-Z)]:
  // s0 = [v4, v0, ub, ua] is the bottom (-Y) face of the right hip block!

  // Extrude Left & Right Legs downward (thigh -> knee -> calf -> ankle -> sole), then toes forward (+Z).
  for (const side of ["l", "r"]) {
    const sign = side === "l" ? 1 : -1;
    const prefix = side === "l" ? "left" : "right";
    const legCenterX = sign * dims.legCenterX;
    const legSteps = [
      { y: dims.midThighY, rx: dims.thighR, rz: dims.thighR * 1.04, role: `${prefix}UpperLeg`, name: "thigh" },
      { y: dims.kneeY, rx: dims.kneeR, rz: dims.kneeR * 1.02, role: `${prefix}LowerLeg`, name: "knee" },
      { y: dims.midCalfY, rx: dims.calfR, rz: dims.calfR * 1.05, role: `${prefix}LowerLeg`, name: "calf" },
      { y: dims.ankleY, rx: dims.ankleR, rz: dims.ankleR * 1.08, role: `${prefix}Foot`, name: "ankle" },
      { y: 0.0, rx: dims.footHalfW, rz: dims.heelLen, role: `${prefix}Foot`, name: "heel" },
    ];
    let curCap = `hip-${side}-s0`;
    for (const st of legSteps) {
      extrudeQuadByTag(
        curCap,
        (p) => [
          legCenterX + (p[0] >= legCenterX ? st.rx : -st.rx),
          st.y,
          p[2] >= 0 ? st.rz : -st.rz,
        ],
        st.role,
        `leg-${side}-${st.name}`,
        `leg-${side}-${st.name}-cap`,
      );
      curCap = `leg-${side}-${st.name}-cap`;
    }
    // Extrude forefoot/toes forward (+Z) from the front face of the heel segment.
    // On left leg: heel-s3 is the +Z front face; on right leg: heel-s1 is the +Z front face.
    const frontQuad = quads.find((q) =>
      q.tag.startsWith(`leg-${side}-heel-s`) && q.verts.every((vi) => vertices[vi][2] > 0),
    );
    if (frontQuad) {
      extrudeQuadByTag(
        frontQuad.tag,
        (p) => [
          legCenterX + (p[0] >= legCenterX ? dims.footHalfW * 0.92 : -dims.footHalfW * 0.92),
          p[1] <= 0.001 ? 0.0 : dims.toeHeightM,
          dims.toeFrontZ,
        ],
        `${prefix}Toes`,
        `foot-${side}-toes`,
        `foot-${side}-toes-cap`,
      );
    }
  }

  // Extrude Torso upward from pelvis-top: waist -> chest -> upperChest (shoulder yoke).
  const torsoSteps = [
    { y: dims.waistY, hx: dims.waistRx, hz: dims.waistRz, role: "spine", name: "waist" },
    { y: dims.chestY, hx: dims.chestRx, hz: dims.chestRz, role: "chest", name: "chest" },
    { y: dims.shoulderTopY, hx: dims.shoulderHalfX, hz: dims.upperChestRz, role: "upperChest", name: "yoke" },
  ];
  let torsoCap = "pelvis-top";
  for (const st of torsoSteps) {
    extrudeQuadByTag(
      torsoCap,
      (p) => [p[0] >= 0 ? st.hx : -st.hx, st.y, p[2] >= 0 ? st.hz : -st.hz],
      st.role,
      `torso-${st.name}`,
      `torso-${st.name}-cap`,
    );
    torsoCap = `torso-${st.name}-cap`;
  }

  // Extrude Arms from the left (+X) and right (-X) faces of torso-yoke!
  for (const side of ["l", "r"]) {
    const sign = side === "l" ? 1 : -1;
    const prefix = side === "l" ? "left" : "right";
    const sideQuad = quads.find((q) =>
      q.tag.startsWith("torso-yoke-s") && q.verts.every((vi) => sign * vertices[vi][0] > 0),
    );
    const armDirX = Math.cos(dims.armDroopRad) * sign;
    const armDirY = -Math.sin(dims.armDroopRad);
    const perpX = Math.sin(dims.armDroopRad) * sign;
    const perpY = Math.cos(dims.armDroopRad);

    const shBase = [sign * dims.shoulderHalfX, dims.shoulderJointY, 0];
    const armSegs = [
      { dist: dims.clavicleLen, r: dims.upperArmR * 1.08, rz: dims.upperArmR, role: `${prefix}Shoulder`, name: "sh" },
      { dist: dims.clavicleLen + dims.upperArmLen * 0.52, r: dims.bicepR, rz: dims.bicepR * 0.96, role: `${prefix}UpperArm`, name: "bicep" },
      { dist: dims.clavicleLen + dims.upperArmLen, r: dims.elbowR, rz: dims.elbowR * 0.95, role: `${prefix}LowerArm`, name: "elbow" },
      { dist: dims.clavicleLen + dims.upperArmLen + dims.lowerArmLen * 0.55, r: dims.forearmR, rz: dims.forearmR * 0.92, role: `${prefix}LowerArm`, name: "forearm" },
      { dist: dims.clavicleLen + dims.upperArmLen + dims.lowerArmLen, r: dims.wristR, rz: dims.wristR * 1.15, role: `${prefix}Hand`, name: "wrist" },
      { dist: dims.clavicleLen + dims.upperArmLen + dims.lowerArmLen + dims.handLen, r: dims.handThickness, rz: dims.handHalfW, role: `${prefix}Hand`, name: "hand" },
    ];
    let armCap = sideQuad.tag;
    let prevCenterY = dims.shoulderJointY;
    for (const seg of armSegs) {
      const cx = shBase[0] + armDirX * seg.dist;
      const cy = shBase[1] + armDirY * seg.dist;
      const refY = prevCenterY;
      extrudeQuadByTag(
        armCap,
        (p) => {
          const isUpper = p[1] >= refY ? 1 : -1;
          const isFront = p[2] >= 0 ? 1 : -1;
          return [
            cx + perpX * isUpper * seg.r,
            cy + perpY * isUpper * seg.r,
            isFront * seg.rz,
          ];
        },
        seg.role,
        `arm-${side}-${seg.name}`,
        `arm-${side}-${seg.name}-cap`,
      );
      prevCenterY = cy;
      armCap = `arm-${side}-${seg.name}-cap`;
    }
  }

  // Extrude Neck + Head + Cranium from torso-yoke-cap (+Y).
  const headSteps = [
    { y: dims.neckY, hx: dims.neckR, hz: dims.neckR * 1.04, zOff: -0.008, role: "neck", name: "neck" },
    { y: dims.jawY, hx: dims.headRx * 0.86, hz: dims.headRz * 0.92, zOff: 0.010, role: "head", name: "jaw" },
    { y: dims.browY, hx: dims.headRx, hz: dims.headRz, zOff: 0.012, role: "head", name: "cranium" },
    { y: dims.crownY, hx: dims.headRx * 0.56, hz: dims.headRz * 0.60, zOff: 0.004, role: "head", name: "crown" },
  ];
  let headCap = "torso-yoke-cap";
  for (const st of headSteps) {
    extrudeQuadByTag(
      headCap,
      (p) => [p[0] >= 0 ? st.hx : -st.hx, st.y, st.zOff + (p[2] >= 0 ? st.hz : -st.hz)],
      st.role,
      `head-${st.name}`,
      `head-${st.name}-cap`,
    );
    headCap = `head-${st.name}-cap`;
  }

  return { vertices, vertRoles, quads: quads.map((q) => q.verts) };
}

/**
 * Catmull-Clark topological quad subdivision with gentle organic smoothing,
 * preserving exact closed Genus-0 manifold connectivity and role labels.
 */
function subdivideQuadManifold(baseVertices, baseRoles, baseQuads, levels) {
  let verts = baseVertices.map((v) => [...v]);
  let roles = [...baseRoles];
  let quads = baseQuads.map((q) => [...q]);

  for (let lv = 0; lv < levels; lv++) {
    const nV = verts.length;
    const nQ = quads.length;
    const facePoints = new Array(nQ);
    const faceRoles = new Array(nQ);

    for (let f = 0; f < nQ; f++) {
      const [a, b, c, d] = quads[f];
      facePoints[f] = [
        (verts[a][0] + verts[b][0] + verts[c][0] + verts[d][0]) * 0.25,
        (verts[a][1] + verts[b][1] + verts[c][1] + verts[d][1]) * 0.25,
        (verts[a][2] + verts[b][2] + verts[c][2] + verts[d][2]) * 0.25,
      ];
      faceRoles[f] = roles[a];
    }

    const edgeMap = new Map();
    const vertFaces = Array.from({ length: nV }, () => []);
    const vertNeighbors = Array.from({ length: nV }, () => new Set());

    for (let f = 0; f < nQ; f++) {
      const q = quads[f];
      for (let k = 0; k < 4; k++) {
        const u = q[k], v = q[(k + 1) % 4];
        vertFaces[u].push(f);
        vertNeighbors[u].add(v);
        vertNeighbors[v].add(u);
        const key = u < v ? `${u}:${v}` : `${v}:${u}`;
        let entry = edgeMap.get(key);
        if (!entry) {
          entry = { u: Math.min(u, v), v: Math.max(u, v), faces: [] };
          edgeMap.set(key, entry);
        }
        entry.faces.push(f);
      }
    }

    const smoothedOrig = new Array(nV);
    for (let i = 0; i < nV; i++) {
      const fList = vertFaces[i];
      const nSet = vertNeighbors[i];
      const k = fList.length;
      if (k < 3) {
        smoothedOrig[i] = [...verts[i]];
        continue;
      }
      let fx = 0, fy = 0, fz = 0;
      for (const fi of fList) {
        fx += facePoints[fi][0]; fy += facePoints[fi][1]; fz += facePoints[fi][2];
      }
      fx /= k; fy /= k; fz /= k;

      let rx = 0, ry = 0, rz = 0;
      for (const ni of nSet) {
        rx += (verts[i][0] + verts[ni][0]) * 0.5;
        ry += (verts[i][1] + verts[ni][1]) * 0.5;
        rz += (verts[i][2] + verts[ni][2]) * 0.5;
      }
      rx /= nSet.size; ry /= nSet.size; rz /= nSet.size;

      const ccX = (fx + 2 * rx + (k - 3) * verts[i][0]) / k;
      const ccY = (fy + 2 * ry + (k - 3) * verts[i][1]) / k;
      const ccZ = (fz + 2 * rz + (k - 3) * verts[i][2]) / k;
      // Blend 0.65 Catmull-Clark with 0.35 original to preserve crisp anatomical proportions.
      smoothedOrig[i] = [
        verts[i][0] * 0.35 + ccX * 0.65,
        verts[i][1] * 0.35 + ccY * 0.65,
        verts[i][2] * 0.35 + ccZ * 0.65,
      ];
    }

    const nextVerts = [...smoothedOrig];
    const nextRoles = [...roles];
    const faceVertStart = nextVerts.length;
    for (let f = 0; f < nQ; f++) {
      nextVerts.push(facePoints[f]);
      nextRoles.push(faceRoles[f]);
    }

    const edgeIdxByKey = new Map();
    for (const [key, entry] of edgeMap.entries()) {
      const { u, v, faces } = entry;
      const midX = (verts[u][0] + verts[v][0]) * 0.5;
      const midY = (verts[u][1] + verts[v][1]) * 0.5;
      const midZ = (verts[u][2] + verts[v][2]) * 0.5;
      let ex = midX, ey = midY, ez = midZ;
      if (faces.length === 2) {
        const fp0 = facePoints[faces[0]], fp1 = facePoints[faces[1]];
        const avgX = (verts[u][0] + verts[v][0] + fp0[0] + fp1[0]) * 0.25;
        const avgY = (verts[u][1] + verts[v][1] + fp0[1] + fp1[1]) * 0.25;
        const avgZ = (verts[u][2] + verts[v][2] + fp0[2] + fp1[2]) * 0.25;
        ex = midX * 0.35 + avgX * 0.65;
        ey = midY * 0.35 + avgY * 0.65;
        ez = midZ * 0.35 + avgZ * 0.65;
      }
      edgeIdxByKey.set(key, nextVerts.length);
      nextVerts.push([ex, ey, ez]);
      nextRoles.push(roles[u]);
    }

    const edgeIdx = (a, b) => edgeIdxByKey.get(a < b ? `${a}:${b}` : `${b}:${a}`);
    const nextQuads = [];
    for (let f = 0; f < nQ; f++) {
      const [v0, v1, v2, v3] = quads[f];
      const e01 = edgeIdx(v0, v1);
      const e12 = edgeIdx(v1, v2);
      const e23 = edgeIdx(v2, v3);
      const e30 = edgeIdx(v3, v0);
      const fc = faceVertStart + f;
      nextQuads.push(
        [v0, e01, fc, e30],
        [e01, v1, e12, fc],
        [fc, e12, v2, e23],
        [e30, fc, e23, v3],
      );
    }

    verts = nextVerts;
    roles = nextRoles;
    quads = nextQuads;
  }

  // Exact floor clamp & crown rescale so sole_y_m === 0.0 and maxY === targetHeight_m.
  let minY = Infinity, maxY = -Infinity;
  for (let i = 0; i < verts.length; i++) {
    if (verts[i][1] < minY) minY = verts[i][1];
    if (verts[i][1] > maxY) maxY = verts[i][1];
  }
  const triangles = [];
  for (let q = 0; q < quads.length; q++) {
    const [a, b, c, d] = quads[q];
    triangles.push([a, b, c], [a, c, d]);
  }
  return { verts, roles, triangles, minY, maxY };
}

export function createProceduralBodyProvider() {
  const capErrors = validateProviderCapabilities(CAPABILITIES);
  if (capErrors.length > 0) {
    throw new Error(`Invalid capabilities on ${PROVIDER_ID}: ${capErrors.join("; ")}`);
  }

  function provide(input, settings) {
    const reqCheck = validateProvideInputAndSettings(input, settings, BODY_KIND, CAPABILITIES);
    if (!reqCheck.ok) {
      return buildRefusedResponse(PROVIDER_ID, BODY_KIND, reqCheck.refused, reqCheck.diagnostics);
    }
    const p = input.proceduralParams;
    if (!p || typeof p !== "object") {
      return buildRefusedResponse(PROVIDER_ID, BODY_KIND, "MISSING_PROCEDURAL_PARAMS: input.proceduralParams is required");
    }

    const heightM = settings.targetHeight_m ?? p.height_m;
    if (!(heightM >= 0.5 && heightM <= 3.0)) {
      return buildRefusedResponse(PROVIDER_ID, BODY_KIND, `INVALID_HEIGHT: height_m (${String(heightM)}) outside [0.5, 3.0] m`);
    }
    const reqMeasures = [
      ["shoulder_width_m", p.shoulder_width_m],
      ["chest_circumference_m", p.chest_circumference_m],
      ["waist_circumference_m", p.waist_circumference_m],
      ["hip_circumference_m", p.hip_circumference_m],
      ["inseam_length_m", p.inseam_length_m],
      ["arm_length_m", p.arm_length_m],
    ];
    for (const [k, v] of reqMeasures) {
      if (!(typeof v === "number" && Number.isFinite(v) && v > 0)) {
        return buildRefusedResponse(PROVIDER_ID, BODY_KIND, `INVALID_PARAM: proceduralParams.${k} must be > 0`);
      }
    }
    if (!Number.isInteger(p.subdivisionLevel) || p.subdivisionLevel < 0 || p.subdivisionLevel > 4) {
      return buildRefusedResponse(PROVIDER_ID, BODY_KIND, `INVALID_SUBDIVISION: subdivisionLevel (${String(p.subdivisionLevel)}) outside [0, 4]`);
    }
    const musculature = p.musculature ?? 0.5;
    const bodyMassBias = p.bodyMassBias ?? 0.0;
    if (musculature < 0 || musculature > 1 || bodyMassBias < -1 || bodyMassBias > 1) {
      return buildRefusedResponse(PROVIDER_ID, BODY_KIND, "INVALID_PARAM: musculature must be in [0,1] and bodyMassBias in [-1,1]");
    }
    const restPoseKind = p.restPoseKind ?? "T";
    if (!["T", "A", "standing-neutral"].includes(restPoseKind)) {
      return buildRefusedResponse(PROVIDER_ID, BODY_KIND, `INVALID_REST_POSE: unknown restPoseKind "${String(restPoseKind)}"`);
    }
    if (p.inseam_length_m >= heightM * 0.72 || p.inseam_length_m <= 0.15 * heightM) {
      return buildRefusedResponse(PROVIDER_ID, BODY_KIND, `IMPOSSIBLE_PROPORTIONS: inseam_length_m (${p.inseam_length_m}) incompatible with height_m (${heightM})`);
    }

    const rng = createSeededRng(settings.seed);
    const microJitter = (rng() - 0.5) * 1e-5;

    const scaleRatio = heightM / p.height_m;
    const shoulderW = p.shoulder_width_m * scaleRatio;
    const chestCirc = p.chest_circumference_m * scaleRatio;
    const waistCirc = p.waist_circumference_m * scaleRatio;
    const hipCirc = p.hip_circumference_m * scaleRatio;
    const inseamM = p.inseam_length_m * scaleRatio;
    const armLenM = p.arm_length_m * scaleRatio;

    const massScale = 1 + 0.16 * bodyMassBias;
    const muscleScale = 1 + 0.14 * (musculature - 0.5);

    const chestRadii = solveRadiiForCircumference(chestCirc, 1.38 + 0.08 * musculature);
    const waistRadii = solveRadiiForCircumference(waistCirc, 1.28);
    const hipRadii = solveRadiiForCircumference(hipCirc, 1.34);

    const hipMidY = inseamM + 0.075 * heightM;
    const hipTopY = hipMidY + 0.045 * heightM;
    const cervicaleY = heightM * 0.845;
    const waistY = hipMidY + (cervicaleY - hipMidY) * 0.40;
    const chestY = hipMidY + (cervicaleY - hipMidY) * 0.75;
    const shoulderJointY = cervicaleY - 0.032 * heightM;
    const shoulderTopY = cervicaleY - 0.008 * heightM;
    const neckY = cervicaleY + 0.025 * heightM;
    const headBaseY = cervicaleY + 0.048 * heightM;
    const jawY = headBaseY + 0.018 * heightM;
    const browY = headBaseY + 0.068 * heightM;

    const shoulderHalfX = Math.max(chestRadii.rx * 0.92, shoulderW * 0.5);
    const hipOuterX = Math.max(0.11, hipRadii.rx);
    const cHalf = Math.max(0.028, Math.min(0.052, hipOuterX * 0.26));
    const legCenterX = (cHalf + hipOuterX) * 0.5;

    const armDroopRad = restPoseKind === "T" ? 0 : (restPoseKind === "A" ? (36 * Math.PI) / 180 : (68 * Math.PI) / 180);
    const clavicleLen = Math.max(0.03, shoulderW * 0.08);
    const upperArmLen = armLenM * 0.48;
    const lowerArmLen = armLenM * 0.42;
    const handLen = Math.max(0.11, armLenM * 0.24);

    const ankleY = Math.max(0.055, 0.045 * heightM);
    const kneeY = ankleY + (inseamM - ankleY) * 0.52;
    const midThighY = kneeY + (inseamM - kneeY) * 0.55;
    const midCalfY = ankleY + (kneeY - ankleY) * 0.56;

    const dims = {
      cHalf,
      hipOuterX,
      legCenterX,
      inseamY: inseamM,
      hipMidY,
      hipTopY,
      pRz: hipRadii.rz,
      midThighY,
      kneeY,
      midCalfY,
      ankleY,
      thighR: Math.max(0.052, Math.min((hipOuterX - cHalf) * 0.49, 0.078 * massScale * muscleScale)),
      kneeR: 0.050 * Math.sqrt(massScale),
      calfR: 0.054 * massScale * muscleScale,
      ankleR: 0.038 * Math.sqrt(massScale),
      footHalfW: 0.046,
      heelLen: 0.062,
      toeFrontZ: 0.145 * (heightM / 1.75),
      toeHeightM: 0.036,
      waistY,
      waistRx: waistRadii.rx,
      waistRz: waistRadii.rz,
      chestY,
      chestRx: chestRadii.rx,
      chestRz: chestRadii.rz,
      shoulderTopY,
      shoulderJointY,
      shoulderHalfX,
      upperChestRz: chestRadii.rz * 0.92,
      armDroopRad,
      clavicleLen,
      upperArmLen,
      lowerArmLen,
      handLen,
      upperArmR: 0.048 * massScale * muscleScale,
      bicepR: 0.052 * massScale * (0.92 + 0.26 * musculature),
      elbowR: 0.040 * Math.sqrt(massScale),
      forearmR: 0.042 * massScale * (0.94 + 0.18 * musculature),
      wristR: 0.029,
      handThickness: 0.020,
      handHalfW: 0.042,
      neckY,
      neckR: 0.052 * (0.95 + 0.12 * musculature),
      jawY,
      browY,
      crownY: heightM + microJitter,
      headRx: 0.078 * (heightM / 1.75),
      headRz: 0.094 * (heightM / 1.75),
    };

    const baseMesh = buildGenusZeroHumanoidQuadMesh(dims);
    const subdiv = subdivideQuadManifold(baseMesh.vertices, baseMesh.vertRoles, baseMesh.quads, p.subdivisionLevel);
    const rawSpanY = subdiv.maxY - subdiv.minY;
    const yScale = heightM / rawSpanY;

    const positions = subdiv.verts.map(([x, y, z]) => [
      round6(x),
      round6(Math.max(0, (y - subdiv.minY) * yScale)),
      round6(z),
    ]);
    // Guarantee exact crown height_m and exact sole_y_m = 0.0.
    let idxMinY = 0, idxMaxY = 0;
    for (let i = 1; i < positions.length; i++) {
      if (positions[i][1] < positions[idxMinY][1]) idxMinY = i;
      if (positions[i][1] > positions[idxMaxY][1]) idxMaxY = i;
    }
    positions[idxMinY][1] = 0;
    positions[idxMaxY][1] = round6(heightM);

    const triangles = subdiv.triangles;
    const normals = computeVertexNormals(positions, triangles);

    // Build canonical vrm-humanoid/1 skeleton (23 joints).
    const armCos = Math.cos(armDroopRad);
    const armSin = Math.sin(armDroopRad);
    const lShX = shoulderHalfX * 0.62;
    const lUpX = shoulderHalfX + clavicleLen * armCos;
    const lUpY = shoulderJointY - clavicleLen * armSin;
    const lLoX = lUpX + upperArmLen * armCos;
    const lLoY = lUpY - upperArmLen * armSin;
    const lHdX = lLoX + lowerArmLen * armCos;
    const lHdY = lLoY - lowerArmLen * armSin;

    const roleWorldPos = {
      root: [0, 0, 0],
      hips: [0, round6(hipMidY), 0],
      spine: [0, round6(waistY), 0],
      chest: [0, round6(chestY), 0],
      upperChest: [0, round6(shoulderJointY - 0.02 * heightM), 0],
      neck: [0, round6(cervicaleY), 0],
      head: [0, round6(headBaseY), 0],
      leftShoulder: [round6(lShX), round6(shoulderJointY), 0],
      leftUpperArm: [round6(lUpX), round6(lUpY), 0],
      leftLowerArm: [round6(lLoX), round6(lLoY), 0],
      leftHand: [round6(lHdX), round6(lHdY), 0],
      rightShoulder: [round6(-lShX), round6(shoulderJointY), 0],
      rightUpperArm: [round6(-lUpX), round6(lUpY), 0],
      rightLowerArm: [round6(-lLoX), round6(lLoY), 0],
      rightHand: [round6(-lHdX), round6(lHdY), 0],
      leftUpperLeg: [round6(legCenterX), round6(hipMidY - 0.02 * heightM), 0],
      leftLowerLeg: [round6(legCenterX), round6(kneeY), 0],
      leftFoot: [round6(legCenterX), round6(ankleY), 0],
      leftToes: [round6(legCenterX), round6(0.018), round6(dims.toeFrontZ * 0.72)],
      rightUpperLeg: [round6(-legCenterX), round6(hipMidY - 0.02 * heightM), 0],
      rightLowerLeg: [round6(-legCenterX), round6(kneeY), 0],
      rightFoot: [round6(-legCenterX), round6(ankleY), 0],
      rightToes: [round6(-legCenterX), round6(0.018), round6(dims.toeFrontZ * 0.72)],
    };

    const jointIds = PROCEDURAL_ROLES_SPEC.map(([r]) => r);
    const parentJointIds = PROCEDURAL_ROLES_SPEC.map(([, pr]) => pr);
    const roleIndexMap = new Map(jointIds.map((r, i) => [r, i]));
    const roleMap = Object.fromEntries(jointIds.map((r) => [r, r]));

    const worldMatrices = jointIds.map((r) => composeTRS(roleWorldPos[r], [0, 0, 0, 1], [1, 1, 1]));
    const inverseBindMatrices = worldMatrices.map((m) => invertAffineMat4(m).map(round6));
    const bindLocalMatrices = jointIds.map((r, i) => {
      const pr = parentJointIds[i];
      if (pr === null) return [...worldMatrices[i]];
      const pIdx = roleIndexMap.get(pr);
      return multiplyMat4(inverseBindMatrices[pIdx], worldMatrices[i]).map(round6);
    });

    const roles = {};
    for (let i = 0; i < jointIds.length; i++) {
      const r = jointIds[i];
      roles[r] = {
        jointIndex: i,
        parentRole: parentJointIds[i],
        restPosition_m: [...roleWorldPos[r]],
        restRotation: [0, 0, 0, 1],
        restWorldMatrix: [...worldMatrices[i]],
        inverseBindMatrix: [...inverseBindMatrices[i]],
      };
    }

    // Smooth 4-bone inverse-distance LBS skinning across anatomical skeleton segments (avoids rigid plates!).
    const skinSegments = jointIds
      .map((r, i) => ({ role: r, idx: i, pIdx: parentJointIds[i] ? roleIndexMap.get(parentJointIds[i]) : -1 }))
      .filter((s) => s.role !== "root");

    const joints0 = new Array(positions.length);
    const weights0 = new Array(positions.length);
    const perVertexRegion = new Array(positions.length);
    let upperArmCount = 0;
    let upperArmRigidCount = 0;

    for (let v = 0; v < positions.length; v++) {
      const pt = positions[v];
      const tagRole = subdiv.roles[v];
      const primaryIdx = roleIndexMap.get(tagRole) ?? 1;

      // Score candidate joints on the same side (never blend left leg onto right leg!).
      const ptSide = tagRole.startsWith("left") ? "l" : (tagRole.startsWith("right") ? "r" : "c");
      const scored = [];
      for (const seg of skinSegments) {
        const segSide = seg.role.startsWith("left") ? "l" : (seg.role.startsWith("right") ? "r" : "c");
        if (ptSide !== "c" && segSide !== "c" && ptSide !== segSide) continue;
        const jPos = roleWorldPos[seg.role];
        const d = Math.hypot(pt[0] - jPos[0], pt[1] - jPos[1], pt[2] - jPos[2]);
        const affinity = (seg.idx === primaryIdx ? 1.65 : 1.0) / Math.pow(Math.max(0.035, d), 2.4);
        scored.push([seg.idx, affinity]);
      }
      scored.sort((a, b) => b[1] - a[1]);
      const top4 = scored.slice(0, 4);
      while (top4.length < 4) top4.push([0, 0]);
      const sumW = top4.reduce((acc, [, w]) => acc + w, 0) || 1;
      const w0 = round6(top4[0][1] / sumW);
      const w1 = round6(top4[1][1] / sumW);
      const w2 = round6(top4[2][1] / sumW);
      const w3 = Math.max(0, round6(1 - (w0 + w1 + w2)));

      joints0[v] = [top4[0][0], top4[1][0], top4[2][0], top4[3][0]];
      weights0[v] = [w0, w1, w2, w3];

      const domRole = jointIds[top4[0][0]];
      const region = classifyRoleWearRegion(domRole, pt, roleWorldPos.head);
      perVertexRegion[v] = region;
      if (region === "upper" || region === "arm_l" || region === "arm_r") {
        upperArmCount += 1;
        if (Math.max(w0, w1, w2, w3) > 0.99) upperArmRigidCount += 1;
      }
    }

    const rigidPlateShare = upperArmCount > 0 ? round4(upperArmRigidCount / upperArmCount) : 0;
    const topoInfo = analyzeMeshTopology(positions, triangles);
    const { wearRegionAssignment, triangleRegions } = buildWearRegionSummary(perVertexRegion, triangles);

    const colliderProxies = [
      {
        id: "proc-pelvis-obb",
        role: "hips",
        frame: "role-rest-aligned",
        wearRegions: ["lower"],
        shape: "obb",
        center_m: [0, 0, 0],
        halfExtents_m: roundVec3([hipOuterX, 0.08 * heightM, hipRadii.rz]),
        rotation: [0, 0, 0, 1],
        min_m: roundVec3([-hipOuterX, -0.08 * heightM, -hipRadii.rz]),
        max_m: roundVec3([hipOuterX, 0.08 * heightM, hipRadii.rz]),
        margin_m: 0.006,
      },
      {
        id: "proc-torso-capsule",
        role: "spine",
        frame: "role-rest-aligned",
        wearRegions: ["upper", "lower"],
        shape: "capsule",
        start_m: [0, round6(hipMidY - waistY), 0],
        end_m: [0, round6(shoulderTopY - waistY), 0],
        a_m: [0, round6(hipMidY - waistY), 0],
        b_m: [0, round6(shoulderTopY - waistY), 0],
        radius_m: round4(Math.max(chestRadii.rz, waistRadii.rz) * 1.05),
        margin_m: 0.012,
      },
      {
        id: "proc-head-sphere",
        role: "head",
        frame: "role-rest-aligned",
        wearRegions: ["head", "face"],
        shape: "sphere",
        center_m: [0, round6((heightM - headBaseY) * 0.52), 0.008],
        radius_m: round4(Math.max(dims.headRx, dims.headRz)),
        margin_m: 0.005,
      },
      {
        id: "proc-arm-l-capsule",
        role: "leftUpperArm",
        frame: "role-rest-aligned",
        wearRegions: ["arm_l"],
        shape: "capsule",
        start_m: [0, 0, 0],
        end_m: roundVec3([lHdX - lUpX, lHdY - lUpY, 0]),
        a_m: [0, 0, 0],
        b_m: roundVec3([lHdX - lUpX, lHdY - lUpY, 0]),
        radius_m: round4(dims.bicepR),
        margin_m: 0.005,
      },
      {
        id: "proc-arm-r-capsule",
        role: "rightUpperArm",
        frame: "role-rest-aligned",
        wearRegions: ["arm_r"],
        shape: "capsule",
        start_m: [0, 0, 0],
        end_m: roundVec3([-(lHdX - lUpX), lHdY - lUpY, 0]),
        a_m: [0, 0, 0],
        b_m: roundVec3([-(lHdX - lUpX), lHdY - lUpY, 0]),
        radius_m: round4(dims.bicepR),
        margin_m: 0.005,
      },
      {
        id: "proc-leg-l-capsule",
        role: "leftUpperLeg",
        frame: "role-rest-aligned",
        wearRegions: ["lower", "leg_l"],
        shape: "capsule",
        start_m: [0, 0, 0],
        end_m: [0, round6(ankleY - roleWorldPos.leftUpperLeg[1]), 0],
        a_m: [0, 0, 0],
        b_m: [0, round6(ankleY - roleWorldPos.leftUpperLeg[1]), 0],
        radius_m: round4(dims.thighR),
        margin_m: 0.005,
      },
      {
        id: "proc-leg-r-capsule",
        role: "rightUpperLeg",
        frame: "role-rest-aligned",
        wearRegions: ["lower", "leg_r"],
        shape: "capsule",
        start_m: [0, 0, 0],
        end_m: [0, round6(ankleY - roleWorldPos.rightUpperLeg[1]), 0],
        a_m: [0, 0, 0],
        b_m: [0, round6(ankleY - roleWorldPos.rightUpperLeg[1]), 0],
        radius_m: round4(dims.thighR),
        margin_m: 0.005,
      },
    ];

    const hidingMode = settings.preferredHidingMode ?? "triangle-mask";
    const hideableRegions = hidingMode === "unhideable-shell"
      ? []
      : DEFAULT_HIDEABLE_REGIONS.filter((r) => wearRegionAssignment.regionsPresent.includes(r));

    const avatarSlug = input.avatarId;
    const outerMesh = {
      schema: OUTER_MESH_SCHEMA,
      outerMeshId: `${avatarSlug}-outer-0`,
      avatarId: avatarSlug,
      bodyKind: BODY_KIND,
      roleSet: VRM_HUMANOID_ROLE_SET,
      structure: "procedural",
      restPoseKind,
      frame: {
        handedness: CANONICAL_FRAME.handedness,
        up: CANONICAL_FRAME.up,
        forward: CANONICAL_FRAME.forward,
        left: CANONICAL_FRAME.left,
        origin_m: [...CANONICAL_FRAME.origin_m],
        units: { ...CANONICAL_FRAME.units },
      },
      topology: {
        kind: "watertight-manifold",
        vertexCount: topoInfo.vertexCount,
        triangleCount: topoInfo.triangleCount,
        openBoundaryLoops: 0,
        surfaceDigestSRI: topoInfo.surfaceDigestSRI,
      },
      geometry: {
        encoding: "inline",
        positions_m: positions,
        normals,
        triangles,
      },
      wearRegionAssignment,
      binding: {
        skinningKind: "linear-blend-skinning",
        influencesPerVertex: 4,
        rigidPlateShare,
        joints0,
        weights0,
        roles,
      },
      colliderProxies,
      landmarks: {
        cervicale_m: [0, round4(cervicaleY), round6(-dims.neckR)],
        acromion_l_m: roundVec3(roleWorldPos.leftUpperArm),
        acromion_r_m: roundVec3(roleWorldPos.rightUpperArm),
        chest_girth_plane_y_m: round4(chestY),
        waist_girth_plane_y_m: round4(waistY),
        hip_girth_plane_y_m: round4(hipMidY),
        inseam_y_m: round4(inseamM),
        wrist_l_m: roundVec3(roleWorldPos.leftHand),
        wrist_r_m: roundVec3(roleWorldPos.rightHand),
        ankle_l_m: roundVec3(roleWorldPos.leftFoot),
        ankle_r_m: roundVec3(roleWorldPos.rightFoot),
        sole_y_m: 0,
        measures_m: {
          height_m: round4(heightM),
          shoulder_width_m: round4(shoulderW),
          chest_circumference_m: round4(chestCirc),
          waist_circumference_m: round4(waistCirc),
          hip_circumference_m: round4(hipCirc),
          inseam_length_m: round4(inseamM),
          arm_length_m: round4(armLenM),
          neck_circumference_m: round4(2 * Math.PI * dims.neckR),
        },
      },
      bodyHiding: {
        hidingMode,
        hideableRegions,
        minClearance_m: 0.003,
      },
    };

    // Build Scene dynamic procedural-mesh assets (`dynamic: true`, `dynamicBind: true`, relative morph target).
    const flatPos = new Array(3 * positions.length);
    const flatNorm = new Array(3 * normals.length);
    const flatMorphPos = new Array(3 * positions.length);
    const flatMorphNorm = new Array(3 * positions.length).fill(0);
    const flatJoints = new Array(4 * joints0.length);
    const flatWeights = new Array(4 * weights0.length);
    const flatIndices = new Array(3 * triangles.length);

    for (let v = 0; v < positions.length; v++) {
      flatPos[3 * v] = positions[v][0];
      flatPos[3 * v + 1] = positions[v][1];
      flatPos[3 * v + 2] = positions[v][2];
      flatNorm[3 * v] = normals[v][0];
      flatNorm[3 * v + 1] = normals[v][1];
      flatNorm[3 * v + 2] = normals[v][2];
      const radialTone = (perVertexRegion[v] === "upper" || perVertexRegion[v] === "arm_l" || perVertexRegion[v] === "arm_r") ? 0.012 : 0.004;
      flatMorphPos[3 * v] = round6(normals[v][0] * radialTone);
      flatMorphPos[3 * v + 1] = round6(normals[v][1] * radialTone * 0.25);
      flatMorphPos[3 * v + 2] = round6(normals[v][2] * radialTone);
      for (let k = 0; k < 4; k++) {
        flatJoints[4 * v + k] = joints0[v][k];
        flatWeights[4 * v + k] = weights0[v][k];
      }
    }
    for (let t = 0; t < triangles.length; t++) {
      flatIndices[3 * t] = triangles[t][0];
      flatIndices[3 * t + 1] = triangles[t][1];
      flatIndices[3 * t + 2] = triangles[t][2];
    }

    const generatedMeshKey = `procedural/${avatarSlug}/mesh-0`;
    const skeletonKey = `skel-${avatarSlug}`;
    const matKey = `mat-${avatarSlug}-skin`;
    const skeletonAsset = {
      type: "skeleton",
      roleSet: VRM_HUMANOID_ROLE_SET,
      structure: "procedural",
      dynamicBind: true,
      jointFrame: "nearest-mapped-parent-or-holder",
      matrixOrder: "column-major",
      units: "metres",
      jointIds,
      parentJointIds,
      roleMap,
      bindLocalMatrices,
      inverseBindMatrices,
    };
    const geomAsset = {
      type: "mesh",
      dynamic: true,
      mode: 4,
      attributes: {
        POSITION: flatPos,
        NORMAL: flatNorm,
        JOINTS_0: flatJoints,
        WEIGHTS_0: flatWeights,
      },
      indices: flatIndices,
      triangleRegions,
      morphTargets: [{ name: "athleticTone", POSITION: flatMorphPos, NORMAL: flatMorphNorm }],
      morphWeights: [round4(musculature * 0.5)],
    };
    const matAsset = {
      model: "pbr",
      colorSpace: "linear",
      baseColorFactor: [0.68, 0.75, 0.86, 1.0],
      metallicFactor: 0.08,
      roughnessFactor: 0.56,
      emissiveFactor: [0.01, 0.02, 0.04],
      doubleSided: false,
      alphaMode: "OPAQUE",
    };

    const initialPose = buildCanonicalInitialPose(jointIds, parentJointIds, bindLocalMatrices, avatarSlug);
    const entity = {
      id: `avatar-${avatarSlug}`,
      name: avatarSlug,
      parent: null,
      transform: { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
      components: {
        skin: {
          representation: SCENE_REPRESENTATION,
          bodyKind: BODY_KIND,
          skeleton: skeletonKey,
          pose: initialPose,
          meshes: [
            {
              slotId: "body-base",
              role: "body",
              wearOrder: 0,
              primitives: [{ geometry: generatedMeshKey, material: matKey }],
            },
          ],
        },
      },
    };

    const fullBodyRecord = {
      schema: FITTING_BODY_SCHEMA,
      id: avatarSlug,
      roleSet: VRM_HUMANOID_ROLE_SET,
      rig: {
        structure: "procedural",
        role_source: "procedural-generator",
        bones: jointIds.length,
        facing_yaw_rad: 0,
        drawn_scale: 1,
        natural_height_m: round4(p.height_m),
        missing_roles: [],
        rest_pose_kind: restPoseKind,
      },
      roles: roleMap,
      measures: {
        ...outerMesh.landmarks.measures_m,
        hips_height_m: round4(hipMidY - ankleY),
        standing_hips_height_m: round4(hipMidY),
      },
    };
    const bodyJsonText = JSON.stringify(fullBodyRecord);
    const bodyDigestSRI = sha256DigestSRI(bodyJsonText);
    const bindMatricesDigestSRI = sha256DigestSRI(JSON.stringify(inverseBindMatrices));
    const outputDigestSRI = sha256DigestSRI(JSON.stringify(outerMesh));

    const sceneBundle = {
      representation: SCENE_REPRESENTATION,
      bodyKind: BODY_KIND,
      skeletonKey,
      generatedMeshKey,
      materialKey: matKey,
      entity,
      initialPose,
      solverRig: buildSolverRigFromSkeleton(skeletonAsset),
      fullBodyRecord,
      assets: {
        skeletons: { [skeletonKey]: skeletonAsset },
        geometries: { [generatedMeshKey]: geomAsset },
        materials: { [matKey]: matAsset },
        textures: {},
        images: {},
        splats: {},
      },
    };

    const response = {
      status: "ok",
      sceneRepresentation: SCENE_REPRESENTATION,
      bodyRecord: {
        schema: FITTING_BODY_SCHEMA,
        id: avatarSlug,
        roleSet: VRM_HUMANOID_ROLE_SET,
        structure: "procedural",
        height_m: round4(heightM),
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
        generatedMeshKey,
        dynamicGeometry: true,
        vertexCount: topoInfo.vertexCount,
        triangleCount: topoInfo.triangleCount,
        skinJointCount: jointIds.length,
        bindMatricesDigestSRI,
      },
      report: {
        contract: BODY_PROVIDER_SCHEMA,
        providerId: PROVIDER_ID,
        bodyKind: BODY_KIND,
        sceneRepresentation: SCENE_REPRESENTATION,
        seed: settings.seed,
        naturalHeight_m: round4(p.height_m),
        outputHeight_m: round4(heightM),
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
    presets: PROCEDURAL_BODY_PRESETS,
    capabilities: () => CAPABILITIES,
    provide,
    provideSceneAvatar(input, settings) {
      const result = provide(input, settings);
      return result.status === "ok"
        ? deepFreeze({ status: "ok", providerResult: result, outerMesh: result.outerMesh, ...result.sceneAvatar })
        : result;
    },
  });
}
