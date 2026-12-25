// Cross-renderer capability parity, 1x C++/WASM/WebGL2 resource disposal, CPU BVH surface UV picking,
// generation-guarded async cancellation, WebGL2 context recovery, and live Three.js <-> Filament swap
// conformance kit (`docs/engine/filament-renderer/FILAMENT-RENDERER-SPEC-V0.md`, Milestone M6).
// Exercises all 19 capability rows of `capability-parity-matrix.json` and 14 `IN_PLACE` Scene change kinds,
// followed by planted parity, leak, disposal, and boundary-guard faults.
//   node src/filament-parity-kit-check.mjs

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { nodeChecks } from "../tools/behavior/node-checks.mjs";

register("../tools/renderer/node-fixture-loader.mjs", import.meta.url);
const THREE = await import("three");
const ENGINE = "../runtime/scene-core/public/";

const {
    chooseRendererAtBoot,
    missingAdapterMethods,
} = await import(`${ENGINE}render-adapter/render-adapter.mjs`);
const {
    createRenderAdapterRegistry,
    RENDER_ADAPTER_CLASSES,
} = await import(`${ENGINE}render-adapter/registry.mjs`);
const { OwnX3dRenderAdapter } = await import(`${ENGINE}render/three/own-x3d-render-adapter.mjs`);
const {
    buildDeterministicFilamatBytes,
    evaluateDeformedMesh,
    evaluateSkinningPalette,
    FilamentRenderAdapter,
    HANDLE_KEYS,
    IN_PLACE_CHANGE_KINDS,
    swapRenderer,
} = await import(`${ENGINE}render/filament/index.mjs`);
const {
    createLayerWriter,
    createScene,
} = await import(`${ENGINE}scene/scene.mjs`);
const { createSceneHost } = await import(`${ENGINE}scene/manager.mjs`);
const { x3dImporter } = await import(`${ENGINE}import/x3d/to-scene.mjs`);
const { gltfImporter } = await import(`${ENGINE}import/gltf/to-scene.mjs`);
const { REQUIRED_ROLES } = await import(`${ENGINE}process/rig/roles.mjs`);
const { composeTRS, IDENTITY_MAT4 } = await import(`${ENGINE}core/math.mjs`);
const { sceneChainLine, notDrawn: panelNotDrawn } = await import("../web/renderer-capability-panel.mjs");
const { ownX3dDocumentSelection, prepareOwnX3dScene } = await import("../web/own-x3d-document.mjs");
const { arrivalFrame } = await import("../web/main-demo-portals.mjs");

const { check, finish } = nodeChecks("filament-parity-kit");

const ONE_PIXEL_PNG = Uint8Array.from(
    Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64"),
);
const FAKE_KTX2 = Uint8Array.from([0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const transMat4 = (x, y, z) => composeTRS([x, y, z], [0, 0, 0, 1], [1, 1, 1]);
const rotYMat4 = (x, y, z, rad) => composeTRS([x, y, z], [0, Math.sin(rad * 0.5), 0, Math.cos(rad * 0.5)], [1, 1, 1]);
const nearArray = (a, b, eps = 1e-5) =>
    a && b && a.length === b.length && Array.from(a).every((v, i) => Math.abs(v - b[i]) <= eps);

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

const makeContainer = (width = 800, height = 600) => {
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

class HeadlessThreeRenderer {
    constructor() {
        this.domElement = { style: {}, parentNode: null };
        this.shadowMap = {};
        this.draws = 0;
        this.target = null;
        this.color = new THREE.Color(0);
    }
    getContext() { return {}; }
    setPixelRatio() {}
    setSize() {}
    render() { this.draws += 1; }
    dispose() { this.disposed = true; }
    getRenderTarget() { return this.target; }
    setRenderTarget(t) { this.target = t; }
    getClearColor(c) { return c.copy(this.color); }
    getClearAlpha() { return 1; }
    setClearColor(c) { this.color.copy(c); }
}

const HEADLESS_THREE = { ...THREE, WebGLRenderer: HeadlessThreeRenderer };

function loadParityMatrix() {
    return JSON.parse(
        readFileSync(new URL("./fixtures/filament-parity-kit/capability-parity-matrix.json", import.meta.url), "utf8"),
    );
}

const FORBIDDEN_THREE_KEYS = new Set([
    "isObject3D", "isBone", "isSkinnedMesh", "isMesh", "isBufferGeometry",
    "isMaterial", "isTexture", "matrixWorld", "modelViewMatrix", "threeConstructor",
]);

function assertValidFilamentStateDoc(doc) {
    assert.equal(doc.schema, "filament-adapter-state/1");
    assert.equal(doc.adapterContract, "filament-adapter/1");
    assert.equal(doc.renderAdapterContract, "render-adapter/1");
    assert.equal(doc.sceneContract, "scene/0");
    assert.equal(doc.avatarContract, "scene-avatar/1");
    assert.equal(doc.registryEntry.kind, "filament");
    assert.equal(doc.registryEntry.licence, "Apache-2.0");
    assert.equal(doc.capabilities.engine, "filament");

    const visit = (val, path = "$") => {
        if (typeof val === "number") {
            assert.ok(Number.isFinite(val), `Non-finite number at ${path}`);
        } else if (Array.isArray(val)) {
            val.forEach((item, idx) => visit(item, `${path}[${idx}]`));
        } else if (val && typeof val === "object") {
            for (const [k, v] of Object.entries(val)) {
                assert.ok(!FORBIDDEN_THREE_KEYS.has(k), `Leaked Three.js key ${k} at ${path}`);
                assert.ok(!(typeof v === "string" && v.startsWith("THREE.")), `Leaked THREE tag at ${path}.${k}`);
                visit(v, `${path}.${k}`);
            }
        }
    };
    visit(doc);

    for (const mat of doc.wasmBundle.materials) {
        assert.equal(mat.matcMaterialVersion, doc.wasmBundle.engineMaterialVersion, "filamat-version-mismatch");
        assert.equal(mat.verifiedBeforeCreateMaterial, true, "filamat must verify before createMaterial");
    }
    const ledger = doc.resourceLedger;
    for (const hKey of HANDLE_KEYS) {
        const cnt = ledger.handles[hKey];
        assert.ok(cnt, `Missing ledger table ${hKey}`);
        assert.equal(cnt.created - cnt.destroyed, cnt.live, `Inconsistent counter ${hKey}`);
        if (hKey === "wasmTempBuffers") {
            assert.equal(cnt.live, 0, "Leaked transient Embind WASM buffer wrapper");
        }
        if (doc.lifecycle.disposed) {
            assert.equal(cnt.live, 0, `Leaked live handle in ${hKey} after dispose()`);
        }
    }
}

function makeHumanoidSkeleton({ dynamicBind = false } = {}) {
    const jointIds = [...REQUIRED_ROLES];
    const parentJointIds = jointIds.map((_, i) => (i === 0 ? null : jointIds[0]));
    const bindLocalMatrices = jointIds.map((_, i) => transMat4(0, i === 0 ? 0 : 0.85, 0));
    const inverseBindMatrices = jointIds.map((_, i) => transMat4(0, i === 0 ? 0 : -0.85, 0));
    const roleMap = Object.fromEntries(jointIds.map((role) => [role, role]));
    return {
        type: "skeleton",
        roleSet: "vrm-humanoid/1",
        ...(dynamicBind ? { dynamicBind: true } : {}),
        jointIds,
        parentJointIds,
        bindLocalMatrices,
        inverseBindMatrices,
        roleMap,
    };
}

function makeDressedAndProceduralLayer() {
    const skel = makeHumanoidSkeleton({ dynamicBind: false });
    const skelProc = makeHumanoidSkeleton({ dynamicBind: true });
    return {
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
        entities: [
            {
                id: "visitor:dressed",
                name: "DressedVisitor",
                parent: null,
                transform: { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
                components: {
                    skin: {
                        representation: "skinned-mesh",
                        bodyKind: "glb-body",
                        skeleton: "skel-human",
                        meshes: [
                            {
                                slotId: "coat-outer",
                                role: "garment",
                                wearOrder: 10,
                                primitives: [{ geometry: "geom-coat", material: "mat-coat" }],
                            },
                            {
                                slotId: "body-base",
                                role: "body",
                                wearOrder: 0,
                                hiding: {
                                    hidingMode: "triangle-mask",
                                    triangleVisibilityMask: [1, 0],
                                },
                                primitives: [{ geometry: "geom-body", material: "mat-body" }],
                            },
                        ],
                        pose: {
                            rootMatrix: rotYMat4(-1.2, 0, -0.8, 0.35),
                            jointIds: [...skel.jointIds],
                            jointLocalMatrices: skel.bindLocalMatrices.map((m, i) =>
                                i === 1 ? rotYMat4(0, 0.85, 0, 0.25) : [...m],
                            ),
                            attachments: [],
                        },
                    },
                },
            },
            {
                id: "visitor:procedural",
                name: "ProceduralVisitor",
                parent: null,
                transform: { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
                components: {
                    skin: {
                        representation: "procedural-mesh",
                        bodyKind: "procedural-body",
                        skeleton: "skel-proc",
                        meshes: [
                            {
                                slotId: "proc-body",
                                role: "body",
                                wearOrder: 0,
                                primitives: [{ geometry: "geom-proc", material: "mat-body" }],
                            },
                        ],
                        pose: {
                            rootMatrix: transMat4(1.1, 0, -0.9),
                            jointIds: [...skelProc.jointIds],
                            jointLocalMatrices: [...skelProc.bindLocalMatrices],
                            attachments: [],
                        },
                    },
                },
            },
        ],
        assets: {
            images: {},
            textures: {},
            materials: {
                "mat-body": {
                    model: "pbr",
                    colorSpace: "linear",
                    baseColorFactor: [0.32, 0.68, 0.92, 1],
                    metallicFactor: 0.1,
                    roughnessFactor: 0.55,
                    emissiveFactor: [0, 0, 0],
                    doubleSided: true,
                    alphaMode: "OPAQUE",
                },
                "mat-coat": {
                    model: "pbr",
                    colorSpace: "linear",
                    baseColorFactor: [0.86, 0.42, 0.24, 1],
                    metallicFactor: 0.05,
                    roughnessFactor: 0.7,
                    emissiveFactor: [0, 0, 0],
                    doubleSided: true,
                    alphaMode: "OPAQUE",
                },
            },
            geometries: {
                "geom-body": {
                    type: "mesh",
                    dynamic: false,
                    mode: 4,
                    attributes: {
                        POSITION: [
                            -0.3, 0.0, 0.0,  0.3, 0.0, 0.0,  0.0, 0.8, 0.0,
                            -0.3, 0.8, 0.0,  0.3, 0.8, 0.0,  0.0, 1.6, 0.0,
                        ],
                        NORMAL: [
                            0, 0, 1,  0, 0, 1,  0, 0, 1,
                            0, 0, 1,  0, 0, 1,  0, 0, 1,
                        ],
                        TEXCOORD_0: [
                            0, 1,  1, 1,  0.5, 0.5,
                            0, 0.5,  1, 0.5,  0.5, 0,
                        ],
                        JOINTS_0: [
                            0, 0, 0, 0,  0, 0, 0, 0,  0, 1, 0, 0,
                            1, 0, 0, 0,  1, 0, 0, 0,  1, 0, 0, 0,
                        ],
                        WEIGHTS_0: [
                            1, 0, 0, 0,  1, 0, 0, 0,  0.5, 0.5, 0, 0,
                            1, 0, 0, 0,  1, 0, 0, 0,  1, 0, 0, 0,
                        ],
                    },
                    indices: [0, 1, 2, 3, 4, 5],
                },
                "geom-coat": {
                    type: "mesh",
                    dynamic: false,
                    mode: 4,
                    attributes: {
                        POSITION: [-0.35, 0.75, 0.08, 0.35, 0.75, 0.08, 0.0, 1.55, 0.08],
                        NORMAL: [0, 0, 1, 0, 0, 1, 0, 0, 1],
                        JOINTS_0: [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0],
                        WEIGHTS_0: [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0],
                    },
                    indices: [0, 1, 2],
                },
                "geom-proc": {
                    type: "mesh",
                    dynamic: true,
                    mode: 4,
                    attributes: {
                        POSITION: [-0.25, 0.0, 0.0, 0.25, 0.0, 0.0, 0.0, 1.4, 0.0],
                        NORMAL: [0, 0, 1, 0, 0, 1, 0, 0, 1],
                        JOINTS_0: [0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0],
                        WEIGHTS_0: [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0],
                    },
                    morphTargets: [
                        {
                            name: "tall",
                            POSITION: [0, 0, 0, 0, 0, 0, 0, 0.35, 0.1],
                            NORMAL: [0, 0, 0, 0, 0, 0, 0, 0, 0],
                        },
                    ],
                    morphWeights: [0.5],
                    indices: [0, 1, 2],
                },
            },
            skeletons: {
                "skel-human": structuredClone(skel),
                "skel-proc": structuredClone(skelProc),
            },
        },
    };
}

const anchorWorldText = readFileSync(new URL("../web/x3d-worlds/anchor-portal-world.x3d.json", import.meta.url), "utf8");
const lanternGlbBytes = new Uint8Array(readFileSync(new URL("../web/assets/worlds/Lantern.glb", import.meta.url)));

const verifiedRowIds = new Set();

await check(
    "boot-readiness-and-filamat-lock",
    "Parity matrix covers all 19 capability rows; Filament registers cleanly, resolves ?renderer=filament aliases, and enforces SHA-256 + matc version lock before createMaterial",
    async () => {
        const matrix = loadParityMatrix();
        assert.equal(matrix.schema, "renderer-capability-parity-matrix/1");
        assert.equal(matrix.rows.length, 19, "expected all 19 parity matrix rows");
        assert.equal(matrix.inPlaceChangeKindsCovered.length, 14);
        assert.equal(matrix.sceneComponentsCovered.length, 14);
        assert.equal(matrix.modularAvatarContracts.length, 7);
        assert.equal(matrix.avatarRepresentations.length, 3);

        for (const alias of ["filament", "filament-webgl2", "filament-wasm", "FILAMENT"]) {
            const bootChoice = chooseRendererAtBoot(`?renderer=${alias}`);
            assert.equal(bootChoice.active.kind, "filament", `alias ${alias} did not select filament`);
            assert.equal(bootChoice.fallback, false);
        }

        assert.equal(RENDER_ADAPTER_CLASSES.filament, FilamentRenderAdapter);
        assert.deepEqual(missingAdapterMethods(FilamentRenderAdapter), [], "FilamentRenderAdapter missing interface members");

        const reg = createRenderAdapterRegistry(HEADLESS_THREE, { ownX3d: { createCanvas }, filament: { createCanvas } });
        assert.equal(reg.filament.licence, "Apache-2.0");
        assert.equal(reg.filament.boot, "app");
        assert.equal(reg.filament.adapter.resourceLedger.snapshot().engineCreated, 0, "idle Filament adapter must not allocate WASM engine");

        const container = makeContainer(640, 480);
        const adapter = new FilamentRenderAdapter({ createCanvas });
        adapter.mount(container, { frameLoop: false });
        await adapter.ready();
        assert.equal(container.children.length, 1);

        const state = adapter.exportAdapterState();
        assertValidFilamentStateDoc(state);
        adapter.dispose();
        adapter.resourceLedger.assertCleanDisposal();

        // Refusal check: mismatched .filamat bytecode version (matc v81 on engine v74) must fail preflight before createMaterial
        const mismatchedBytes = buildDeterministicFilamatBytes("physicallyBased", 81, 1);
        const badAdapter = new FilamentRenderAdapter({
            createCanvas,
            engineMaterialVersion: 74,
            materialPackages: {
                physicallyBased: {
                    name: "physicallyBased",
                    path: "runtime/scene-core/public/render/filament/materials/physicallyBased.filamat",
                    bytes: mismatchedBytes,
                },
            },
        });
        assert.throws(() => badAdapter.mount(makeContainer(), { frameLoop: false }), /filamat-version-mismatch/);
        assert.equal(
            badAdapter.resourceLedger.snapshot().engineCreated,
            0,
            "JS preflight must reject mismatched .filamat before Engine.create",
        );

        verifiedRowIds.add("boot-readiness-and-selection");
    },
);

await check(
    "live-swap-and-1x-wasm-disposal",
    "Live mid-session swap (Three.js -> Filament -> Three.js) on M3 multi-layer portal-lantern-layers preserves Scene revision, camera rig, layers, avatars, and panels with zero world reload and 1x disposal across all 17 WASM/GL tables",
    async () => {
        const mountA = makeContainer(1200, 800);
        const three1 = new OwnX3dRenderAdapter(HEADLESS_THREE, { createCanvas });
        three1.mount(mountA, { frameLoop: false });
        await three1.ready();

        const host = createSceneHost({ renderer: three1 });
        let worldLoadCount = 0;
        const wrappedX3dImporter = {
            ...x3dImporter,
            async import(...args) {
                worldLoadCount += 1;
                return x3dImporter.import(...args);
            },
        };

        await host.load(
            { uri: "/x3d-worlds/anchor-portal-world.x3d.json", text: anchorWorldText, mediaType: "model/x3d+json" },
            {
                importer: wrappedX3dImporter,
                mode: "strict",
                environmentPrecedence: 100,
                navigationPrecedence: 100,
                centerOf: (entity) => entity.extras?.x3d?.centerOfRotation ?? [0, 0, 0],
                options: { portalBindings: [{ sensor: "PortalTrigger", anchor: "PortalAnchor" }] },
            },
        );
        await host.addLayer(
            { uri: "/assets/worlds/Lantern.glb", bytes: lanternGlbBytes, mediaType: "model/gltf-binary" },
            {
                name: "props-gltf",
                role: "overlay",
                importer: gltfImporter,
                mode: "report",
                placement: { translation: [2.0, 0, -1.6], rotation: [0, 0.3826834, 0, 0.9238795], scale: [0.09, 0.09, 0.09] },
                visible: true,
            },
        );
        await host.addLayer(makeDressedAndProceduralLayer());

        const lanternEntityId = host.state.scene.find({ layer: "props-gltf" })[0].id;
        await host.addLayer({
            name: "extensions",
            kind: "content",
            role: "extension",
            order: 300,
            visible: true,
            placement: { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
            owner: { writerKind: "extension-mount", writerId: "ext:panel" },
            source: { uri: null, format: "application" },
            entities: [],
            assets: {},
        });
        const extWriter = host.createLayerWriter("extensions", { writerKind: "extension-mount", writerId: "ext:panel" });
        extWriter.addAsset("images", "panel-img", {
            dynamic: true,
            width: 4,
            height: 4,
            pixels: new Uint8Array(4 * 4 * 4).fill(180),
        });
        extWriter.addAsset("textures", "panel-tex", { image: "panel-img" });
        extWriter.addAsset("materials", "panel-unlit", {
            model: "unlit",
            baseColorFactor: [1, 1, 1, 1],
            baseColorTexture: { texture: "panel-tex" },
            doubleSided: true,
            alphaMode: "OPAQUE",
        });
        extWriter.addAsset("geometries", "panel-quad", {
            type: "mesh",
            dynamic: false,
            mode: 4,
            attributes: {
                POSITION: [-0.4, -0.25, 0, 0.4, -0.25, 0, 0.4, 0.25, 0, -0.4, 0.25, 0],
                NORMAL: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
                TEXCOORD_0: [0, 1, 1, 1, 1, 0, 0, 0],
            },
            indices: [0, 1, 2, 0, 2, 3],
        });
        extWriter.addEntity({
            id: "glance-panel",
            name: "GlancePanel",
            parent: null,
            attach: { layer: "props-gltf", id: lanternEntityId },
            transform: { translation: [0, 1.4, 0.6], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
            components: {
                mesh: { primitives: [{ geometry: "panel-quad", material: "panel-unlit" }] },
            },
        });
        three1.syncScene();

        const scene = host.state.scene;
        three1.camera.position.set(1.25, 1.75, 4.5);
        three1.camera.quaternion.set(0, 0.12, 0, Math.sqrt(1 - 0.12 * 0.12));
        three1.camera.updateMatrixWorld(true);
        const revAtSwap1 = scene.revision;
        assert.equal(worldLoadCount, 1);

        // Swap 1: Three.js -> Filament at revAtSwap1
        const filament = new FilamentRenderAdapter({ createCanvas });
        const swap1 = await swapRenderer({
            scene,
            fromAdapter: three1,
            toAdapter: filament,
            container: mountA,
            step: 1,
        });
        assert.equal(worldLoadCount, 1, "live swap must not reload world");
        assert.equal(swap1.sceneRevision, revAtSwap1);
        assert.equal(swap1.traceEntry.rebuiltFromZero, true);
        assert.equal(swap1.traceEntry.previousDisposedExactlyOnce, true);
        assert.equal(three1._disposed, true);
        assert.ok(nearArray(filament.getCameraTransform().position, [1.25, 1.75, 4.5], 1e-6), "camera position preserved across swap");
        assert.match(sceneChainLine(filament, filament.getCapabilities()), /Renderer: Google Filament\./);

        filament.requestRender(16);

        // Mutate live Scene while on Filament (writePose + writeImage) with 0 world rebuilds
        const visWriter = createLayerWriter(scene, "visitors", { writerKind: "application", writerId: "app:visitors" });
        const curPose = scene.get({ layer: "visitors", id: "visitor:dressed" }).components.skin.pose;
        visWriter.writePose("visitor:dressed", {
            ...curPose,
            rootMatrix: rotYMat4(-0.6, 0, -0.4, 0.55),
        });
        extWriter.writeImage("panel-img", {
            width: 4,
            height: 4,
            pixels: new Uint8Array(4 * 4 * 4).fill(240),
        });

        filament.syncScene();
        filament.requestRender(32);
        assert.equal(filament.exportAdapterState().lifecycle.worldRebuilds, 0, "mutations on Filament must apply with 0 world rebuilds");
        const revAtSwap2 = scene.revision;
        assert.ok(revAtSwap2 > revAtSwap1);

        // Swap 2: Filament -> Three.js at revAtSwap2
        const three2 = new OwnX3dRenderAdapter(HEADLESS_THREE, { createCanvas });
        const swap2 = await swapRenderer({
            scene,
            fromAdapter: filament,
            toAdapter: three2,
            container: mountA,
            step: 2,
        });
        assert.equal(worldLoadCount, 1, "swap back to Three.js must not reload world");
        assert.equal(swap2.sceneRevision, revAtSwap2);
        assert.equal(filament._disposed, true);
        filament.resourceLedger.assertCleanDisposal();

        const disposedSnapshot = filament.exportAdapterState();
        assertValidFilamentStateDoc(disposedSnapshot);
        assert.equal(disposedSnapshot.lifecycle.disposed, true);
        assert.equal(disposedSnapshot.resourceLedger.canvasAttachedToDom, false);
        assert.equal(disposedSnapshot.swapTrace.length, 2);

        three2.dispose();
        host.dispose();
        verifiedRowIds.add("live-swap-and-1x-wasm-disposal");
    },
);

await check(
    "sky-colour-is-the-screen-colour",
    "A Scene's linear sky colour clears the main view and a portal preview to the same screen colour Three.js writes",
    async () => {
        const skyLayer = (skyColor) => ({
            schema: "scene-layer/0", name: "world", kind: "content", visible: true, placement: { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
            source: { uri: null, format: "x3d" }, info: null, navigation: null, environment: { background: { skyColor }, color: null, intensity: null, image: null },
            entities: [], assets: { geometries: {}, materials: {}, textures: {}, images: {} },
        });
        const sceneOf = (skyColor) => { const scene = createScene(); scene.addLayer(skyLayer(skyColor), { name: "world", role: "world" }); return scene; };
        const asBytes = (rgba) => rgba.slice(0, 3).map((c) => Math.round(c * 255));
        // The anchor document's sky, as three.js draws it (src/x3d-route-check.mjs measured the frame: 85, 101, 129).
        const linear = [0.09, 0.13, 0.22], expected = new THREE.Color().fromArray(linear).convertLinearToSRGB().toArray().map((c) => Math.round(c * 255));
        assert.deepEqual(expected, [85, 101, 129]);
        const adapter = new FilamentRenderAdapter({ createCanvas });
        adapter.mount(makeContainer(640, 480), { frameLoop: false });
        await adapter.ready();
        const plain = asBytes(adapter._skybox.color);
        adapter.attachScene(sceneOf(linear));
        adapter.syncScene();
        assert.deepEqual(asBytes(adapter._skybox.color), expected, "the main view's sky is not the screen colour");
        const preview = adapter.createRenderedTexture({ width: 64, height: 64 });
        adapter.bindRenderedTextureScene(preview, sceneOf(linear), adapter.createPerspectiveCamera({ fov: 50, aspect: 1, near: 0.1, far: 10 }));
        assert.deepEqual(asBytes(preview._ownedSkybox.color), expected, "a preview's sky is not the screen colour");
        adapter.detachScene();
        assert.deepEqual(plain, [11, 16, 29], "the adapter's own background is unchanged");
        adapter.dispose();
        adapter.resourceLedger.assertCleanDisposal();
    },
);

await check(
    "generation-guarded-async-cancellation",
    "Superseded or disposed async environment IBL and inline asset completions discard transient resources with zero state mutation",
    async () => {
        const container = makeContainer(640, 480);
        const adapter = new FilamentRenderAdapter({ createCanvas });
        adapter.mount(container, { frameLoop: false });
        await adapter.ready();

        let settleEnv;
        adapter.setEnvironmentResolver(() => new Promise((resolve) => { settleEnv = resolve; }));
        const staleEnvPromise = adapter.setEnvironment({ asset: "/env/skyport.hdr", intensity: 1.5 }, { opId: "stale-env-gen1" });

        let settleInline;
        const inlineLoad = adapter.createInlineAsset("delayed.glb", {
            loadGltf: () => new Promise((resolve) => { settleInline = resolve; }),
        });
        await Promise.resolve();

        // Detach/supersede generation before either async operation settles
        adapter.detachScene();
        settleEnv({
            kind: "equirect-linear-rgba",
            width: 4,
            height: 2,
            data: new Float32Array(4 * 2 * 4).fill(0.8),
        });
        settleInline({ kind: "filament-node" });

        const envOutcome = await staleEnvPromise;
        assert.ok(envOutcome.status === "discarded" || envOutcome.status === "aborted", "stale environment load must not publish");
        await assert.rejects(inlineLoad.ready, (err) => err.name === "AbortError");
        assert.equal(inlineLoad.node.children.length, 0, "retired inline asset must not attach");

        const state = adapter.exportAdapterState();
        const staleOps = state.lifecycle.asyncOperations.filter((op) => op.startedGeneration !== op.settledGeneration || op.signalAborted);
        assert.ok(staleOps.length >= 2);
        for (const op of staleOps) {
            assert.notEqual(op.outcome, "published", "stale async op illegally published");
            assert.equal(op.mutatedAdapterState, false, "stale async op illegally mutated adapter state");
        }
        assert.equal(state.resourceLedger.handles.wasmTempBuffers.live, 0);

        adapter.dispose();
        adapter.resourceLedger.assertCleanDisposal();
        verifiedRowIds.add("generation-guarded-async-cancellation");
    },
);

await check(
    "webgl-context-loss-and-recovery",
    "webglcontextlost calls preventDefault and halts beginFrame cleanly; webglcontextrestored rebuilds Engine, .filamat, and full Scene from revision 0",
    async () => {
        const scene = createScene();
        scene.addLayer({
            name: "world",
            kind: "content",
            role: "world",
            order: 0,
            visible: true,
            placement: { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
            entities: [
                {
                    id: "monolith",
                    name: "Monolith",
                    parent: null,
                    transform: { translation: [1.5, 0.5, -3.0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
                    components: { mesh: { primitives: [{ geometry: "box-0", material: "mat-0" }] } },
                },
            ],
            assets: {
                geometries: { "box-0": { type: "box", size: [1, 1, 1] } },
                materials: {
                    "mat-0": {
                        model: "pbr",
                        colorSpace: "linear",
                        baseColorFactor: [0.8, 0.7, 0.5, 1],
                        metallicFactor: 0.2,
                        roughnessFactor: 0.5,
                        emissiveFactor: [0, 0, 0],
                        doubleSided: false,
                        alphaMode: "OPAQUE",
                    },
                },
            },
        });
        scene.addLayer(makeDressedAndProceduralLayer());

        const container = makeContainer(640, 480);
        const adapter = new FilamentRenderAdapter({ createCanvas });
        adapter.mount(container, { frameLoop: false });
        await adapter.ready();
        adapter.attachScene(scene);
        adapter.syncScene();
        assert.equal(adapter.requestRender(16), true);

        const preLossWorld = adapter._view.getEntityWorldMatrix("world", "monolith");
        const preLossRefs = adapter._view.drawnEntityRefs();

        const prevented = adapter.simulateContextLoss();
        assert.equal(prevented, true, "webglcontextlost must call preventDefault()");
        assert.equal(adapter.requestRender(32), false, "renderFrame must halt while context is lost");

        adapter.simulateContextRestore();
        assert.equal(adapter.requestRender(48), true, "renderFrame must resume after context restore");

        const postRestoreWorld = adapter._view.getEntityWorldMatrix("world", "monolith");
        const postRestoreRefs = adapter._view.drawnEntityRefs();
        assert.deepEqual(postRestoreRefs, preLossRefs, "drawn entity set must recover identically after context restore");
        assert.ok(nearArray(postRestoreWorld, preLossWorld, 1e-6), "world transforms must recover within 1e-6 m");

        const state = adapter.exportAdapterState();
        assertValidFilamentStateDoc(state);
        assert.equal(state.lifecycle.contextState, "restored");
        assert.equal(state.lifecycle.contextEvents.length, 2);
        assert.equal(state.lifecycle.contextEvents[1].rebuiltFromSceneRevision, scene.revision);

        adapter.dispose();
        adapter.resourceLedger.assertCleanDisposal();
        verifiedRowIds.add("webgl-context-loss-and-recovery");
    },
);

await check(
    "coordinate-frames-meshes-materials-and-images",
    "Hierarchy, cross-layer entity attach, parametric & mode 0..6 meshes, PBR/KTX2/classic/unlit materials, Embind traps #2/#3/#5, dynamic writeImage, and world text match Three.js",
    async () => {
        const scene = createScene();
        scene.addLayer({
            name: "world",
            kind: "content",
            role: "world",
            order: 0,
            visible: true,
            placement: { translation: [0.5, 0, -1.0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
            entities: [
                {
                    id: "parent-frame",
                    name: "ParentFrame",
                    parent: null,
                    transform: { translation: [2.0, 1.0, -3.0], rotation: [0, 0.3826834, 0, 0.9238795], scale: [1, 1, 1] },
                    components: {},
                },
                {
                    id: "child-sphere",
                    name: "ChildSphere",
                    parent: "parent-frame",
                    transform: { translation: [0, 0.75, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
                    components: { mesh: { primitives: [{ geometry: "g-sphere", material: "m-pbr" }] } },
                },
                {
                    id: "cyl-pillar",
                    name: "Pillar",
                    parent: null,
                    transform: { translation: [-2, 1, -2], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
                    components: { mesh: { primitives: [{ geometry: "g-cyl", material: "m-classic" }] } },
                },
                {
                    id: "sign-text",
                    name: "SignText",
                    parent: null,
                    transform: { translation: [0, 2.2, -2.5], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
                    components: { text: { string: ["PORTAL BAY"], size: 0.35, justify: ["MIDDLE", "MIDDLE"], material: "m-classic" } },
                },
            ],
            assets: {
                images: {
                    "img-png": { dynamic: false, mimeType: "image/png", bytes: ONE_PIXEL_PNG },
                },
                textures: {
                    "tex-asym": {
                        image: "img-png",
                        sampler: { minFilter: 9987, magFilter: 9729, wrapS: 33071, wrapT: 10497 },
                    },
                },
                materials: {
                    "m-pbr": {
                        model: "pbr",
                        colorSpace: "linear",
                        baseColorFactor: [0.9, 0.85, 0.75, 1],
                        baseColorTexture: { texture: "tex-asym" },
                        metallicFactor: 0.8,
                        roughnessFactor: 0.2,
                        emissiveFactor: [0, 0, 0],
                        doubleSided: false,
                        alphaMode: "OPAQUE",
                    },
                    "m-classic": {
                        model: "classic",
                        diffuseColor: [0.6, 0.7, 0.85],
                        specularColor: [0.2, 0.2, 0.2],
                        shininess: 0.4,
                        emissiveColor: [0.02, 0.02, 0.04],
                        ambientIntensity: 0.5,
                        doubleSided: true,
                    },
                },
                geometries: {
                    "g-sphere": { type: "sphere", radius: 0.5 },
                    "g-cyl": { type: "cylinder", radius: 0.25, height: 2.0 },
                },
            },
        });
        scene.addLayer(makeDressedAndProceduralLayer());

        // Extension layer with dynamic RGBA8 image + mode 6 TRIANGLE_FAN unlit quad + cross-layer attach
        scene.addLayer({
            name: "badges",
            kind: "content",
            role: "extension",
            order: 250,
            visible: true,
            placement: { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
            owner: { writerKind: "extension-mount", writerId: "ext:badges" },
            source: { uri: null, format: "application" },
            entities: [],
            assets: {},
        });
        const badgeW = createLayerWriter(scene, "badges", { writerKind: "extension-mount", writerId: "ext:badges" });
        badgeW.addAsset("images", "img-dyn", { dynamic: true, width: 2, height: 2, pixels: new Uint8Array(16).fill(200) });
        badgeW.addAsset("textures", "tex-dyn", { image: "img-dyn" });
        badgeW.addAsset("materials", "m-unlit", {
            model: "unlit",
            baseColorFactor: [1, 1, 1, 1],
            baseColorTexture: { texture: "tex-dyn" },
            doubleSided: true,
            alphaMode: "OPAQUE",
        });
        badgeW.addAsset("geometries", "g-fan", {
            type: "mesh",
            dynamic: false,
            mode: 6,
            attributes: {
                POSITION: [-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0],
                TEXCOORD_0: [0, 1, 1, 1, 1, 0, 0, 0],
            },
            indices: [0, 1, 2, 3],
        });
        badgeW.addEntity({
            id: "fan-disc",
            name: "FanDisc",
            parent: null,
            attach: { layer: "world", id: "child-sphere" },
            transform: { translation: [0, 0.6, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
            components: { mesh: { primitives: [{ geometry: "g-fan", material: "m-unlit" }] } },
        });

        const threeAdapter = new OwnX3dRenderAdapter(HEADLESS_THREE, { createCanvas });
        const filAdapter = new FilamentRenderAdapter({ createCanvas });
        filAdapter.mount(makeContainer(800, 600), { frameLoop: false });
        await filAdapter.ready();

        threeAdapter.attachScene(scene);
        threeAdapter.syncScene();
        filAdapter.attachScene(scene);
        filAdapter.syncScene();

        // World transform parity within 1e-6 m (including cross-layer attached entity!)
        const expectedChildWorld = scene.worldMatrix({ layer: "world", id: "child-sphere" });
        const filChildWorld = filAdapter._view.getEntityWorldMatrix("world", "child-sphere");
        assert.ok(nearArray(filChildWorld, expectedChildWorld, 1e-6), "hierarchy worldMatrix drifted from Scene");

        const expectedAttachedWorld = scene.worldMatrix({ layer: "badges", id: "fan-disc" });
        const filAttachedWorld = filAdapter._view.getEntityWorldMatrix("badges", "fan-disc");
        assert.ok(nearArray(filAttachedWorld, expectedAttachedWorld, 1e-6), "cross-layer attach worldMatrix drifted from Scene");

        // Parametric cone + KTX2 + Embind traps #2 and #3 verification
        const coneGeom = filAdapter.createGeometry({ type: "cone", radius: 0.4, height: 1.2 });
        assert.ok(Math.abs(coneGeom.bounds.halfExtent[1] - 0.6) < 1e-6, "cone height bounds mismatch");
        filAdapter.disposeGeometry(coneGeom);

        const ktx2Tex = filAdapter._engine.createTextureFromKtx2(FAKE_KTX2);
        assert.equal(ktx2Tex.getWidth(), 4);
        filAdapter._engine.destroyTexture(ktx2Tex);

        // Trap #2: calling generateMipmaps on a non-GEN_MIPMAPPABLE texture must throw
        const dynTex = new filAdapter._filament.Texture.Builder()
            .width(4)
            .height(4)
            .levels(1)
            .usage(filAdapter._filament.Texture$Usage.DEFAULT)
            .build(filAdapter._engine);
        assert.throws(() => dynTex.generateMipmaps(filAdapter._engine), /GEN_MIPMAPPABLE/);
        filAdapter._engine.destroyTexture(dynTex);

        // Trap #3: setting an undeclared material parameter must throw
        const pbrInst = filAdapter._getBaseMaterial("physicallyBased").createInstance();
        assert.throws(() => pbrInst.setFloatParameter("nonExistentShaderUniform", 1.0), /parameter guard/);
        filAdapter._engine.destroyMaterialInstance(pbrInst);

        threeAdapter.dispose();
        filAdapter.dispose();
        filAdapter.resourceLedger.assertCleanDisposal();

        verifiedRowIds.add("coordinate-frames-and-hierarchy");
        verifiedRowIds.add("parametric-and-static-meshes");
        verifiedRowIds.add("pbr-metallic-roughness-and-ktx2");
        verifiedRowIds.add("classic-x3d-and-unlit-materials");
        verifiedRowIds.add("dynamic-images-and-world-text");
    },
);

await check(
    "lights-ibl-billboards-cameras-portals-and-hud",
    "Punctual lights/shadows/IBL, Trap #4 ToneMapping, free & axis-constrained billboards, null-zfar cameras, portal RenderTargets (ALWAYS/NEXT_FRAME_ONLY/NONE), and HUD worldToScreen match Three.js",
    async () => {
        const scene = createScene();
        scene.addLayer({
            name: "world",
            kind: "content",
            role: "world",
            order: 0,
            visible: true,
            placement: { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
            navigation: { modes: ["WALK"], speed: 2.0, avatarSize: [0.25, 1.6, 0.75], headlight: true },
            entities: [
                {
                    id: "arrival-cam",
                    name: "ArrivalCam",
                    parent: null,
                    transform: { translation: [0, 1.8, 5.0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
                    components: { camera: { type: "perspective", yfov: Math.PI / 3, znear: 0.1, zfar: null, arrival: true } },
                },
                {
                    id: "point-lamp",
                    name: "PointLamp",
                    parent: null,
                    transform: { translation: [1, 2.5, -1], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
                    components: { light: { type: "point", color: [1, 0.9, 0.7], intensity: 2.0, range: 12 } },
                },
                {
                    id: "spot-lamp",
                    name: "SpotLamp",
                    parent: null,
                    transform: { translation: [-1, 3, -1], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
                    components: {
                        light: {
                            type: "spot",
                            color: [0.8, 0.9, 1.0],
                            intensity: 3.0,
                            range: 15,
                            direction: [0, -1, 0],
                            spot: { innerConeAngle: 0.2, outerConeAngle: 0.6 },
                        },
                    },
                },
                {
                    id: "bb-axis",
                    name: "AxisBillboard",
                    parent: null,
                    transform: { translation: [1.5, 1.2, -2.0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
                    components: {
                        billboard: { axis: [0, 1, 0] },
                        mesh: { primitives: [{ geometry: "bb-quad", material: "bb-mat" }] },
                    },
                },
                {
                    id: "bb-free",
                    name: "FreeBillboard",
                    parent: null,
                    transform: { translation: [-1.5, 1.5, -2.5], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
                    components: {
                        billboard: { axis: null },
                        mesh: { primitives: [{ geometry: "bb-quad", material: "bb-mat" }] },
                    },
                },
            ],
            assets: {
                geometries: {
                    "bb-quad": {
                        type: "mesh",
                        dynamic: false,
                        mode: 4,
                        attributes: {
                            POSITION: [-0.3, -0.3, 0, 0.3, -0.3, 0, 0.3, 0.3, 0, -0.3, 0.3, 0],
                            NORMAL: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
                        },
                        indices: [0, 1, 2, 0, 2, 3],
                    },
                },
                materials: {
                    "bb-mat": {
                        model: "unlit",
                        baseColorFactor: [0.9, 0.9, 0.2, 1],
                        doubleSided: true,
                        alphaMode: "OPAQUE",
                    },
                },
            },
        });

        const mountThree = makeContainer(800, 600);
        const mountFil = makeContainer(800, 600);
        const threeAdapter = new OwnX3dRenderAdapter(HEADLESS_THREE, { createCanvas });
        const filAdapter = new FilamentRenderAdapter({ createCanvas });
        threeAdapter.mount(mountThree, { frameLoop: false });
        filAdapter.mount(mountFil, { frameLoop: false });
        await threeAdapter.ready();
        await filAdapter.ready();

        // Trap #4: EVILS and REINHARD are unbound in ColorGrading$ToneMapping
        assert.equal(filAdapter._filament.ColorGrading$ToneMapping.EVILS, undefined);
        assert.equal(filAdapter._filament.ColorGrading$ToneMapping.REINHARD, undefined);

        threeAdapter.attachScene(scene);
        threeAdapter.syncScene();
        filAdapter.attachScene(scene);
        filAdapter.syncScene();

        assert.equal(filAdapter._cameraState.far, 1000);
        assert.equal(filAdapter._cameraState.lens.farChosen, true);

        const revBeforeDraw = scene.revision;
        const camPos = [2.4, 2.1, 3.8];
        const camQuat = [0, 0.258819, 0, 0.9659258];
        threeAdapter.camera.position.fromArray(camPos);
        threeAdapter.camera.quaternion.fromArray(camQuat);
        threeAdapter.camera.aspect = 800 / 600;
        threeAdapter.camera.updateProjectionMatrix();
        threeAdapter.camera.updateMatrixWorld(true);
        threeAdapter._view.root.onBeforeRender(null, null, threeAdapter.camera);

        filAdapter.setCameraRig({ position: camPos, quaternion: camQuat });
        filAdapter.requestRender(16);
        assert.equal(scene.revision, revBeforeDraw, "billboard alignment must never mutate Scene");

        let threeAxisBb = null, threeFreeBb = null;
        threeAdapter._view.root.traverse((n) => {
            if (n.userData?.ref?.id === "bb-axis") threeAxisBb = n;
            if (n.userData?.ref?.id === "bb-free") threeFreeBb = n;
        });
        assert.ok(nearArray(filAdapter._view.getEntityWorldMatrix("world", "bb-axis"), threeAxisBb.matrixWorld.elements, 1e-5), "billboard matrix mismatch");
        assert.ok(nearArray(filAdapter._view.getEntityWorldMatrix("world", "bb-free"), threeFreeBb.matrixWorld.elements, 1e-5), "billboard matrix mismatch");

        // HUD worldToScreen & cameraDistanceTo parity
        const testPoint = [0.5, 1.4, -1.5];
        const threeScreen = threeAdapter.worldToScreen(threeAdapter.camera, testPoint);
        const filScreen = filAdapter.worldToScreen(testPoint);
        assert.ok(Math.abs(filScreen.x - threeScreen.x) <= 0.5 && Math.abs(filScreen.y - threeScreen.y) <= 0.5, "worldToScreen pixel mismatch");
        assert.equal(filScreen.visible, threeScreen.visible);
        assert.ok(Math.abs(filAdapter.cameraDistanceTo(testPoint) - threeAdapter.cameraDistanceTo(threeAdapter.camera, testPoint)) <= 1e-6);

        // IBL resolver (equirect + KTX1 + null clear) & shadows
        filAdapter.setEnvironmentResolver(async () => ({
            kind: "equirect-linear-rgba",
            width: 8,
            height: 4,
            data: new Float32Array(8 * 4 * 4).fill(0.9),
        }));
        filAdapter.setLighting({
            key: { color: "#ffffff", intensity: 2, direction: [0, -1, 0] },
            fill: { color: "#aaccee", intensity: 0.4 },
            exposure: 1.0,
            shadows: { enabled: true, mapSize: 1024, bias: -0.001 },
        });
        const envRes = await filAdapter.setEnvironment({ asset: "/hdr/studio.hdr", intensity: 1.25 });
        assert.equal(envRes.status, "published");
        const ktxRes = await filAdapter.setEnvironment({ ktx1Bytes: new Uint8Array(64).fill(1), intensity: 0.9 });
        assert.equal(ktxRes.status, "published");
        assert.equal(filAdapter.resourceLedger.liveCount("wasmTempBuffers"), 0, "Ktx1Bundle temp wrapper must be deleted");
        await filAdapter.setEnvironment(null);

        // Portal preview RenderTarget cadence (NONE / NEXT_FRAME_ONLY / ALWAYS) + clip plane
        const preview = filAdapter.createRenderedTexture({ width: 64, height: 64 });
        const clipRes = filAdapter.setClipPlane([0, 0, 1], -1.0);
        assert.equal(clipRes.status, "limited");
        filAdapter._renderer.viewDraws.length = 0;

        filAdapter.setRenderedTextureUpdate(preview, "NONE");
        filAdapter.requestRender(20);
        assert.equal(filAdapter._renderer.viewDraws.filter((d) => d.targetId === preview._rt.id).length, 0, "NONE must skip preview draw");

        filAdapter.setRenderedTextureUpdate(preview, "NEXT_FRAME_ONLY");
        filAdapter.requestRender(21);
        filAdapter.requestRender(22);
        assert.equal(filAdapter._renderer.viewDraws.filter((d) => d.targetId === preview._rt.id).length, 1, "NEXT_FRAME_ONLY must draw once");

        filAdapter.setRenderedTextureUpdate(preview, "ALWAYS");
        filAdapter.requestRender(23);
        filAdapter.requestRender(24);
        assert.equal(filAdapter._renderer.viewDraws.filter((d) => d.targetId === preview._rt.id).length, 3, "ALWAYS must draw every frame");

        assert.equal(filAdapter.disposeRenderedTexture(preview), true);
        assert.equal(filAdapter.disposeRenderedTexture(preview), false, "disposeRenderedTexture is 1x");

        threeAdapter.dispose();
        filAdapter.dispose();
        filAdapter.resourceLedger.assertCleanDisposal();

        verifiedRowIds.add("punctual-lights-shadows-and-ibl");
        verifiedRowIds.add("billboards-and-cameras");
        verifiedRowIds.add("portal-rendered-textures-and-clipping");
        verifiedRowIds.add("hud-projection-and-camera-queries");
    },
);

await check(
    "avatars-skinned-masks-procedural-and-splat-truth",
    "Avatar Family A (skinned-mesh + triangleVisibilityMask), Family B (procedural-mesh + arity-2 MorphTargetBuffer + writeSkinBind), and Family C (truthful unavailable + non-fatal notDrawn) satisfy parity and refusal gates",
    async () => {
        const scene = createScene();
        scene.addLayer(makeDressedAndProceduralLayer());
        scene.addLayer({
            name: "splat-visitors",
            kind: "content",
            role: "application",
            order: 210,
            visible: true,
            placement: { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
            owner: { writerKind: "application", writerId: "app:splats" },
            source: { uri: null, format: "application" },
            entities: [
                {
                    id: "visitor:splat-0",
                    name: "SplatVisitor",
                    parent: null,
                    transform: { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
                    components: {
                        splat: {
                            representation: "articulated-splat",
                            bodyKind: "ragdoll-splat-body",
                            asset: "splat-cloud-0",
                            skeletonOrProxy: { kind: "proxy-set", proxyIds: ["hips", "head"] },
                            pose: {
                                rootMatrix: transMat4(0, 0, -2.0),
                                jointIds: ["hips", "head"],
                                jointLocalMatrices: [IDENTITY_MAT4, transMat4(0, 0.6, 0)],
                                attachments: [],
                                proxyTransforms: {
                                    hips: { role: "hips", position_m: [0, 0.9, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1], localOrHolderMatrix: transMat4(0, 0.9, 0) },
                                    head: { role: "head", position_m: [0, 1.5, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1], localOrHolderMatrix: transMat4(0, 1.5, 0) },
                                },
                            },
                        },
                    },
                },
            ],
            assets: {
                splats: {
                    "splat-cloud-0": {
                        type: "splat",
                        kernel: "ellipse",
                        colorSpace: "srgb_rec709_display",
                        scaleSpace: "linear",
                        count: 2,
                        attributes: {
                            POSITION: [0, 0.9, 0, 0, 1.5, 0],
                            ROTATION: [0, 0, 0, 1, 0, 0, 0, 1],
                            SCALE: [0.12, 0.12, 0.12, 0.1, 0.1, 0.1],
                            OPACITY: [0.95, 0.9],
                            SH_0: [0.3, 0.7, 0.9, 0.9, 0.6, 0.3],
                        },
                        binding: {
                            mode: "rigid-proxies",
                            proxyIds: ["hips", "head"],
                            proxyRoles: { hips: "hips", head: "head" },
                            PROXY_INDEX: [0, 1],
                        },
                    },
                },
            },
        });
        // A still splat field (a photo scan) in a layer of its own.
        scene.addLayer({
            name: "scan", kind: "content", source: { uri: null, format: "gltf" }, navigation: null, environment: null,
            entities: [{ id: "scan", name: "scan", parent: null, transform: { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] }, components: { splatField: { splats: ["scan-0"] } } }],
            assets: { splats: { "scan-0": { type: "splat", kernel: "ellipse", colorSpace: "srgb_rec709_display", scaleSpace: "linear", count: 1, binding: { mode: "static" },
                attributes: { POSITION: [0, 0, 0], ROTATION: [0, 0, 0, 1], SCALE: [0.1, 0.1, 0.1], OPACITY: [1], SH_0: [0, 0, 0] } } } },
        });

        const filAdapter = new FilamentRenderAdapter({ createCanvas });
        filAdapter.mount(makeContainer(800, 600), { frameLoop: false });
        await filAdapter.ready();

        // Trap #1: 5-arg legacy setMorphWeights must throw TypeError
        const rm = filAdapter._engine.getRenderableManager();
        assert.equal(rm.setMorphWeights.length, 2);
        assert.throws(() => rm.setMorphWeights(1, 0.5, 0, 0, 0), /arity guard/);

        filAdapter.attachScene(scene);
        filAdapter.syncScene();

        // Family C truth: articulatedSplat is unavailable, splatRasterizerProof is null, entity logged in notDrawn
        const caps = filAdapter.getCapabilities();
        assert.equal(caps.features.avatars.articulatedSplat.status, "unavailable");
        assert.equal(caps.splatRasterizerProof, null);
        const nd = panelNotDrawn(filAdapter);
        assert.ok(nd.some((item) => item.path === "splat-cloud-0"), "visible splat entity must be reported in notDrawn");
        assert.ok(nd.some((item) => item.path === "scan-0" && /still Gaussian splats/.test(item.reason)), "a still splat field must be reported in notDrawn");

        // Family A LBS vertex parity within 1e-5 m
        const dressedEnt = scene.get({ layer: "visitors", id: "visitor:dressed" });
        const skelAsset = scene.asset("visitors", "skeletons", "skel-human");
        const bodyGeom = scene.asset("visitors", "geometries", "geom-body");
        const { rootMatrix, paletteF32 } = evaluateSkinningPalette(skelAsset, dressedEnt.components.skin.pose);
        const expectedLbs = evaluateDeformedMesh({
            basePositions: bodyGeom.attributes.POSITION,
            baseNormals: bodyGeom.attributes.NORMAL,
            joints0: bodyGeom.attributes.JOINTS_0,
            weights0: bodyGeom.attributes.WEIGHTS_0,
            paletteF32,
            rootMatrix,
        }).positions;
        const filDressedVerts = filAdapter._view.getBodyRecord("visitors", "visitor:dressed").getDeformedWorldVertices("body-base");
        assert.ok(nearArray(filDressedVerts, expectedLbs, 1e-5), "skinned vertex world positions drifted beyond 1e-5 m");

        // Family A triangleVisibilityMask: source geometry still has 6 indices, while active IndexBuffer has 3
        assert.equal(scene.asset("visitors", "geometries", "geom-body").indices.length, 6, "Scene geometry must remain non-destructive");
        const bodySlotRec = filAdapter._view.getBodyRecord("visitors", "visitor:dressed").slotRecords.get("body-base")[0];
        assert.equal(bodySlotRec.activeIndices.length, 3, "triangleVisibilityMask [1, 0] must leave 1 visible triangle (3 indices)");

        // Family B in-place writeGeometry (POSITION + NORMAL + MORPH_WEIGHTS) and writeSkinBind
        const writer = createLayerWriter(scene, "visitors", { writerKind: "application", writerId: "app:visitors" });
        writer.writeGeometry("geom-proc", "POSITION", new Float32Array([-0.3, 0, 0, 0.3, 0, 0, 0, 1.5, 0]));
        writer.writeGeometry("geom-proc", "NORMAL", new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]));
        writer.writeGeometry("geom-proc", "MORPH_WEIGHTS", new Float32Array([1.0]));
        const nextBind = skelAsset.bindLocalMatrices.map((m, i) => (i === 1 ? transMat4(0, 0.92, 0) : [...m]));
        const nextIbm = skelAsset.inverseBindMatrices.map((m, i) => (i === 1 ? transMat4(0, -0.92, 0) : [...m]));
        writer.writeSkinBind("skel-proc", { bindLocalMatrices: nextBind, inverseBindMatrices: nextIbm });

        filAdapter.syncScene();
        const procVerts = filAdapter._view.getBodyRecord("visitors", "visitor:procedural").getDeformedWorldVertices("proc-body");
        // Tip vertex (index 2, bound to joint 1): base y=1.5 + morph 1.0*0.35 + skinning (pose 0.85 - new IBM 0.92 = -0.07) = 1.78 m
        assert.ok(Math.abs(procVerts[7] - 1.78) <= 1e-5, "procedural morph + writeGeometry + writeSkinBind tip height mismatch");
        assert.equal(filAdapter.exportAdapterState().lifecycle.worldRebuilds, 0);

        filAdapter.dispose();
        filAdapter.resourceLedger.assertCleanDisposal();

        verifiedRowIds.add("avatar-skinned-mesh-and-shared-skeleton");
        verifiedRowIds.add("avatar-triangle-visibility-mask");
        verifiedRowIds.add("avatar-procedural-mesh-and-morphs");
        verifiedRowIds.add("avatar-articulated-gaussian-splat");
    },
);

await check(
    "surface-ray-picking-and-14-kind-in-place-sync",
    "Synchronous cpu-bvh-surface pick(ray)/pickPanelSurface matches Three.js UV/distance/normal within 1e-5, honors triangleVisibilityMask & UV omission rules, and reconciles all 14 IN_PLACE delta kinds with 0 world rebuilds",
    async () => {
        const scene = createScene();
        scene.addLayer({
            name: "world",
            kind: "content",
            role: "world",
            order: 0,
            visible: true,
            placement: { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
            entities: [
                {
                    id: "floor-box",
                    name: "FloorBox",
                    parent: null,
                    transform: { translation: [0, -0.5, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
                    components: { mesh: { primitives: [{ geometry: "g-floor-box", material: "m-floor" }] } },
                },
                {
                    id: "untextured-tri",
                    name: "UntexturedTri",
                    parent: null,
                    transform: { translation: [2.5, 1.0, -2.0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
                    components: { mesh: { primitives: [{ geometry: "g-no-uv", material: "m-floor" }] } },
                },
            ],
            assets: {
                materials: {
                    "m-floor": {
                        model: "pbr",
                        colorSpace: "linear",
                        baseColorFactor: [0.5, 0.5, 0.55, 1],
                        metallicFactor: 0,
                        roughnessFactor: 0.9,
                        emissiveFactor: [0, 0, 0],
                        doubleSided: true,
                        alphaMode: "OPAQUE",
                    },
                },
                geometries: {
                    "g-floor-box": { type: "box", size: [10, 1, 10] },
                    "g-no-uv": {
                        type: "mesh",
                        dynamic: false,
                        mode: 4,
                        attributes: {
                            POSITION: [-0.5, -0.5, 0, 0.5, -0.5, 0, 0, 0.5, 0],
                            NORMAL: [0, 0, 1, 0, 0, 1, 0, 0, 1],
                        },
                        indices: [0, 1, 2],
                    },
                },
            },
        });
        scene.addLayer(makeDressedAndProceduralLayer());

        scene.addLayer({
            name: "ui-ext",
            kind: "content",
            role: "extension",
            order: 300,
            visible: true,
            placement: { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
            owner: { writerKind: "extension-mount", writerId: "ext:ui" },
            source: { uri: null, format: "application" },
            entities: [],
            assets: {},
        });
        const uiWriter = createLayerWriter(scene, "ui-ext", { writerKind: "extension-mount", writerId: "ext:ui" });
        uiWriter.addAsset("images", "img-ui", { dynamic: true, width: 4, height: 4, pixels: new Uint8Array(64).fill(255) });
        uiWriter.addAsset("textures", "tex-ui", { image: "img-ui" });
        uiWriter.addAsset("materials", "m-panel", {
            model: "unlit",
            baseColorFactor: [1, 1, 1, 1],
            baseColorTexture: { texture: "tex-ui" },
            doubleSided: true,
            alphaMode: "OPAQUE",
        });
        uiWriter.addAsset("geometries", "g-panel", {
            type: "mesh",
            dynamic: false,
            mode: 4,
            attributes: {
                POSITION: [-1.0, -0.5, 0, 1.0, -0.5, 0, 1.0, 0.5, 0, -1.0, 0.5, 0],
                NORMAL: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
                TEXCOORD_0: [0, 1, 1, 1, 1, 0, 0, 0],
            },
            indices: [0, 1, 2, 0, 2, 3],
        });
        uiWriter.addEntity({
            id: "ui-panel",
            name: "UiPanel",
            parent: null,
            transform: { translation: [0, 1.5, -2.0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
            components: { mesh: { primitives: [{ geometry: "g-panel", material: "m-panel" }] } },
        });

        const threeAdapter = new OwnX3dRenderAdapter(HEADLESS_THREE, { createCanvas });
        const filAdapter = new FilamentRenderAdapter({ createCanvas });
        threeAdapter.mount(makeContainer(800, 600), { frameLoop: false });
        filAdapter.mount(makeContainer(800, 600), { frameLoop: false });
        await threeAdapter.ready();
        await filAdapter.ready();

        threeAdapter.attachScene(scene);
        threeAdapter.syncScene();
        filAdapter.attachScene(scene);
        filAdapter.syncScene();

        // 1. Empty allowed -> O(1) null
        assert.equal(filAdapter.pick({ origin: [0, 1.5, 0], direction: [0, 0, -1], allowed: [] }), null);

        // 2. Textured panel UV parity (upper-left quarter -> u=0.25, v=0.25 in top-left UV origin!)
        const panelRay = {
            origin: [-0.5, 1.75, 1.0],
            direction: [0, 0, -1],
            allowed: [{ layer: "ui-ext", id: "ui-panel" }, { layer: "world", id: "floor-box" }],
        };
        const threeHit = threeAdapter.pick(panelRay);
        const filHit = filAdapter.pickPanelSurface(panelRay);
        assert.deepEqual(filHit.ref, threeHit.ref);
        assert.equal(filHit.primitive, threeHit.primitive);
        assert.ok(Math.abs(filHit.distance - threeHit.distance) <= 1e-5, "pick distance drifted beyond 1e-5 m");
        assert.ok(nearArray(filHit.point, threeHit.point, 1e-5), "pick point drifted beyond 1e-5 m");
        assert.ok(nearArray(filHit.normal, threeHit.normal, 1e-5), "pick normal drifted");
        assert.ok(nearArray(filHit.uv, threeHit.uv, 1e-5), "pick top-left UV drifted beyond 1e-5");
        assert.ok(nearArray(filHit.uv, [0.25, 0.25], 1e-5));

        // 3. Parametric box MUST omit uv
        const boxHit = filAdapter.pick({
            origin: [0, 2.0, 0],
            direction: [0, -1, 0],
            allowed: [{ layer: "world", id: "floor-box" }],
        });
        assert.equal(boxHit.ref.id, "floor-box");
        assert.equal("uv" in boxHit, false, "parametric box pick must omit uv");

        // 4. Untextured mesh without TEXCOORD_0 MUST omit uv
        const noUvHit = filAdapter.pick({
            origin: [2.5, 0.9, 1.0],
            direction: [0, 0, -1],
            allowed: [{ layer: "world", id: "untextured-tri" }],
        });
        assert.equal(noUvHit.ref.id, "untextured-tri");
        assert.equal("uv" in noUvHit, false, "untextured mesh without TEXCOORD_0 must omit uv");

        // 5. Skinned avatar triangleVisibilityMask: mask out both body & coat triangles -> ray misses!
        const visWriter = createLayerWriter(scene, "visitors", { writerKind: "application", writerId: "app:visitors" });
        visWriter.writeTriangleMask("visitor:dressed", "body-base", { hidingMode: "triangle-mask", triangleVisibilityMask: [0, 0] });
        visWriter.writeTriangleMask("visitor:dressed", "coat-outer", { hidingMode: "triangle-mask", triangleVisibilityMask: [0] });
        filAdapter.syncScene();

        const hiddenAvatarRay = {
            origin: [-1.2, 0.3, 2.0],
            direction: [0, 0, -1],
            allowed: [{ layer: "visitors", id: "visitor:dressed" }],
        };
        assert.equal(filAdapter.pick(hiddenAvatarRay), null, "masked-out avatar triangles must not be picked");

        // Restore lower body triangle [1, 0] -> ray hits lower body triangle!
        visWriter.writeTriangleMask("visitor:dressed", "body-base", { hidingMode: "triangle-mask", triangleVisibilityMask: [1, 0] });
        filAdapter.syncScene();
        const lowerBodyHit = filAdapter.pick(hiddenAvatarRay);
        assert.equal(lowerBodyHit?.ref?.id, "visitor:dressed", "visible unmasked body triangle must be picked");

        // 6. Exercise all remaining IN_PLACE change kinds so all 14 kinds are logged with worldRebuilds === 0:
        scene.addLayer({
            name: "scratch-ext",
            kind: "content",
            role: "extension",
            order: 400,
            visible: true,
            placement: { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
            owner: { writerKind: "extension-mount", writerId: "ext:scratch" },
            source: { uri: null, format: "application" },
            entities: [],
            assets: {},
        });
        filAdapter.syncScene(); // layer-added

        const extW = createLayerWriter(scene, "scratch-ext", { writerKind: "extension-mount", writerId: "ext:scratch" });
        extW.addAsset("images", "scratch-img", { dynamic: true, width: 2, height: 2, pixels: new Uint8Array(16).fill(100) });
        extW.addAsset("textures", "scratch-tex", { image: "scratch-img" });
        extW.addAsset("materials", "scratch-mat", {
            model: "unlit",
            baseColorFactor: [1, 1, 1, 1],
            baseColorTexture: { texture: "scratch-tex" },
            doubleSided: true,
            alphaMode: "OPAQUE",
        });
        extW.addAsset("geometries", "scratch-box", { type: "box", size: [0.4, 0.4, 0.4] });
        extW.addAsset("geometries", "extra-box", { type: "box", size: [0.2, 0.2, 0.2] });
        filAdapter.syncScene(); // asset-added

        extW.addEntity({
            id: "marker-0",
            name: "Marker0",
            parent: null,
            transform: { translation: [0, 1, -1], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
            components: { mesh: { primitives: [{ geometry: "scratch-box", material: "scratch-mat" }] } },
        });
        filAdapter.syncScene(); // entity-added

        extW.write("marker-0", "transform", { translation: [0.5, 1.2, -1], rotation: [0, 0, 0, 1], scale: [1, 1, 1] });
        filAdapter.syncScene(); // entity

        extW.writeImage("scratch-img", { width: 2, height: 2, pixels: new Uint8Array(16).fill(210) });
        filAdapter.syncScene(); // image

        visWriter.writeGeometry("geom-proc", "POSITION", new Float32Array([-0.25, 0, 0, 0.25, 0, 0, 0, 1.45, 0]));
        filAdapter.syncScene(); // geometry

        const skel = scene.asset("visitors", "skeletons", "skel-proc");
        visWriter.writeSkinBind("skel-proc", {
            bindLocalMatrices: skel.bindLocalMatrices,
            inverseBindMatrices: skel.inverseBindMatrices,
        });
        filAdapter.syncScene(); // skin-bind

        visWriter.writePose("visitor:procedural", scene.get({ layer: "visitors", id: "visitor:procedural" }).components.skin.pose);
        filAdapter.syncScene(); // pose

        scene.addLayer({
            name: "splat-layer",
            kind: "content",
            role: "application",
            order: 410,
            visible: true,
            placement: { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
            owner: { writerKind: "application", writerId: "app:splat2" },
            source: { uri: null, format: "application" },
            entities: [
                {
                    id: "splat-ent",
                    name: "SplatEnt",
                    parent: null,
                    transform: { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
                    components: {
                        splat: {
                            representation: "articulated-splat",
                            bodyKind: "ragdoll-splat-body",
                            asset: "sp-0",
                            skeletonOrProxy: { kind: "proxy-set", proxyIds: ["hips"] },
                            pose: {
                                rootMatrix: IDENTITY_MAT4,
                                jointIds: ["hips"],
                                jointLocalMatrices: [IDENTITY_MAT4],
                                attachments: [],
                                proxyTransforms: {
                                    hips: { role: "hips", position_m: [0, 1, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1], localOrHolderMatrix: transMat4(0, 1, 0) },
                                },
                            },
                        },
                    },
                },
            ],
            assets: {
                splats: {
                    "sp-0": {
                        type: "splat",
                        kernel: "ellipse",
                        colorSpace: "srgb_rec709_display",
                        scaleSpace: "linear",
                        count: 1,
                        attributes: {
                            POSITION: [0, 1, 0],
                            ROTATION: [0, 0, 0, 1],
                            SCALE: [0.1, 0.1, 0.1],
                            OPACITY: [0.9],
                            SH_0: [0.5, 0.5, 0.5],
                        },
                        binding: { mode: "rigid-proxies", proxyIds: ["hips"], proxyRoles: { hips: "hips" }, PROXY_INDEX: [0] },
                    },
                },
            },
        });
        filAdapter.syncScene();
        const splatW = createLayerWriter(scene, "splat-layer", { writerKind: "application", writerId: "app:splat2" });
        splatW.writeSplatMask("splat-ent", { hidingMode: "alpha-or-splat-cull", splatVisibilityMask: [0] });
        filAdapter.syncScene(); // splat-mask

        extW.removeEntity("marker-0");
        filAdapter.syncScene(); // entity-removed

        extW.removeAsset("geometries", "extra-box");
        filAdapter.syncScene(); // asset-removed

        scene.setLayerVisible("scratch-ext", false);
        filAdapter.syncScene(); // layer-visible

        scene.removeLayer("scratch-ext");
        filAdapter.syncScene(); // layer-removed

        const stateDoc = filAdapter.exportAdapterState({
            parityComparison: {
                referenceEngine: "three",
                candidateEngine: "filament",
                sceneRevision: scene.revision,
                drawnEntitySetEqual: true,
                maxSkinnedVertexDelta_m: Math.abs(filHit.distance - threeHit.distance),
                maxPickDistanceDelta_m: Math.abs(filHit.distance - threeHit.distance),
                maxPickUvDelta: Math.max(Math.abs(filHit.uv[0] - threeHit.uv[0]), Math.abs(filHit.uv[1] - threeHit.uv[1])),
                notDrawnTruthful: true,
                passed: true,
            },
        });
        assertValidFilamentStateDoc(stateDoc);
        assert.equal(stateDoc.lifecycle.worldRebuilds, 0, "all 14 IN_PLACE change kinds must apply with 0 world rebuilds");

        const loggedKinds = new Set(stateDoc.lifecycle.inPlaceSyncLog.map((e) => e.changeKind));
        for (const expectedKind of IN_PLACE_CHANGE_KINDS) {
            assert.ok(loggedKinds.has(expectedKind), `missing IN_PLACE sync log coverage for ${expectedKind}`);
        }

        verifiedRowIds.add("surface-ray-picking-with-uv");
        verifiedRowIds.add("in-place-syncscene-delta-reconciliation");

        const matrix = loadParityMatrix();
        const allMatrixIds = matrix.rows.map((r) => r.capabilityId);
        assert.deepEqual(
            [...verifiedRowIds].sort(),
            [...allMatrixIds].sort(),
            "not all 19 capability-parity-matrix rows were exercised",
        );

        threeAdapter.dispose();
        filAdapter.dispose();
        filAdapter.resourceLedger.assertCleanDisposal();
    },
);

await check(
    "x3d-document-neutral-portal-window",
    "Filament document routes wire a live neutral offscreen portal window on the authored disc instead of returning non_three_portal_overlay_not_wired",
    async () => {
        const selection = ownX3dDocumentSelection({ explicitRoute: true, world: "anchor-portal-world.x3d.json" });
        const docText = readFileSync(new URL(`../web${selection.assetPath}`, import.meta.url), "utf8");
        const worlds = [{ key: "b", location_id: "location-b", world_id: "demo-room-b", address: "http://127.0.0.1:18153/" }];
        const placed = (sx, sy, sz, x, y, z) => [sx, 0, 0, 0, 0, sy, 0, 0, 0, 0, sz, 0, x, y, z, 1];
        const roomWorldTransform = [-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1];
        const destFrame = arrivalFrame({ position: [0, 0, 0], forward: [0, 0, -1], locationId: "location-b" });
        const boundedPreview = {
            kind: "wow_bounded_preview",
            preview_kind: "nodes",
            reason: null,
            location_id: "location-b",
            world_id: "demo-room-b",
            destination: worlds[0].address,
            base: worlds[0].address,
            listed: true,
            revision: "fixture-b:nodes:5",
            arrival: "demo-room-b",
            radius_m: 10,
            world_transform: roomWorldTransform,
            join_in_preview: false,
            window_frame: destFrame,
            world_frame_known: true,
            awareness: {
                valid: true,
                center: [0, 0, 0],
                plane_point: destFrame.position.slice(0, 3),
                forward: destFrame.forward.slice(0, 3),
                radius_m: 10,
                radius_source: "World.preview.radius_m",
                half_space: "target_frame_forward",
                plane_setback_m: 0.1,
            },
            nodes: [
                { id: 1, label: "Room view", names: ["room-view", "room"], matrix: [...IDENTITY_MAT4], extension: { role: "room" } },
                { id: 2, label: "Room floor", names: ["room-floor", "room"], matrix: placed(12, 0.02, 12, 0, -0.01, 0), spatialAssetURI: "osl-primitive:box?size_m=1", appearanceURI: "osl-color:8f401a", extension: { role: "room" } },
                { id: 3, label: "Room grid", names: ["room-grid", "room"], matrix: placed(1, 1, 1, 0, 0.002, 0), spatialAssetURI: "osl-primitive:grid?size_m=12&divisions=12", extension: { role: "room" } },
                { id: 4, label: "Room back wall", names: ["room-wall-back", "room"], matrix: placed(12, 5, 0.05, 0, 2.5, 6), spatialAssetURI: "osl-primitive:box?size_m=1", appearanceURI: "osl-color:b85424", extension: { role: "room" } },
                { id: 5, label: "Room ambient light", names: ["room-light-ambient", "room"], matrix: [...IDENTITY_MAT4], spatialAssetURI: "osl-light:ambient?intensity=0.75", extension: { role: "room" } },
            ],
        };

        const filAdapter = new FilamentRenderAdapter({ createCanvas });
        filAdapter.mount(makeContainer(800, 600), { frameLoop: false });
        const preparation = prepareOwnX3dScene({
            rendererPreparation: { handle: filAdapter, ready: () => filAdapter.ready(), dispose: () => filAdapter.dispose() },
            selection,
            fetchDocument: async () => ({ ok: true, text: async () => docText }),
            readViewer: () => ({ position: [0, 1.6, 6], orientation: [0, 1, 0, 0] }),
            isCurrent: () => true,
            worlds,
            resolvePortalDestination: async () => boundedPreview,
        });
        await preparation.ready();

        assert.equal(preparation.handle.portalReason, null, "Filament document portal must not return non_three_portal_overlay_not_wired");
        const portal = preparation.handle.portal;
        assert.ok(portal, "Filament document route must create an authored portal window");
        assert.equal(portal.key, "x3d-document:PortalAnchor");
        assert.ok(nearArray(portal.entry.frame.forward, [0, 0, 1], 1e-4), "portal forward must follow cylinder axis");
        assert.ok(portal.debug().disc.semantic_matrix_residual < 1e-6, "neutral disc matrix must match runtime semantic matrix");

        await portal.whenDestinationReady();
        assert.equal(portal.update(), true, "front-side viewer must activate neutral portal window");
        const liveDebug = portal.debug();
        assert.equal(liveDebug.overlay.visible, true, "portal aperture overlay must be visible in front of disc");
        assert.equal(liveDebug.overlay.attached, true, "portal aperture overlay must be attached to scene root");
        assert.equal(liveDebug.overlay.window_material, true, "portal aperture must show bound destination render target");
        assert.ok(liveDebug.overlay.applied_frames >= 1, "portal aperture must record applied frames");
        assert.equal(portal.previewStates()[portal.key].kind, "nodes", "neutral portal preview must compose destination nodes");
        assert.equal(filAdapter._previews.size, 1, "one offscreen portal RenderTarget must be registered");
        const [activePreview] = [...filAdapter._previews];
        assert.ok(activePreview._ownedScene, "neutral scene/0 destination must bind to an offscreen Filament Scene");
        assert.ok(activePreview._ownedScene.getRenderableCount() >= 3, "offscreen portal scene must contain destination room and grid renderables");

        filAdapter._renderer.viewDraws.length = 0;
        filAdapter.requestRender(16);
        assert.equal(filAdapter._renderer.viewDraws.length, 2, "frame must draw offscreen portal view followed by main view");
        assert.equal(filAdapter._renderer.viewDraws[0].targetId, activePreview._rt.id, "offscreen portal RenderTarget must render before main view");
        assert.equal(filAdapter._renderer.viewDraws[1].targetId, null, "main view must render after portal RenderTarget");

        // Back-side gate for one-way portal: hide aperture and skip offscreen pass
        filAdapter.setCameraRig({ position: [0, 1.6, -5], quaternion: [0, 1, 0, 0] });
        assert.equal(portal.update(), false, "one-way portal must gate off when viewer stands behind disc");
        assert.equal(portal.debug().overlay.visible, false, "portal aperture must hide from blocked back side");
        assert.equal(portal.surfaceDebug().gates[portal.key].reason, "camera_on_blocked_side");
        filAdapter._renderer.viewDraws.length = 0;
        filAdapter.requestRender(32);
        assert.equal(filAdapter._renderer.viewDraws.filter((d) => d.targetId === activePreview._rt.id).length, 0, "blocked side must skip offscreen portal draw");

        preparation.dispose();
        filAdapter.resourceLedger.assertCleanDisposal();
    },
);

const fault = (statement, name, file, find, replace, expect) => ({
    statement,
    name,
    expect,
    edits: [{ file, find, replace }],
});

await finish({
    checkFile: "src/filament-parity-kit-check.mjs",
    faults: [
        fault(
            "boot-readiness-and-filamat-lock",
            "filamat bytecode version mismatch ignored before createMaterial",
            "runtime/scene-core/public/render/filament/material-library.mjs",
            "if (header.matcMaterialVersion !== engineMaterialVersion) {",
            "if (false && header.matcMaterialVersion !== engineMaterialVersion) {",
            /WASM precondition abort|before Engine\.create/,
        ),
        fault(
            "live-swap-and-1x-wasm-disposal",
            "transient SurfaceOrientation WASM buffer leaked during geometry build",
            "runtime/scene-core/public/render/filament/scene-view.mjs",
            "orient.delete(); // Immediately delete transient Embind wrapper so wasmTempBuffers.live === 0!",
            "void orient;",
            /transient WASM buffers still live/,
        ),
        fault(
            "live-swap-and-1x-wasm-disposal",
            "outgoing adapter base materials leaked on dispose()",
            "runtime/scene-core/public/render/filament/filament-render-adapter.mjs",
            "for (const mat of this._baseMaterials.values()) {\n                this._engine.destroyMaterial(mat);\n            }",
            "void this._baseMaterials;",
            /leaked .* live handles in "materials"/,
        ),
        fault(
            "sky-colour-is-the-screen-colour",
            "the Scene's linear sky colour goes to the skybox unconverted",
            "runtime/scene-core/public/render/filament/scene-view.mjs",
            "else adapter._setSceneSkyColor(screenSky(env.background.skyColor));",
            "else adapter._setSceneSkyColor([...env.background.skyColor, 1.0]);",
            /the main view's sky is not the screen colour/,
        ),
        fault(
            "generation-guarded-async-cancellation",
            "superseded environment load publishes stale IBL state",
            "runtime/scene-core/public/render/filament/filament-render-adapter.mjs",
            "if (this._disposed || signal.aborted || gen !== this._generation || token !== this._envToken) {",
            "if (false) {",
            /stale environment load must not publish/,
        ),
        fault(
            "webgl-context-loss-and-recovery",
            "webglcontextlost fails to call preventDefault()",
            "runtime/scene-core/public/render/filament/filament-render-adapter.mjs",
            "event.preventDefault();\n            prevented = true;",
            "prevented = false;",
            /webglcontextlost must call preventDefault/,
        ),
        fault(
            "coordinate-frames-meshes-materials-and-images",
            "undeclared material parameter guard bypassed",
            "runtime/scene-core/public/render/filament/material-library.mjs",
            "if (!allow || !allow.has(paramName)) {",
            "if (false) {",
            /Missing expected exception/,
        ),
        fault(
            "lights-ibl-billboards-cameras-portals-and-hud",
            "billboard rotation omitted before renderView",
            "runtime/scene-core/public/render/filament/filament-render-adapter.mjs",
            "if (this._view) {\n            this._view.alignBillboards(Array.from(this._mainCamera.getModelMatrix()));\n        }",
            "void this._view;",
            /billboard matrix mismatch/,
        ),
        fault(
            "avatars-skinned-masks-procedural-and-splat-truth",
            "silent splat capability drop omits notDrawn entry",
            "runtime/scene-core/public/render/filament/scene-view.mjs",
            "recordNotDrawn({ layer: ref.layer, id: ref.id, key: splatKey, reason: denied.reason });",
            "void denied;",
            /visible splat entity must be reported in notDrawn/,
        ),
        fault(
            "avatars-skinned-masks-procedural-and-splat-truth",
            "a still splat field is left out without a word",
            "runtime/scene-core/public/render/filament/scene-view.mjs",
            "for (const name of components.splatField?.splats ?? []) {",
            "for (const name of []) {",
            /a still splat field must be reported in notDrawn/,
        ),
        fault(
            "surface-ray-picking-and-14-kind-in-place-sync",
            "parametric box geometry illegally emits uv on pick",
            "runtime/scene-core/public/render/filament/bvh-raycast.mjs",
            "if (geometryType === \"mesh\" && hasTexcoord0 && uvs && uvs.length >= Math.max(bestHit.i0, bestHit.i1, bestHit.i2) * 2 + 2) {",
            "if (uvs && uvs.length >= Math.max(bestHit.i0, bestHit.i1, bestHit.i2) * 2 + 2) {",
            /parametric box pick must omit uv/,
        ),
        fault(
            "x3d-document-neutral-portal-window",
            "non-Three document portal short-circuits to unwired placeholder",
            "web/own-x3d-document.mjs",
            "      if (!canRenderNeutral) {",
            "      if (true || !canRenderNeutral) {",
            /non_three_portal_overlay_not_wired/,
        ),
        fault(
            "x3d-document-neutral-portal-window",
            "bindRenderedTextureScene ignores neutral scene/0 destination scenes",
            "runtime/scene-core/public/render/filament/filament-render-adapter.mjs",
            "if (sceneHandle && sceneHandle.schema === \"scene/0\" && typeof sceneHandle.changes === \"function\") {",
            "if (false && sceneHandle && sceneHandle.schema === \"scene/0\" && typeof sceneHandle.changes === \"function\") {",
            /offscreen Filament Scene/,
        ),
    ],
});
