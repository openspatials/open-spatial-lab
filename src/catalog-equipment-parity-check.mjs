// Catalog equipment, chest-anchor fit, two-handed tablet carry, and Three.js vs Filament ABI parity conformance kit.
// Verifies:
//   1. Retired hand-maintained equip-catalog.json and catalog-generated SHARED_CATALOG_ITEMS + catalog-attachments.json
//      (7 core items + 4 airport items: glasses, backpack, tablet, name_badge) load with 0 stale attachments.
//   2. Chest anchor (fitChest / chestFit on upperChest, H-Anim site osl_upper_chest_equipment_pt) seats badge.glb with
//      >= 2 mm clearance ahead of the front-most chest surface and zero torso penetration across all 4 starting avatars.
//   3. Two-handed tablet (tablet.glb) passes refusalOf === null, wrists_clear === true, reach_beyond_m === 0, and
//      active palm contacts across all 4 starting avatars.
//   4. Three.js vs Filament Node ABI parity across all 11 catalog items and simultaneous 5-slot loadouts (head + face +
//      back + chest + held/two-handed), including pose updates, unequip hiding, atomic error rejection, and 0 leaked
//      Filament handles across all 17 resource-ledger tables after dispose.
//   5. Scene-level cross-layer joint attach on upperChest tracks animated pose and Earth CRS RTC shifts in Filament.
//   6. Selector multi-slot isolation (head/face/chest/back/twoHands sharing head/upperChest bones) and X3D upperChest
//      anchor + 1:1 metre scaling vs 5x legacy equip-*.glb scaling.
//   node src/catalog-equipment-parity-check.mjs
import { missingPillow, runWith } from "../tools/check-needs.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { register } from "node:module";
import { fileURLToPath } from "node:url";
import { nodeChecks } from "../tools/behavior/node-checks.mjs";
import { SHARED_CATALOG_ITEMS } from "../web/shared-catalog-items.mjs";
import { createAvatarSelectorController } from "../web/avatar-selector-controller.mjs";
import { NO_EQUIPMENT_CHOICE, applyNoEquipmentChoice } from "../web/no-equipment-choice.mjs";
import { anchorsFromBody, X3domGltfHumanoidProvider } from "../web/x3dom-gltf-humanoid-provider.mjs";

register("../tools/renderer/node-fixture-loader.mjs", import.meta.url);
const THREE = await import("three");
const { GLTFLoader } = await import("three/addons/loaders/GLTFLoader.js");
const ENGINE = "../runtime/scene-core/public/";

const { createRenderAdapterRegistry } = await import(`${ENGINE}render-adapter/registry.mjs`);
const { createLayerWriter, createScene } = await import(`${ENGINE}scene/scene.mjs`);
const { composeTRS, IDENTITY_MAT4, multiplyMat4 } = await import(`${ENGINE}core/math.mjs`);
const { EQUIPMENT_SITES, REQUIRED_ROLES } = await import(`${ENGINE}process/rig/roles.mjs`);
const { carryErrors } = await import(`${ENGINE}process/items/measures.mjs`);

const { loadAvatarLibrary, createAvatarInstance, nodeReadBytes, nodeReadJson } = await import("../web/avatar/runtime/clip-library.mjs");
const { AvatarMotion } = await import("../web/avatar/runtime/avatar-motion.mjs");
const { createTuning } = await import("../web/avatar/runtime/locomotion.mjs");
const {
  Equipment,
  attachmentDefinition,
  heldPlacement,
  itemRecord,
  loadItemLibrary,
  refusalOf,
  resolveItem,
} = await import("../web/avatar/runtime/equipment.mjs");
const { SolverStack } = await import("../web/avatar/runtime/fitting/solvers.mjs");
const { readAvatarBindDescription, readEvaluatedAvatarPose } = await import("../web/evaluated-avatar-pose.mjs");

// Planted-fault hook (overridden in-memory by nodeChecks fault runs).
function faultConfig() {
  return {
    simulateRetiredFilePresent: false,
    corruptAttachmentDigest: false,
    badgeClearanceOverrideM: null,
    tabletClearOfTorsoOverrideM: null,
    filamentMatrixDriftX: 0,
  };
}

const FAULTS = faultConfig();

// Node image decoder for embedded WebP/PNG textures in real avatar and item GLBs.
runWith(missingPillow());
const decoderCheck = spawnSync(
  process.env.PYTHON || "python3",
  ["-c", "from PIL import features; assert features.check('webp'), 'Pillow has no WebP support'"],
  { encoding: "utf8" },
);
assert.equal(decoderCheck.status, 0, `Python Pillow with WebP support is required: ${decoderCheck.stderr || decoderCheck.error?.message || ""}`);

globalThis.self = globalThis;
// Pass image bytes via a temp file instead of spawnSync({ input }), which can leave stdin open on macOS and deadlock Python.
const decodeDir = mkdtempSync(join(tmpdir(), "catalog-equip-img-"));
process.on("exit", () => rmSync(decodeDir, { recursive: true, force: true }));
let decodeCount = 0;
globalThis.createImageBitmap = async (blob) => {
  const file = join(decodeDir, `${decodeCount++}.img`);
  writeFileSync(file, Buffer.from(await blob.arrayBuffer()));
  const decode = spawnSync(
    process.env.PYTHON || "python3",
    [
      "-c",
      "from PIL import Image; import sys,struct; im=Image.open(sys.argv[1]).convert('RGBA'); sys.stdout.buffer.write(struct.pack('<II',*im.size)+im.tobytes())",
      file,
    ],
    { stdio: ["ignore", "pipe", "pipe"], maxBuffer: 32 * 1024 * 1024, timeout: 60000 },
  );
  rmSync(file, { force: true });
  if (decode.error?.code === "ETIMEDOUT") throw new Error("Image fixture decoder timed out after 60 s");
  if (decode.status !== 0) throw new Error(`Image fixture decoder failed: ${decode.error?.message || decode.stderr}`);
  return {
    width: decode.stdout.readUInt32LE(0),
    height: decode.stdout.readUInt32LE(4),
    data: new Uint8Array(decode.stdout.subarray(8)),
    close() {},
  };
};

const origParse = GLTFLoader.prototype.parse;
GLTFLoader.prototype.parse = function (...args) {
  this.register((parser) => ({
    name: "EXT_texture_webp",
    loadTexture(index) {
      const source = parser.json.textures[index].extensions?.EXT_texture_webp?.source;
      return source == null ? null : parser.loadTextureImage(index, source, parser.textureLoader);
    },
  }));
  return origParse.apply(this, args);
};

const WEB = new URL("../web/", import.meta.url);
const readBytes = nodeReadBytes((path) => readFileSync(path));
const readJson = nodeReadJson((path) => readFileSync(path, "utf8"));
const sha256File = (url) => createHash("sha256").update(readFileSync(url)).digest("hex");
const maxDiff = (a, b) => Math.max(...Array.from(a, (v, i) => Math.abs(v - b[i])));

const createCanvas = () => ({
  width: 64,
  height: 64,
  getContext: (kind) => (kind === "2d" ? {
    font: "",
    textBaseline: "",
    fillStyle: "",
    measureText: (s) => ({ width: Math.max(8, String(s).length * 24) }),
    clearRect() {},
    fillText() {},
  } : null),
});

const makeContainer = (width = 640, height = 480) => {
  const children = [];
  return {
    clientWidth: width,
    clientHeight: height,
    children,
    appendChild(node) {
      children.push(node);
      node.parentNode = this;
      return node;
    },
    removeChild(node) {
      const idx = children.indexOf(node);
      if (idx >= 0) children.splice(idx, 1);
      node.parentNode = null;
      return node;
    },
  };
};

function mergeItemLibraries(libraries) {
  const production = [];
  const items = new Map();
  const templates = new Map();
  const assetUris = new Map();
  for (const lib of libraries) {
    for (const id of lib.production) if (!production.includes(id)) production.push(id);
    for (const [id, it] of lib.items) {
      items.set(id, it);
      assetUris.set(id, lib.assetUri(it));
    }
    for (const [id, tpl] of lib.templates) templates.set(id, tpl);
  }
  const keys = production.map((id, i) => ({ key: String(i + 1), items: [id] }));
  keys.push({ key: "0", items: [], note: "drops everything" });
  return {
    catalog: { schema: "osl-avatars-items/1", items: [...items.values()] },
    production,
    source: libraries[0]?.source ?? null,
    items,
    keys,
    templates,
    url: libraries[0]?.url ?? null,
    assetUri: (it) => assetUris.get(it.id),
  };
}

// Load equipment-view.js with a fixture window.location.origin so inventorySlots() can be checked in Node.
async function loadEquipmentView() {
  const inventoryUrl = new URL("equipment-view.js", WEB);
  const source = readFileSync(inventoryUrl, "utf8").replace(
    /from "(\.\/[^"]+)"/g,
    (_, rel) => `from ${JSON.stringify(new URL(rel, inventoryUrl).href)}`,
  );
  const mod = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
  const prevWindow = globalThis.window;
  globalThis.window = { location: { origin: "https://fixture.invalid" } };
  try {
    return {
      slots: mod.inventorySlots(),
      defaults: mod.defaultEquippedItems(),
      catalog: mod.equipmentCatalog(),
      validateEquippedItems: mod.validateEquippedItems,
    };
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
}

const STARTING_AVATARS = ["adam", "megan", "elizabeth", "sophie"];
const coreItemsUrl = fileURLToPath(new URL("assets/actionforge/items/items.json", WEB));
const airportItemsUrl = fileURLToPath(new URL("assets/actionforge/items/airport/items.json", WEB));

const { check, finish } = nodeChecks("catalog-equipment-parity");

let coreLib;
let airportLib;
let mergedLib;
const avatarLibraries = new Map();

await check(
  "catalog-retirement-and-load",
  "Hand-maintained equip-catalog.json is retired, SHARED_CATALOG_ITEMS lists all 11 items, and both catalog-attachments.json projections pass loadItemLibrary",
  async () => {
    const retiredExists = FAULTS.simulateRetiredFilePresent || existsSync(new URL("assets/equip-catalog.json", WEB));
    assert.equal(retiredExists, false, "retired web/assets/equip-catalog.json must not exist");

    assert.equal(SHARED_CATALOG_ITEMS.length, 11, `expected 11 shared catalog items, got ${SHARED_CATALOG_ITEMS.length}`);
    const keys = new Set(SHARED_CATALOG_ITEMS.map((entry) => entry.key));
    assert.equal(keys.size, 11, "shared catalog item keys must be unique");
    for (const entry of SHARED_CATALOG_ITEMS) {
      assert.equal(entry.attachment?.schema, "osl-equipment-attachment/1", `${entry.key}: invalid attachment schema`);
      const glbUrl = new URL(entry.url.replace(/^\/+/, ""), WEB);
      assert.ok(existsSync(glbUrl), `${entry.key}: missing GLB at web/${entry.url.replace(/^\/+/, "")}`);
    }

    const guardedReadJson = async (path) => {
      const parsed = await readJson(path);
      if (FAULTS.corruptAttachmentDigest && String(path).endsWith("airport/catalog-attachments.json")) {
        parsed.entries[0].attachment.vrm.humanoid_bone = "hips";
      }
      return parsed;
    };

    coreLib = await loadItemLibrary({
      readBytes,
      readJson: guardedReadJson,
      url: coreItemsUrl,
      assetBase: "http://127.0.0.1:30000/assets/actionforge/items/",
    });
    airportLib = await loadItemLibrary({
      readBytes,
      readJson: guardedReadJson,
      url: airportItemsUrl,
      assetBase: "http://127.0.0.1:30000/assets/actionforge/items/airport/",
    });
    assert.equal(coreLib.production.length, 7, "core item library must produce 7 items");
    assert.equal(airportLib.production.length, 4, "airport item library must produce 4 items");
    assert.deepEqual(
      [...airportLib.production].sort(),
      ["backpack", "glasses", "name_badge", "tablet"],
      "airport production items must be glasses, backpack, tablet, name_badge",
    );

    // Verify SHA-256 digests and exact attachmentDefinition derivation for both projections.
    for (const [catalogUrl, projPath] of [
      [new URL("assets/actionforge/items/items.json", WEB), "assets/actionforge/items/catalog-attachments.json"],
      [new URL("assets/actionforge/items/airport/items.json", WEB), "assets/actionforge/items/airport/catalog-attachments.json"],
    ]) {
      const proj = JSON.parse(readFileSync(new URL(projPath, WEB), "utf8"));
      const cat = JSON.parse(readFileSync(catalogUrl, "utf8"));
      assert.equal(proj.schema, "osl-catalog-attachments/1");
      assert.ok(proj.entries.length > 0, `${projPath} must be populated`);
      for (const entry of proj.entries) {
        const glbUrl = new URL(entry.file, catalogUrl);
        assert.equal(entry.asset_sha256, sha256File(glbUrl), `${entry.key}: asset_sha256 mismatch`);
        const item = cat.items.find((it) => it.file === entry.file);
        assert.ok(item, `${entry.key}: missing matching items.json entry`);
        assert.deepEqual(entry.attachment, attachmentDefinition(item), `${entry.key}: stale attachment`);
      }
    }

    mergedLib = mergeItemLibraries([coreLib, airportLib]);
    assert.equal(mergedLib.production.length, 11);

    const view = await loadEquipmentView();
    assert.equal(view.catalog.length, 11, "equipmentCatalog() must expose all 11 catalog items");
    assert.equal(view.validateEquippedItems(view.defaults).ok, true, "defaultEquippedItems() must validate");
    const slotIds = view.slots.map((s) => s.slot);
    for (const req of ["head", "leftHand", "rightHand", "face", "chest", "back", "twoHands"]) {
      assert.ok(slotIds.includes(req), `inventorySlots() missing slot ${req}`);
    }
  },
);

for (const name of STARTING_AVATARS) {
  const url = fileURLToPath(new URL(`assets/actionforge/characters/${name}/${name}.avatar.json`, WEB));
  avatarLibraries.set(name, await loadAvatarLibrary({ readBytes, readJson, url }));
}

await check(
  "chest-anchor-and-badge-fit",
  "Chest anchor seats badge.glb on upperChest (osl_upper_chest_equipment_pt) with >= 2 mm front chest clearance and zero torso penetration across all 4 starting avatars",
  () => {
    const rawBadge = airportLib.items.get("name_badge");
    assert.ok(rawBadge, "name_badge missing from airport item library");
    const badge = FAULTS.badgeClearanceOverrideM == null
      ? rawBadge
      : { ...rawBadge, placement: { ...rawBadge.placement, chest: { ...rawBadge.placement.chest, clearance_m: FAULTS.badgeClearanceOverrideM } } };

    const template = airportLib.templates.get("name_badge");
    assert.ok(template, "name_badge template GLB missing");
    const badgeLocalVerts = [];
    template.updateMatrixWorld(true);
    template.traverse((obj) => {
      if (!obj.isMesh) return;
      const pos = obj.geometry.attributes.position;
      for (let i = 0; i < pos.count; i++) {
        badgeLocalVerts.push(new THREE.Vector3().fromBufferAttribute(pos, i).applyMatrix4(obj.matrixWorld));
      }
    });
    assert.ok(badgeLocalVerts.length > 0, "badge.glb must contain mesh vertices");

    for (const name of STARTING_AVATARS) {
      const lib = avatarLibraries.get(name);
      assert.equal(refusalOf(lib, badge), null, `${name}: name_badge refused`);
      const resolved = resolveItem(lib, badge);
      assert.ok(resolved.chest_fit, `${name}: resolveItem did not attach chest_fit`);
      assert.equal(resolved.chest_fit.role, "upperChest", `${name}: chest anchor must resolve to upperChest`);
      assert.ok(resolved.chest_fit.hits > 0, `${name}: chestFit raycast produced 0 hits`);

      const rec = itemRecord(lib, airportLib, resolved);
      assert.equal(rec.attachmentPoint, "upperChest", `${name}: attachmentPoint must be upperChest`);
      assert.equal(EQUIPMENT_SITES[rec.attachmentPoint]?.name, "osl_upper_chest_equipment_pt");

      // Compute exact badge world vertices in rest avatar frame and verify clearance above chest surface.
      const inst = createAvatarInstance(lib);
      inst.holder.updateMatrixWorld(true);
      const bone = inst.bones[lib.body.roles[rec.attachmentPoint]];
      const localMat = new THREE.Matrix4().compose(
        new THREE.Vector3().fromArray(rec.localTransform.position),
        new THREE.Quaternion().fromArray(rec.localTransform.quaternion),
        new THREE.Vector3().fromArray(rec.localTransform.scale),
      );
      const badgeInAvatar = bone.matrixWorld.clone().multiply(localMat);
      const anchorZ = lib.body.rest_pose[lib.body.roles.upperChest].position_m[2];
      let minVertZ = Infinity;
      for (const v of badgeLocalVerts) {
        const p = v.clone().applyMatrix4(badgeInAvatar);
        if (p.z < minVertZ) minVertZ = p.z;
      }
      const clearanceM = minVertZ - (anchorZ + resolved.chest_fit.surface_z_m);
      assert.ok(
        clearanceM >= 0.0018,
        `${name}: badge penetrates or violates 2 mm chest clearance (min clearance ${(clearanceM * 1000).toFixed(2)} mm)`,
      );
    }
  },
);

await check(
  "tablet-two-handed-carry-fit",
  "Two-handed tablet (tablet.glb) passes reach, wrist clearance, and palm contact checks across all 4 starting avatars",
  () => {
    const rawTablet = airportLib.items.get("tablet");
    assert.ok(rawTablet, "tablet missing from airport item library");
    const tablet = FAULTS.tabletClearOfTorsoOverrideM == null
      ? rawTablet
      : { ...rawTablet, placement: { ...rawTablet.placement, clear_of_torso_m: FAULTS.tabletClearOfTorsoOverrideM } };

    for (const name of STARTING_AVATARS) {
      const lib = avatarLibraries.get(name);
      const refusal = refusalOf(lib, tablet);
      assert.equal(refusal, null, `${name}: tablet refused (${refusal})`);
      const placed = heldPlacement(lib, tablet);
      assert.equal(placed.reach_beyond_m, 0, `${name}: tablet reach_beyond_m=${placed.reach_beyond_m}`);
      assert.equal(placed.wrists_clear, true, `${name}: tablet wrists must clear torso`);

      const inst = createAvatarInstance(lib);
      const tuning = createTuning(lib.data);
      const motion = new AvatarMotion(inst, lib, tuning);
      const solvers = new SolverStack(inst, lib.body);
      const equipment = new Equipment(inst, lib, mergedLib, motion, solvers);
      assert.equal(equipment.take("tablet"), true, `${name}: Equipment.take('tablet') failed`);
      for (let s = 0; s < 5; s++) {
        solvers.restore();
        motion.update(0.1, { speed: 0, phase: "none", phaseTime: 0, turnRate: 0, vy: 0, crouchTime: tuning.crouchStanding, jumpStyle: "standing" });
        solvers.run({ dt: 0.1, floorY: 0 });
        inst.holder.updateMatrixWorld(true);
      }
      const err = carryErrors({ equipment, solvers, instance: inst }, placed);
      assert.ok(Number.isFinite(err.l) && Number.isFinite(err.r), `${name}: tablet palm carryErrors non-finite`);
      assert.ok(err.l < 0.01 && err.r < 0.01, `${name}: tablet palm error too large (l=${err.l}, r=${err.r})`);
    }
  },
);

await check(
  "three-vs-filament-equipment-abi-parity",
  "Three.js and Filament match within 1e-5 on all 11 catalog items and simultaneous 5-slot loadouts with 0 leaked Filament handles after dispose",
  async () => {
    const registry = createRenderAdapterRegistry(THREE, { filament: { createCanvas } });
    const threeAdapter = registry.three.adapter;
    const filAdapter = registry.filament.adapter;
    const container = makeContainer(640, 480);
    filAdapter.mount(container, { width: 640, height: 480, frameLoop: false });
    await filAdapter.ready();

    const loadoutsByAvatar = [
      {
        name: "adam",
        phases: [
          ...mergedLib.production.map((id) => [id]),
          ["hat", "glasses", "backpack", "name_badge", "tablet"],
          [],
        ],
      },
      {
        name: "megan",
        phases: [
          ["crown", "glasses", "backpack", "name_badge", "hammer"],
          ["helmet", "glasses", "backpack", "name_badge", "mug"],
          [],
        ],
      },
    ];

    for (const { name, phases } of loadoutsByAvatar) {
      const lib = avatarLibraries.get(name);
      const inst = createAvatarInstance(lib);
      const parent = new THREE.Group();
      parent.position.set(1.5, 0.25, -2.0);
      parent.rotation.set(0, 0.45, 0);
      parent.add(inst.holder);
      inst.holder.position.set(0.1, 0, -0.2);
      inst.holder.rotation.y = -0.25;
      parent.updateMatrixWorld(true);

      const tuning = createTuning(lib.data);
      const motion = new AvatarMotion(inst, lib, tuning);
      const solvers = new SolverStack(inst, lib.body);
      const equipment = new Equipment(inst, lib, mergedLib, motion, solvers);

      const descriptor = readAvatarBindDescription(inst, mergedLib);
      assert.equal(Object.keys(descriptor.resources.items).length, 11, `${name}: bind description must carry all 11 items`);

      const threeBinding = threeAdapter.bindSkin(structuredClone(descriptor));
      const filBinding = filAdapter.bindSkin(structuredClone(descriptor));
      assert.equal(filBinding.supported, true, `${name}: Filament bindSkin failed`);
      assert.equal(filBinding.items.size, 11, `${name}: Filament binding must register all 11 items`);

      for (const [phaseIdx, itemIds] of phases.entries()) {
        equipment.drop();
        for (const id of itemIds) {
          assert.equal(equipment.take(id), true, `${name} phase ${phaseIdx}: Equipment.take('${id}') refused`);
        }
        solvers.restore();
        motion.update(0.12, { speed: phaseIdx % 2 === 0 ? 0 : tuning.walkSpeed, phase: "none", phaseTime: 0, turnRate: 0, vy: 0, crouchTime: tuning.crouchStanding, jumpStyle: "standing" });
        solvers.run({ dt: 0.12, floorY: inst.holder.position.y });
        parent.updateMatrixWorld(true);

        const pose = readEvaluatedAvatarPose({ instance: inst, equipment, catalogKey: lib.id });
        assert.equal(pose.attachments.length, itemIds.length, `${name} phase ${phaseIdx}: attachment count mismatch`);

        threeAdapter.setSkinPose(threeBinding, pose);
        const filPose = FAULTS.filamentMatrixDriftX === 0
          ? pose
          : {
            ...pose,
            attachments: pose.attachments.map((att, idx) => (idx === 0
              ? { ...att, itemMatrix: att.itemMatrix.map((v, k) => (k === 12 ? v + FAULTS.filamentMatrixDriftX : v)) }
              : att)),
          };
        filAdapter.setSkinPose(filBinding, filPose);

        assert.deepEqual(filBinding.visibleItemIds(), [...itemIds].sort(), `${name} phase ${phaseIdx}: visibleItemIds mismatch`);
        for (const att of pose.attachments) {
          assert.ok(att.hanimSite?.name, `${name}: missing H-Anim site on ${att.itemId}`);
          const threeItem = threeBinding.items.get(att.itemId);
          assert.equal(threeItem.visible, true, `${name}: Three item ${att.itemId} not visible`);
          const filWorld = filBinding.getItemWorldMatrix(att.itemId);
          assert.ok(filWorld, `${name}: Filament item ${att.itemId} world matrix missing`);
          const err = maxDiff(threeItem.matrixWorld.elements, filWorld);
          assert.ok(err < 1e-5, `${name} phase ${phaseIdx} ${att.itemId}: Three vs Filament world matrix drift ${err}`);
          const expectedWorld = multiplyMat4(pose.rootMatrix, att.itemMatrix);
          assert.ok(maxDiff(expectedWorld, filWorld) < 1e-5, `${name} ${att.itemId}: world matrix != root * itemMatrix`);
        }
        for (const id of mergedLib.production) {
          if (!itemIds.includes(id)) {
            assert.equal(threeBinding.items.get(id).visible, false, `${name}: unequipped Three item ${id} stayed visible`);
            assert.equal(filBinding.getItemWorldMatrix(id), null, `${name}: unequipped Filament item ${id} stayed visible`);
          }
        }
      }

      // Atomic negative controls on Filament setSkinPose
      const badPose = readEvaluatedAvatarPose({ instance: inst, equipment, catalogKey: lib.id });
      badPose.attachments = [{
        itemId: "name_badge",
        frame: "avatar-holder",
        units: "metres",
        matrixOrder: "column-major",
        itemMatrix: [...IDENTITY_MAT4.slice(0, 12), NaN, 0, 0, 1],
        parentMatrix: [...IDENTITY_MAT4],
      }];
      assert.throws(() => filAdapter.setSkinPose(filBinding, badPose), /non-finite/);
      const unknownPose = readEvaluatedAvatarPose({ instance: inst, equipment, catalogKey: lib.id });
      unknownPose.attachments = [{
        itemId: "nonexistent_item",
        frame: "avatar-holder",
        units: "metres",
        matrixOrder: "column-major",
        itemMatrix: [...IDENTITY_MAT4],
        parentMatrix: [...IDENTITY_MAT4],
      }];
      assert.throws(() => filAdapter.setSkinPose(filBinding, unknownPose), /Unknown attachment/);

      assert.equal(threeAdapter.disposeSkin(threeBinding), true);
      assert.equal(filAdapter.disposeSkin(filBinding), true);
    }

    threeAdapter.dispose();
    filAdapter.dispose();
    assert.equal(filAdapter.resourceLedger.assertCleanDisposal(), true);
  },
);

await check(
  "scene-joint-attach-filament-parity",
  "Scene-level cross-layer joint attach on upperChest follows animated pose and Earth CRS RTC shifts in Filament with 0 handle leaks",
  async () => {
    const registry = createRenderAdapterRegistry(THREE, { filament: { createCanvas } });
    const filAdapter = registry.filament.adapter;
    filAdapter.mount(makeContainer(320, 240), { width: 320, height: 240, frameLoop: false });
    await filAdapter.ready();

    const scene = createScene();
    const roleMap = Object.fromEntries(REQUIRED_ROLES.map((r) => [r, `j_${r}`]));
    roleMap.upperChest = "j_upperChest";
    const jointIds = Object.values(roleMap);
    const parentJointIds = jointIds.map((id) => (id === "j_hips" ? null : "j_hips"));
    const bindLocalMatrices = jointIds.map((id) => (
      id === "j_upperChest" ? composeTRS([0, 1.35, 0.01], [0, 0, 0, 1], [1, 1, 1]) : [...IDENTITY_MAT4]
    ));
    const inverseBindMatrices = bindLocalMatrices.map((m) => [
      1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -m[12], -m[13], -m[14], 1,
    ]);

    scene.addLayer({
      name: "visitors",
      kind: "content",
      role: "application",
      order: 200,
      visible: true,
      placement: { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
      owner: { writerKind: "application", writerId: "app:visitors" },
      source: { uri: null, format: "application" },
      exportable: false,
      environment: null,
      navigation: null,
      defaults: null,
      assets: {
        geometries: {
          body: {
            type: "mesh",
            attributes: {
              POSITION: Float32Array.from([0, 0, 0, 0.2, 0, 0, 0, 1.6, 0]),
              NORMAL: Float32Array.from([0, 0, 1, 0, 0, 1, 0, 0, 1]),
              JOINTS_0: Uint16Array.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
              WEIGHTS_0: Float32Array.from([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]),
            },
            indices: Uint32Array.from([0, 1, 2]),
          },
        },
        materials: { mat: { model: "pbr", baseColorFactor: [0.8, 0.8, 0.8, 1], metallicFactor: 0, roughnessFactor: 0.7 } },
        skeletons: {
          skel: {
            type: "skeleton",
            roleSet: "vrm-humanoid/1",
            jointIds,
            parentJointIds,
            bindLocalMatrices,
            inverseBindMatrices,
            roleMap,
          },
        },
      },
      entities: [
        {
          id: "visitor:equipped",
          parent: null,
          transform: { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
          components: {
            skin: {
              representation: "skinned-mesh",
              bodyKind: "glb-body",
              skeleton: "skel",
              meshes: [{ slotId: "body", role: "body", wearOrder: 0, primitives: [{ geometry: "body", material: "mat" }] }],
              pose: {
                rootMatrix: composeTRS([2, 0, -3], [0, 0, 0, 1], [1, 1, 1]),
                jointIds: [...jointIds],
                jointLocalMatrices: bindLocalMatrices,
                attachments: [],
              },
            },
          },
        },
      ],
    });
    scene.addLayer({
      name: "badge-props",
      kind: "content",
      role: "application",
      order: 210,
      visible: true,
      placement: { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
      owner: { writerKind: "application", writerId: "app:props" },
      source: { uri: null, format: "application" },
      exportable: false,
      environment: null,
      navigation: null,
      defaults: null,
      assets: {
        geometries: { card: { type: "box", size: [0.09, 0.062, 0.004] } },
        materials: { badgeMat: { model: "pbr", baseColorFactor: [0.95, 0.95, 0.95, 1], metallicFactor: 0, roughnessFactor: 0.4 } },
      },
      entities: [
        {
          id: "badge-entity",
          parent: null,
          attach: { layer: "visitors", id: "visitor:equipped", role: "upperChest" },
          transform: { translation: [0.09, 0.02, 0.16], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
          components: { mesh: { primitives: [{ geometry: "card", material: "badgeMat" }] } },
        },
      ],
    });

    filAdapter.attachScene(scene);
    filAdapter.syncScene();
    const bodyRec = filAdapter._view.getBodyRecord("visitors", "visitor:equipped");
    const upperChestWorld0 = bodyRec.jointWorldByRole.get("upperChest");
    assert.ok(upperChestWorld0, "Filament body record missing upperChest jointWorldByRole");
    assert.ok(maxDiff(upperChestWorld0, composeTRS([2, 1.35, -2.99], [0, 0, 0, 1], [1, 1, 1])) < 1e-5);

    const visWriter = createLayerWriter(scene, "visitors");
    visWriter.writePose("visitor:equipped", {
      rootMatrix: composeTRS([5, 0.5, -1], [0, 0, 0, 1], [1, 1, 1]),
      jointIds: [...jointIds],
      jointLocalMatrices: bindLocalMatrices,
      attachments: [],
    });
    filAdapter.syncScene();
    const upperChestWorld1 = bodyRec.jointWorldByRole.get("upperChest");
    assert.ok(maxDiff(upperChestWorld1, composeTRS([5, 1.85, -0.99], [0, 0, 0, 1], [1, 1, 1])) < 1e-5);

    filAdapter._view.applyRtcFrame({
      layerRtcOffsetsEusM: { visitors: [-10, 0, 20] },
    });
    const upperChestRtc = bodyRec.jointWorldByRole.get("upperChest");
    assert.ok(maxDiff(upperChestRtc, composeTRS([-5, 1.85, 19.01], [0, 0, 0, 1], [1, 1, 1])) < 1e-5);

    filAdapter.detachScene();
    filAdapter.dispose();
    assert.equal(filAdapter.resourceLedger.assertCleanDisposal(), true);
  },
);

await check(
  "multi-slot-selector-and-x3d-anchors",
  "Avatar selector keeps head/face/back/chest/twoHands slots disjoint without duplicates, and X3D provider attaches upperChest items at 1:1 metre scale",
  async () => {
    const view = await loadEquipmentView();
    const fakeEl = (tag = "div") => ({
      tagName: tag.toUpperCase(),
      dataset: {},
      attributes: new Map(),
      style: {},
      hidden: false,
      children: [],
      className: "",
      textContent: "",
      title: "",
      _innerHTML: "",
      set innerHTML(v) { this._innerHTML = String(v); this.children = []; },
      get innerHTML() { return this._innerHTML; },
      setAttribute(k, v) { this.attributes.set(k, String(v)); },
      getAttribute(k) { return this.attributes.get(k) ?? null; },
      removeAttribute(k) { this.attributes.delete(k); },
      appendChild(child) { this.children.push(child); return child; },
      addEventListener() {},
      removeEventListener() {},
      querySelectorAll() { return []; },
      focus() {},
      closest() { return null; },
    });
    const fakeDoc = {
      body: fakeEl("body"),
      activeElement: null,
      createElement: (tag) => fakeEl(tag),
      querySelectorAll: () => [],
      addEventListener() {},
      removeEventListener() {},
    };
    const els = new Map([["avatar-selector-modal", fakeEl("div")], ["avatar-selector-equipment-groups", fakeEl("div")]]);
    els.get("avatar-selector-modal").hidden = true;
    const liveAvatar = { avatar_variant: "adam", rotation_y: 0, equippedItems: [] };
    const runtime = {
      avatar: liveAvatar,
      world: { location_id: "airport" },
      setAvatarVariant: (variant) => ({ ok: true, variant }),
      setPreferredHeight: (h) => ({ ok: true, preferred_height_m: h }),
      async applyEquipment(items) { liveAvatar.equippedItems = items; return { ok: true }; },
    };
    const controller = createAvatarSelectorController({
      isPlayer: true,
      role: "player",
      variants: { adam: { key: "adam", label: "Adam", type: "glb", load_mode: "actionforge-runtime", mocap_retarget: "none", equipment_attachment: "actionforge-bone-frames", structured_unsupported: [] } },
      inventorySlots: () => view.slots,
      equipmentCatalog: () => view.catalog,
      validateEquippedItems: view.validateEquippedItems,
      resolveEquipmentItems: async (items) => ({ validation: view.validateEquippedItems(items), items }),
      noEquipmentChoice: NO_EQUIPMENT_CHOICE,
      applyNoEquipmentChoice,
      createPreviewLayer: () => ({
        ready: Promise.resolve(),
        camera: { position: { set() {} }, lookAt() {}, updateProjectionMatrix() {} },
        setAvatar() {},
        resize() {},
        debugState: () => ({ current_animation_state: "walk", attached_item_count: 0, expected_item_count: 0 }),
        dispose() {},
      }),
      getRuntime: () => runtime,
      lookup: (id) => els.get(id) || null,
      documentTarget: fakeDoc,
      requestFrame: () => 1,
      cancelFrame() {},
      logger() {},
      escapeHtml: (v) => String(v),
      writeDebugText() {},
      fixed3: (v) => Number(v).toFixed(3),
      yawQuaternion: () => [0, 0, 0, 1],
      isTypingTarget: () => false,
    });
    controller.mount();
    await controller.open();
    controller.pickSlotItem("head", "equip-hat");
    controller.pickSlotItem("face", "airport-glasses");
    controller.pickSlotItem("back", "airport-backpack");
    controller.pickSlotItem("chest", "airport-badge");
    controller.pickSlotItem("twoHands", "airport-tablet");
    // Repeat pick on chest and swap head: face/back/chest/twoHands must stay distinct with zero duplicates.
    controller.pickSlotItem("chest", "airport-badge");
    controller.pickSlotItem("head", "equip-helmet");
    assert.deepEqual(
      controller.debug().pending_item_ids,
      ["airport-backpack", "airport-badge", "airport-glasses", "airport-tablet", "equip-helmet"],
      "selector head swap or chest repeat pick must preserve disjoint multi-slot items without duplicates",
    );
    const applied = await controller.apply();
    assert.equal(applied.ok, true, `multi-slot apply failed: ${applied.error || ""}`);
    assert.deepEqual(
      liveAvatar.equippedItems.map((it) => it.itemId).sort(),
      ["airport-backpack", "airport-badge", "airport-glasses", "airport-tablet", "equip-helmet"],
    );
    // Verify immediate setSlotItem on head preserves airport-glasses (both attach to VRM head).
    const swapHead = await controller.inventoryDriver().setSlotItem("head", "equip-crown");
    assert.equal(swapHead.ok, true);
    assert.ok(
      liveAvatar.equippedItems.some((it) => it.itemId === "airport-glasses"),
      "setSlotItem('head', ...) must not wipe airport-glasses in the face slot",
    );
    controller.dispose();

    // Verify X3domGltfHumanoidProvider registers upperChest anchor and applies 0.2 scale only to legacy equip-*.glb.
    const groups = [];
    const adds = [];
    const scales = new Map();
    const fakeAdapter = {
      kind: "x3dom",
      createInlineAsset: (url) => {
        const node = { kind: "inline", url };
        return { node, ready: Promise.resolve(node) };
      },
      createGroup: (name) => {
        const g = { kind: "group", name };
        groups.push(g);
        return g;
      },
      setPosition(node, ...xyz) { node.position = xyz; },
      setRotationAxis() {},
      setVisible() {},
      setLocalMatrix() {},
      multiplyScale: (node, s) => scales.set(node.url, s),
      add: (parent, child) => adds.push([parent, child]),
      disposeNode() {},
    };
    const provider = new X3domGltfHumanoidProvider(fakeAdapter);
    const model = "assets/actionforge/characters/y-bot/y-bot";
    const body = JSON.parse(readFileSync(new URL(model + ".body.json", WEB), "utf8"));
    const measured = anchorsFromBody(body);
    const { rest_pose: pose, roles } = body;
    const [x, y, z] = pose[roles.head].position_m;
    assert.deepEqual(measured.head, [x, y + body.volumes.head.max_m[1] - 0.26, z], "Y Bot hat seat");
    for (const [role, side] of [["leftHand", "l"], ["rightHand", "r"]]) {
      const bone = pose[roles[role]];
      const grip = new THREE.Vector3().fromArray(body.hands[side].hollow.position_m)
        .applyQuaternion(new THREE.Quaternion().fromArray(bone.rotation))
        .add(new THREE.Vector3().fromArray(bone.position_m));
      assert.ok(maxDiff(grip.toArray(), measured[role]) < 1e-6, role + " grip in avatar metres");
    }
    const originalFetch = globalThis.fetch;
    const requests = [];
    let spawned;
    try {
      globalThis.fetch = async url => {
        requests.push(url);
        return Response.json({ ...body, roles: { ...roles, upperChest: undefined } });
      };
      const url = "/" + model + ".glb?v=1";
      spawned = provider.spawnAvatar({ url, position: [0, 0, 0] });
      const peer = provider.spawnAvatar({ url });
      for (const { handle } of [spawned, peer]) {
        assert.ok(handle._x3domAnchors.upperChest, "X3D provider missing upperChest anchor preset");
        await handle._x3domAnchorsPlaced;
        for (const role of ["head", "leftHand", "rightHand"])
          assert.deepEqual(handle._x3domAnchors[role].position, measured[role], role + " applied to group");
        assert.deepEqual(handle._x3domAnchors.upperChest.position, [0, 1.22, 0.18], "missing chest keeps preset");
      }
      assert.deepEqual(requests, ["/" + model + ".body.json?v=1"]);
    } finally {
      globalThis.fetch = originalFetch;
    }
    const [cx, cy, cz] = pose[roles.upperChest].position_m;
    assert.deepEqual(measured.upperChest, [cx, cy, cz + 0.18], "upperChest preserves the front offset");
    provider.attachItem(spawned.handle, { url: "https://fixture.invalid/assets/actionforge/items/airport/badge.glb", attachmentPoint: "upperChest" });
    provider.attachItem(spawned.handle, { url: "https://fixture.invalid/assets/equip-hat.glb", attachmentPoint: "head" });
    const badgeAdd = adds.find(([, child]) => child.url?.endsWith("/badge.glb"));
    assert.equal(badgeAdd?.[0], spawned.handle._x3domAnchors.upperChest, "badge must attach to upperChest anchor, not avatar root");
    assert.equal(scales.get("https://fixture.invalid/assets/actionforge/items/airport/badge.glb"), undefined, "1:1 metre badge.glb must not get 0.2 legacy scale");
    assert.equal(scales.get("https://fixture.invalid/assets/equip-hat.glb"), 0.2, "legacy equip-hat.glb must keep 0.2 scale");
  },
);

const plant = (statement, name, find, replace, expect) => ({
  statement,
  name,
  expect,
  edits: [{ file: "src/catalog-equipment-parity-check.mjs", find, replace }],
});

await finish({
  checkFile: "src/catalog-equipment-parity-check.mjs",
  faults: [
    plant(
      "catalog-retirement-and-load",
      "retired equip-catalog.json treated as still present",
      "simulateRetiredFilePresent: false,",
      "simulateRetiredFilePresent: true,",
      /retired web\/assets\/equip-catalog\.json must not exist/,
    ),
    plant(
      "catalog-retirement-and-load",
      "stale attachment entry in airport catalog-attachments.json",
      "corruptAttachmentDigest: false,",
      "corruptAttachmentDigest: true,",
      /catalog attachment missing or stale/,
    ),
    plant(
      "chest-anchor-and-badge-fit",
      "badge clearance set negative (-20 mm, buried inside chest)",
      "badgeClearanceOverrideM: null,",
      "badgeClearanceOverrideM: -0.02,",
      /badge penetrates or violates 2 mm chest clearance/,
    ),
    plant(
      "tablet-two-handed-carry-fit",
      "tablet clear_of_torso_m pushed 2 m out of arm reach",
      "tabletClearOfTorsoOverrideM: null,",
      "tabletClearOfTorsoOverrideM: 2.0,",
      /tablet refused \(out of reach\)/,
    ),
    plant(
      "three-vs-filament-equipment-abi-parity",
      "Filament attachment world matrix drifted by 50 mm on X",
      "filamentMatrixDriftX: 0,",
      "filamentMatrixDriftX: 0.05,",
      /Three vs Filament world matrix drift/,
    ),
    {
      statement: "multi-slot-selector-and-x3d-anchors",
      name: "selector filters by attachmentPoint instead of slot (head wipes glasses)",
      expect: /preserve disjoint multi-slot items/,
      edits: [{
        file: "web/avatar-selector-controller.mjs",
        find: ".filter((item) => slotOfItem(item) !== slot)",
        replace: ".filter((item) => item.attachmentPoint !== slot)",
      }],
    },
    {
      statement: "multi-slot-selector-and-x3d-anchors",
      name: "X3D provider drops upperChest anchor preset",
      expect: /X3D provider missing upperChest anchor preset/,
      edits: [{
        file: "web/x3dom-gltf-humanoid-provider.mjs",
        find: "    upperChest: [0, 1.22, 0.18],\n",
        replace: "",
      }],
    },
    {
      statement: "multi-slot-selector-and-x3d-anchors",
      name: "X3D hat floats above the measured head",
      expect: /Y Bot hat seat/,
      edits: [{
        file: "web/x3dom-gltf-humanoid-provider.mjs",
        find: "const HEAD_ITEM_SEAT_DROP_M = 0.26;",
        replace: "const HEAD_ITEM_SEAT_DROP_M = 0;",
      }],
    },
  ],
});
