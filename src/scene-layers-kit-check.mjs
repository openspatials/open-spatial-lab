// Multi-layer Scene composition, lifecycle, writer isolation, cross-layer attach DAG/orphan rebind, environment
// precedence, and post-load `host.addIncluded` conformance kit (`docs/engine/layers/LAYERS-CONTRACT-V0.md`, Milestone M3).
// Exercises all 5 positive fixtures and all 6 refusal fixtures against the live Scene, SceneHost, Interaction, Three.js
// SceneView, OwnX3dRenderAdapter, and Application Layer Panel modules, followed by 1 planted fault per check.
//   node src/scene-layers-kit-check.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { nodeChecks } from "../tools/behavior/node-checks.mjs";

register("../tools/renderer/node-fixture-loader.mjs", import.meta.url);
const THREE = await import("three");
const ENGINE = "../runtime/scene-core/public/";
const { OwnX3dRenderAdapter } = await import(`${ENGINE}render/three/own-x3d-render-adapter.mjs`);
const {
    CANONICAL_ASSET_ADD_ORDER,
    createLayerWriter,
    createScene,
    orphanedAttachments,
    resolveActiveEnvironment,
    resolveActiveNavigation,
    resolveArrivalCamera,
} = await import(`${ENGINE}scene/scene.mjs`);
const { createSceneHost } = await import(`${ENGINE}scene/manager.mjs`);
const { createSelect, createSensors, pickLink } = await import(`${ENGINE}interaction/sensors.mjs`);
const { x3dImporter } = await import(`${ENGINE}import/x3d/to-scene.mjs`);
const { gltfImporter } = await import(`${ENGINE}import/gltf/to-scene.mjs`);
const { REQUIRED_ROLES } = await import(`${ENGINE}process/rig/roles.mjs`);
const { createApplicationLayerPanel } = await import("../web/application-layer-panel.mjs");
const { sceneChainLine, sceneImporters } = await import("../web/renderer-capability-panel.mjs");
const { SCENE_WORLDS } = await import("../web/worlds-list.mjs");
const { ownX3dDocumentSelection } = await import("../web/own-x3d-document.mjs");

const { check, finish } = nodeChecks("scene-layers-kit");

const ONE_PIXEL_PNG = Uint8Array.from(
    Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64"),
);
const IDENTITY_MAT4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const transMat4 = (x, y, z) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1];
const near = (a, b, eps = 1e-5) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) <= eps);

const createCanvas = () => ({
    width: 0,
    height: 0,
    getContext: () => ({
        font: "",
        textBaseline: "",
        fillStyle: "",
        measureText: (s) => ({ width: Math.max(8, String(s).length * 24) }),
        clearRect() {},
        fillText() {},
    }),
});

function loadLayersFixture(name) {
    const kitCopy = JSON.parse(readFileSync(new URL(`./fixtures/scene-layers-kit/${name}`, import.meta.url), "utf8"));
    for (const prefix of ["../../../../docs/engine/layers/", "../../../../../../../docs/engine/layers/"]) {
        try {
            const published = JSON.parse(readFileSync(new URL(`${prefix}${name}`, import.meta.url), "utf8"));
            assert.deepEqual(published, kitCopy, `published layers fixture ${name} drifted from kit copy`);
            break;
        } catch (error) {
            if (error instanceof assert.AssertionError) throw error;
        }
    }
    return structuredClone(kitCopy);
}

function makeValidHumanoidSkeleton() {
    const jointIds = [...REQUIRED_ROLES];
    const parentJointIds = jointIds.map((_, i) => (i === 0 ? null : jointIds[0]));
    const bindLocalMatrices = jointIds.map((_, i) => transMat4(0, i * 0.08, 0));
    const inverseBindMatrices = jointIds.map((_, i) => transMat4(0, -i * 0.08, 0));
    const roleMap = Object.fromEntries(jointIds.map((role) => [role, role]));
    return {
        type: "skeleton",
        roleSet: "vrm-humanoid/1",
        jointIds,
        parentJointIds,
        bindLocalMatrices,
        inverseBindMatrices,
        roleMap,
    };
}

function hydrateFixtureLayerForRuntime(rawLayer) {
    const layer = structuredClone(rawLayer);
    const assets = layer.assets ?? {};
    for (const [imgKey, img] of Object.entries(assets.images ?? {})) {
        if (img && typeof img === "object" && !img.dynamic && !(img.bytes instanceof Uint8Array)) {
            assets.images[imgKey] = { ...img, mimeType: img.mimeType ?? "image/png", bytes: new Uint8Array(ONE_PIXEL_PNG) };
        }
    }
    if (assets.skeletons?.["skel-mira"]?.avatarSchemaRef) {
        const skel = makeValidHumanoidSkeleton();
        assets.skeletons["skel-mira"] = skel;
        assets.geometries ??= {};
        assets.materials ??= {};
        assets.geometries["geom-mira-body"] = {
            type: "mesh",
            dynamic: false,
            mode: 4,
            attributes: {
                POSITION: [-0.2, 0, 0, 0.2, 0, 0, 0, 1.6, 0],
                NORMAL: [0, 0, 1, 0, 0, 1, 0, 0, 1],
                JOINTS_0: [0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0],
                WEIGHTS_0: [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0],
            },
            indices: [0, 1, 2],
        };
        assets.materials["mat-mira-body"] = {
            model: "pbr",
            colorSpace: "linear",
            baseColorFactor: [0.25, 0.55, 0.85, 1],
            metallicFactor: 0.1,
            roughnessFactor: 0.7,
            emissiveFactor: [0, 0, 0],
            doubleSided: true,
            alphaMode: "OPAQUE",
        };
        for (const ent of layer.entities ?? []) {
            if (ent.components?.skin?.avatarSchemaRef) {
                ent.components.skin = {
                    representation: "skinned-mesh",
                    bodyKind: "glb-body",
                    skeleton: "skel-mira",
                    meshes: [{ slotId: "body-base", role: "body", wearOrder: 0, primitives: [{ geometry: "geom-mira-body", material: "mat-mira-body" }] }],
                    pose: {
                        rootMatrix: transMat4(-1.2, 0, -1.0),
                        jointIds: [...skel.jointIds],
                        jointLocalMatrices: [...skel.bindLocalMatrices],
                        attachments: [],
                    },
                };
            }
        }
    }
    if (assets.splats?.["splat-0"]?.avatarSchemaRef) {
        assets.splats["splat-0"] = {
            type: "splat",
            kernel: "ellipse",
            colorSpace: "srgb_rec709_display",
            scaleSpace: "linear",
            count: 2,
            attributes: {
                POSITION: [0, 0.9, 0, 0, 1.5, 0],
                ROTATION: [0, 0, 0, 1, 0, 0, 0, 1],
                SCALE: [0.12, 0.16, 0.12, 0.1, 0.1, 0.1],
                OPACITY: [0.95, 0.9],
                SH_0: [0.3, 0.7, 0.9, 0.9, 0.6, 0.3],
            },
            binding: {
                mode: "rigid-proxies",
                proxyIds: ["hips", "head"],
                proxyRoles: { hips: "hips", head: "head" },
                PROXY_INDEX: [0, 1],
            },
        };
        for (const ent of layer.entities ?? []) {
            if (ent.components?.splat?.avatarSchemaRef) {
                ent.components.splat = {
                    representation: "articulated-splat",
                    bodyKind: "ragdoll-splat-body",
                    asset: "splat-0",
                    skeletonOrProxy: { kind: "proxy-set", proxyIds: ["hips", "head"] },
                    pose: {
                        rootMatrix: transMat4(0.8, 0, -1.5),
                        jointIds: ["hips", "head"],
                        jointLocalMatrices: [IDENTITY_MAT4, transMat4(0, 0.6, 0)],
                        attachments: [],
                        proxyTransforms: {
                            hips: { role: "hips", position_m: [0, 0.9, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1], localOrHolderMatrix: transMat4(0, 0.9, 0) },
                            head: { role: "head", position_m: [0, 1.5, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1], localOrHolderMatrix: transMat4(0, 1.5, 0) },
                        },
                    },
                };
            }
        }
    }
    return layer;
}

const drawnRefs = (view) => {
    const found = new Set();
    view.root.traverse((node) => {
        if (!node.userData?.ref) return;
        let vis = node.visible;
        for (let p = node.parent; p; p = p.parent) if (!p.visible) vis = false;
        if (vis) found.add(`${node.userData.ref.layer}/${node.userData.ref.id}`);
    });
    return [...found].sort();
};

const drawnObject = (view, layer, id) => {
    let found = null;
    view.root.traverse((node) => {
        if (!found && node.userData?.ref?.layer === layer && node.userData.ref.id === id) found = node;
    });
    return found;
};

const isNodeVisibleInGraph = (node) => {
    if (!node) return false;
    for (let cur = node; cur; cur = cur.parent) if (!cur.visible) return false;
    return true;
};

const observeLayerDisposals = (group) => {
    const counts = new Map();
    const track = (res) => {
        if (!res || counts.has(res)) return;
        counts.set(res, 0);
        const bump = () => counts.set(res, counts.get(res) + 1);
        if (typeof res.addEventListener === "function") res.addEventListener("dispose", bump);
        else if (typeof res.dispose === "function") {
            const orig = res.dispose.bind(res);
            res.dispose = () => { bump(); return orig(); };
        }
    };
    group.traverse((node) => {
        track(node.geometry);
        for (const mat of Array.isArray(node.material) ? node.material : node.material ? [node.material] : []) {
            track(mat);
            for (const val of Object.values(mat)) if (val?.isTexture) track(val);
        }
    });
    return counts;
};

const anchorWorldText = readFileSync(new URL("../web/x3d-worlds/anchor-portal-world.x3d.json", import.meta.url), "utf8");
const lanternGlbBytes = new Uint8Array(readFileSync(new URL("../web/assets/worlds/Lantern.glb", import.meta.url)));
const boomBoxGlbBytes = new Uint8Array(readFileSync(new URL("../web/assets/worlds/BoomBox.glb", import.meta.url)));

await check("x3d-gltf-multi-layer-host", "X3D base world + glTF PBR overlay + meaning layer + visitors avatar compose on createSceneHost and show/hide/add/remove in place with zero world rebuilds and 1x GPU disposal", async () => {
    const doc = loadLayersFixture("fixture-layers-x3d-gltf-world.json");
    const fixtureScene = createScene();
    for (const raw of doc.layers) fixtureScene.addLayer(hydrateFixtureLayerForRuntime(raw));
    assert.deepEqual(fixtureScene.layers().filter((n) => fixtureScene.layer(n).visible), doc.resolvedState.visibleLayers);
    assert.equal(resolveActiveEnvironment(fixtureScene)?.layer, doc.resolvedState.activeEnvironmentLayer);
    assert.equal(resolveActiveNavigation(fixtureScene)?.layer, doc.resolvedState.activeNavigationLayer);
    assert.deepEqual(resolveArrivalCamera(fixtureScene)?.ref, doc.resolvedState.activeArrivalCamera);
    assert.deepEqual(orphanedAttachments(fixtureScene), doc.resolvedState.orphanedAttachRefs);

    // Exercise real X3D + glTF files through createSceneHost + OwnX3dRenderAdapter.
    const adapter = new OwnX3dRenderAdapter(THREE, { createCanvas });
    const host = createSceneHost({ renderer: adapter });
    await host.load(
        { uri: "/x3d-worlds/anchor-portal-world.x3d.json", text: anchorWorldText, mediaType: "model/x3d+json" },
        {
            importer: x3dImporter,
            mode: "strict",
            environmentPrecedence: 100,
            navigationPrecedence: 100,
            centerOf: (entity) => entity.extras?.x3d?.centerOfRotation ?? [0, 0, 0],
            options: { portalBindings: [{ sensor: "PortalTrigger", anchor: "PortalAnchor" }] },
        },
    );
    const initialView = adapter._view;
    const worldFloor = drawnObject(initialView, "world", "DEF:Floor");
    assert.ok(worldFloor, "X3D base world floor was not drawn");

    await host.addLayer(
        { uri: "/assets/worlds/Lantern.glb", bytes: lanternGlbBytes, mediaType: "model/gltf-binary" },
        {
            name: "props-gltf",
            role: "overlay",
            importer: gltfImporter,
            mode: "report",
            placement: { translation: [2.2, 0, -1.8], rotation: [0, 0.3826834, 0, 0.9238795], scale: [0.09, 0.09, 0.09] },
            visible: true,
        },
    );
    assert.ok(adapter._view === initialView, "adding glTF overlay layer rebuilt the view");
    assert.ok(drawnObject(adapter._view, "world", "DEF:Floor") === worldFloor, "adding glTF overlay rebuilt X3D world floor");

    // Add meaning layer targeting real X3D + glTF entities, plus visitors avatar layer.
    const lanternFirstId = host.state.scene.find({ layer: "props-gltf" })[0].id;
    await host.addLayer({
        name: "world-meaning",
        kind: "meaning",
        role: "overlay",
        order: 150,
        visible: true,
        placement: { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
        owner: { writerKind: "scene-manager", writerId: "engine:scene-host" },
        source: { uri: "/worlds/portal-room.meaning.json", format: "meaning-json" },
        entities: [],
        entries: [
            { target: { layer: "world", id: "DEF:Floor" }, meaning: { walkable: true }, extras: {} },
            { target: { layer: "props-gltf", id: lanternFirstId }, meaning: { affords: ["inspect"] }, extras: {} },
        ],
        assets: {},
    });
    const hydratedVisitors = hydrateFixtureLayerForRuntime(doc.layers.find((l) => l.name === "visitors"));
    await host.addLayer(hydratedVisitors);
    assert.ok(adapter._view === initialView, "adding meaning and visitors layers rebuilt the view");

    const miraObj = drawnObject(adapter._view, "visitors", "visitor:mira--coat-long");
    let miraSkinnedMesh = null;
    miraObj?.traverse((n) => { if (n.isSkinnedMesh) miraSkinnedMesh = n; });
    assert.ok(miraSkinnedMesh, "visitors modular SkinnedMesh was not bound");

    const chain = sceneChainLine(adapter, adapter.getCapabilities());
    assert.ok(chain.includes("Importer: X3D") && chain.includes("Importer: glTF"), `sceneChainLine missing X3D+glTF: ${chain}`);
    assert.equal(sceneImporters(adapter).length, 2);

    // Hide props-gltf in place + idempotent second hide (noop).
    const revBeforeHide = host.state.scene.revision;
    assert.equal(host.hideLayer("props-gltf"), revBeforeHide + 1);
    assert.ok(adapter._view === initialView, "hiding glTF overlay rebuilt the view");
    assert.equal(drawnObject(adapter._view, "props-gltf", lanternFirstId), null, "hidden glTF overlay remained drawn");
    assert.equal(host.hideLayer("props-gltf"), revBeforeHide + 1, "idempotent hideLayer was not a noop");

    // Re-show props-gltf in place; verify world floor and Mira skeleton never re-bound.
    assert.equal(host.showLayer("props-gltf"), revBeforeHide + 2);
    assert.ok(adapter._view === initialView, "re-showing glTF overlay rebuilt the view");
    assert.ok(drawnObject(adapter._view, "world", "DEF:Floor") === worldFloor, "re-showing glTF overlay rebuilt world floor");
    let miraSkinnedAfter = null;
    drawnObject(adapter._view, "visitors", "visitor:mira--coat-long")?.traverse((n) => { if (n.isSkinnedMesh) miraSkinnedAfter = n; });
    assert.ok(miraSkinnedAfter === miraSkinnedMesh, "toggling overlay re-bound visitors SkinnedMesh");

    // Step proximity sensor inside PortalTrigger, then hide "world" -> clean exit emitted, 0 intents while hidden.
    const enterStep = host.step({ time: 1.0, position: [0, 1.2, -2.5], allowedAnchors: ["PortalAnchor"] });
    assert.equal(enterStep.intents.length, 1, "PortalTrigger did not emit enter intent while world was visible");
    host.hideLayer("world");
    assert.ok(adapter._view === initialView, "hiding base world rebuilt the view");
    const exitStep = host.step({ time: 2.0, position: [0, 1.2, -2.5], allowedAnchors: ["PortalAnchor"] });
    assert.ok(exitStep.events.some((e) => e.field === "isActive" && e.value === false), "hiding world did not emit proximity isActive=false");
    assert.ok(exitStep.events.some((e) => e.field === "exitTime" && e.value === 2.0), "hiding world did not emit proximity exitTime");
    assert.equal(exitStep.intents.length, 0, "hidden world emitted portal intent");
    assert.equal(host.pick({ origin: [0, 1.2, 4], direction: [0, 0, -1], allowedIds: ["DEF:PortalAnchor"] }), null, "hidden world link remained pickable");
    host.showLayer("world");

    // Add & remove second glTF overlay (BoomBox.glb) and verify exact 1x GPU resource disposal.
    await host.addLayer(
        { uri: "/assets/worlds/BoomBox.glb", bytes: boomBoxGlbBytes, mediaType: "model/gltf-binary" },
        {
            name: "boombox-gltf",
            role: "overlay",
            importer: gltfImporter,
            mode: "report",
            placement: { translation: [-2.0, 0.5, -1.6], rotation: [0, 0, 0, 1], scale: [35, 35, 35] },
            visible: true,
        },
    );
    const boomGroup = adapter._view.root.userData.layerGroups.get("boombox-gltf");
    assert.ok(boomGroup, "boombox-gltf layerGroup was not created");
    const boomDisposals = observeLayerDisposals(boomGroup);
    assert.ok(boomDisposals.size >= 3, "expected geometry, material and textures on BoomBox.glb");
    host.removeLayer("boombox-gltf");
    assert.ok(adapter._view === initialView, "removing boombox-gltf rebuilt the view");
    assert.ok([...boomDisposals.values()].every((n) => n === 1), `BoomBox GPU resources did not dispose 1x on removeLayer: ${[...boomDisposals.values()]}`);

    host.dispose();
    adapter.dispose();
    assert.ok([...boomDisposals.values()].every((n) => n === 1), "adapter.dispose double-disposed removed layer resources");
});

await check("extensions-attach-and-add-included", "Extension writer mounts dynamic unlit surfaces attached to world carriers, executes dependency-ordered host.addIncluded in place, and withdraws cleanly when target hides", async () => {
    const doc = loadLayersFixture("fixture-layers-extensions-attach-and-included.json");
    const adapter = new OwnX3dRenderAdapter(THREE, { createCanvas });
    const host = createSceneHost({ renderer: adapter });
    const worldLayer = hydrateFixtureLayerForRuntime(doc.layers[0]);
    const fakeWorldImporter = { format: "wow", capabilities: () => ({}), import: async () => ({ layer: worldLayer, report: { translated: {}, kept: [], skipped: [], refused: [], claimed: [], diagnostics: [] } }) };
    await host.load({ uri: worldLayer.source.uri, mediaType: "application/wow+json", text: "{}" }, { importer: fakeWorldImporter, environmentPrecedence: 10, navigationPrecedence: 10 });
    await host.addLayer(hydrateFixtureLayerForRuntime(doc.layers[1]));

    const initialView = adapter._view;
    const extWriter = host.createLayerWriter("extensions", { writerKind: "extension-mount", writerId: "ext:wow-extension-mount" });

    // Execute addAsset, addEntity, writeImage ops from fixture.
    for (const op of doc.lifecycleOps.slice(0, 6)) {
        if (op.op === "addAsset") {
            const asset = op.assetKind === "images" && op.asset.dynamic
                ? { dynamic: true, width: op.asset.width, height: op.asset.height }
                : op.asset;
            extWriter.addAsset(op.assetKind, op.key, asset);
        } else if (op.op === "addEntity") {
            extWriter.addEntity(op.entity);
        } else if (op.op === "writeImage") {
            const pixels = new Uint8Array(op.width * op.height * 4).fill(220);
            extWriter.writeImage(op.key, { width: op.width, height: op.height, pixels });
        }
    }
    adapter.syncScene();
    assert.ok(adapter._view === initialView, "extension card creation rebuilt the view");

    const cardRef = { layer: "extensions", id: "ue-card:coffee#0" };
    assert.ok(near(host.state.scene.worldMatrix(cardRef).slice(12, 15), [-4.0, 1.55, -6.5]), "attached card worldMatrix did not compose carrier world matrix");
    const select = createSelect(host.state.scene, adapter, { layer: "extensions" });
    const cardRay = { origin: [-4.0, 1.55, -4.0], direction: [0, 0, -1] };
    select.press(cardRay);
    const selectEvt = select.release(cardRay);
    assert.deepEqual(selectEvt?.ref, cardRef, "press+release on attached extension card did not emit select event");

    // Verify AbortSignal abort during host.addIncluded leaves Scene untouched.
    const abortCtrl = new AbortController();
    const revBeforeAbort = host.state.scene.revision;
    const abortedPromise = host.addIncluded("extensions", {
        id: "ue-node:aborted",
        name: "Aborted",
        parent: null,
        transform: { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
        components: { include: { uri: "models/Slow.glb", mediaType: "model/gltf-binary" } },
    }, {
        actor: extWriter.owner,
        baseUri: "http://127.0.0.1:41300/denver-skyport.json",
        signal: abortCtrl.signal,
        importers: { "model/gltf-binary": gltfImporter },
        resolve: async () => { abortCtrl.abort(); throw new DOMException("Aborted", "AbortError"); },
    });
    await assert.rejects(abortedPromise, { name: "AbortError" });
    assert.equal(host.state.scene.revision, revBeforeAbort, "aborted host.addIncluded mutated Scene revision");

    // Execute real textured glTF host.addIncluded (BoomBox.glb has 4 images, 4 textures, 1 PBR material, 1 mesh).
    const includeOp = doc.lifecycleOps[6];
    const resolvedUris = [];
    const includedResult = await host.addIncluded("extensions", includeOp.hostEntity, {
        actor: extWriter.owner,
        baseUri: "http://127.0.0.1:41300/denver-skyport.json",
        importers: { "model/gltf-binary": gltfImporter },
        resolve: async (uri) => {
            assert.equal(new URL(uri).origin, includeOp.admitOrigin, "include escaped admitOrigin");
            resolvedUris.push(uri);
            return { uri, bytes: boomBoxGlbBytes, mediaType: "model/gltf-binary" };
        },
    });
    assert.deepEqual(resolvedUris, [includeOp.resolvedUri]);
    assert.ok(adapter._view === initialView, "host.addIncluded rebuilt the view");
    assert.ok(includedResult.addedAssets.images?.length >= 1, "host.addIncluded added no images");
    assert.ok(includedResult.addedAssets.textures?.length >= 1, "host.addIncluded added no textures");
    assert.ok(includedResult.addedAssets.materials?.length >= 1, "host.addIncluded added no materials");
    assert.ok(includedResult.addedAssets.geometries?.length >= 1, "host.addIncluded added no geometries");
    assert.ok(includedResult.addedEntityIds.length >= 2, "host.addIncluded added no grafted child entities");

    // Repeating host.addIncluded with the same URI skips already-present asset keys cleanly without throwing.
    const secondHost = { ...structuredClone(includeOp.hostEntity), id: "ue-node:coffee#0:cup-2" };
    const repeatResult = await host.addIncluded("extensions", secondHost, {
        actor: extWriter.owner,
        baseUri: "http://127.0.0.1:41300/denver-skyport.json",
        importers: { "model/gltf-binary": gltfImporter },
        resolve: async (uri) => ({ uri, bytes: boomBoxGlbBytes, mediaType: "model/gltf-binary" }),
    });
    assert.deepEqual(repeatResult.addedAssets, {}, "repeated include re-added existing shared assets");

    // Hide "world" -> attached extension entities withdraw from draw & pick; re-show -> restore in place.
    host.hideLayer("world");
    assert.ok(adapter._view === initialView, "hiding carrier world rebuilt the view");
    assert.equal(isNodeVisibleInGraph(drawnObject(adapter._view, "extensions", "ue-card:coffee#0")), false, "attached card stayed visible when world hid");
    select.press(cardRay);
    assert.equal(select.release(cardRay), null, "attached card remained selectable while carrier layer was hidden");

    host.showLayer("world");
    assert.ok(adapter._view === initialView, "re-showing carrier world rebuilt the view");
    assert.equal(isNodeVisibleInGraph(drawnObject(adapter._view, "extensions", "ue-card:coffee#0")), true, "attached card did not restore when world showed");

    select.dispose();
    host.dispose();
    adapter.dispose();
});

await check("environment-precedence-handoff", "Multiple visible environment layers resolve by unique environmentPrecedence and swap root.background in place on hide or remove", async () => {
    const doc = loadLayersFixture("fixture-layers-environment-precedence-handoff.json");
    const scene = createScene();
    for (const raw of doc.layers) scene.addLayer(hydrateFixtureLayerForRuntime(raw));

    assert.equal(resolveActiveEnvironment(scene)?.layer, "weather-dome");
    assert.equal(resolveActiveNavigation(scene)?.layer, "world");

    const adapter = new OwnX3dRenderAdapter(THREE, { createCanvas });
    adapter.attachScene(scene);
    adapter.syncScene();
    const initialView = adapter._view;
    assert.ok(near(initialView.root.background.toArray(), [0.14, 0.16, 0.28]), "initial root.background did not match weather-dome skyColor");

    // Debug layer must be refused by createSelect and createSensors.
    assert.throws(() => createSelect(scene, adapter, { layer: "debug-colliders" }), /no select events/);
    assert.throws(() => createSensors(scene, { layer: "debug-colliders" }), /select events only/);

    // Hide weather-dome (precedence 50) -> falls back to world (precedence 10) in place!
    scene.setLayerVisible("weather-dome", false, { actor: doc.lifecycleOps[0].actor });
    adapter.syncScene();
    assert.ok(adapter._view === initialView, "hiding weather-dome rebuilt the view");
    assert.equal(resolveActiveEnvironment(scene)?.layer, "world");
    assert.ok(near(initialView.root.background.toArray(), [0.52, 0.71, 0.92]), "hiding weather-dome did not hand off root.background to world");

    // Re-show weather-dome -> returns to weather-dome skyColor in place.
    scene.setLayerVisible("weather-dome", true, { actor: doc.lifecycleOps[1].actor });
    adapter.syncScene();
    assert.ok(adapter._view === initialView, "re-showing weather-dome rebuilt the view");
    assert.equal(resolveActiveEnvironment(scene)?.layer, "weather-dome");
    assert.ok(near(initialView.root.background.toArray(), [0.14, 0.16, 0.28]), "re-showing weather-dome did not restore dusk skyColor");

    // Remove weather-dome -> falls back to world skyColor in place.
    scene.removeLayer("weather-dome", { actor: doc.lifecycleOps[2].actor });
    adapter.syncScene();
    assert.ok(adapter._view === initialView, "removing weather-dome rebuilt the view");
    assert.equal(resolveActiveEnvironment(scene)?.layer, "world");
    assert.ok(near(initialView.root.background.toArray(), [0.52, 0.71, 0.92]), "removing weather-dome did not hand off root.background to world");

    // Hide world too -> zero active environment layers -> root.background becomes null.
    scene.setLayerVisible("world", false);
    adapter.syncScene();
    assert.equal(initialView.root.background, null, "hiding all environment layers left stale root.background");

    adapter.dispose();
});

await check("target-removal-orphan-and-rebind", "Removing a target layer orphans cross-layer attachments without deleting them, re-adding the layer rebinds in place, and writer.pruneOrphans cleans up on demand", async () => {
    const doc = loadLayersFixture("fixture-layers-target-removal-orphan-rebind.json");
    const scene = createScene();
    for (const raw of doc.layers) scene.addLayer(hydrateFixtureLayerForRuntime(raw));

    const markerRef = { layer: "extensions", id: "ue-marker:stage#0" };
    const adapter = new OwnX3dRenderAdapter(THREE, { createCanvas });
    adapter.attachScene(scene);
    adapter.syncScene();
    const initialView = adapter._view;
    assert.ok(near(scene.worldMatrix(markerRef).slice(12, 15), [0, 1.25, -3.0]), "initial attached marker worldMatrix mismatch");
    assert.equal(isNodeVisibleInGraph(drawnObject(initialView, "extensions", "ue-marker:stage#0")), true);

    // Step 1: remove overlay-stage -> marker stays in extensions, becomes orphaned, worldMatrix === null, hidden.
    scene.removeLayer("overlay-stage", { actor: doc.lifecycleOps[0].actor });
    adapter.syncScene();
    assert.ok(adapter._view === initialView, "removing overlay-stage rebuilt the view");
    assert.ok(scene.get(markerRef), "removing target layer illegally deleted entity from extensions");
    assert.equal(scene.worldMatrix(markerRef), null, "orphaned attachment still answered non-null worldMatrix");
    assert.deepEqual(orphanedAttachments(scene), doc.lifecycleOps[0].orphanedAttachRefsAfter, "orphanedAttachRefs mismatch after target layer removal");
    assert.equal(isNodeVisibleInGraph(drawnObject(initialView, "extensions", "ue-marker:stage#0")), false, "orphaned marker stayed visible");
    assert.equal(adapter.pick({ origin: [0, 1.25, 2], direction: [0, 0, -1], allowed: [markerRef] }), null);

    // Step 2: re-add overlay-stage at [1.5, 0, -3.0] -> stack order & attachment rebind in place!
    scene.addLayer(hydrateFixtureLayerForRuntime(doc.lifecycleOps[1].layer), { actor: doc.lifecycleOps[1].actor });
    adapter.syncScene();
    assert.ok(adapter._view === initialView, "re-adding overlay-stage rebuilt the view");
    assert.deepEqual(scene.layers(), ["world", "overlay-stage", "stage-meaning", "extensions"], "re-added layer with order=100 was not inserted in stack order");
    assert.deepEqual(orphanedAttachments(scene), [], "orphanedAttachRefs did not clear after target re-mount");
    assert.ok(near(scene.worldMatrix(markerRef).slice(12, 15), [1.5, 1.25, -3.0]), "rebound marker did not follow updated overlay-stage placement");
    const markerObj = drawnObject(initialView, "extensions", "ue-marker:stage#0");
    markerObj.updateWorldMatrix(true, false);
    assert.equal(isNodeVisibleInGraph(markerObj), true, "rebound marker did not become visible again");
    assert.ok(near(new THREE.Vector3().setFromMatrixPosition(markerObj.matrixWorld).toArray(), [1.5, 1.25, -3.0]));

    // Step 3: permanent removal + owner-initiated writer.pruneOrphans().
    scene.removeLayer("overlay-stage", { actor: doc.lifecycleOps[0].actor });
    const extWriter = createLayerWriter(scene, "extensions", { writerKind: "extension-mount", writerId: "ext:wow-extension-mount" });
    const pruned = extWriter.pruneOrphans({
        removeUnusedAssets: true,
        candidateAssets: { geometries: ["ue-box:0.3"], materials: ["ue-marker:ok"] },
    });
    assert.deepEqual(pruned.removedEntityIds, ["ue-marker:stage#0"]);
    assert.deepEqual(pruned.removedAssets, { geometries: ["ue-box:0.3"], materials: ["ue-marker:ok"] });
    assert.deepEqual(orphanedAttachments(scene), []);

    adapter.dispose();
});

await check("renderer-capabilities-and-hotswap", "OwnX3dRenderAdapter exposes features.layers, supports per-entity visible writes in place, and matches revision-0 hot-swap state", async () => {
    const doc = loadLayersFixture("fixture-layers-filament-renderer-swap.json");
    const scene = createScene();
    for (const raw of doc.layers) scene.addLayer(hydrateFixtureLayerForRuntime(raw));

    const adapterA = new OwnX3dRenderAdapter(THREE, { createCanvas });
    const caps = adapterA.getCapabilities();
    assert.ok(caps.features.layers, "OwnX3dRenderAdapter missing features.layers");
    for (const key of ["multiLayerStack", "inPlaceLayerToggle", "crossLayerAttach", "environmentPrecedence", "postLoadAddIncluded", "inPlaceEnvironmentSwap"]) {
        const entry = caps.features.layers[key];
        assert.ok(entry && ["supported", "limited", "unavailable", "untested"].includes(entry.status), `invalid status on features.layers.${key}`);
        assert.ok(typeof entry.level === "string" && entry.level.length > 0, `missing level on features.layers.${key}`);
        if (entry.status !== "supported") assert.ok(typeof entry.reason === "string" && entry.reason.trim().length > 0, `missing reason on non-supported ${key}`);
    }
    for (const [, entry] of Object.entries(doc.rendererCapabilities["filament-m6"])) {
        if (entry.status !== "supported") assert.ok(entry.reason.trim().length > 0);
    }

    adapterA.attachScene(scene);
    adapterA.syncScene();
    const viewA = adapterA._view;
    assert.deepEqual(drawnRefs(viewA), ["extensions/ue-marker:floor-info#0", "visitors/visitor:splat-avatar-0", "world/DEF:Floor"]);

    // Toggle overlay-arch visible, then write per-entity visible=false on InfoMarker, then re-enable.
    scene.setLayerVisible("overlay-arch", true);
    scene.write({ layer: "extensions", id: "ue-marker:floor-info#0" }, "visible", false);
    adapterA.syncScene();
    assert.ok(adapterA._view === viewA, "entity visible write rebuilt the view");
    assert.equal(isNodeVisibleInGraph(drawnObject(viewA, "extensions", "ue-marker:floor-info#0")), false, "scene.write(ref, 'visible', false) left entity visible");
    assert.deepEqual(drawnRefs(viewA), ["overlay-arch/nodes/0", "visitors/visitor:splat-avatar-0", "world/DEF:Floor"]);

    // Attach brand-new adapterB from revision 0 and assert hot-swap equivalence!
    const adapterB = new OwnX3dRenderAdapter(THREE, { createCanvas });
    adapterB.attachScene(scene);
    adapterB.syncScene();
    assert.deepEqual(drawnRefs(adapterB._view), drawnRefs(viewA), "hot-swapped adapterB drawnRefs differed from incremental adapterA");
    assert.deepEqual(adapterB._view.root.background.toArray(), viewA.root.background.toArray(), "hot-swapped adapterB background differed");

    adapterA.dispose();
    adapterB.dispose();
});

await check("refusal-duplicate-and-writer-isolation", "Scene and createLayerWriter refuse duplicate layer names and cross-layer or mismatched-owner mutations without advancing revision", async () => {
    const dupDoc = loadLayersFixture("bad-layers-duplicate-name.json");
    const dupScene = createScene();
    dupScene.addLayer(hydrateFixtureLayerForRuntime(dupDoc.layers[0]));
    const revDup = dupScene.revision;
    assert.throws(() => dupScene.addLayer(hydrateFixtureLayerForRuntime(dupDoc.layers[1])), /duplicate-layer-name/);
    assert.equal(dupScene.revision, revDup, "duplicate-layer-name advanced scene.revision");

    const crossDoc = loadLayersFixture("bad-layers-cross-layer-mutation.json");
    const crossScene = createScene();
    for (const raw of crossDoc.layers) crossScene.addLayer(hydrateFixtureLayerForRuntime(raw));
    const revCross = crossScene.revision;
    const badOp = crossDoc.lifecycleOps[0];
    assert.throws(() => crossScene.write(badOp.ref, badOp.component, badOp.value, { actor: badOp.actor }), /cross-layer-mutation-leak/);

    const extWriter = createLayerWriter(crossScene, "extensions", { writerKind: "extension-mount", writerId: "ext:wow-extension-mount" });
    assert.throws(() => extWriter.write({ layer: "world", id: "DEF:Floor" }, "transform", badOp.value), /cross-layer-mutation-leak/);
    assert.throws(() => extWriter.removeEntity({ layer: "world", id: "DEF:Floor" }), /cross-layer-mutation-leak/);
    assert.throws(() => createLayerWriter(crossScene, "world", { writerKind: "extension-mount", writerId: "rogue" }), /cross-layer-mutation-leak/);
    assert.throws(() => crossScene.addLayer({
        name: "rogue-overlay",
        kind: "content",
        role: "overlay",
        owner: { writerKind: "extension-mount", writerId: "rogue" },
        source: { uri: "/x.glb", format: "gltf" },
        entities: [],
        assets: {},
    }), /cross-layer-mutation-leak/);
    assert.equal(crossScene.revision, revCross, "refused cross-layer mutation advanced scene.revision");
});

await check("refusal-attach-dag-and-dangling", "Scene refuses dangling cross-layer attach targets, multi-hop parent+attach cycles, parented attach, and skinned-mover attach", async () => {
    const danglingDoc = loadLayersFixture("bad-layers-dangling-attach-target.json");
    const danglingScene = createScene();
    danglingScene.addLayer(hydrateFixtureLayerForRuntime(danglingDoc.layers[0]));
    const revDangling = danglingScene.revision;
    assert.throws(() => danglingScene.addLayer(hydrateFixtureLayerForRuntime(danglingDoc.layers[1])), /dangling-attach-target/);
    assert.equal(danglingScene.revision, revDangling);

    // Multi-hop cycle from bad-layers-attach-cycle.json: mount overlay-a without attach, mount overlay-b attaching to overlay-a,
    // remove overlay-a (orphaning overlay-b), then attempt to mount overlay-a attaching to overlay-b:child-b!
    const cycleDoc = loadLayersFixture("bad-layers-attach-cycle.json");
    const cycleScene = createScene();
    const layerAWithoutAttach = structuredClone(cycleDoc.layers[0]);
    delete layerAWithoutAttach.entities[0].attach;
    cycleScene.addLayer(hydrateFixtureLayerForRuntime(layerAWithoutAttach));
    cycleScene.addLayer(hydrateFixtureLayerForRuntime(cycleDoc.layers[1]));
    cycleScene.removeLayer("overlay-a");
    const revCycle = cycleScene.revision;
    assert.throws(() => cycleScene.addLayer(hydrateFixtureLayerForRuntime(cycleDoc.layers[0])), /attach-cycle/);
    assert.equal(cycleScene.revision, revCycle, "refused multi-hop attach-cycle advanced scene.revision");

    // Also refuse attach-with-parent and attach-on-skinned-mover.
    assert.throws(() => cycleScene.addEntity("overlay-b", {
        id: "bad-parented",
        name: "Bad",
        parent: "root-b",
        attach: { layer: "overlay-b", id: "root-b" },
        transform: { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
        components: {},
    }), /attach-with-parent/);
    assert.throws(() => cycleScene.addEntity("overlay-b", {
        id: "bad-skinned-attach",
        name: "BadSkin",
        parent: null,
        attach: { layer: "overlay-b", id: "root-b" },
        transform: { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
        components: { skin: { body: "missing", pose: { rootMatrix: IDENTITY_MAT4, jointIds: [], jointLocalMatrices: [], attachments: [] } } },
    }), /attach-on-skinned-mover/);
});

await check("refusal-conflicting-environment", "Scene refuses ambiguous or tied environmentPrecedence across visible layers on addLayer and setLayerVisible", async () => {
    const conflictDoc = loadLayersFixture("bad-layers-conflicting-environment.json");
    const scene = createScene();
    scene.addLayer(hydrateFixtureLayerForRuntime(conflictDoc.layers[0]));
    const revBefore = scene.revision;
    assert.throws(() => scene.addLayer(hydrateFixtureLayerForRuntime(conflictDoc.layers[1])), /conflicting-active-environment/);
    assert.equal(scene.revision, revBefore);

    // Tied integer precedence (50 === 50) must also fail with conflicting-active-environment.
    const tiedScene = createScene();
    tiedScene.addLayer({ ...hydrateFixtureLayerForRuntime(conflictDoc.layers[0]), environmentPrecedence: 50 });
    assert.throws(() => tiedScene.addLayer({ ...hydrateFixtureLayerForRuntime(conflictDoc.layers[1]), environmentPrecedence: 50 }), /conflicting-active-environment/);

    // Adding the second layer hidden succeeds; showing it later while tied is refused cleanly!
    tiedScene.addLayer({ ...hydrateFixtureLayerForRuntime(conflictDoc.layers[1]), environmentPrecedence: 50, visible: false });
    const revHidden = tiedScene.revision;
    assert.throws(() => tiedScene.setLayerVisible("sky-overlay", true), /conflicting-active-environment/);
    assert.equal(tiedScene.revision, revHidden);
    assert.equal(tiedScene.layer("sky-overlay").visible, false);
});

await check("refusal-add-included-order-and-unlit", "host.addIncluded refuses non-canonical assetOrder, and Scene refuses unlit colorSpace, Three.js object leaks, and NaN floats", async () => {
    assert.deepEqual([...CANONICAL_ASSET_ADD_ORDER], ["images", "textures", "materials", "geometries", "skeletons", "splats"]);
    const badOrderDoc = loadLayersFixture("bad-layers-add-included-order.json");
    const adapter = new OwnX3dRenderAdapter(THREE, { createCanvas });
    const host = createSceneHost({ renderer: adapter });
    const wLayer = hydrateFixtureLayerForRuntime(badOrderDoc.layers[0]);
    await host.load({ uri: wLayer.source.uri, text: "{}", mediaType: "application/wow+json" }, {
        importer: { format: "wow", capabilities: () => ({}), import: async () => ({ layer: wLayer, report: {} }) },
    });
    await host.addLayer(hydrateFixtureLayerForRuntime(badOrderDoc.layers[1]));

    const op = badOrderDoc.lifecycleOps[0];
    const revBefore = host.state.scene.revision;
    await assert.rejects(
        host.addIncluded(op.layerName, op.hostEntity, {
            actor: op.actor,
            assetOrder: op.assetOrder,
            importers: { "model/gltf-binary": gltfImporter },
            resolve: async () => ({ bytes: boomBoxGlbBytes, mediaType: "model/gltf-binary" }),
        }),
        /bad-add-included-asset-order/,
    );
    assert.equal(host.state.scene.revision, revBefore);

    assert.throws(() => host.state.scene.addAsset("extensions", "materials", "bad-unlit", {
        model: "unlit",
        colorSpace: "srgb",
        baseColorFactor: [1, 1, 1, 1],
        doubleSided: false,
        alphaMode: "OPAQUE",
    }), /unlit-colorspace-forbidden/);
    assert.throws(() => host.state.scene.addEntity("extensions", {
        id: "leak",
        name: "Leak",
        parent: null,
        transform: { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
        components: {},
        extras: { isObject3D: true },
    }), /three-object-leak/);
    assert.throws(() => host.state.scene.addEntity("extensions", {
        id: "nan-ent",
        name: "NaN",
        parent: null,
        transform: { translation: [Number.NaN, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
        components: {},
    }), /translation/);

    host.dispose();
    adapter.dispose();
});

function createMiniDom() {
    const makeEl = (tag) => {
        const attrs = new Map(), listeners = new Map(), children = [];
        let text = "";
        const el = {
            tagName: tag.toUpperCase(),
            className: "",
            id: "",
            type: "",
            value: "",
            hidden: false,
            open: false,
            style: {},
            parentNode: null,
            get children() { return children; },
            get textContent() {
                if (children.length === 0) return text;
                return text + children.map((c) => c.textContent).join("");
            },
            set textContent(v) {
                text = String(v);
                children.length = 0;
            },
            setAttribute(k, v) { attrs.set(k, String(v)); if (k === "value") el.value = String(v); },
            getAttribute(k) { return attrs.get(k) ?? null; },
            append(...nodes) {
                for (const n of nodes) {
                    n.parentNode = el;
                    children.push(n);
                    if (el.tagName === "SELECT" && n.tagName === "OPTION" && !el.value) el.value = n.value;
                }
            },
            prepend(...nodes) {
                for (const n of nodes.reverse()) {
                    n.parentNode = el;
                    children.unshift(n);
                }
            },
            replaceChildren(...nodes) {
                text = "";
                children.length = 0;
                el.append(...nodes);
            },
            remove() {
                if (!el.parentNode) return;
                const idx = el.parentNode.children.indexOf(el);
                if (idx >= 0) el.parentNode.children.splice(idx, 1);
                el.parentNode = null;
            },
            addEventListener(type, fn) {
                const list = listeners.get(type) ?? [];
                list.push(fn);
                listeners.set(type, list);
            },
            removeEventListener(type, fn) {
                const list = listeners.get(type) ?? [];
                const idx = list.indexOf(fn);
                if (idx >= 0) list.splice(idx, 1);
            },
            async click() {
                for (const fn of listeners.get("click") ?? []) await fn({ target: el });
            },
            findAll(pred, acc = []) {
                if (pred(el)) acc.push(el);
                for (const c of children) if (typeof c.findAll === "function") c.findAll(pred, acc);
                return acc;
            },
        };
        return el;
    };
    const headerActions = makeEl("div");
    headerActions.className = "header-actions";
    return {
        headerActions,
        document: {
            createElement: (tag) => makeEl(tag),
            createTextNode: (str) => ({ tagName: "#text", textContent: String(str), children: [] }),
            querySelector: (sel) => (sel === ".header-actions" ? headerActions : null),
        },
    };
}

await check("interface-layer-panel-dom", "worlds.json SCENE_WORLDS and createApplicationLayerPanel toggle, add, and remove layers through SceneHost in place", async () => {
    const composed = SCENE_WORLDS.find((w) => w.key === "portal-lantern-layers");
    assert.ok(composed && composed.layers.length === 2, "worlds.json missing portal-lantern-layers composed entry");
    const sel = ownX3dDocumentSelection({ explicitRoute: true, world: "portal-lantern-layers" });
    assert.equal(sel.layers.length, 2);

    const adapter = new OwnX3dRenderAdapter(THREE, { createCanvas });
    const host = createSceneHost({ renderer: adapter });
    await host.load(
        { uri: "/x3d-worlds/anchor-portal-world.x3d.json", text: anchorWorldText, mediaType: "model/x3d+json" },
        { importer: x3dImporter, mode: "strict", environmentPrecedence: 100 },
    );
    await host.addLayer(
        { uri: "/assets/worlds/Lantern.glb", bytes: lanternGlbBytes, mediaType: "model/gltf-binary" },
        { name: "props-gltf", role: "overlay", importer: gltfImporter, mode: "report", placement: composed.layers[1].placement, visible: true },
    );
    const initialView = adapter._view;

    const controller = {
        layers: () => host.layers(),
        setLayerVisible: (name, visible) => host.setLayerVisible(name, visible),
        removeLayer: (name) => host.removeLayer(name),
        admittedSources: () => [{ key: "BoomBox.glb", label: "BoomBox.glb (glTF PBR)" }],
        addAdmittedLayer: async () => host.addLayer(
            { uri: "/assets/worlds/BoomBox.glb", bytes: boomBoxGlbBytes, mediaType: "model/gltf-binary" },
            { name: "boombox-gltf", role: "overlay", importer: gltfImporter, mode: "report", visible: true },
        ),
    };

    const { document, headerActions } = createMiniDom();
    let changedCount = 0;
    const panel = createApplicationLayerPanel({
        document,
        readLayerController: () => controller,
        onChanged: () => { changedCount += 1; },
    });

    const listEl = headerActions.findAll((el) => el.getAttribute?.("data-testid") === "scene-layer-list")[0];
    assert.ok(listEl, "scene-layer-list was not mounted");
    const rowsBefore = listEl.findAll((el) => el.getAttribute?.("data-testid") === "scene-layer-row");
    assert.equal(rowsBefore.length, 2);

    // Click Hide on props-gltf.
    const hideBtn = listEl.findAll((el) => el.getAttribute?.("data-action") === "toggle-visibility" && el.getAttribute?.("data-layer-name") === "props-gltf")[0];
    assert.equal(hideBtn.textContent, "Hide");
    await hideBtn.click();
    assert.equal(host.state.scene.layer("props-gltf").visible, false, "clicking Hide did not hide props-gltf");
    assert.ok(adapter._view === initialView, "Layer Panel Hide rebuilt the view");

    // Click Add layer for BoomBox.glb -> 3 rows; then click Remove on boombox-gltf -> 2 rows.
    const addBtn = listEl.findAll((el) => el.getAttribute?.("data-testid") === "scene-layer-add-button")[0];
    await addBtn.click();
    assert.equal(host.layers().length, 3, "clicking Add layer did not mount boombox-gltf");
    assert.ok(adapter._view === initialView, "Layer Panel Add layer rebuilt the view");

    const removeBtn = listEl.findAll((el) => el.getAttribute?.("data-action") === "remove-layer" && el.getAttribute?.("data-layer-name") === "boombox-gltf")[0];
    await removeBtn.click();
    assert.equal(host.layers().length, 2, "clicking Remove did not unmount boombox-gltf");
    assert.ok(changedCount >= 3);

    panel.dispose();
    host.dispose();
    adapter.dispose();
});

const SCENE = "runtime/scene-core/public/scene/scene.mjs";
const MANAGER = "runtime/scene-core/public/scene/manager.mjs";
const VIEW = "runtime/scene-core/public/render/three/scene-view.mjs";
const PANEL = "web/application-layer-panel.mjs";

const fault = (statement, name, file, find, replace, expect) => ({
    statement,
    name,
    expect,
    edits: [{ file, find, replace }],
});

await finish({
    checkFile: "src/scene-layers-kit-check.mjs",
    faults: [
        fault(
            "x3d-gltf-multi-layer-host",
            "imported overlay layers are treated as fixed headers and force full world rebuilds",
            VIEW,
            'return adapter.getCapabilities?.()?.features?.layers?.inPlaceLayerToggle?.status !== "unavailable";',
            "return false;",
            /rebuilt the view/,
        ),
        fault(
            "extensions-attach-and-add-included",
            "host.addIncluded adds materials before textures and images",
            MANAGER,
            'const orderedAssetKinds = [...assetOrder, "bodies"];',
            'const orderedAssetKinds = ["materials", "textures", "images", "geometries", "bodies"];',
            /names a missing texture/,
        ),
        fault(
            "environment-precedence-handoff",
            "reconcile skips in-place active environment handoff when a layer hides or unmounts",
            VIEW,
            "        syncEnvironment();\n        return true;",
            "        return true;",
            /did not hand off root\.background/,
        ),
        fault(
            "target-removal-orphan-and-rebind",
            "orphanedAttachments fails to report cross-layer entities whose target layer was removed",
            SCENE,
            "if (!targetAlive(entity.attach, new Set([`${name}\\u0000${entity.id}`]))) {",
            "if (false) {",
            /orphanedAttachRefs mismatch/,
        ),
        fault(
            "renderer-capabilities-and-hotswap",
            "per-entity visible=false writes are ignored by SceneView",
            VIEW,
            "const visible = entity.visible !== false;",
            "const visible = true;",
            /left entity visible/,
        ),
        fault(
            "refusal-duplicate-and-writer-isolation",
            "Scene skips writer actor permission checks",
            SCENE,
            "if (actor == null) return;",
            "if (true || actor == null) return;",
            /Missing expected exception/,
        ),
        fault(
            "refusal-attach-dag-and-dangling",
            "checkAttach stops before walking intra-layer parent chains and misses multi-hop cycles",
            SCENE,
            "while (entity && entity.parent !== null) { id = entity.parent; entity = lookup({ layer: at.layer, id }); }",
            "void id;",
            /Missing expected exception/,
        ),
        fault(
            "refusal-conflicting-environment",
            "evaluateActiveEnvironment allows tied maximum environmentPrecedence",
            SCENE,
            "if (winners.length > 1) {",
            "if (false && winners.length > 1) {",
            /Missing expected exception/,
        ),
        fault(
            "refusal-add-included-order-and-unlit",
            "host.addIncluded skips canonical assetOrder check",
            MANAGER,
            'checkCanonicalAssetOrder(assetOrder, "host.addIncluded");',
            "void assetOrder;",
            /did not match the regular expression|Missing expected rejection/,
        ),
        fault(
            "interface-layer-panel-dom",
            "Layer Panel toggle button passes unchanged visibility instead of toggling",
            PANEL,
            "controller.setLayerVisible(layer.name, !layer.visible)",
            "controller.setLayerVisible(layer.name, layer.visible)",
            /clicking Hide did not hide props-gltf/,
        ),
    ],
});
