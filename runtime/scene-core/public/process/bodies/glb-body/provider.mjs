// Module A: Pre-rendered GLB/VRM body provider ("osl-glb-body-provider/0", avatar-body-provider/0).
// Wraps canonical rig detection, bind-pose settling, canonical +Y/+Z/+X floor alignment, osl-fitting-body/1
// measurement, outer-shell extraction, 12-region wear assignment, collider proxies and scene-avatar/1 output.
// Zero renderer imports, zero Three.js imports, zero peer body-provider imports.

import { decomposeMatrix } from "../../../core/matrix.mjs";
import { REQUIRED_ROLES, ROLE_ORDER, detectRig } from "../../rig/roles.mjs";
import {
  BODY_PROVIDER_SCHEMA,
  OUTER_MESH_SCHEMA,
  FITTING_BODY_SCHEMA,
  VRM_HUMANOID_ROLE_SET,
  CANONICAL_FRAME,
  WEAR_REGIONS,
  composeTRS,
  decomposeTRS,
  multiplyMat4,
  transformPoint,
  IDENTITY_MAT4,
  invertAffineMat4,
  normalizeQuat,
  quatInverse,
  quatRotateVec3,
  quatAngleDeg,
  normalizeVec3,
  round6,
  round4,
  roundVec3,
  deepFreeze,
  sha256Hex,
  sha256DigestSRI,
  validateProviderCapabilities,
  validateProvideInputAndSettings,
  validateFileRef,
  buildRefusedResponse,
  attachNonEnumerableSceneBundle,
  classifyRoleWearRegion,
  buildWearRegionSummary,
  analyzeMeshTopology,
  ellipseCircumference,
  buildCanonicalInitialPose,
  buildSolverRigFromSkeleton,
} from "../outer-mesh.mjs";

const PROVIDER_ID = "osl-glb-body-provider/0";
const BODY_KIND = "glb-body";
const SCENE_REPRESENTATION = "skinned-mesh";

const GLB_MAGIC = 0x46546c67;
const GLB_JSON_CHUNK = 0x4e4f534a;
const GLB_BIN_CHUNK = 0x004e4942;
const COMPONENT_SIZES = Object.freeze({ 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 });
const TYPE_COUNTS = Object.freeze({ SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 });
const NORMALIZE_DIV = Object.freeze({ 5120: 127, 5121: 255, 5122: 32767, 5123: 65535 });
const DEFAULT_HIDEABLE_REGIONS = Object.freeze(["upper", "arm_l", "arm_r", "lower", "leg_l", "leg_r", "foot_l", "foot_r"]);

const CAPABILITIES = deepFreeze({
  contract: BODY_PROVIDER_SCHEMA,
  providerId: PROVIDER_ID,
  bodyKind: BODY_KIND,
  sceneRepresentation: SCENE_REPRESENTATION,
  structures: {
    actionforge: "supported",
    mixamo: "supported",
    unreal: "supported",
    vrm: "supported",
    procedural: "unavailable",
    "custom-mapped": "supported",
  },
  roleSets: {
    [VRM_HUMANOID_ROLE_SET]: "supported",
  },
  hidingModes: {
    "triangle-mask": "supported",
    "alpha-or-splat-cull": "limited",
    "unhideable-shell": "supported",
  },
  deterministicSeeded: "supported",
  rigidSkinPolicy: "limited",
  reasons: {
    "structures.procedural": "GLB provider imports pre-authored glTF/VRM files rather than synthesizing procedural meshes.",
    "hidingModes.alpha-or-splat-cull": "Requires alpha-mask capable PBR material slots on the authored GLB.",
    rigidSkinPolicy: "Rigid-plate skins (>90% single-bone torso vertices) are flagged in rigidPlateShare so smooth-skin clothing solvers can refuse cleanly.",
  },
});

function toCleanUint8Array(raw) {
  if (raw instanceof Uint8Array) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (ArrayBuffer.isView(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  return null;
}

function parseGlbBytes(rawBytes) {
  const bytes = toCleanUint8Array(rawBytes);
  if (!bytes || bytes.byteLength < 20) {
    throw new TypeError("GLB_PARSE_ERROR: expected binary glTF 2.0 buffer >= 20 bytes");
  }
  const header = new DataView(bytes.buffer, bytes.byteOffset, 12);
  if (header.getUint32(0, true) !== GLB_MAGIC) {
    throw new TypeError("GLB_PARSE_ERROR: missing glTF binary magic header");
  }
  const version = header.getUint32(4, true);
  const totalLen = header.getUint32(8, true);
  if (version !== 2) throw new TypeError(`GLB_PARSE_ERROR: unsupported glTF version ${version}`);
  if (totalLen > bytes.byteLength) throw new TypeError("GLB_PARSE_ERROR: truncated GLB container");

  const fullView = new DataView(bytes.buffer, bytes.byteOffset, totalLen);
  let offset = 12;
  let json = null;
  let bin = null;
  while (offset + 8 <= totalLen) {
    const chunkLen = fullView.getUint32(offset, true);
    const chunkType = fullView.getUint32(offset + 4, true);
    const start = offset + 8;
    const end = start + chunkLen;
    if (end > totalLen) throw new TypeError("GLB_PARSE_ERROR: chunk exceeds container length");
    if (chunkType === GLB_JSON_CHUNK && json === null) {
      json = JSON.parse(new TextDecoder().decode(bytes.subarray(start, end)));
    } else if (chunkType === GLB_BIN_CHUNK && bin === null) {
      bin = new Uint8Array(bytes.buffer, bytes.byteOffset + start, chunkLen);
    }
    offset = end;
  }
  if (!json || typeof json !== "object") throw new TypeError("GLB_PARSE_ERROR: missing JSON chunk");
  return { json, bin: bin ?? new Uint8Array(0), byteLength: bytes.byteLength };
}

function readBufferSlice(json, bin, bufferViewIndex) {
  const bv = json.bufferViews?.[bufferViewIndex];
  if (!bv) throw new TypeError(`GLB_PARSE_ERROR: missing bufferView ${bufferViewIndex}`);
  const start = bv.byteOffset ?? 0;
  const end = start + bv.byteLength;
  if (end > bin.byteLength) throw new TypeError(`GLB_PARSE_ERROR: bufferView ${bufferViewIndex} out of bounds`);
  return { slice: new Uint8Array(bin.buffer, bin.byteOffset + start, bv.byteLength), stride: bv.byteStride ?? 0 };
}

function readAccessorNumbers(json, bin, accessorIndex, asFloat = true) {
  const acc = json.accessors?.[accessorIndex];
  if (!acc) throw new TypeError(`GLB_PARSE_ERROR: missing accessor ${accessorIndex}`);
  const compBytes = COMPONENT_SIZES[acc.componentType];
  const itemSize = TYPE_COUNTS[acc.type];
  if (!compBytes || !itemSize) throw new TypeError(`GLB_PARSE_ERROR: unsupported accessor ${accessorIndex}`);
  const count = acc.count;
  const out = asFloat ? new Float64Array(count * itemSize) : new Uint32Array(count * itemSize);
  if (acc.bufferView === undefined) return { array: out, count, itemSize };

  const { slice, stride } = readBufferSlice(json, bin, acc.bufferView);
  const step = stride || itemSize * compBytes;
  const baseOffset = acc.byteOffset ?? 0;
  if (count > 0 && baseOffset + (count - 1) * step + itemSize * compBytes > slice.byteLength) {
    throw new TypeError(`GLB_PARSE_ERROR: accessor ${accessorIndex} exceeds bufferView`);
  }
  const dv = new DataView(slice.buffer, slice.byteOffset, slice.byteLength);
  const normDiv = acc.normalized ? NORMALIZE_DIV[acc.componentType] : 0;

  const readComp = (bytePos) => {
    let raw;
    if (acc.componentType === 5120) raw = dv.getInt8(bytePos);
    else if (acc.componentType === 5121) raw = dv.getUint8(bytePos);
    else if (acc.componentType === 5122) raw = dv.getInt16(bytePos, true);
    else if (acc.componentType === 5123) raw = dv.getUint16(bytePos, true);
    else if (acc.componentType === 5125) raw = dv.getUint32(bytePos, true);
    else raw = dv.getFloat32(bytePos, true);
    if (asFloat && normDiv) return Math.max(-1, raw / normDiv);
    return raw;
  };

  for (let i = 0; i < count; i++) {
    const rowBase = baseOffset + i * step;
    for (let k = 0; k < itemSize; k++) {
      out[i * itemSize + k] = readComp(rowBase + k * compBytes);
    }
  }
  return { array: out, count, itemSize };
}

function sniffImageMime(bytes) {
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg";
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) return "image/webp";
  return "application/octet-stream";
}

function nodeLocalMat4(node) {
  if (Array.isArray(node?.matrix) && node.matrix.length === 16) return node.matrix.map(Number);
  return composeTRS(
    node?.translation ?? [0, 0, 0],
    normalizeQuat(node?.rotation ?? [0, 0, 0, 1]),
    node?.scale ?? [1, 1, 1],
  );
}

function rotYMat4(yawRad) {
  return composeTRS([0, 0, 0], [0, Math.sin(yawRad * 0.5), 0, Math.cos(yawRad * 0.5)], [1, 1, 1]);
}

function rotateNormalByMat4(m, n) {
  return normalizeVec3([
    m[0] * n[0] + m[4] * n[1] + m[8] * n[2],
    m[1] * n[0] + m[5] * n[1] + m[9] * n[2],
    m[2] * n[0] + m[6] * n[1] + m[10] * n[2],
  ]);
}

function transformVectorByMat4(m, v) {
  return [
    m[0] * v[0] + m[4] * v[1] + m[8] * v[2],
    m[1] * v[0] + m[5] * v[1] + m[9] * v[2],
    m[2] * v[0] + m[6] * v[1] + m[10] * v[2],
  ];
}

function resolveNearestRoleForJoint(jointIdx, skinJointNodeIndices, nodeParentMap, nodeIndexToRole) {
  let curNode = skinJointNodeIndices[jointIdx];
  const visited = new Set();
  while (curNode !== undefined && curNode !== null && !visited.has(curNode)) {
    visited.add(curNode);
    const directRole = nodeIndexToRole.get(curNode);
    if (directRole) return directRole;
    curNode = nodeParentMap.get(curNode) ?? null;
  }
  return "hips";
}

function buildRoleColliderProxies(rolesMap, perVertexRole, positions) {
  const byRole = new Map();
  for (let i = 0; i < positions.length; i++) {
    const role = perVertexRole[i];
    if (!role || !rolesMap[role]) continue;
    let list = byRole.get(role);
    if (!list) {
      list = [];
      byRole.set(role, list);
    }
    list.push(positions[i]);
  }

  const localBoundsForRoles = (targetRoles, originRole) => {
    const origin = rolesMap[originRole];
    if (!origin) return null;
    const invQ = quatInverse(origin.restRotation);
    const originP = origin.restPosition_m;
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    let count = 0;
    for (const r of targetRoles) {
      for (const p of byRole.get(r) ?? []) {
        const rel = quatRotateVec3(invQ, [p[0] - originP[0], p[1] - originP[1], p[2] - originP[2]]);
        if (rel[0] < minX) minX = rel[0];
        if (rel[1] < minY) minY = rel[1];
        if (rel[2] < minZ) minZ = rel[2];
        if (rel[0] > maxX) maxX = rel[0];
        if (rel[1] > maxY) maxY = rel[1];
        if (rel[2] > maxZ) maxZ = rel[2];
        count += 1;
      }
    }
    if (count === 0) return null;
    return { min: [minX, minY, minZ], max: [maxX, maxY, maxZ], count };
  };

  const proxies = [];

  // Pelvis OBB
  const pelvisB = localBoundsForRoles(["hips"], "hips");
  const pMin = pelvisB ? pelvisB.min.map((v, k) => Math.min(v, pelvisB.max[k] - 0.08)) : [-0.14, -0.10, -0.10];
  const pMax = pelvisB ? pelvisB.max.map((v, k) => Math.max(v, pMin[k] + 0.08)) : [0.14, 0.12, 0.10];
  const pCenter = roundVec3([(pMin[0] + pMax[0]) * 0.5, (pMin[1] + pMax[1]) * 0.5, (pMin[2] + pMax[2]) * 0.5]);
  const pHalf = roundVec3([
    Math.max(0.06, (pMax[0] - pMin[0]) * 0.5),
    Math.max(0.06, (pMax[1] - pMin[1]) * 0.5),
    Math.max(0.06, (pMax[2] - pMin[2]) * 0.5),
  ]);
  proxies.push({
    id: "proxy-pelvis-obb",
    role: "hips",
    frame: "role-rest-aligned",
    wearRegions: ["lower"],
    shape: "obb",
    center_m: pCenter,
    halfExtents_m: pHalf,
    rotation: [0, 0, 0, 1],
    min_m: roundVec3([pCenter[0] - pHalf[0], pCenter[1] - pHalf[1], pCenter[2] - pHalf[2]]),
    max_m: roundVec3([pCenter[0] + pHalf[0], pCenter[1] + pHalf[1], pCenter[2] + pHalf[2]]),
    margin_m: 0.008,
  });

  // Torso capsule on spine (covers upper + lower chest for arm avoidance and garment collision)
  const spineRole = rolesMap.spine;
  const neckOrHead = rolesMap.neck ?? rolesMap.head;
  const invSpineQ = quatInverse(spineRole.restRotation);
  const spineTopLocal = quatRotateVec3(invSpineQ, [
    neckOrHead.restPosition_m[0] - spineRole.restPosition_m[0],
    neckOrHead.restPosition_m[1] - spineRole.restPosition_m[1],
    neckOrHead.restPosition_m[2] - spineRole.restPosition_m[2],
  ]);
  const spineBotLocal = quatRotateVec3(invSpineQ, [
    rolesMap.hips.restPosition_m[0] - spineRole.restPosition_m[0],
    rolesMap.hips.restPosition_m[1] - spineRole.restPosition_m[1],
    rolesMap.hips.restPosition_m[2] - spineRole.restPosition_m[2],
  ]);
  const torsoB = localBoundsForRoles(["spine", "chest", "upperChest"], "spine");
  const torsoRadius = torsoB
    ? Math.max(0.11, Math.min(0.22, ((torsoB.max[0] - torsoB.min[0]) + (torsoB.max[2] - torsoB.min[2])) * 0.25))
    : 0.14;
  proxies.push({
    id: "proxy-torso-capsule",
    role: "spine",
    frame: "role-rest-aligned",
    wearRegions: ["upper", "lower"],
    shape: "capsule",
    start_m: roundVec3(spineBotLocal),
    end_m: roundVec3(spineTopLocal),
    a_m: roundVec3(spineBotLocal),
    b_m: roundVec3(spineTopLocal),
    radius_m: round4(torsoRadius),
    margin_m: 0.012,
  });

  // Head sphere
  const headB = localBoundsForRoles(["head", "headTip"], "head");
  const headCenter = headB
    ? roundVec3([(headB.min[0] + headB.max[0]) * 0.5, (headB.min[1] + headB.max[1]) * 0.5, (headB.min[2] + headB.max[2]) * 0.5])
    : [0, 0.11, 0.01];
  const headRadius = headB
    ? round4(Math.max(0.085, Math.min(0.22, Math.max(headB.max[0] - headB.min[0], headB.max[2] - headB.min[2]) * 0.5)))
    : 0.105;
  proxies.push({
    id: "proxy-head-sphere",
    role: "head",
    frame: "role-rest-aligned",
    wearRegions: ["head", "face"],
    shape: "sphere",
    center_m: headCenter,
    radius_m: headRadius,
    margin_m: 0.006,
  });

  // Limb capsules
  const limbSpecs = [
    ["proxy-upperarm-l", "leftUpperArm", "leftLowerArm", ["arm_l"], 0.045],
    ["proxy-lowerarm-l", "leftLowerArm", "leftHand", ["arm_l", "hand_l"], 0.038],
    ["proxy-upperarm-r", "rightUpperArm", "rightLowerArm", ["arm_r"], 0.045],
    ["proxy-lowerarm-r", "rightLowerArm", "rightHand", ["arm_r", "hand_r"], 0.038],
    ["proxy-thigh-l", "leftUpperLeg", "leftLowerLeg", ["lower", "leg_l"], 0.068],
    ["proxy-calf-l", "leftLowerLeg", "leftFoot", ["leg_l", "foot_l"], 0.052],
    ["proxy-thigh-r", "rightUpperLeg", "rightLowerLeg", ["lower", "leg_r"], 0.068],
    ["proxy-calf-r", "rightLowerLeg", "rightFoot", ["leg_r", "foot_r"], 0.052],
  ];
  for (const [id, fromRole, toRole, regions, fallbackR] of limbSpecs) {
    const aRole = rolesMap[fromRole], bRole = rolesMap[toRole];
    if (!aRole || !bRole) continue;
    const invQ = quatInverse(aRole.restRotation);
    const endLocal = roundVec3(quatRotateVec3(invQ, [
      bRole.restPosition_m[0] - aRole.restPosition_m[0],
      bRole.restPosition_m[1] - aRole.restPosition_m[1],
      bRole.restPosition_m[2] - aRole.restPosition_m[2],
    ]));
    proxies.push({
      id,
      role: fromRole,
      frame: "role-rest-aligned",
      wearRegions: regions,
      shape: "capsule",
      start_m: [0, 0, 0],
      end_m: endLocal,
      a_m: [0, 0, 0],
      b_m: endLocal,
      radius_m: fallbackR,
      margin_m: 0.005,
    });
  }

  return proxies;
}

function measureSliceCircumference(positions, targetY, bandHalfM = 0.045, maxAbsX = 0.24, fallbackRx = 0.14, fallbackRz = 0.10) {
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity, count = 0;
  for (let i = 0; i < positions.length; i++) {
    const [x, y, z] = positions[i];
    if (Math.abs(y - targetY) <= bandHalfM && Math.abs(x) <= maxAbsX) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
      count += 1;
    }
  }
  const rx = count >= 4 ? Math.max(0.08, (maxX - minX) * 0.5) : fallbackRx;
  const rz = count >= 4 ? Math.max(0.06, (maxZ - minZ) * 0.5) : fallbackRz;
  return round4(ellipseCircumference(rx, rz));
}

export function createGlbBodyProvider() {
  const capErrors = validateProviderCapabilities(CAPABILITIES);
  if (capErrors.length > 0) {
    throw new Error(`Invalid capabilities on ${PROVIDER_ID}: ${capErrors.join("; ")}`);
  }

  function provide(input, settings, resources = {}) {
    const reqCheck = validateProvideInputAndSettings(input, settings, BODY_KIND, CAPABILITIES);
    if (!reqCheck.ok) {
      return buildRefusedResponse(PROVIDER_ID, BODY_KIND, reqCheck.refused, reqCheck.diagnostics);
    }
    const glbSource = input.glbSource;
    if (!glbSource || typeof glbSource !== "object") {
      return buildRefusedResponse(PROVIDER_ID, BODY_KIND, "MISSING_GLB_SOURCE: input.glbSource is required for glb-body");
    }
    const refErrors = validateFileRef(glbSource.modelRef, "input.glbSource.modelRef");
    if (refErrors.length > 0) {
      return buildRefusedResponse(PROVIDER_ID, BODY_KIND, `INVALID_MODEL_REF: ${refErrors[0]}`, refErrors);
    }

    const rawBytes = resources?.glbBytes ?? resources?.bytes ?? null;
    if (!rawBytes) {
      return buildRefusedResponse(
        PROVIDER_ID,
        BODY_KIND,
        "MISSING_GLB_BYTES: glb-body processor never fetches; caller must pass pre-admitted glbBytes in resources",
      );
    }

    let parsed;
    try {
      parsed = parseGlbBytes(rawBytes);
    } catch (err) {
      return buildRefusedResponse(PROVIDER_ID, BODY_KIND, err.message);
    }

    const { json, bin, byteLength } = parsed;
    const nodes = json.nodes ?? [];
    const skins = json.skins ?? [];
    if (skins.length < 1 || !Array.isArray(skins[0]?.joints) || skins[0].joints.length < 15) {
      return buildRefusedResponse(PROVIDER_ID, BODY_KIND, "MISSING_SKIN: GLB contains no humanoid skin with >= 15 joints");
    }

    const skin0 = skins[0];
    const jointNodeIndices = skin0.joints;
    const rawJointNames = jointNodeIndices.map((ni, k) => nodes[ni]?.name || `joint_${k}`);
    const detected = detectRig(rawJointNames, {
      gltfJson: json,
      roleMap: glbSource.roleMap ?? null,
    });
    if (!detected) {
      return buildRefusedResponse(
        PROVIDER_ID,
        BODY_KIND,
        `MISSING_REQUIRED_ROLES: no humanoid rig table covers all 15 required roles across ${rawJointNames.length} joints`,
      );
    }

    const structure = detected.structure === "role map"
      ? (glbSource.structureHint ?? "custom-mapped")
      : detected.structure;
    if (CAPABILITIES.structures[structure] === "unavailable") {
      return buildRefusedResponse(PROVIDER_ID, BODY_KIND, `UNSUPPORTED_STRUCTURE: "${structure}" is unavailable`);
    }

    // Build parent map across all glTF nodes.
    const nodeParentMap = new Map();
    nodes.forEach((nd, pIdx) => {
      for (const cIdx of nd.children ?? []) nodeParentMap.set(cIdx, pIdx);
    });
    const nodeLocal = nodes.map(nodeLocalMat4);
    const nodeWorldRaw = new Array(nodes.length);
    const getNodeWorldRaw = (idx) => {
      if (nodeWorldRaw[idx]) return nodeWorldRaw[idx];
      const p = nodeParentMap.get(idx);
      nodeWorldRaw[idx] = p !== undefined ? multiplyMat4(getNodeWorldRaw(p), nodeLocal[idx]) : [...nodeLocal[idx]];
      return nodeWorldRaw[idx];
    };
    for (let i = 0; i < nodes.length; i++) getNodeWorldRaw(i);

    const jointCount = jointNodeIndices.length;
    const ibmFlat = skin0.inverseBindMatrices !== undefined
      ? readAccessorNumbers(json, bin, skin0.inverseBindMatrices, true).array
      : null;
    const ibmGltf = Array.from({ length: jointCount }, (_, j) => (
      ibmFlat ? Array.from(ibmFlat.subarray(16 * j, 16 * (j + 1))) : invertAffineMat4(nodeWorldRaw[jointNodeIndices[j]])
    ));

    // Settle to bind pose check (Processor Contract §2, REST_TOLERANCE: 0.5 deg, 1e-4 m).
    let maxSettleDeg = 0;
    let maxSettleM = 0;
    const bindWorldGltf = new Array(jointCount);
    for (let j = 0; j < jointCount; j++) {
      const wNode = nodeWorldRaw[jointNodeIndices[j]];
      const wBind = invertAffineMat4(ibmGltf[j]);
      bindWorldGltf[j] = wBind;
      const dNode = decomposeTRS(wNode);
      const dBind = decomposeTRS(wBind);
      const dist = Math.hypot(
        dNode.translation[0] - dBind.translation[0],
        dNode.translation[1] - dBind.translation[1],
        dNode.translation[2] - dBind.translation[2],
      );
      const deg = quatAngleDeg(dNode.quaternion, dBind.quaternion);
      if (dist > maxSettleM) maxSettleM = dist;
      if (deg > maxSettleDeg) maxSettleDeg = deg;
    }
    const settledToBindPose = maxSettleDeg > 0.5 || maxSettleM > 1e-4;
    const jointWorldSettledGltf = jointNodeIndices.map((ni, j) => (settledToBindPose ? bindWorldGltf[j] : nodeWorldRaw[ni]));
    const skinMatricesGltf = jointWorldSettledGltf.map((w, j) => multiplyMat4(w, ibmGltf[j]));

    // Collect skinned mesh nodes referencing skin 0 (or fallback to first mesh).
    const skinnedMeshDefs = [];
    nodes.forEach((nd, ni) => {
      if (nd.mesh !== undefined && (nd.skin === 0 || skins.length === 1)) {
        const meshDef = json.meshes?.[nd.mesh];
        if (meshDef) skinnedMeshDefs.push({ nodeIndex: ni, meshIndex: nd.mesh, meshDef });
      }
    });
    if (skinnedMeshDefs.length === 0 && json.meshes?.length) {
      skinnedMeshDefs.push({ nodeIndex: 0, meshIndex: 0, meshDef: json.meshes[0] });
    }
    if (skinnedMeshDefs.length === 0) {
      return buildRefusedResponse(PROVIDER_ID, BODY_KIND, "MISSING_MESH: GLB contains no mesh primitives");
    }

    // Determine facing yaw (+Z forward) from leftFoot -> leftToes in settled glTF space.
    const jointNameToIdx = new Map(rawJointNames.map((n, j) => [n, j]));
    const footIdx = jointNameToIdx.get(detected.roles.leftFoot);
    const toesIdx = detected.roles.leftToes ? jointNameToIdx.get(detected.roles.leftToes) : undefined;
    let facingYawRad = 0;
    if (footIdx !== undefined && toesIdx !== undefined) {
      const fW = jointWorldSettledGltf[footIdx], tW = jointWorldSettledGltf[toesIdx];
      if (tW[14] - fW[14] < -1e-4) facingYawRad = Math.PI;
    }
    const rYaw = rotYMat4(facingYawRad);

    // Read primitives and compute settled yaw-aligned skinned rest vertices to measure naturalHeight_m & minY.
    const rawPrimitives = [];
    let minYawY = Infinity;
    let maxYawY = -Infinity;

    for (const { meshIndex, meshDef } of skinnedMeshDefs) {
      for (let pIdx = 0; pIdx < (meshDef.primitives ?? []).length; pIdx++) {
        const prim = meshDef.primitives[pIdx];
        if (prim.mode !== undefined && prim.mode !== 4) continue;
        if (prim.attributes?.POSITION === undefined) continue;
        const posAcc = readAccessorNumbers(json, bin, prim.attributes.POSITION, true);
        const normAcc = prim.attributes.NORMAL !== undefined ? readAccessorNumbers(json, bin, prim.attributes.NORMAL, true) : null;
        const uvAcc = prim.attributes.TEXCOORD_0 !== undefined ? readAccessorNumbers(json, bin, prim.attributes.TEXCOORD_0, true) : null;
        const jAcc = prim.attributes.JOINTS_0 !== undefined ? readAccessorNumbers(json, bin, prim.attributes.JOINTS_0, false) : null;
        const wAcc = prim.attributes.WEIGHTS_0 !== undefined ? readAccessorNumbers(json, bin, prim.attributes.WEIGHTS_0, true) : null;
        const idxAcc = prim.indices !== undefined ? readAccessorNumbers(json, bin, prim.indices, false) : null;

        const vCount = posAcc.count;
        const skinnedYawPos = new Float64Array(3 * vCount);
        const skinnedYawNorm = new Float64Array(3 * vCount);
        const normJoints = new Uint16Array(4 * vCount);
        const normWeights = new Float64Array(4 * vCount);

        for (let v = 0; v < vCount; v++) {
          const px = posAcc.array[3 * v], py = posAcc.array[3 * v + 1], pz = posAcc.array[3 * v + 2];
          const nx = normAcc ? normAcc.array[3 * v] : 0;
          const ny = normAcc ? normAcc.array[3 * v + 1] : 1;
          const nz = normAcc ? normAcc.array[3 * v + 2] : 0;

          let j0 = jAcc ? jAcc.array[4 * v] : 0;
          let j1 = jAcc ? jAcc.array[4 * v + 1] : 0;
          let j2 = jAcc ? jAcc.array[4 * v + 2] : 0;
          let j3 = jAcc ? jAcc.array[4 * v + 3] : 0;
          let w0 = wAcc ? Math.max(0, wAcc.array[4 * v]) : 1;
          let w1 = wAcc ? Math.max(0, wAcc.array[4 * v + 1]) : 0;
          let w2 = wAcc ? Math.max(0, wAcc.array[4 * v + 2]) : 0;
          let w3 = wAcc ? Math.max(0, wAcc.array[4 * v + 3]) : 0;
          if (j0 >= jointCount) j0 = 0;
          if (j1 >= jointCount) j1 = 0;
          if (j2 >= jointCount) j2 = 0;
          if (j3 >= jointCount) j3 = 0;
          const wSum = w0 + w1 + w2 + w3;
          if (wSum > 1e-8) {
            w0 /= wSum; w1 /= wSum; w2 /= wSum; w3 /= wSum;
          } else {
            w0 = 1; w1 = 0; w2 = 0; w3 = 0;
          }
          normJoints[4 * v] = j0; normJoints[4 * v + 1] = j1; normJoints[4 * v + 2] = j2; normJoints[4 * v + 3] = j3;
          normWeights[4 * v] = w0; normWeights[4 * v + 1] = w1; normWeights[4 * v + 2] = w2; normWeights[4 * v + 3] = w3;

          const js = [j0, j1, j2, j3];
          const ws = [w0, w1, w2, w3];
          let sx = 0, sy = 0, sz = 0;
          let snx = 0, sny = 0, snz = 0;
          for (let k = 0; k < 4; k++) {
            const wk = ws[k];
            if (!wk) continue;
            const sm = skinMatricesGltf[js[k]];
            const tp = transformPoint(sm, [px, py, pz]);
            const tn = rotateNormalByMat4(sm, [nx, ny, nz]);
            sx += wk * tp[0]; sy += wk * tp[1]; sz += wk * tp[2];
            snx += wk * tn[0]; sny += wk * tn[1]; snz += wk * tn[2];
          }
          const yp = transformPoint(rYaw, [sx, sy, sz]);
          const yn = rotateNormalByMat4(rYaw, [snx, sny, snz]);
          skinnedYawPos[3 * v] = yp[0];
          skinnedYawPos[3 * v + 1] = yp[1];
          skinnedYawPos[3 * v + 2] = yp[2];
          skinnedYawNorm[3 * v] = yn[0];
          skinnedYawNorm[3 * v + 1] = yn[1];
          skinnedYawNorm[3 * v + 2] = yn[2];
          if (yp[1] < minYawY) minYawY = yp[1];
          if (yp[1] > maxYawY) maxYawY = yp[1];
        }

        const rawIndices = idxAcc
          ? Array.from(idxAcc.array)
          : Array.from({ length: vCount }, (_, k) => k);

        const rawMorphTargets = [];
        const rawMorphWeights = [];
        if (Array.isArray(prim.targets) && prim.targets.length > 0) {
          const targetNames = meshDef.extras?.targetNames ?? prim.extras?.targetNames ?? [];
          const defaultWeights = Array.isArray(meshDef.weights) ? meshDef.weights : [];
          for (let t = 0; t < prim.targets.length; t++) {
            const tDef = prim.targets[t];
            if (!tDef || tDef.POSITION === undefined) continue;
            const tPosAcc = readAccessorNumbers(json, bin, tDef.POSITION, true);
            const tNormAcc = tDef.NORMAL !== undefined ? readAccessorNumbers(json, bin, tDef.NORMAL, true) : null;
            const yawDeltaPos = new Float64Array(3 * vCount);
            const yawDeltaNorm = tNormAcc ? new Float64Array(3 * vCount) : null;
            for (let v = 0; v < vCount; v++) {
              const dpx = tPosAcc.array[3 * v], dpy = tPosAcc.array[3 * v + 1], dpz = tPosAcc.array[3 * v + 2];
              const dnx = tNormAcc ? tNormAcc.array[3 * v] : 0;
              const dny = tNormAcc ? tNormAcc.array[3 * v + 1] : 0;
              const dnz = tNormAcc ? tNormAcc.array[3 * v + 2] : 0;
              let sdx = 0, sdy = 0, sdz = 0;
              let sdnx = 0, sdny = 0, sdnz = 0;
              for (let k = 0; k < 4; k++) {
                const wk = normWeights[4 * v + k];
                if (!wk) continue;
                const sm = skinMatricesGltf[normJoints[4 * v + k]];
                const td = transformVectorByMat4(sm, [dpx, dpy, dpz]);
                sdx += wk * td[0]; sdy += wk * td[1]; sdz += wk * td[2];
                if (yawDeltaNorm) {
                  const tdn = transformVectorByMat4(sm, [dnx, dny, dnz]);
                  sdnx += wk * tdn[0]; sdny += wk * tdn[1]; sdnz += wk * tdn[2];
                }
              }
              const yd = transformVectorByMat4(rYaw, [sdx, sdy, sdz]);
              yawDeltaPos[3 * v] = yd[0];
              yawDeltaPos[3 * v + 1] = yd[1];
              yawDeltaPos[3 * v + 2] = yd[2];
              if (yawDeltaNorm) {
                const ydn = transformVectorByMat4(rYaw, [sdnx, sdny, sdnz]);
                yawDeltaNorm[3 * v] = ydn[0];
                yawDeltaNorm[3 * v + 1] = ydn[1];
                yawDeltaNorm[3 * v + 2] = ydn[2];
              }
            }
            const tName = typeof targetNames[t] === "string" && targetNames[t].length > 0
              ? targetNames[t]
              : `target_${t}`;
            rawMorphTargets.push({ name: tName, yawDeltaPos, yawDeltaNorm });
            const wDef = defaultWeights[t];
            rawMorphWeights.push(typeof wDef === "number" && Number.isFinite(wDef) ? Math.min(1, Math.max(0, wDef)) : 0);
          }
        }

        rawPrimitives.push({
          meshIndex,
          primIndex: pIdx,
          materialIndex: prim.material ?? null,
          vCount,
          skinnedYawPos,
          skinnedYawNorm,
          uvArray: uvAcc ? Array.from(uvAcc.array) : null,
          normJoints,
          normWeights,
          indices: rawIndices,
          rawMorphTargets,
          rawMorphWeights,
        });
      }
    }

    if (rawPrimitives.length === 0 || !(maxYawY > minYawY)) {
      return buildRefusedResponse(PROVIDER_ID, BODY_KIND, "EMPTY_SKINNED_GEOMETRY: no valid triangle primitives found");
    }

    const naturalHeightM = maxYawY - minYawY;
    const scaleFactor = settings.targetHeight_m !== undefined
      ? settings.targetHeight_m / naturalHeightM
      : (naturalHeightM >= 1.2 && naturalHeightM <= 2.2 ? 1 : 1.75 / naturalHeightM);
    const outputHeightM = naturalHeightM * scaleFactor;
    const floorShiftY = -minYawY * scaleFactor;

    // Canonical avatar-frame skeleton (unit-scale [1,1,1] rigid joint frames + floor origin [0,0,0]).
    const jointSetNodeIdx = new Set(jointNodeIndices);
    const nodeIdxToJointIdx = new Map(jointNodeIndices.map((ni, j) => [ni, j]));
    const parentJointIds = jointNodeIndices.map((ni) => {
      let p = nodeParentMap.get(ni);
      while (p !== undefined && !jointSetNodeIdx.has(p)) p = nodeParentMap.get(p);
      return p !== undefined ? rawJointNames[nodeIdxToJointIdx.get(p)] : null;
    });

    const canonWorldJoints = new Array(jointCount);
    const canonJointPos = new Array(jointCount);
    const canonJointRot = new Array(jointCount);
    const qYaw = [0, Math.sin(facingYawRad * 0.5), 0, Math.cos(facingYawRad * 0.5)];

    for (let j = 0; j < jointCount; j++) {
      const trs = decomposeTRS(jointWorldSettledGltf[j]);
      const yawedP = transformPoint(rYaw, trs.translation);
      const pos = [yawedP[0] * scaleFactor, yawedP[1] * scaleFactor + floorShiftY, yawedP[2] * scaleFactor];
      const rot = normalizeQuat([
        qYaw[3] * trs.quaternion[0] + qYaw[0] * trs.quaternion[3] + qYaw[1] * trs.quaternion[2] - qYaw[2] * trs.quaternion[1],
        qYaw[3] * trs.quaternion[1] - qYaw[0] * trs.quaternion[2] + qYaw[1] * trs.quaternion[3] + qYaw[2] * trs.quaternion[0],
        qYaw[3] * trs.quaternion[2] + qYaw[0] * trs.quaternion[1] - qYaw[1] * trs.quaternion[0] + qYaw[2] * trs.quaternion[3],
        qYaw[3] * trs.quaternion[3] - qYaw[0] * trs.quaternion[0] - qYaw[1] * trs.quaternion[1] - qYaw[2] * trs.quaternion[2],
      ]);
      canonJointPos[j] = pos;
      canonJointRot[j] = rot;
      canonWorldJoints[j] = composeTRS(pos, rot, [1, 1, 1]);
    }
    const canonIbm = canonWorldJoints.map((m) => invertAffineMat4(m));
    const canonBindLocal = jointNodeIndices.map((_, j) => {
      const pName = parentJointIds[j];
      if (pName === null) return [...canonWorldJoints[j]];
      const pIdx = jointNameToIdx.get(pName);
      return multiplyMat4(canonIbm[pIdx], canonWorldJoints[j]);
    });

    // Map every skin joint index to its nearest vrm-humanoid/1 role for outerMesh role bindings & wearRegions.
    const nodeIndexToRole = new Map();
    for (const [role, boneName] of Object.entries(detected.roles)) {
      const jIdx = jointNameToIdx.get(boneName);
      if (jIdx !== undefined) nodeIndexToRole.set(jointNodeIndices[jIdx], role);
    }
    const jointIdxToRole = Array.from({ length: jointCount }, (_, j) =>
      resolveNearestRoleForJoint(j, jointNodeIndices, nodeParentMap, nodeIndexToRole),
    );

    const activeRolesList = ROLE_ORDER.filter((r) => detected.roles[r] && jointNameToIdx.has(detected.roles[r]));
    const activeRoleSet = new Set(activeRolesList);
    const roleToOuterJointIndex = new Map(activeRolesList.map((r, idx) => [r, idx]));
    const outerRoles = {};
    for (let idx = 0; idx < activeRolesList.length; idx++) {
      const role = activeRolesList[idx];
      const srcJ = jointNameToIdx.get(detected.roles[role]);
      let pRole = null;
      let curParentName = parentJointIds[srcJ];
      while (curParentName !== null) {
        const pJ = jointNameToIdx.get(curParentName);
        const candidateRole = pJ !== undefined ? nodeIndexToRole.get(jointNodeIndices[pJ]) : null;
        if (candidateRole && activeRoleSet.has(candidateRole)) {
          pRole = candidateRole;
          break;
        }
        curParentName = pJ !== undefined ? parentJointIds[pJ] : null;
      }
      outerRoles[role] = {
        jointIndex: idx,
        parentRole: pRole,
        restPosition_m: roundVec3(canonJointPos[srcJ]),
        restRotation: canonJointRot[srcJ].map(round6),
        restWorldMatrix: canonWorldJoints[srcJ].map(round6),
        inverseBindMatrix: canonIbm[srcJ].map(round6),
      };
    }

    const headJointPos = outerRoles.head?.restPosition_m ?? [0, outputHeightM * 0.85, 0];

    // Extract Scene materials, textures and images.
    const sceneImages = {};
    const sceneTextures = {};
    const sceneMaterials = {};
    const avatarSlug = input.avatarId;

    for (let i = 0; i < (json.images ?? []).length; i++) {
      const imgDef = json.images[i];
      if (imgDef.bufferView === undefined) continue;
      const { slice } = readBufferSlice(json, bin, imgDef.bufferView);
      const imgBytes = new Uint8Array(slice);
      sceneImages[`img-${avatarSlug}-${i}`] = {
        mimeType: imgDef.mimeType ?? sniffImageMime(imgBytes),
        bytes: imgBytes,
      };
    }

    for (let t = 0; t < (json.textures ?? []).length; t++) {
      const texDef = json.textures[t];
      const srcIdx = texDef.extensions?.EXT_texture_webp?.source ?? texDef.source;
      const imgKey = `img-${avatarSlug}-${srcIdx}`;
      if (!sceneImages[imgKey]) continue;
      const samp = texDef.sampler !== undefined ? (json.samplers?.[texDef.sampler] ?? {}) : {};
      sceneTextures[`tex-${avatarSlug}-${t}`] = {
        image: imgKey,
        sampler: {
          magFilter: samp.magFilter ?? 9729,
          minFilter: samp.minFilter ?? 9987,
          wrapS: samp.wrapS ?? 10497,
          wrapT: samp.wrapT ?? 10497,
        },
      };
    }

    const buildSceneMat = (matDef) => {
      const pbr = matDef?.pbrMetallicRoughness ?? {};
      const m = {
        model: "pbr",
        colorSpace: "linear",
        baseColorFactor: [...(pbr.baseColorFactor ?? [0.82, 0.84, 0.88, 1.0])],
        metallicFactor: pbr.metallicFactor ?? 0.05,
        roughnessFactor: pbr.roughnessFactor ?? 0.78,
        emissiveFactor: [...(matDef?.emissiveFactor ?? [0, 0, 0])],
        doubleSided: matDef?.doubleSided === true,
        alphaMode: matDef?.alphaMode ?? "OPAQUE",
        ...(matDef?.alphaMode === "MASK" ? { alphaCutoff: matDef.alphaCutoff ?? 0.5 } : {}),
      };
      const addTex = (info, prop, extra = {}) => {
        if (!info || (info.texCoord ?? 0) !== 0) return;
        const tk = `tex-${avatarSlug}-${info.index}`;
        if (sceneTextures[tk]) m[prop] = { texture: tk, texCoord: 0, ...extra };
      };
      addTex(pbr.baseColorTexture, "baseColorTexture");
      addTex(pbr.metallicRoughnessTexture, "metallicRoughnessTexture");
      addTex(matDef?.normalTexture, "normalTexture", { scale: matDef?.normalTexture?.scale ?? 1 });
      addTex(matDef?.occlusionTexture, "occlusionTexture", { strength: matDef?.occlusionTexture?.strength ?? 1 });
      addTex(matDef?.emissiveTexture, "emissiveTexture");
      return m;
    };

    for (let i = 0; i < (json.materials ?? []).length; i++) {
      sceneMaterials[`mat-${avatarSlug}-${i}`] = buildSceneMat(json.materials[i]);
    }
    if (Object.keys(sceneMaterials).length === 0) {
      sceneMaterials[`mat-${avatarSlug}-default`] = buildSceneMat({});
    }

    // Build Scene geometries AND unified manifold outerMesh surface.
    const sceneGeometries = {};
    const bodyPrimitives = [];

    const allPositions = [];
    const allNormals = [];
    const allOuterJoints0 = [];
    const allOuterWeights0 = [];
    const allPerVertexRole = [];
    const allPerVertexRegion = [];
    const allManifoldTriangles = [];
    const seenHalfEdges = new Set();

    let upperArmVerts = 0;
    let upperArmRigidVerts = 0;

    for (let p = 0; p < rawPrimitives.length; p++) {
      const rp = rawPrimitives[p];
      const geomKey = `geom-${avatarSlug}-prim-${p}`;
      const matKey = rp.materialIndex !== null && sceneMaterials[`mat-${avatarSlug}-${rp.materialIndex}`]
        ? `mat-${avatarSlug}-${rp.materialIndex}`
        : Object.keys(sceneMaterials)[0];

      const baseVertOffset = allPositions.length;
      const primPosFlat = new Array(3 * rp.vCount);
      const primNormFlat = new Array(3 * rp.vCount);
      const primVertexRegions = new Array(rp.vCount);

      for (let v = 0; v < rp.vCount; v++) {
        const vx = round6(rp.skinnedYawPos[3 * v] * scaleFactor);
        const vy = round6(rp.skinnedYawPos[3 * v + 1] * scaleFactor + floorShiftY);
        const vz = round6(rp.skinnedYawPos[3 * v + 2] * scaleFactor);
        const un = normalizeVec3([rp.skinnedYawNorm[3 * v], rp.skinnedYawNorm[3 * v + 1], rp.skinnedYawNorm[3 * v + 2]]);
        const nx = round6(un[0]), ny = round6(un[1]), nz = round6(un[2]);

        primPosFlat[3 * v] = vx; primPosFlat[3 * v + 1] = vy; primPosFlat[3 * v + 2] = vz;
        primNormFlat[3 * v] = nx; primNormFlat[3 * v + 1] = ny; primNormFlat[3 * v + 2] = nz;

        // Roll up 4 influences onto active vrm-humanoid/1 outerRoles.
        const roleAccum = new Map();
        let bestRole = "hips";
        let bestWeight = -1;
        for (let k = 0; k < 4; k++) {
          const jRaw = rp.normJoints[4 * v + k];
          const wRaw = rp.normWeights[4 * v + k];
          if (wRaw <= 0) continue;
          let mappedRole = jointIdxToRole[jRaw];
          if (!roleToOuterJointIndex.has(mappedRole)) mappedRole = "hips";
          const nextW = (roleAccum.get(mappedRole) ?? 0) + wRaw;
          roleAccum.set(mappedRole, nextW);
          if (nextW > bestWeight) {
            bestWeight = nextW;
            bestRole = mappedRole;
          }
        }
        const sortedInfluences = [...roleAccum.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4);
        while (sortedInfluences.length < 4) sortedInfluences.push(["hips", 0]);
        const sumInf = sortedInfluences.reduce((acc, [, w]) => acc + w, 0) || 1;
        const oJoints = sortedInfluences.map(([rName, w]) => (w > 0 ? roleToOuterJointIndex.get(rName) : 0));
        const w0 = round6(sortedInfluences[0][1] / sumInf);
        const w1 = round6(sortedInfluences[1][1] / sumInf);
        const w2 = round6(sortedInfluences[2][1] / sumInf);
        const w3 = Math.max(0, round6(1 - (w0 + w1 + w2)));
        const oWeights = [w0, w1, w2, w3];

        const region = classifyRoleWearRegion(bestRole, [vx, vy, vz], headJointPos);
        primVertexRegions[v] = region;

        if (region === "upper" || region === "arm_l" || region === "arm_r") {
          upperArmVerts += 1;
          if (Math.max(w0, w1, w2, w3) > 0.99) upperArmRigidVerts += 1;
        }

        allPositions.push([vx, vy, vz]);
        allNormals.push([nx, ny, nz]);
        allOuterJoints0.push(oJoints);
        allOuterWeights0.push(oWeights);
        allPerVertexRole.push(bestRole);
        allPerVertexRegion.push(region);
      }

      const triCount = Math.floor(rp.indices.length / 3);
      const primTriangleRegions = new Array(triCount);
      for (let t = 0; t < triCount; t++) {
        const a = rp.indices[3 * t], b = rp.indices[3 * t + 1], c = rp.indices[3 * t + 2];
        const r0 = primVertexRegions[a] ?? "lower";
        const r1 = primVertexRegions[b] ?? r0;
        const r2 = primVertexRegions[c] ?? r0;
        primTriangleRegions[t] = (r0 === r1 || r0 === r2) ? r0 : (r1 === r2 ? r1 : r0);

        const ga = baseVertOffset + a, gb = baseVertOffset + b, gc = baseVertOffset + c;
        if (ga !== gb && gb !== gc && ga !== gc) {
          const he0 = `${ga}:${gb}`, he1 = `${gb}:${gc}`, he2 = `${gc}:${ga}`;
          if (!seenHalfEdges.has(he0) && !seenHalfEdges.has(he1) && !seenHalfEdges.has(he2)) {
            seenHalfEdges.add(he0);
            seenHalfEdges.add(he1);
            seenHalfEdges.add(he2);
            allManifoldTriangles.push([ga, gb, gc]);
          }
        }
      }

      const hasAuthoredMorphs = Array.isArray(rp.rawMorphTargets) && rp.rawMorphTargets.length > 0;
      const sceneMorphTargets = hasAuthoredMorphs
        ? rp.rawMorphTargets.map((mt) => ({
          name: mt.name,
          POSITION: Array.from(mt.yawDeltaPos, (d) => round6(d * scaleFactor)),
          ...(mt.yawDeltaNorm ? { NORMAL: Array.from(mt.yawDeltaNorm, round6) } : {}),
        }))
        : null;

      sceneGeometries[geomKey] = {
        type: "mesh",
        dynamic: hasAuthoredMorphs,
        mode: 4,
        attributes: {
          POSITION: primPosFlat,
          NORMAL: primNormFlat,
          ...(rp.uvArray ? { TEXCOORD_0: rp.uvArray } : {}),
          JOINTS_0: Array.from(rp.normJoints),
          WEIGHTS_0: Array.from(rp.normWeights, round6),
        },
        indices: rp.indices,
        triangleRegions: primTriangleRegions,
        ...(hasAuthoredMorphs ? { morphTargets: sceneMorphTargets, morphWeights: rp.rawMorphWeights.map(round6) } : {}),
      };
      bodyPrimitives.push({ geometry: geomKey, material: matKey });
    }

    // Compact unreferenced vertices from manifold outer shell.
    const usedVertMap = new Map();
    const outerPositions = [];
    const outerNormals = [];
    const outerJoints0 = [];
    const outerWeights0 = [];
    const outerPerVertexRole = [];
    const outerPerVertexRegion = [];
    const outerTriangles = [];

    const mapOuterVert = (oldIdx) => {
      let mapped = usedVertMap.get(oldIdx);
      if (mapped !== undefined) return mapped;
      mapped = outerPositions.length;
      usedVertMap.set(oldIdx, mapped);
      outerPositions.push(allPositions[oldIdx]);
      outerNormals.push(allNormals[oldIdx]);
      outerJoints0.push(allOuterJoints0[oldIdx]);
      outerWeights0.push(allOuterWeights0[oldIdx]);
      outerPerVertexRole.push(allPerVertexRole[oldIdx]);
      outerPerVertexRegion.push(allPerVertexRegion[oldIdx]);
      return mapped;
    };

    for (let t = 0; t < allManifoldTriangles.length; t++) {
      const [a, b, c] = allManifoldTriangles[t];
      outerTriangles.push([mapOuterVert(a), mapOuterVert(b), mapOuterVert(c)]);
    }

    const topoInfo = analyzeMeshTopology(outerPositions, outerTriangles);
    const topologyKind = topoInfo.unpairedHalfEdges === 0 ? "watertight-manifold" : "open-manifold-with-caps";
    const { wearRegionAssignment } = buildWearRegionSummary(outerPerVertexRegion, outerTriangles);
    const colliderProxies = buildRoleColliderProxies(outerRoles, outerPerVertexRole, outerPositions);
    const rigidPlateShare = upperArmVerts > 0 ? round4(upperArmRigidVerts / upperArmVerts) : 0;

    // Landmarks & anthropometric measures in canonical standing rest frame.
    const rPos = (r, fallback) => outerRoles[r]?.restPosition_m ?? fallback;
    const hipsPos = rPos("hips", [0, outputHeightM * 0.53, 0]);
    const spinePos = rPos("spine", [0, outputHeightM * 0.62, 0]);
    const neckPos = rPos("neck", [0, (spinePos[1] + headJointPos[1]) * 0.5, 0]);
    const lUpperArm = rPos("leftUpperArm", [0.16, outputHeightM * 0.78, 0]);
    const rUpperArm = rPos("rightUpperArm", [-0.16, outputHeightM * 0.78, 0]);
    const lLowerArm = rPos("leftLowerArm", [0.38, outputHeightM * 0.78, 0]);
    const rLowerArm = rPos("rightLowerArm", [-0.38, outputHeightM * 0.78, 0]);
    const lHand = rPos("leftHand", [0.60, outputHeightM * 0.78, 0]);
    const rHand = rPos("rightHand", [-0.60, outputHeightM * 0.78, 0]);
    const lUpperLeg = rPos("leftUpperLeg", [0.09, hipsPos[1] - 0.02, 0]);
    const lLowerLeg = rPos("leftLowerLeg", [0.09, outputHeightM * 0.27, 0]);
    const lFoot = rPos("leftFoot", [0.09, 0.08, 0]);
    const rFoot = rPos("rightFoot", [-0.09, 0.08, 0]);

    let minYActual = Infinity;
    for (let i = 0; i < outerPositions.length; i++) {
      if (outerPositions[i][1] < minYActual) minYActual = outerPositions[i][1];
    }
    const soleYM = round6(Number.isFinite(minYActual) ? minYActual : 0);

    const cervicaleY = round4(Math.min(outputHeightM - 0.04, Math.max(neckPos[1], headJointPos[1] - 0.04)));
    const hipPlaneY = round4(Math.max(soleYM + 0.25, Math.min(cervicaleY - 0.22, hipsPos[1])));
    const inseamY = round4(Math.max(soleYM + 0.15, Math.min(hipPlaneY - 0.04, Math.min(lUpperLeg[1], hipsPos[1]) - 0.05)));
    const waistPlaneY = round4(hipPlaneY + (cervicaleY - hipPlaneY) * 0.42);
    const chestPlaneY = round4(hipPlaneY + (cervicaleY - hipPlaneY) * 0.76);

    const shoulderWidthM = round4(Math.max(0.18, Math.hypot(
      lUpperArm[0] - rUpperArm[0],
      lUpperArm[1] - rUpperArm[1],
      lUpperArm[2] - rUpperArm[2],
    )));
    const armLenL = Math.hypot(lLowerArm[0] - lUpperArm[0], lLowerArm[1] - lUpperArm[1], lLowerArm[2] - lUpperArm[2])
      + Math.hypot(lHand[0] - lLowerArm[0], lHand[1] - lLowerArm[1], lHand[2] - lLowerArm[2]);
    const armLenR = Math.hypot(rLowerArm[0] - rUpperArm[0], rLowerArm[1] - rUpperArm[1], rLowerArm[2] - rUpperArm[2])
      + Math.hypot(rHand[0] - rLowerArm[0], rHand[1] - rLowerArm[1], rHand[2] - rLowerArm[2]);
    const armLengthM = round4(Math.max(0.25, (armLenL + armLenR) * 0.5));
    const legLengthM = round4(Math.max(0.35, Math.hypot(lLowerLeg[0] - lUpperLeg[0], lLowerLeg[1] - lUpperLeg[1], lLowerLeg[2] - lUpperLeg[2])
      + Math.hypot(lFoot[0] - lLowerLeg[0], lFoot[1] - lLowerLeg[1], lFoot[2] - lLowerLeg[2])));

    // Rest pose kind from arm droop angle.
    const armDroopDeg = (Math.asin(Math.max(-1, Math.min(1, -(lLowerArm[1] - lUpperArm[1]) / Math.max(1e-4, Math.hypot(lLowerArm[0] - lUpperArm[0], lLowerArm[1] - lUpperArm[1], lLowerArm[2] - lUpperArm[2]))))) * 180) / Math.PI;
    const restPoseKind = Math.abs(armDroopDeg) < 20 ? "T" : (Math.abs(armDroopDeg) < 62 ? "A" : "standing-neutral");

    const hidingMode = settings.preferredHidingMode ?? "triangle-mask";
    const hideableRegions = hidingMode === "unhideable-shell"
      ? []
      : DEFAULT_HIDEABLE_REGIONS.filter((r) => wearRegionAssignment.regionsPresent.includes(r));

    const outerMesh = {
      schema: OUTER_MESH_SCHEMA,
      outerMeshId: `${avatarSlug}-glb-outer-0`,
      avatarId: avatarSlug,
      bodyKind: BODY_KIND,
      roleSet: VRM_HUMANOID_ROLE_SET,
      structure,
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
        kind: topologyKind,
        vertexCount: topoInfo.vertexCount,
        triangleCount: topoInfo.triangleCount,
        openBoundaryLoops: topoInfo.openBoundaryLoops,
        surfaceDigestSRI: topoInfo.surfaceDigestSRI,
      },
      geometry: {
        encoding: "inline",
        positions_m: outerPositions,
        normals: outerNormals,
        triangles: outerTriangles,
      },
      wearRegionAssignment,
      binding: {
        skinningKind: "linear-blend-skinning",
        influencesPerVertex: 4,
        rigidPlateShare,
        joints0: outerJoints0,
        weights0: outerWeights0,
        roles: outerRoles,
      },
      colliderProxies,
      landmarks: {
        cervicale_m: [round6(neckPos[0]), cervicaleY, round6(neckPos[2] - 0.045)],
        acromion_l_m: roundVec3([Math.max(0.05, lUpperArm[0]), lUpperArm[1], lUpperArm[2]]),
        acromion_r_m: roundVec3([Math.min(-0.05, rUpperArm[0]), rUpperArm[1], rUpperArm[2]]),
        chest_girth_plane_y_m: chestPlaneY,
        waist_girth_plane_y_m: waistPlaneY,
        hip_girth_plane_y_m: hipPlaneY,
        inseam_y_m: inseamY,
        wrist_l_m: roundVec3(lHand),
        wrist_r_m: roundVec3(rHand),
        ankle_l_m: roundVec3([Math.max(0.03, lFoot[0]), lFoot[1], lFoot[2]]),
        ankle_r_m: roundVec3([Math.min(-0.03, rFoot[0]), rFoot[1], rFoot[2]]),
        sole_y_m: soleYM,
        measures_m: {
          height_m: round4(outputHeightM),
          shoulder_width_m: shoulderWidthM,
          chest_circumference_m: measureSliceCircumference(outerPositions, chestPlaneY, 0.05, shoulderWidthM * 0.55, 0.15, 0.11),
          waist_circumference_m: measureSliceCircumference(outerPositions, waistPlaneY, 0.05, shoulderWidthM * 0.50, 0.13, 0.10),
          hip_circumference_m: measureSliceCircumference(outerPositions, hipPlaneY, 0.05, shoulderWidthM * 0.55, 0.15, 0.11),
          inseam_length_m: inseamY,
          arm_length_m: armLengthM,
        },
      },
      bodyHiding: {
        hidingMode,
        hideableRegions,
        minClearance_m: 0.003,
      },
    };

    const fullBodyRecord = {
      schema: FITTING_BODY_SCHEMA,
      id: avatarSlug,
      roleSet: VRM_HUMANOID_ROLE_SET,
      rig: {
        structure,
        role_source: detected.source,
        bones: jointCount,
        facing_yaw_rad: round6(facingYawRad),
        drawn_scale: round6(scaleFactor),
        natural_height_m: round6(naturalHeightM),
        missing_roles: detected.missing,
        rest_pose_kind: restPoseKind,
      },
      roles: { ...detected.roles },
      measures: {
        height_m: round4(outputHeightM),
        hips_height_m: round4(hipsPos[1] - Math.min(lFoot[1], rFoot[1])),
        standing_hips_height_m: round4(hipsPos[1]),
        leg_length_m: legLengthM,
        arm_length_m: armLengthM,
        shoulder_width_m: shoulderWidthM,
        hip_width_m: round4(Math.abs((outerRoles.leftUpperLeg?.restPosition_m[0] ?? 0.09) - (outerRoles.rightUpperLeg?.restPosition_m[0] ?? -0.09))),
        torso_height_m: round4(cervicaleY - hipsPos[1]),
      },
      source: {
        uri: glbSource.modelRef.uri,
        bytes: byteLength,
        sha256: sha256Hex(rawBytes),
      },
    };
    const bodyRecordJsonText = JSON.stringify(fullBodyRecord);
    const bodyRecordDigestSRI = sha256DigestSRI(bodyRecordJsonText);
    const outputDigestSRI = sha256DigestSRI(JSON.stringify(outerMesh));

    const warnings = [];
    if (rigidPlateShare > 0.5) {
      warnings.push(`rigidPlateShare=${rigidPlateShare}: torso/arm skin has high single-bone rigid-plate share`);
    }

    const skeletonKey = `skel-${avatarSlug}`;
    const skeletonAsset = {
      type: "skeleton",
      roleSet: VRM_HUMANOID_ROLE_SET,
      structure,
      dynamicBind: false,
      jointFrame: "nearest-mapped-parent-or-holder",
      matrixOrder: "column-major",
      units: "metres",
      jointIds: [...rawJointNames],
      parentJointIds,
      roleMap: { ...detected.roles },
      bindLocalMatrices: canonBindLocal.map((m) => m.map(round6)),
      inverseBindMatrices: canonIbm.map((m) => m.map(round6)),
    };
    const initialPose = buildCanonicalInitialPose(rawJointNames, parentJointIds, skeletonAsset.bindLocalMatrices, avatarSlug);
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
          meshes: bodyPrimitives.length === 1
            ? [
                {
                  slotId: "body-base",
                  role: "body",
                  wearOrder: 0,
                  primitives: [bodyPrimitives[0]],
                },
              ]
            : bodyPrimitives.map((prim, primIndex) => ({
                slotId: `body-base-${primIndex}`,
                role: "body",
                wearOrder: 0,
                primitives: [prim],
              })),
        },
      },
    };

    const sceneBundle = {
      representation: SCENE_REPRESENTATION,
      bodyKind: BODY_KIND,
      skeletonKey,
      entity,
      initialPose,
      solverRig: buildSolverRigFromSkeleton(skeletonAsset),
      fullBodyRecord,
      assets: {
        skeletons: { [skeletonKey]: skeletonAsset },
        geometries: sceneGeometries,
        materials: sceneMaterials,
        textures: sceneTextures,
        images: sceneImages,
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
        structure,
        height_m: round4(outputHeightM),
        fileRef: {
          uri: `memory://bodies/${avatarSlug}.body.json`,
          digestSRI: bodyRecordDigestSRI,
          mediaType: "application/json",
          bytes: bodyRecordJsonText.length,
        },
      },
      outerMesh,
      assets: {
        representation: SCENE_REPRESENTATION,
        meshAssetRef: {
          uri: glbSource.modelRef.uri,
          digestSRI: glbSource.modelRef.digestSRI,
          mediaType: glbSource.modelRef.mediaType,
          bytes: glbSource.modelRef.bytes ?? byteLength,
        },
        skinJointCount: jointCount,
        materialCount: Object.keys(sceneMaterials).length,
        textureCount: Object.keys(sceneTextures).length,
      },
      report: {
        contract: BODY_PROVIDER_SCHEMA,
        providerId: PROVIDER_ID,
        bodyKind: BODY_KIND,
        sceneRepresentation: SCENE_REPRESENTATION,
        seed: settings.seed,
        naturalHeight_m: round4(naturalHeightM),
        outputHeight_m: round4(outputHeightM),
        settledToBindPose,
        maxSettle_deg: round4(maxSettleDeg),
        maxSettle_m: round6(maxSettleM),
        outputDigestSRI,
        warnings,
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
