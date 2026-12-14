// Conformance checks and planted faults for the swappable modular avatar body providers
// ("avatar-body-provider/0") and uniform outer-mesh surface ("avatar-outer-mesh/0").
//   node src/body-provider-kit-check.mjs
// Verifies capability declarations and peer isolation across glb-body, procedural-body and ragdoll-splat-body,
// pre-authored GLB rig/skin/rigid-plate extraction, Genus-0 watertight procedural humanoids across 3+ proportions
// with in-place Scene reshaping, articulated rag-doll physics + Gaussian splat coupling, one uniform outer-mesh
// consumer across all body kinds, simultaneous side-by-side Scene coexistence, explicit input refusals, and
// published contract fixture parity.

import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { register } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { nodeChecks } from "../tools/behavior/node-checks.mjs";

register("../tools/renderer/node-fixture-loader.mjs", import.meta.url);
const THREE = await import("three");

const CODE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ENGINE_DIR = join(CODE, "runtime", "scene-core", "public");
const BODIES_DIR = join(ENGINE_DIR, "process", "bodies");

const { OwnX3dRenderAdapter } = await import("../runtime/scene-core/public/x3d/own-x3d-render-adapter.mjs");
const { createScene } = await import("../runtime/scene-core/public/scene/scene.mjs");
const { createSceneView } = await import("../runtime/scene-core/public/render/three/scene-view.mjs");
const { composeTRS, multiplyMat4 } = await import("../runtime/scene-core/public/core/math.mjs");
const {
  createRestoreStage,
  createBasePoseStage,
  createFootPlantStage,
  createHandReachStage,
  createArmAvoidStage,
  createRagdollSolver,
  createPoseOutputStage,
  createSolverPipeline,
} = await import("../runtime/scene-core/public/animation/solvers/index.mjs");
const {
  WEAR_REGIONS,
  analyzeMeshTopology,
  sha256DigestSRI,
  validateProviderCapabilities,
  inspectOuterMesh,
  createOuterMeshInspector,
  createGlbBodyProvider,
  createProceduralBodyProvider,
  PROCEDURAL_BODY_PRESETS,
  createRagdollSplatBodyProvider,
} = await import("../runtime/scene-core/public/process/bodies/index.mjs");

function locateModularAvatarDocsDir() {
  const candidates = [
    process.env.OSL_MODULAR_AVATAR_DOCS_DIR,
    resolve(CODE, "docs", "engine", "modular-avatar"),
    resolve(CODE, "..", "..", "..", "docs", "engine", "modular-avatar"),
  ].filter(Boolean);
  const nm = join(CODE, "node_modules");
  if (existsSync(nm)) {
    candidates.push(resolve(realpathSync(nm), "..", "..", "..", "..", "docs", "engine", "modular-avatar"));
  }
  return candidates.find((dir) => existsSync(join(dir, "avatar-outer-mesh-0.schema.json"))) ?? null;
}

const MODULAR_AVATAR_DOCS_DIR = locateModularAvatarDocsDir();

const IDENTITY_TRANSFORM = Object.freeze({
  translation: [0, 0, 0],
  rotation: [0, 0, 0, 1],
  scale: [1, 1, 1],
});

const WORLD_GREY = Object.freeze({
  model: "classic",
  colorSpace: "linear",
  diffuseColor: [0.48, 0.5, 0.54],
  emissiveColor: [0, 0, 0],
  ambientIntensity: 0.25,
  specularColor: [0, 0, 0],
  shininess: 0.2,
  transparency: 0,
  doubleSided: false,
});

function createWorldLayer() {
  return {
    kind: "content",
    source: { uri: "kit:body-provider-world", format: "kit" },
    navigation: null,
    environment: null,
    entities: [
      {
        id: "stage-floor",
        name: "stage-floor",
        parent: null,
        transform: IDENTITY_TRANSFORM,
        components: { mesh: { primitives: [{ geometry: "floor-box", material: "floor-grey" }] } },
        source: null,
        extras: {},
      },
    ],
    assets: {
      geometries: { "floor-box": { type: "box", size: [8, 0.1, 6] } },
      materials: { "floor-grey": WORLD_GREY },
      textures: {},
      images: {},
    },
  };
}

function readCharacterGlb(charName) {
  const glbPath = join(CODE, "web", "assets", "actionforge", "characters", charName, `${charName}.glb`);
  const bytes = readFileSync(glbPath);
  return {
    bytes,
    modelRef: {
      uri: `assets/actionforge/characters/${charName}/${charName}.glb`,
      digestSRI: sha256DigestSRI(bytes),
      mediaType: "model/gltf-binary",
      bytes: bytes.byteLength,
    },
  };
}

function makeRagdollSplatInput(avatarId, bindingKind = "rigid-proxies", totalMass_kg = 72) {
  return {
    avatarId,
    bodyKind: "ragdoll-splat-body",
    roleSet: "vrm-humanoid/1",
    ragdollSplatSource: {
      splatAssetRef: {
        uri: `assets/splats/${avatarId}.ksplat`,
        digestSRI: sha256DigestSRI(`splat:${avatarId}:${bindingKind}`),
        mediaType: "application/octet-stream",
        bytes: 4096,
      },
      splatFormat: "ksplat",
      ragdollRigRef: {
        uri: `assets/splats/${avatarId}.ragdoll.json`,
        digestSRI: sha256DigestSRI(`rig:${avatarId}:${bindingKind}`),
        mediaType: "application/json",
        bytes: 1024,
      },
      bindingKind,
      totalMass_kg,
    },
  };
}

function signedMeshVolumeM3(outerMesh) {
  const pos = outerMesh.geometry.positions_m;
  const tris = outerMesh.geometry.triangles;
  let vol6 = 0;
  for (let t = 0; t < tris.length; t++) {
    const [a, b, c] = tris[t];
    const [ax, ay, az] = pos[a];
    const [bx, by, bz] = pos[b];
    const [cx, cy, cz] = pos[c];
    vol6 += ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);
  }
  return vol6 / 6;
}

function drawnObject(view, layer, id) {
  let found = null;
  view.root.traverse((node) => {
    if (!found && node.userData?.ref?.layer === layer && node.userData.ref.id === id) found = node;
  });
  return found;
}

function maxMatDiff(a, b) {
  let d = 0;
  for (let i = 0; i < 16; i++) d = Math.max(d, Math.abs(a[i] - b[i]));
  return d;
}

const { check, finish } = nodeChecks("body-provider-kit");

await check(
  "provider-capabilities-and-isolation",
  "All 3 body providers declare complete capabilities with plain-text reasons, zero renderer/DOM/clock globals, and zero peer-provider imports",
  () => {
    const glb = createGlbBodyProvider();
    const proc = createProceduralBodyProvider();
    const splat = createRagdollSplatBodyProvider();
    const inspector = createOuterMeshInspector();

    assert.equal(inspector.contract, "avatar-outer-mesh/0");

    const expected = [
      [glb, "osl-glb-body-provider/0", "glb-body", "skinned-mesh"],
      [proc, "osl-parametric-humanoid/0", "procedural-body", "procedural-mesh"],
      [splat, "osl-ragdoll-splat-provider/0", "ragdoll-splat-body", "articulated-splat"],
    ];
    for (const [prov, providerId, bodyKind, sceneRep] of expected) {
      const caps = prov.capabilities();
      assert.equal(caps.contract, "avatar-body-provider/0");
      assert.equal(caps.providerId, providerId);
      assert.equal(caps.bodyKind, bodyKind);
      assert.equal(caps.sceneRepresentation, sceneRep);
      assert.equal(caps.deterministicSeeded, "supported");
      assert.ok(Object.isFrozen(caps), `${providerId} capabilities must be frozen`);
      const capErrors = validateProviderCapabilities(caps);
      assert.deepEqual(capErrors, [], `${providerId} capability errors: ${capErrors.join("; ")}`);
    }

    // Verify source-level isolation & purity across process/bodies/.
    const walkJs = (dir) =>
      readdirSync(dir).flatMap((name) => {
        const full = join(dir, name);
        return statSync(full).isDirectory() ? walkJs(full) : /\.m?js$/.test(name) ? [full] : [];
      });
    const bodyFiles = walkJs(BODIES_DIR);
    assert.ok(bodyFiles.length >= 8, `expected >= 8 module files in process/bodies, got ${bodyFiles.length}`);

    const providerFolders = ["glb-body", "procedural-body", "ragdoll-splat-body"];
    const importRegex = /\b(?:import|export)\s+(?:[^"';]*?\s+from\s*)?["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)|\brequire\s*\(\s*["']([^"']+)["']\s*\)/g;

    for (const fullPath of bodyFiles) {
      const rel = relative(ENGINE_DIR, fullPath).split("\\").join("/");
      const codeLines = readFileSync(fullPath, "utf8")
        .split("\n")
        .filter((line) => !/^\s*\/\//.test(line))
        .join("\n");

      assert.doesNotMatch(codeLines, /\bTHREE\b/, `${rel} references global THREE`);
      assert.doesNotMatch(codeLines, /\bDate\.now\b|\bperformance\.now\b|\brequestAnimationFrame\b|\bMath\.random\b/, `${rel} uses clock or unseeded random global`);
      assert.doesNotMatch(codeLines, /\bfetch\s*\(|\bwindow\b|\bdocument\b/, `${rel} uses network or DOM global`);

      const specs = [...codeLines.matchAll(importRegex)].map((m) => m[1] ?? m[2] ?? m[3]);
      const ownProvider = providerFolders.find((d) => rel.startsWith(`process/bodies/${d}/`)) ?? null;

      for (const spec of specs) {
        assert.ok(spec.startsWith("."), `${rel} imports non-relative specifier "${spec}"`);
        const resolved = relative(ENGINE_DIR, resolve(dirname(fullPath), spec)).split("\\").join("/");
        assert.ok(
          resolved.startsWith("core/") || resolved === "process/rig/roles.mjs" || resolved.startsWith("process/bodies/"),
          `${rel} imports disallowed target "${resolved}"`,
        );
        if (ownProvider) {
          assert.notEqual(resolved, "process/bodies/index.mjs", `${rel} imports barrel index.mjs`);
          for (const other of providerFolders) {
            if (other !== ownProvider) {
              assert.ok(!resolved.startsWith(`process/bodies/${other}/`), `${rel} imports peer provider ${other}`);
            }
          }
        }
        if (rel === "process/bodies/outer-mesh.mjs") {
          for (const pDir of providerFolders) {
            assert.ok(!resolved.startsWith(`process/bodies/${pDir}/`), `outer-mesh.mjs imports provider ${pDir}`);
          }
        }
      }
    }
  },
);

await check(
  "glb-body-provider",
  "GLB body provider extracts canonical +Y/+Z/+X floor-aligned outer-mesh, distinguishes smooth vs rigid-plate skins, scales height, and is deterministic",
  () => {
    const provider = createGlbBodyProvider();
    const amy = readCharacterGlb("amy");
    const xbot = readCharacterGlb("x-bot");

    const amyInput = {
      avatarId: "amy-std",
      bodyKind: "glb-body",
      roleSet: "vrm-humanoid/1",
      glbSource: { modelRef: amy.modelRef },
    };
    const amyRes1 = provider.provide(amyInput, { seed: 11, targetHeight_m: 1.66 }, { glbBytes: amy.bytes });
    const amyRes2 = provider.provide(amyInput, { seed: 11, targetHeight_m: 1.66 }, { glbBytes: amy.bytes });
    const amyTall = provider.provide(amyInput, { seed: 11, targetHeight_m: 1.84 }, { glbBytes: amy.bytes });

    assert.equal(amyRes1.status, "ok");
    assert.equal(amyRes1.sceneRepresentation, "skinned-mesh");
    assert.equal(amyRes1.report.outputDigestSRI, amyRes2.report.outputDigestSRI, "GLB outputDigestSRI must be deterministic");
    assert.equal(amyRes1.outerMesh.topology.surfaceDigestSRI, amyRes2.outerMesh.topology.surfaceDigestSRI);

    assert.ok(Math.abs(amyRes1.outerMesh.landmarks.sole_y_m) < 1e-4, `expected floor alignment sole_y_m=0, got ${amyRes1.outerMesh.landmarks.sole_y_m}`);
    assert.equal(amyRes1.outerMesh.landmarks.measures_m.height_m, 1.66);
    assert.equal(amyTall.outerMesh.landmarks.measures_m.height_m, 1.84);
    assert.ok(
      amyTall.outerMesh.landmarks.measures_m.shoulder_width_m > amyRes1.outerMesh.landmarks.measures_m.shoulder_width_m,
      "rescaled GLB height must scale shoulder width proportionally",
    );

    // Smooth-skinned Amy vs rigid-plate X-Bot
    assert.ok(
      amyRes1.outerMesh.binding.rigidPlateShare < 0.15,
      `expected smooth skin on amy, got rigidPlateShare=${amyRes1.outerMesh.binding.rigidPlateShare}`,
    );
    assert.equal(amyRes1.report.warnings.length, 0);

    const xbotRes = provider.provide(
      {
        avatarId: "xbot-rigid",
        bodyKind: "glb-body",
        roleSet: "vrm-humanoid/1",
        glbSource: { modelRef: xbot.modelRef },
      },
      { seed: 11, targetHeight_m: 1.78 },
      { glbBytes: xbot.bytes },
    );
    assert.equal(xbotRes.status, "ok");
    assert.ok(
      xbotRes.outerMesh.binding.rigidPlateShare > 0.5,
      `expected high rigidPlateShare on x-bot, got ${xbotRes.outerMesh.binding.rigidPlateShare}`,
    );
    assert.ok(
      xbotRes.report.warnings.some((w) => /rigidPlateShare/.test(w)),
      "rigid-plate GLB must emit rigidPlateShare warning in report.warnings",
    );
  },
);

await check(
  "procedural-body-three-shapes",
  "Procedural body provider generates Genus-0 watertight manifolds across 3+ distinct proportions, scales monotonically, and reshapes in place in the Scene",
  () => {
    const provider = createProceduralBodyProvider();
    const petite = provider.provide(
      { avatarId: "proc-petite", bodyKind: "procedural-body", roleSet: "vrm-humanoid/1", proceduralParams: PROCEDURAL_BODY_PRESETS["petite-sprinter"] },
      { seed: 42 },
    );
    const swimmer = provider.provide(
      { avatarId: "proc-swimmer", bodyKind: "procedural-body", roleSet: "vrm-humanoid/1", proceduralParams: PROCEDURAL_BODY_PRESETS["tall-swimmer"] },
      { seed: 42 },
    );
    const lifter = provider.provide(
      { avatarId: "proc-lifter", bodyKind: "procedural-body", roleSet: "vrm-humanoid/1", proceduralParams: PROCEDURAL_BODY_PRESETS["broad-powerlifter"] },
      { seed: 42 },
    );
    const subdiv0Apose = provider.provide(
      {
        avatarId: "proc-apose-0",
        bodyKind: "procedural-body",
        roleSet: "vrm-humanoid/1",
        proceduralParams: { ...PROCEDURAL_BODY_PRESETS["tall-swimmer"], subdivisionLevel: 0, restPoseKind: "A" },
      },
      { seed: 42 },
    );

    for (const [label, res] of [["petite", petite], ["swimmer", swimmer], ["lifter", lifter], ["apose-0", subdiv0Apose]]) {
      assert.equal(res.status, "ok", `${label} failed`);
      assert.equal(res.sceneRepresentation, "procedural-mesh");
      assert.equal(res.outerMesh.topology.kind, "watertight-manifold");
      assert.equal(res.outerMesh.topology.openBoundaryLoops, 0);
      const topo = analyzeMeshTopology(res.outerMesh.geometry.positions_m, res.outerMesh.geometry.triangles);
      assert.equal(topo.unpairedHalfEdges, 0, `${label} has ${topo.unpairedHalfEdges} unpaired half-edges`);
      assert.equal(topo.duplicateHalfEdges, 0, `${label} has ${topo.duplicateHalfEdges} duplicate half-edges`);
      assert.equal(topo.degenerateTriangles, 0);
      const vol = signedMeshVolumeM3(res.outerMesh);
      assert.ok(vol > 0.04, `${label} signed volume must be outward positive (> 0.04 m^3), got ${vol}`);
      assert.equal(res.outerMesh.binding.rigidPlateShare, 0);
      assert.equal(res.outerMesh.landmarks.sole_y_m, 0);
    }

    // Subdivision quadruples quad/triangle density cleanly.
    assert.equal(swimmer.outerMesh.topology.triangleCount, subdiv0Apose.outerMesh.topology.triangleCount * 4);
    assert.equal(subdiv0Apose.outerMesh.restPoseKind, "A");
    assert.ok(
      subdiv0Apose.outerMesh.landmarks.wrist_l_m[1] < subdiv0Apose.outerMesh.landmarks.acromion_l_m[1] - 0.15,
      "A-pose wrists must sit below acromion height",
    );

    // Monotonic anthropometric scaling across the 3 distinct body shapes.
    const mPetite = petite.outerMesh.landmarks.measures_m;
    const mSwimmer = swimmer.outerMesh.landmarks.measures_m;
    const mLifter = lifter.outerMesh.landmarks.measures_m;
    assert.ok(mPetite.height_m < mLifter.height_m && mLifter.height_m < mSwimmer.height_m, "monotonic height_m failed");
    assert.ok(mPetite.shoulder_width_m < mSwimmer.shoulder_width_m, "monotonic shoulder_width_m failed");
    assert.ok(
      mPetite.chest_circumference_m < mSwimmer.chest_circumference_m && mSwimmer.chest_circumference_m < mLifter.chest_circumference_m,
      `monotonic chest_circumference_m failed: ${mPetite.chest_circumference_m}, ${mSwimmer.chest_circumference_m}, ${mLifter.chest_circumference_m}`,
    );
    assert.ok(
      mPetite.waist_circumference_m < mSwimmer.waist_circumference_m && mSwimmer.waist_circumference_m < mLifter.waist_circumference_m,
      "monotonic waist_circumference_m failed",
    );
    assert.ok(signedMeshVolumeM3(petite.outerMesh) < signedMeshVolumeM3(swimmer.outerMesh));
    assert.ok(signedMeshVolumeM3(swimmer.outerMesh) < signedMeshVolumeM3(lifter.outerMesh));

    // In-place Scene reshaping from petite-sprinter to broad-powerlifter via writeGeometry + writeSkinBind.
    const scene = createScene();
    scene.addLayer(createWorldLayer(), { name: "world" });
    const bundleA = petite.sceneAvatar;
    const reshapeTarget = provider.provide(
      { avatarId: "proc-petite", bodyKind: "procedural-body", roleSet: "vrm-humanoid/1", proceduralParams: PROCEDURAL_BODY_PRESETS["broad-powerlifter"] },
      { seed: 42 },
    ).sceneAvatar;

    scene.addLayer(
      {
        kind: "content",
        source: { format: "application" },
        entities: [structuredClone(bundleA.entity)],
        assets: structuredClone(bundleA.assets),
      },
      { name: "visitors" },
    );

    const adapter = new OwnX3dRenderAdapter(THREE, {});
    const view = createSceneView(adapter, scene);
    const floorBefore = drawnObject(view, "world", "stage-floor");
    const avatarGroup = drawnObject(view, "visitors", bundleA.entity.id);
    let skinnedMesh = null;
    avatarGroup.traverse((n) => { if (n.isSkinnedMesh) skinnedMesh = n; });
    assert.ok(skinnedMesh, "procedural avatar did not build SkinnedMesh");

    const rev0 = scene.revision;
    const nextGeom = reshapeTarget.assets.geometries[bundleA.generatedMeshKey];
    const nextSkel = reshapeTarget.assets.skeletons[bundleA.skeletonKey];
    scene.writeGeometry("visitors", bundleA.generatedMeshKey, "POSITION", nextGeom.attributes.POSITION);
    scene.writeGeometry("visitors", bundleA.generatedMeshKey, "NORMAL", nextGeom.attributes.NORMAL);
    scene.writeGeometry("visitors", bundleA.generatedMeshKey, "MORPH_WEIGHTS", [0.85]);
    scene.writeSkinBind("visitors", bundleA.skeletonKey, {
      bindLocalMatrices: nextSkel.bindLocalMatrices,
      inverseBindMatrices: nextSkel.inverseBindMatrices,
    });
    scene.writePose({ layer: "visitors", id: bundleA.entity.id }, reshapeTarget.initialPose);

    assert.equal(view.apply(scene.changes(rev0)), true, "procedural reshape rebuilt SceneView");
    assert.equal(drawnObject(view, "world", "stage-floor"), floorBefore, "procedural reshape rebuilt world floor");
    assert.ok(Math.abs(skinnedMesh.morphTargetInfluences[0] - 0.85) < 1e-6);

    view.dispose();
    adapter.dispose();
  },
);

await check(
  "ragdoll-splat-body-and-physics-coupling",
  "Rag-doll splat provider emits 15 rigid bodies + anisotropic Gaussians + closed proxy-cage outerMesh, settles over world colliders via createRagdollSolver, and updates Scene splats in place",
  () => {
    const provider = createRagdollSplatBodyProvider();
    for (const mode of ["rigid-proxies", "cage-deform", "joint-weights"]) {
      const res = provider.provide(makeRagdollSplatInput(`splat-${mode}`, mode), { seed: 108, targetHeight_m: 1.75 });
      assert.equal(res.status, "ok", `mode ${mode} failed`);
      assert.equal(res.sceneRepresentation, "articulated-splat");
      assert.equal(res.assets.ragdollBodiesCount, 15);
      assert.equal(res.assets.ragdollJointsCount, 14);
      assert.ok(res.assets.splatCount > 1000);
      assert.equal(res.outerMesh.topology.kind, "proxy-cage");
      assert.equal(res.outerMesh.binding.skinningKind, "rigid-segment-binding");
      assert.ok(signedMeshVolumeM3(res.outerMesh) > 0.02, "proxy-cage signed volume must be outward positive");
    }

    const res = provider.provide(makeRagdollSplatInput("splat-drop", "rigid-proxies", 75), { seed: 108, targetHeight_m: 1.75 });
    const bundle = res.sceneAvatar;
    const splatAsset = bundle.assets.splats[bundle.splatAssetKey];
    assert.equal(splatAsset.binding.proxyIds.length, 15, `expected 15 ragdoll proxyIds, got ${splatAsset.binding.proxyIds.length}`);

    const dropPose = {
      ...structuredClone(bundle.initialPose),
      rootMatrix: composeTRS([0, 1.35, 0], [0, 0, 0, 1], [1, 1, 1]),
    };
    const worldColliders = [
      { id: "floor", frame: "world", shape: "plane", normal: [0, 1, 0], offset_m: 0 },
      { id: "boulder", frame: "world", shape: "sphere", center_m: [0, 0.28, 0], radius_m: 0.24 },
    ];
    const fullRagdoll = Object.fromEntries(dropPose.jointIds.map((id) => [id, 1.0]));

    const runDrop = () => {
      const pipe = createSolverPipeline([
        createRestoreStage(),
        createBasePoseStage(),
        createRagdollSolver(bundle.ragdoll.solverOptions),
        createPoseOutputStage(),
      ]);
      let stepOut = null;
      for (let f = 0; f < 90; f++) {
        stepOut = pipe.step(1 / 60, {
          frameIndex: f,
          pose: dropPose,
          groundQuery: { rootFloorY_m: 0, leftFootFloorY_m: 0, rightFootFloorY_m: 0, normal: [0, 1, 0], friction: 0.82 },
          worldColliders,
          ragdollBlendTargets: fullRagdoll,
          externalImpulses: f === 0 ? [{ role: "spine", impulse_Ns: [1.2, 0, 1.8], pointOffset_m: [0, 0.1, 0] }] : [],
          stageInputs: { "physics.articulated-ragdoll": { captureSnapshot: f === 89 } },
        });
      }
      return stepOut;
    };

    const run1 = runDrop();
    const run2 = runDrop();

    const hipsIdx = run1.pose.jointIds.indexOf("hips");
    const settledHipsY = run1.jointWorldMatrices[hipsIdx][13];
    assert.ok(settledHipsY < 1.35 + 0.90 - 0.65, `rag-doll splat did not fall under gravity: hipsY=${settledHipsY}`);

    for (let j = 0; j < run1.pose.jointIds.length; j++) {
      const m = run1.jointWorldMatrices[j];
      assert.ok(m[13] >= 0.04, `joint ${run1.pose.jointIds[j]} penetrated floor: y=${m[13]}`);
      const dSphere = Math.hypot(m[12], m[13] - 0.28, m[14]);
      assert.ok(dSphere >= 0.28, `joint ${run1.pose.jointIds[j]} penetrated boulder sphere: d=${dSphere}`);
    }

    for (const pid of splatAsset.binding.proxyIds) {
      assert.ok(run1.completedPose.proxyTransforms[pid], `missing proxyTransform ${pid}`);
      assert.equal(
        maxMatDiff(run1.completedPose.proxyTransforms[pid].localOrHolderMatrix, run2.completedPose.proxyTransforms[pid].localOrHolderMatrix),
        0,
        `non-deterministic proxyTransform on ${pid}`,
      );
    }
    assert.ok(run1.poseSnapshot?.snapshotId, "expected poseSnapshot on rag-doll settle");

    // Mount in Scene + SceneView and verify live in-place rag-doll pose + writeSplatMask culling.
    const scene = createScene();
    scene.addLayer(createWorldLayer(), { name: "world" });
    scene.addLayer(
      {
        kind: "content",
        source: { format: "application" },
        entities: [structuredClone(bundle.entity)],
        assets: structuredClone(bundle.assets),
      },
      { name: "visitors" },
    );
    const adapter = new OwnX3dRenderAdapter(THREE, {});
    const view = createSceneView(adapter, scene);
    const ref = { layer: "visitors", id: bundle.entity.id };
    const rev = scene.revision;

    scene.writePose(ref, run1.completedPose);
    const splatMask = splatAsset.splatRegions.map((reg) => (reg === "upper" ? 0 : 1));
    const expectedVisible = splatMask.reduce((a, b) => a + b, 0);
    scene.writeSplatMask(ref, { hiddenRegions: ["upper"], splatVisibilityMask: splatMask });

    assert.equal(view.apply(scene.changes(rev)), true, "rag-doll splat pose/mask rebuilt SceneView");
    let instanced = null;
    drawnObject(view, "visitors", bundle.entity.id)?.traverse((n) => {
      if (n.userData?.isGaussianSplatAvatar) instanced = n;
    });
    assert.ok(instanced?.isInstancedMesh, "missing Gaussian splat InstancedMesh");
    assert.equal(instanced.count, expectedVisible, "splat culling mask did not update active Gaussian count");

    view.dispose();
    adapter.dispose();
  },
);

await check(
  "uniform-outer-mesh-consumer",
  "One outer-mesh inspector and one IK arm-avoidance stage consume GLB, 3 procedural shapes, and rag-doll splat outerMesh records identically",
  () => {
    const glbProv = createGlbBodyProvider();
    const procProv = createProceduralBodyProvider();
    const splatProv = createRagdollSplatBodyProvider();
    const inspector = createOuterMeshInspector();

    const amy = readCharacterGlb("amy");
    const glbBundle = glbProv.provideSceneAvatar(
      { avatarId: "u-glb", bodyKind: "glb-body", roleSet: "vrm-humanoid/1", glbSource: { modelRef: amy.modelRef } },
      { seed: 5, targetHeight_m: 1.68 },
      { glbBytes: amy.bytes },
    );
    const procPetite = procProv.provideSceneAvatar(
      { avatarId: "u-petite", bodyKind: "procedural-body", roleSet: "vrm-humanoid/1", proceduralParams: PROCEDURAL_BODY_PRESETS["petite-sprinter"] },
      { seed: 5 },
    );
    const procSwimmer = procProv.provideSceneAvatar(
      { avatarId: "u-swimmer", bodyKind: "procedural-body", roleSet: "vrm-humanoid/1", proceduralParams: PROCEDURAL_BODY_PRESETS["tall-swimmer"] },
      { seed: 5 },
    );
    const procLifter = procProv.provideSceneAvatar(
      { avatarId: "u-lifter", bodyKind: "procedural-body", roleSet: "vrm-humanoid/1", proceduralParams: PROCEDURAL_BODY_PRESETS["broad-powerlifter"] },
      { seed: 5 },
    );
    const splatBundle = splatProv.provideSceneAvatar(makeRagdollSplatInput("u-splat", "rigid-proxies"), { seed: 5, targetHeight_m: 1.75 });

    const allBundles = [glbBundle, procPetite, procSwimmer, procLifter, splatBundle];
    const batch = inspector.inspectBatch(
      allBundles.map((b) => b.outerMesh),
      { hideRegions: ["upper", "arm_l", "arm_r"] },
    );
    assert.equal(batch.count, 5);
    assert.equal(batch.allValid, true, `batch outer-mesh inspection failed: ${JSON.stringify(batch.results.map((r) => r.errors))}`);

    for (const res of batch.results) {
      const s = res.summary;
      assert.deepEqual(s.regionsPresent, [...WEAR_REGIONS], `${s.outerMeshId} missing canonical wear regions`);
      assert.ok(s.roleCount >= 15);
      assert.ok(s.colliderCount >= 7);
      assert.ok(
        s.torsoCenterSignedDistance_m < -0.02,
        `${s.outerMeshId}: torsoCenterSignedDistance_m must be negative inside torso collider, got ${s.torsoCenterSignedDistance_m}`,
      );
      assert.ok(
        s.exteriorFrontSignedDistance_m > 0.2,
        `${s.outerMeshId}: exteriorFrontSignedDistance_m must be > 0.2 m outside torso, got ${s.exteriorFrontSignedDistance_m}`,
      );
      assert.equal(s.hidingProbe.allowed, true, `${s.outerMeshId}: upper/arm hiding should be allowed`);
      if (s.hidingMode === "triangle-mask") {
        assert.ok(s.hidingProbe.hiddenTriangleCount > 0 && s.hidingProbe.activeTriangleCount > 0);
      }
    }

    // Disallowed face hiding must be uniformly refused across every archetype.
    for (const b of allBundles) {
      const faceHide = inspector.inspect(b.outerMesh, { hideRegions: ["face"] });
      assert.equal(faceHide.valid, true);
      assert.equal(faceHide.summary.hidingProbe.allowed, false, `${b.outerMesh.outerMeshId} allowed hiding unhideable face region`);
    }

    // Feed every archetype's outerMesh + solverRig into the exact same createArmAvoidStage consumer.
    for (const b of allBundles) {
      const pipe = createSolverPipeline(
        [
          createRestoreStage(),
          createBasePoseStage(),
          createArmAvoidStage({ forearmRadiusM: 0.04, handRadiusM: 0.04 }),
          createPoseOutputStage(),
        ],
        { rig: b.solverRig, outerMesh: b.outerMesh },
      );

      // Rotate rightUpperArm + rightLowerArm across the chest so forearm invades the torso collider proxy.
      const pose = structuredClone(b.initialPose);
      const rUpBone = b.solverRig.roleMap.rightUpperArm;
      const rLoBone = b.solverRig.roleMap.rightLowerArm;
      const iUp = pose.jointIds.indexOf(rUpBone);
      const iLo = pose.jointIds.indexOf(rLoBone);
      const trsUp = b.solverRig.restPose[rUpBone];
      const trsLo = b.solverRig.restPose[rLoBone];
      // Swing right upper arm down/forward and bend elbow inward across chest (+X/+Z).
      const qSwingIn = [0.18, -0.52, -0.52, 0.653];
      const qNorm = (q) => {
        const l = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
        return [q[0] / l, q[1] / l, q[2] / l, q[3] / l];
      };
      const qElbowIn = [0, -0.62, 0, 0.7846];
      pose.jointLocalMatrices[iUp] = composeTRS(trsUp.translation, qNorm(qSwingIn), trsUp.scale);
      pose.jointLocalMatrices[iLo] = composeTRS(trsLo.translation, qNorm(qElbowIn), trsLo.scale);

      const out = pipe.step(1 / 60, { pose, outerMesh: b.outerMesh });
      assert.equal(out.refused.length, 0, `${b.outerMesh.outerMeshId} arm-avoid produced refusals: ${JSON.stringify(out.refused)}`);
      assert.ok(out.completedPose.jointLocalMatrices.every((m) => m.every(Number.isFinite)));
      assert.ok(out.reports["ik.avoid-arms"].push_m >= 0, `${b.outerMesh.outerMeshId} invalid avoid-arms report`);
    }
  },
);

await check(
  "scene-side-by-side-coexistence",
  "GLB, procedural, and rag-doll splat avatars coexist side by side in one Scene and SceneView with 0 world rebuilds and 1x GPU disposal",
  () => {
    const amy = readCharacterGlb("amy");
    const glbBundle = createGlbBodyProvider().provideSceneAvatar(
      { avatarId: "sbs-glb", bodyKind: "glb-body", roleSet: "vrm-humanoid/1", glbSource: { modelRef: amy.modelRef } },
      { seed: 21, targetHeight_m: 1.68 },
      { glbBytes: amy.bytes },
    );
    const procBundle = createProceduralBodyProvider().provideSceneAvatar(
      { avatarId: "sbs-proc", bodyKind: "procedural-body", roleSet: "vrm-humanoid/1", proceduralParams: PROCEDURAL_BODY_PRESETS["tall-swimmer"] },
      { seed: 21 },
    );
    const splatBundle = createRagdollSplatBodyProvider().provideSceneAvatar(
      makeRagdollSplatInput("sbs-splat", "rigid-proxies"),
      { seed: 21, targetHeight_m: 1.75 },
    );

    const placeRoot = (pose, x, y, z) => ({
      ...structuredClone(pose),
      rootMatrix: composeTRS([x, y, z], [0, 0, 0, 1], [1, 1, 1]),
    });

    const eGlb = structuredClone(glbBundle.entity);
    eGlb.components.skin.pose = placeRoot(eGlb.components.skin.pose, -1.4, 0, 0);
    const eProc = structuredClone(procBundle.entity);
    eProc.components.skin.pose = placeRoot(eProc.components.skin.pose, 0, 0, 0);
    const eSplat = structuredClone(splatBundle.entity);
    eSplat.components.splat.pose = placeRoot(eSplat.components.splat.pose, 1.4, 0.3, 0);

    const mergedAssets = {
      skeletons: { ...glbBundle.assets.skeletons, ...procBundle.assets.skeletons, ...splatBundle.assets.skeletons },
      geometries: { ...glbBundle.assets.geometries, ...procBundle.assets.geometries, ...splatBundle.assets.geometries },
      materials: { ...glbBundle.assets.materials, ...procBundle.assets.materials },
      textures: { ...glbBundle.assets.textures },
      images: { ...glbBundle.assets.images },
      splats: { ...splatBundle.assets.splats },
    };

    const scene = createScene();
    scene.addLayer(createWorldLayer(), { name: "world" });
    scene.addLayer(
      {
        kind: "content",
        source: { format: "application" },
        entities: [eGlb, eProc, eSplat],
        assets: mergedAssets,
      },
      { name: "visitors" },
    );

    const adapter = new OwnX3dRenderAdapter(THREE, {});
    const view = createSceneView(adapter, scene);
    const floorRef = drawnObject(view, "world", "stage-floor");
    assert.ok(floorRef, "missing stage-floor in SceneView");

    const glbGroup = drawnObject(view, "visitors", eGlb.id);
    const procGroup = drawnObject(view, "visitors", eProc.id);
    const splatGroup = drawnObject(view, "visitors", eSplat.id);
    assert.ok(glbGroup && procGroup && splatGroup, "not all 3 avatar archetypes mounted in SceneView");

    // Step solvers and apply live poses + masks + morphs in place.
    const pipeGlb = createSolverPipeline([createRestoreStage(), createBasePoseStage(), createFootPlantStage(), createHandReachStage(), createPoseOutputStage()]);
    const pipeProc = createSolverPipeline([createRestoreStage(), createBasePoseStage(), createFootPlantStage(), createPoseOutputStage()]);
    const pipeSplat = createSolverPipeline([createRestoreStage(), createBasePoseStage(), createRagdollSolver(splatBundle.ragdoll.solverOptions), createPoseOutputStage()]);

    const rev0 = scene.revision;
    const outGlb = pipeGlb.step(1 / 60, {
      pose: eGlb.components.skin.pose,
      groundQuery: { rootFloorY_m: 0, leftFootFloorY_m: 0, rightFootFloorY_m: 0, normal: [0, 1, 0], friction: 0.8 },
    });
    const outProc = pipeProc.step(1 / 60, {
      pose: eProc.components.skin.pose,
      groundQuery: { rootFloorY_m: 0.04, leftFootFloorY_m: 0.04, rightFootFloorY_m: 0.04, normal: [0, 1, 0], friction: 0.8 },
    });
    const outSplat = pipeSplat.step(1 / 60, {
      pose: eSplat.components.splat.pose,
      groundQuery: { rootFloorY_m: 0, leftFootFloorY_m: 0, rightFootFloorY_m: 0, normal: [0, 1, 0], friction: 0.8 },
      ragdollBlendTargets: Object.fromEntries(eSplat.components.splat.pose.jointIds.map((j) => [j, 1])),
    });

    scene.writePose({ layer: "visitors", id: eGlb.id }, outGlb.completedPose);
    scene.writePose({ layer: "visitors", id: eProc.id }, outProc.completedPose);
    scene.writeGeometry("visitors", procBundle.generatedMeshKey, "MORPH_WEIGHTS", [0.75]);
    scene.writePose({ layer: "visitors", id: eSplat.id }, outSplat.completedPose);
    assert.equal(view.apply(scene.changes(rev0)), true, "side-by-side pose updates rebuilt SceneView");

    const rev1 = scene.revision;
    const splatAsset = splatBundle.assets.splats[splatBundle.splatAssetKey];
    const splatMask = splatAsset.splatRegions.map((r) => (r === "arm_l" ? 0 : 1));
    scene.writeSplatMask({ layer: "visitors", id: eSplat.id }, { hiddenRegions: ["arm_l"], splatVisibilityMask: splatMask });

    assert.equal(view.apply(scene.changes(rev1)), true, "side-by-side updates rebuilt SceneView");
    assert.equal(drawnObject(view, "world", "stage-floor"), floorRef, "side-by-side updates rebuilt world floor");

    let splatInstanced = null;
    splatGroup.traverse((n) => { if (n.userData?.isGaussianSplatAvatar) splatInstanced = n; });
    assert.equal(
      splatInstanced.count,
      splatMask.reduce((a, b) => a + b, 0),
      "side-by-side writeSplatMask did not update splat count",
    );

    // Track GPU resource disposal across all 3 archetypes.
    const gpuTracked = new Map();
    const track = (res) => {
      if (!res || gpuTracked.has(res)) return;
      gpuTracked.set(res, 0);
      if (typeof res.addEventListener === "function") {
        res.addEventListener("dispose", () => gpuTracked.set(res, gpuTracked.get(res) + 1));
      } else if (typeof res.dispose === "function") {
        const orig = res.dispose.bind(res);
        res.dispose = () => {
          gpuTracked.set(res, gpuTracked.get(res) + 1);
          return orig();
        };
      }
    };
    for (const grp of [glbGroup, procGroup]) {
      grp.traverse((n) => {
        if (n.isSkinnedMesh) {
          track(n.geometry);
          track(n.material);
          track(n.skeleton);
        }
      });
    }
    track(splatInstanced);
    track(splatInstanced.geometry);
    track(splatInstanced.material);

    view.dispose();
    adapter.dispose();
    assert.ok(
      [...gpuTracked.values()].every((c) => c === 1),
      `GPU resources across the 3 archetypes were not each disposed once: ${JSON.stringify([...gpuTracked.values()])}`,
    );
  },
);

await check(
  "explicit-refusals-and-faults",
  "Providers and outer-mesh inspector refuse '+' IDs, bad seeds, renderer leaks, unsupported hiding modes, missing roles, and malformed outer-meshes cleanly",
  () => {
    const glbProv = createGlbBodyProvider();
    const procProv = createProceduralBodyProvider();
    const splatProv = createRagdollSplatBodyProvider();

    // '+' in avatarId
    const plusRefusal = procProv.provide(
      { avatarId: "bad+id", bodyKind: "procedural-body", roleSet: "vrm-humanoid/1", proceduralParams: PROCEDURAL_BODY_PRESETS["petite-sprinter"] },
      { seed: 1 },
    );
    assert.equal(plusRefusal.status, "refused", "avatarId containing '+' must be refused");
    assert.match(plusRefusal.refused, /INVALID_AVATAR_ID/);

    // Invalid seed
    const seedRefusal = procProv.provide(
      { avatarId: "ok-id", bodyKind: "procedural-body", roleSet: "vrm-humanoid/1", proceduralParams: PROCEDURAL_BODY_PRESETS["petite-sprinter"] },
      { seed: -3 },
    );
    assert.equal(seedRefusal.status, "refused");
    assert.match(seedRefusal.refused, /INVALID_SEED/);

    // Leaked Three.js handle
    const leakRefusal = procProv.provide(
      {
        avatarId: "leak-id",
        bodyKind: "procedural-body",
        roleSet: "vrm-humanoid/1",
        proceduralParams: PROCEDURAL_BODY_PRESETS["petite-sprinter"],
        sneakyMesh: { isSkinnedMesh: true },
      },
      { seed: 0 },
    );
    assert.equal(leakRefusal.status, "refused");
    assert.match(leakRefusal.refused, /THREE_OBJECT_LEAK/);

    // Unavailable triangle-mask on ragdoll-splat-body
    const modeRefusal = splatProv.provide(makeRagdollSplatInput("splat-bad-mask"), {
      seed: 1,
      preferredHidingMode: "triangle-mask",
    });
    assert.equal(modeRefusal.status, "refused");
    assert.match(modeRefusal.refused, /UNSUPPORTED_HIDING_MODE/);

    // Corrupt GLB bytes & missing GLB bytes
    const noBytesRefusal = glbProv.provide(
      {
        avatarId: "no-bytes",
        bodyKind: "glb-body",
        roleSet: "vrm-humanoid/1",
        glbSource: { modelRef: { uri: "a.glb", digestSRI: sha256DigestSRI("x"), mediaType: "model/gltf-binary", bytes: 4 } },
      },
      { seed: 0 },
      {},
    );
    assert.equal(noBytesRefusal.status, "refused");
    assert.match(noBytesRefusal.refused, /MISSING_GLB_BYTES/);

    const badGlbRefusal = glbProv.provide(
      {
        avatarId: "bad-bytes",
        bodyKind: "glb-body",
        roleSet: "vrm-humanoid/1",
        glbSource: { modelRef: { uri: "a.glb", digestSRI: sha256DigestSRI("x"), mediaType: "model/gltf-binary", bytes: 32 } },
      },
      { seed: 0 },
      { glbBytes: new Uint8Array(32) },
    );
    assert.equal(badGlbRefusal.status, "refused");
    assert.match(badGlbRefusal.refused, /GLB_PARSE_ERROR/);

    // Impossible procedural proportions
    const badPropRefusal = procProv.provide(
      {
        avatarId: "impossible-legs",
        bodyKind: "procedural-body",
        roleSet: "vrm-humanoid/1",
        proceduralParams: { ...PROCEDURAL_BODY_PRESETS["tall-swimmer"], height_m: 1.6, inseam_length_m: 1.5 },
      },
      { seed: 0 },
    );
    assert.equal(badPropRefusal.status, "refused");
    assert.match(badPropRefusal.refused, /IMPOSSIBLE_PROPORTIONS/);

    // Malformed outer-mesh checks via inspectOuterMesh
    const validOuter = structuredClone(
      procProv.provide(
        { avatarId: "valid-proc", bodyKind: "procedural-body", roleSet: "vrm-humanoid/1", proceduralParams: PROCEDURAL_BODY_PRESETS["petite-sprinter"] },
        { seed: 1 },
      ).outerMesh,
    );

    const wrongAxes = structuredClone(validOuter);
    wrongAxes.frame.up = "+Z";
    assert.equal(inspectOuterMesh(wrongAxes).valid, false);
    assert.ok(inspectOuterMesh(wrongAxes).errors.some((e) => /canonical frame/.test(e)));

    const missingFoot = structuredClone(validOuter);
    delete missingFoot.binding.roles.rightFoot;
    assert.equal(inspectOuterMesh(missingFoot).valid, false);
    assert.ok(inspectOuterMesh(missingFoot).errors.some((e) => /required role/.test(e)));

    const badCollider = structuredClone(validOuter);
    badCollider.colliderProxies[1].radius_m = -0.05;
    assert.equal(inspectOuterMesh(badCollider).valid, false);
    assert.ok(inspectOuterMesh(badCollider).errors.some((e) => /collider/.test(e)));
  },
);

await check(
  "schema-and-fixture-parity",
  "Published modular-avatar positive and planted-invalid fixtures and live provider responses match schema key sets and semantic invariants",
  () => {
    assert.ok(MODULAR_AVATAR_DOCS_DIR, "could not locate docs/engine/modular-avatar directory");

    const positiveOuterFixtures = [
      "fixture-outer-mesh-glb.json",
      "fixture-outer-mesh-procedural.json",
      "fixture-outer-mesh-ragdoll-splat.json",
    ];
    for (const fname of positiveOuterFixtures) {
      const doc = JSON.parse(readFileSync(join(MODULAR_AVATAR_DOCS_DIR, fname), "utf8"));
      const rep = inspectOuterMesh(doc);
      assert.equal(rep.valid, true, `${fname} failed inspectOuterMesh: ${rep.errors.join("; ")}`);
    }

    const positiveProviderFixtures = [
      "fixture-provider-glb.json",
      "fixture-provider-procedural.json",
      "fixture-provider-ragdoll-splat.json",
    ];
    for (const fname of positiveProviderFixtures) {
      const doc = JSON.parse(readFileSync(join(MODULAR_AVATAR_DOCS_DIR, fname), "utf8"));
      const capErrs = validateProviderCapabilities(doc.capabilities);
      assert.deepEqual(capErrs, [], `${fname} capabilities failed: ${capErrs.join("; ")}`);
      if (doc.response.outerMesh?.schema === "avatar-outer-mesh/0") {
        const rep = inspectOuterMesh(doc.response.outerMesh);
        assert.equal(rep.valid, true, `${fname} embedded outerMesh failed: ${rep.errors.join("; ")}`);
      }
    }

    // Planted-invalid contract fixtures
    const badCapDoc = JSON.parse(readFileSync(join(MODULAR_AVATAR_DOCS_DIR, "bad-provider-missing-capability.json"), "utf8"));
    const badCapErrs = validateProviderCapabilities(badCapDoc.capabilities);
    assert.ok(
      badCapErrs.some((e) => /capability/i.test(e)),
      "bad-provider-missing-capability.json must fail validateProviderCapabilities",
    );

    const negativeOuter = [
      ["bad-outer-mesh-wrong-axes.json", /canonical frame/i],
      ["bad-outer-mesh-invalid-collider.json", /collider/i],
      ["bad-outer-mesh-missing-required-role.json", /required role/i],
    ];
    for (const [fname, pattern] of negativeOuter) {
      const doc = JSON.parse(readFileSync(join(MODULAR_AVATAR_DOCS_DIR, fname), "utf8"));
      const rep = inspectOuterMesh(doc);
      assert.equal(rep.valid, false, `${fname} wrongly passed inspectOuterMesh`);
      assert.ok(rep.errors.some((e) => pattern.test(e)), `${fname} missed expected error ${pattern}: ${rep.errors.join("; ")}`);
    }

    // Verify JSON serialization of live responses contains only schema-allowed keys (sceneAvatar stays non-enumerable).
    const amy = readCharacterGlb("amy");
    const liveResponses = [
      createGlbBodyProvider().provide(
        { avatarId: "schema-glb", bodyKind: "glb-body", roleSet: "vrm-humanoid/1", glbSource: { modelRef: amy.modelRef } },
        { seed: 9 },
        { glbBytes: amy.bytes },
      ),
      createProceduralBodyProvider().provide(
        { avatarId: "schema-proc", bodyKind: "procedural-body", roleSet: "vrm-humanoid/1", proceduralParams: PROCEDURAL_BODY_PRESETS["petite-sprinter"] },
        { seed: 9 },
      ),
      createRagdollSplatBodyProvider().provide(makeRagdollSplatInput("schema-splat"), { seed: 9 }),
    ];
    for (const res of liveResponses) {
      assert.equal(res.status, "ok");
      assert.ok(res.sceneAvatar, "non-enumerable sceneAvatar bundle missing");
      const serialized = JSON.parse(JSON.stringify(res));
      assert.deepEqual(
        Object.keys(serialized).sort(),
        ["assets", "bodyRecord", "outerMesh", "report", "sceneRepresentation", "status"],
      );
      assert.equal(serialized.sceneAvatar, undefined, "sceneAvatar leaked into enumerable JSON keys");
    }
  },
);

await check(
  "multi-primitive-glb-slot-hiding",
  "Multi-primitive GLB avatars emit independent primitive slotIds and heterogeneous multi-primitive slots mask each index buffer independently via byPrimitive without cross-primitive corruption",
  () => {
    const provider = createGlbBodyProvider();
    const xbot = readCharacterGlb("x-bot");
    const xbotRes = provider.provide(
      { avatarId: "xbot-multi-prim", bodyKind: "glb-body", roleSet: "vrm-humanoid/1", glbSource: { modelRef: xbot.modelRef } },
      { seed: 11 },
      { glbBytes: xbot.bytes },
    );
    assert.equal(xbotRes.status, "ok");
    const glbBundle = xbotRes.sceneAvatar;
    assert.ok(glbBundle.entity.components.skin.meshes.length > 1, "multi-primitive GLB must emit > 1 independent slotId");
    assert.deepEqual(
      glbBundle.entity.components.skin.meshes.map((m) => m.slotId),
      glbBundle.entity.components.skin.meshes.map((_, idx) => `body-base-${idx}`),
      "multi-primitive GLB slots must be keyed body-base-0, body-base-1, ...",
    );

    const scene = createScene();
    scene.addLayer(createWorldLayer(), { name: "world" });
    scene.addLayer(
      {
        kind: "content",
        source: { format: "application" },
        entities: [structuredClone(glbBundle.entity)],
        assets: structuredClone(glbBundle.assets),
      },
      { name: "visitors" },
    );

    // Also add an explicit heterogeneous multi-primitive slot entity sharing one slotId.
    const skelKey = glbBundle.skeletonKey;
    const geomAKey = "geom-hetero-a";
    const geomBKey = "geom-hetero-b";
    const matAKey = Object.keys(glbBundle.assets.materials)[0];
    scene.addAsset("visitors", "geometries", geomAKey, {
      type: "mesh",
      mode: 4,
      attributes: {
        POSITION: [
          0, 0, 0, 1, 0, 0, 0, 1, 0,
          0, 0, 0.2, 1, 0, 0.2, 0, 1, 0.2,
        ],
        JOINTS_0: new Array(24).fill(0),
        WEIGHTS_0: Array.from({ length: 24 }, (_, k) => (k % 4 === 0 ? 1 : 0)),
      },
      indices: [0, 1, 2, 3, 4, 5],
    });
    scene.addAsset("visitors", "geometries", geomBKey, {
      type: "mesh",
      mode: 4,
      attributes: {
        POSITION: [
          0, 0, 0, 0.5, 0, 0, 0, 0.5, 0,
          0.5, 0.5, 0, 0, 0, 0.4,
        ],
        JOINTS_0: new Array(20).fill(0),
        WEIGHTS_0: Array.from({ length: 20 }, (_, k) => (k % 4 === 0 ? 1 : 0)),
      },
      indices: [0, 1, 2, 1, 3, 2, 2, 3, 4],
    });
    scene.addEntity("visitors", {
      id: "avatar-multi-prim-slot",
      name: "multi-prim-slot",
      parent: null,
      transform: IDENTITY_TRANSFORM,
      components: {
        skin: {
          representation: "skinned-mesh",
          bodyKind: "glb-body",
          skeleton: skelKey,
          pose: structuredClone(glbBundle.initialPose),
          meshes: [
            {
              slotId: "body-multi",
              role: "body",
              wearOrder: 0,
              primitives: [
                { geometry: geomAKey, material: matAKey },
                { geometry: geomBKey, material: matAKey },
              ],
            },
          ],
        },
      },
      source: null,
      extras: {},
    });

    const adapter = new OwnX3dRenderAdapter(THREE, {});
    const view = createSceneView(adapter, scene);
    const floorRef = drawnObject(view, "world", "stage-floor");
    const xbotGroup = drawnObject(view, "visitors", glbBundle.entity.id);
    const xbotMeshes = [];
    xbotGroup.traverse((n) => { if (n.isSkinnedMesh) xbotMeshes.push(n); });
    const meshSlot0 = xbotMeshes.find((m) => m.userData.slotId === "body-base-0");
    const meshSlot1 = xbotMeshes.find((m) => m.userData.slotId === "body-base-1");
    assert.ok(meshSlot0 && meshSlot1, "missing independent SkinnedMeshes for multi-primitive GLB");
    const initIdx1 = Array.from(meshSlot1.geometry.index.array);

    const g0 = scene.asset("visitors", "geometries", glbBundle.entity.components.skin.meshes[0].primitives[0].geometry);
    const tri0Count = Math.floor(g0.indices.length / 3);
    const mask0 = Array.from({ length: tri0Count }, (_, t) => (t < Math.ceil(tri0Count / 2) ? 0 : 1));
    const revBeforeXbot = scene.revision;
    scene.writeTriangleMask({ layer: "visitors", id: glbBundle.entity.id }, "body-base-0", {
      hiddenRegions: ["upper"],
      triangleVisibilityMask: mask0,
    });
    assert.equal(view.apply(scene.changes(revBeforeXbot)), true, "xbot body-base-0 mask rebuilt view");
    assert.equal(drawnObject(view, "world", "stage-floor"), floorRef, "xbot mask rebuilt floor");
    assert.ok(meshSlot0.geometry.index.count < g0.indices.length, "body-base-0 index buffer was not reduced");
    assert.deepEqual(
      Array.from(meshSlot1.geometry.index.array),
      initIdx1,
      "masking body-base-0 corrupted body-base-1 index buffer",
    );

    // Heterogeneous single-slot multi-primitive: scalar mask mismatch must fail closed, byPrimitive masks independently.
    const multiGroup = drawnObject(view, "visitors", "avatar-multi-prim-slot");
    const multiMeshes = [];
    multiGroup.traverse((n) => { if (n.isSkinnedMesh) multiMeshes.push(n); });
    assert.equal(multiMeshes.length, 2);
    const [mPrimA, mPrimB] = multiMeshes;
    const refusedRev = scene.revision;
    assert.throws(
      () => scene.writeTriangleMask({ layer: "visitors", id: "avatar-multi-prim-slot" }, "body-multi", {
        hiddenRegions: ["upper"],
        triangleVisibilityMask: [1, 0],
      }),
      /triangleVisibilityMask/,
      "scalar triangleVisibilityMask must fail closed on heterogeneous multi-primitive slot",
    );
    assert.equal(scene.revision, refusedRev);

    const revBeforeMulti = scene.revision;
    scene.writeTriangleMask({ layer: "visitors", id: "avatar-multi-prim-slot" }, "body-multi", {
      byPrimitive: {
        [geomAKey]: { hiddenRegions: ["upper"], triangleVisibilityMask: [0, 1] },
        [geomBKey]: { hiddenRegions: ["leg_l"], triangleVisibilityMask: [1, 0, 1] },
      },
    });
    assert.equal(view.apply(scene.changes(revBeforeMulti)), true, "multi-primitive byPrimitive mask rebuilt view");
    assert.equal(drawnObject(view, "world", "stage-floor"), floorRef, "multi-primitive byPrimitive rebuilt floor");
    assert.deepEqual(Array.from(mPrimA.geometry.index.array), [3, 4, 5], "primA did not get independent active indices");
    assert.deepEqual(Array.from(mPrimB.geometry.index.array), [0, 1, 2, 2, 3, 4], "primB got cross-primitive indices");
    assert.equal(scene.asset("visitors", "geometries", geomAKey).indices.length, 6);
    assert.equal(scene.asset("visitors", "geometries", geomBKey).indices.length, 9);

    adapter.dispose();
  },
);

const fault = (statement, name, file, find, replace, expect) => ({
  statement,
  name,
  expect,
  edits: [{ file, find, replace }],
});

await finish({
  checkFile: "src/body-provider-kit-check.mjs",
  faults: [
    fault(
      "provider-capabilities-and-isolation",
      "bodies barrel leaks global THREE reference",
      "runtime/scene-core/public/process/bodies/index.mjs",
      'export { createRagdollSplatBodyProvider } from "./ragdoll-splat-body/index.mjs";',
      'export { createRagdollSplatBodyProvider } from "./ragdoll-splat-body/index.mjs";\nexport const _badThree = globalThis.THREE;',
      /references global THREE/,
    ),
    fault(
      "glb-body-provider",
      "GLB floor shift leaves sole floating abovecanonical origin",
      "runtime/scene-core/public/process/bodies/glb-body/provider.mjs",
      "const floorShiftY = -minYawY * scaleFactor;",
      "const floorShiftY = 0.25 - minYawY * scaleFactor;",
      /expected floor alignment sole_y_m=0/,
    ),
    fault(
      "procedural-body-three-shapes",
      "procedural chest circumference ignores input parameter",
      "runtime/scene-core/public/process/bodies/procedural-body/provider.mjs",
      "const chestCirc = p.chest_circumference_m * scaleRatio;",
      "const chestCirc = 0.85;",
      /monotonic chest_circumference_m failed/,
    ),
    fault(
      "ragdoll-splat-body-and-physics-coupling",
      "ragdoll splat truncates rigid proxyIds table",
      "runtime/scene-core/public/process/bodies/ragdoll-splat-body/provider.mjs",
      "const proxyIds = segments.map((s) => s.proxyId);",
      "const proxyIds = segments.slice(0, 5).map((s) => s.proxyId);",
      /expected 15 ragdoll proxyIds|PROXY_INDEX/,
    ),
    fault(
      "uniform-outer-mesh-consumer",
      "outer-mesh signed distance loses interior negative sign",
      "runtime/scene-core/public/process/bodies/outer-mesh.mjs",
      "return { signedDistance_m: round6(minSigned), nearestProxyId, insideCollider: minSigned < 0 };",
      "return { signedDistance_m: round6(Math.abs(minSigned)), nearestProxyId, insideCollider: false };",
      /torsoCenterSignedDistance_m must be negative inside torso collider/,
    ),
    fault(
      "scene-side-by-side-coexistence",
      "SceneView ignores writeSplatMask in side-by-side scene",
      "runtime/scene-core/public/render/three/scene-view.mjs",
      "const setSplatMask = (ref) => {",
      "const setSplatMask = (ref) => { if (ref) return;",
      /side-by-side writeSplatMask did not update splat count/,
    ),
    fault(
      "explicit-refusals-and-faults",
      "provider accepts '+' character inside avatarId",
      "runtime/scene-core/public/process/bodies/outer-mesh.mjs",
      'if (input.avatarId.includes("+")) {',
      'if (false && input.avatarId.includes("+")) {',
      /avatarId containing '\+' must be refused/,
    ),
    fault(
      "schema-and-fixture-parity",
      "sceneAvatar leaks as enumerable property on provider response JSON",
      "runtime/scene-core/public/process/bodies/outer-mesh.mjs",
      "    enumerable: false,",
      "    enumerable: true,",
      /sceneAvatar|deepEqual/,
    ),
    fault(
      "multi-primitive-glb-slot-hiding",
      "GLB body provider merges multi-primitive GLB meshes under a single body-base slotId",
      "runtime/scene-core/public/process/bodies/glb-body/provider.mjs",
      "          meshes: bodyPrimitives.length === 1",
      "          meshes: true",
      /multi-primitive GLB|body-base-0|slotId/,
    ),
  ],
});
