// Public barrel for ENGINE/process/bodies/ (docs/engine/MODULAR-AVATAR-AND-CLOTHING-CONTRACTS-V0.md).
// Individual provider modules and outer-mesh.mjs never import this barrel or one another.

export {
  BODY_PROVIDER_SCHEMA,
  OUTER_MESH_SCHEMA,
  FITTING_BODY_SCHEMA,
  VRM_HUMANOID_ROLE_SET,
  WEAR_REGIONS,
  BODY_KINDS,
  BODY_KIND_TO_SCENE_REPRESENTATION,
  CANONICAL_FRAME,
  analyzeMeshTopology,
  sha256Hex,
  sha256DigestSRI,
  validateProviderCapabilities,
  inspectOuterMesh,
  createOuterMeshInspector,
} from "./outer-mesh.mjs";

export { createGlbBodyProvider } from "./glb-body/index.mjs";
export { createProceduralBodyProvider, PROCEDURAL_BODY_PRESETS } from "./procedural-body/index.mjs";
export { createRagdollSplatBodyProvider } from "./ragdoll-splat-body/index.mjs";
