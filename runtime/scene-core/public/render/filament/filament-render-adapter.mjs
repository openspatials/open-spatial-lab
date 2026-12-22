// Google Filament second-renderer adapter (`filament-adapter/1`, `render-adapter/1` Revisions 1-3;
// docs/engine/filament-renderer/FILAMENT-RENDERER-SPEC-V0.md sections 4 and 5).
//
// Implements the full `RenderAdapter` contract plus Revision 3 `Scene` realization (`attachScene`,
// `syncScene`, `pick`, `pickPanelSurface`, `detach`, `detachScene`), generation-token async cancellation,
// 11-step reverse-dependency 1x C++/WASM/WebGL2 resource disposal across all 17 handle tables,
// and deterministic `webglcontextlost` / `webglcontextrestored` recovery.

import { composeTRS, decomposeTRS, IDENTITY_MAT4, multiplyMat4 } from "../../core/math.mjs";
import { RenderAdapter } from "../../render-adapter/render-adapter.mjs";
import {
    buildParametricGeometry,
    computeBounds,
    evaluateSkinningPalette,
    makeLookAtCameraMatrix,
    projectWorldToScreen,
    screenPointToWorldRay,
} from "./bvh-raycast.mjs";
import {
    createDefaultWasmBundleManifest,
    createMaterialPackageSuite,
    DEFAULT_FILAMENT_VERSION,
    DEFAULT_MATERIAL_VERSION,
    MATERIAL_NAMES,
    verifyFilamatPackage,
} from "./material-library.mjs";
import { createResourceLedger } from "./resource-ledger.mjs";
import { createFilamentSceneView } from "./scene-view.mjs";
import { createCleanRoomFilamentAbi } from "./wasm-abi-bridge.mjs";

function parseColorRgb(value) {
    if (value && typeof value === "object" && Array.isArray(value.rgb)) {
        return [...value.rgb];
    }
    if (Array.isArray(value) && value.length >= 3) {
        return [Number(value[0]), Number(value[1]), Number(value[2])];
    }
    if (typeof value === "number" && Number.isFinite(value)) {
        const hex = Math.max(0, Math.min(0xffffff, value | 0));
        return [((hex >> 16) & 0xff) / 255, ((hex >> 8) & 0xff) / 255, (hex & 0xff) / 255];
    }
    if (typeof value === "string") {
        const trimmed = value.trim().toLowerCase();
        const named = {
            white: [1, 1, 1],
            black: [0, 0, 0],
            red: [1, 0, 0],
            green: [0, 0.5, 0],
            blue: [0, 0, 1],
            gray: [0.5, 0.5, 0.5],
            grey: [0.5, 0.5, 0.5],
        };
        if (named[trimmed]) return [...named[trimmed]];
        const m6 = /^#?([0-9a-f]{6})$/i.exec(trimmed);
        if (m6) {
            const hex = parseInt(m6[1], 16);
            return [((hex >> 16) & 0xff) / 255, ((hex >> 8) & 0xff) / 255, (hex & 0xff) / 255];
        }
        const m3 = /^#?([0-9a-f]{3})$/i.exec(trimmed);
        if (m3) {
            const r = parseInt(m3[1][0] + m3[1][0], 16) / 255;
            const g = parseInt(m3[1][1] + m3[1][1], 16) / 255;
            const b = parseInt(m3[1][2] + m3[1][2], 16) / 255;
            return [r, g, b];
        }
    }
    return [1, 1, 1];
}

function rgbToHex6(rgb) {
    return rgb
        .slice(0, 3)
        .map((c) => Math.max(0, Math.min(255, Math.round(Number(c) * 255))).toString(16).padStart(2, "0"))
        .join("");
}

function computeSh27FromEquirect({ data, width, height, channels = 4 }) {
    const sh = new Float32Array(27);
    if (!data || !width || !height) return sh;
    let sumR = 0, sumG = 0, sumB = 0, weightSum = 0;
    const stepY = Math.max(1, Math.floor(height / 16));
    const stepX = Math.max(1, Math.floor(width / 32));
    for (let y = 0; y < height; y += stepY) {
        const theta = ((y + 0.5) / height) * Math.PI;
        const sinT = Math.sin(theta);
        const cosT = Math.cos(theta);
        for (let x = 0; x < width; x += stepX) {
            const idx = (y * width + x) * channels;
            const r = Number(data[idx] ?? 0);
            const g = Number(data[idx + 1] ?? 0);
            const b = Number(data[idx + 2] ?? 0);
            const w = sinT;
            sumR += r * w;
            sumG += g * w;
            sumB += b * w;
            sh[3] += r * cosT * w;
            sh[4] += g * cosT * w;
            sh[5] += b * cosT * w;
            weightSum += w;
        }
    }
    const invW = weightSum > 0 ? 1 / weightSum : 1;
    sh[0] = sumR * invW;
    sh[1] = sumG * invW;
    sh[2] = sumB * invW;
    sh[3] *= invW;
    sh[4] *= invW;
    sh[5] *= invW;
    return sh;
}

export class FilamentRenderAdapter extends RenderAdapter {
    static info = Object.freeze({
        kind: "filament",
        aliases: Object.freeze(["filament", "filament-webgl2", "filament-wasm"]),
        label: "Google Filament",
        engine: "filament",
        version: DEFAULT_FILAMENT_VERSION,
        licence: "Apache-2.0",
        source: `https://github.com/google/filament/releases/tag/v${DEFAULT_FILAMENT_VERSION}`,
        boot: "app",
    });

    constructor({
        createCanvas = null,
        filamentVersion = DEFAULT_FILAMENT_VERSION,
        engineMaterialVersion = DEFAULT_MATERIAL_VERSION,
        materialPackages = null,
        createFilamentAbi = null,
    } = {}) {
        super();
        this._filamentVersion = filamentVersion;
        this._engineMaterialVersion = engineMaterialVersion;
        this._customMaterialPackages = materialPackages;
        this._createFilamentAbi = createFilamentAbi;
        this._sceneOptions = {
            createCanvas: createCanvas || (() => globalThis.document?.createElement?.("canvas") ?? null),
        };

        this._ledger = createResourceLedger();
        this._filament = null;
        this._engine = null;
        this._swapChain = null;
        this._renderer = null;
        this._filamentScene = null;
        this._mainView = null;
        this._mainCameraEntity = null;
        this._mainCamera = null;
        this._colorGrading = null;
        this._skybox = null;
        this._indirectLight = null;
        this._iblCubemapTex = null;
        this._sunLightEntity = null;
        this._fillLightEntity = null;

        this._baseMaterials = new Map();
        this._verifiedMaterials = [];
        this._mountEl = null;
        this._canvas = null;
        this._width = 640;
        this._height = 420;
        this._dpr = 1;

        this._generation = 0;
        this._envToken = 0;
        this._bootAbort = null;
        this._envAbort = null;
        this._readyPromise = null;
        this._readyResolved = false;
        this._mounted = false;
        this._disposed = false;
        this._contextLost = false;
        this._contextState = "healthy";
        this._contextEvents = [];

        this._attached = null;
        this._view = null;
        this._seen = 0;
        this._worldRebuilds = 0;
        this._inPlaceSyncLog = [];
        this._asyncOperations = [];
        this._pickQueries = [];
        this._swapTrace = [];

        this._frameCallbacks = [];
        this._raf = null;
        this._previews = new Set();
        this._skins = new Set();
        this._proceduralHandles = {
            entities: new Set(),
            vbs: new Set(),
            ibs: new Set(),
            mis: new Set(),
            textures: new Set(),
        };

        this._lightingPreset = null;
        this._environmentSpec = null;
        this._backgroundColor = [0.043, 0.063, 0.114, 1.0];
        this._cameraState = {
            position: [0, 1.6, 4],
            quaternion: [0, 0, 0, 1],
            fovDeg: 50,
            near: 0.1,
            far: 1000,
            lens: null,
        };

        this._sceneRootHandle = {
            kind: "filament-scene-root",
            children: [],
            userData: {
                notDrawn: [],
                imagesReady: null,
            },
        };

        this._onContextLost = this._handleContextLost.bind(this);
        this._onContextRestored = this._handleContextRestored.bind(this);
        this._loop = this._loop.bind(this);
    }

    get kind() { return "filament"; }
    get raw() { return null; }
    get sceneRoot() { return this._sceneRootHandle; }
    get canvas() { return this._canvas; }
    get attachedScene() { return this._attached; }
    get resourceLedger() { return this._ledger; }

    _recordInPlaceSync(entry) {
        this._inPlaceSyncLog.push(entry);
    }

    _recordAsyncOp(entry) {
        this._asyncOperations.push(entry);
    }

    _ensureRuntimeBooted(canvas, options = {}) {
        if (this._engine) return;
        const factory = this._createFilamentAbi || createCleanRoomFilamentAbi;
        this._filament = factory({
            ledger: this._ledger,
            engineMaterialVersion: this._engineMaterialVersion,
        });
        const Filament = this._filament;

        const pkgMap = this._customMaterialPackages || createMaterialPackageSuite(this._engineMaterialVersion, 1);
        const verified = [];
        for (const name of MATERIAL_NAMES) {
            const pkg = pkgMap instanceof Map ? pkgMap.get(name) : pkgMap[name];
            if (!pkg) continue;
            // Mandatory SHA-256 & matcMaterialVersion === engineMaterialVersion check BEFORE createMaterial
            const verRecord = verifyFilamatPackage({
                name: pkg.name ?? name,
                path: pkg.path ?? `runtime/scene-core/public/render/filament/materials/${name}.filamat`,
                bytes: pkg.bytes,
                expectedSha256: pkg.sha256 ?? null,
                engineMaterialVersion: this._engineMaterialVersion,
            });
            verified.push(verRecord);
        }
        this._verifiedMaterials = verified;

        const engine = Filament.Engine.create(canvas, {
            antialias: options.antialias !== false,
            preserveDrawingBuffer: options.preserveDrawingBuffer !== false,
        });
        this._engine = engine;

        for (const name of MATERIAL_NAMES) {
            const pkg = pkgMap instanceof Map ? pkgMap.get(name) : pkgMap[name];
            if (!pkg) continue;
            this._baseMaterials.set(name, engine.createMaterial(pkg.bytes));
        }

        this._swapChain = engine.createSwapChain();
        this._renderer = engine.createRenderer();
        this._filamentScene = engine.createScene();
        this._mainView = engine.createView();

        const em = Filament.EntityManager.get();
        const tcm = engine.getTransformManager();
        this._mainCameraEntity = em.create();
        tcm.create(this._mainCameraEntity);
        this._mainCamera = engine.createCamera(this._mainCameraEntity);
        this._mainCamera.setExposureDirect(1.0);

        this._colorGrading = new Filament.ColorGrading.Builder()
            .toneMapping(Filament.ColorGrading$ToneMapping.ACES_LEGACY)
            .build(engine);

        this._skybox = new Filament.Skybox.Builder()
            .color(this._backgroundColor)
            .build(engine);
        this._filamentScene.setSkybox(this._skybox);

        // Baseline gentle hemisphere IndirectLight so PBR surfaces have physically plausible ambient bounce by default
        const defaultSh = new Float32Array(27);
        defaultSh[0] = 0.42; defaultSh[1] = 0.46; defaultSh[2] = 0.54;
        this._indirectLight = new Filament.IndirectLight.Builder()
            .irradianceSh(3, defaultSh)
            .intensity(0.85)
            .build(engine);
        this._filamentScene.setIndirectLight(this._indirectLight);

        this._mainView.setScene(this._filamentScene);
        this._mainView.setCamera(this._mainCamera);
        this._mainView.setColorGrading(this._colorGrading);
        this._mainView.setViewport([0, 0, Math.round(this._width * this._dpr), Math.round(this._height * this._dpr)]);

        this._syncCameraToFilament();
    }

    _getBaseMaterial(name) {
        this._ensureRuntimeBooted(this._canvas);
        const mat = this._baseMaterials.get(name) || this._baseMaterials.get("physicallyBased");
        if (!mat) throw new Error(`Missing compiled Filament material "${name}"`);
        return mat;
    }

    _setSceneSkyColor(rgbaOrNull) {
        const color = rgbaOrNull ?? this._backgroundColor;
        if (this._skybox) {
            this._skybox.setColor(color);
        }
    }

    _applyInitialViewCamera({ fovDeg, near, far, farChosen, worldScale, from, position, quaternion }) {
        this._cameraState.fovDeg = fovDeg;
        this._cameraState.near = near;
        this._cameraState.far = far;
        this._cameraState.position = [...position];
        this._cameraState.quaternion = [...quaternion];
        this._cameraState.lens = Object.freeze({ near, far, farChosen, worldScale, from });
        this._syncCameraToFilament();
    }

    _syncCameraToFilament() {
        if (!this._mainCamera) return;
        const aspect = (this._width || 640) / (this._height || 420);
        this._mainCamera.setProjectionFov(
            this._cameraState.fovDeg,
            aspect,
            this._cameraState.near,
            this._cameraState.far,
            this._filament.Camera$Fov.VERTICAL,
        );
        const modelMat = composeTRS(this._cameraState.position, this._cameraState.quaternion, [1, 1, 1]);
        this._mainCamera.setModelMatrix(modelMat);
    }

    setBackgroundColor(color) {
        const rgb = parseColorRgb(color);
        this._backgroundColor = [rgb[0], rgb[1], rgb[2], 1.0];
        if (this._skybox) this._skybox.setColor(this._backgroundColor);
    }

    mount(containerEl, options = {}) {
        if (this._mounted && !this._disposed) {
            throw new Error("FilamentRenderAdapter is already mounted");
        }
        this._disposed = false;
        this._contextLost = false;
        this._contextState = "healthy";
        this._generation += 1;
        const gen = this._generation;

        this._bootAbort?.abort();
        this._bootAbort = new AbortController();
        const signal = this._bootAbort.signal;

        this._width = containerEl?.clientWidth || options.width || 640;
        this._height = containerEl?.clientHeight || options.height || 420;
        this._dpr = options.pixelRatio ?? Math.min(globalThis.devicePixelRatio || 1, 2);

        const doc = containerEl?.ownerDocument || globalThis.document;
        const canvas = options.canvas
            || (doc?.createElement ? doc.createElement("canvas") : {
                width: Math.round(this._width * this._dpr),
                height: Math.round(this._height * this._dpr),
                style: {},
                parentNode: null,
                addEventListener() {},
                removeEventListener() {},
            });
        canvas.width = Math.round(this._width * this._dpr);
        canvas.height = Math.round(this._height * this._dpr);
        if (canvas.style) {
            canvas.style.width = `${this._width}px`;
            canvas.style.height = `${this._height}px`;
            canvas.style.display = "block";
        }
        if (typeof canvas.addEventListener === "function") {
            canvas.addEventListener("webglcontextlost", this._onContextLost, false);
            canvas.addEventListener("webglcontextrestored", this._onContextRestored, false);
        }

        this._ensureRuntimeBooted(canvas, options);

        if (containerEl?.appendChild) {
            containerEl.appendChild(canvas);
            this._ledger.setCanvasAttached(true);
        }
        this._mountEl = containerEl;
        this._canvas = canvas;
        this._mounted = true;

        const opId = `boot-wasm-${gen}`;
        this._readyPromise = Promise.resolve().then(() => {
            if (signal.aborted || this._disposed || gen !== this._generation) {
                this._recordAsyncOp({
                    opId,
                    kind: "wasm-ready",
                    startedGeneration: gen,
                    settledGeneration: this._generation,
                    signalAborted: true,
                    outcome: "discarded",
                    mutatedAdapterState: false,
                    reason: "Mount superseded before ready() settled.",
                });
                const err = new Error("Filament readiness aborted");
                err.name = "AbortError";
                throw err;
            }
            this._readyResolved = true;
            this._recordAsyncOp({
                opId,
                kind: "wasm-ready",
                startedGeneration: gen,
                settledGeneration: this._generation,
                signalAborted: false,
                outcome: "published",
                mutatedAdapterState: true,
            });
        });

        if (options.frameLoop === true && typeof globalThis.requestAnimationFrame === "function") {
            this._raf = globalThis.requestAnimationFrame(this._loop);
        }
    }

    ready() {
        if (!this._readyPromise) {
            this._ensureRuntimeBooted(this._canvas);
            this._readyResolved = true;
            this._readyPromise = Promise.resolve();
        }
        return this._readyPromise;
    }

    resize(viewport = {}) {
        const w = viewport.width || this._mountEl?.clientWidth || this._width || 640;
        const h = viewport.height || this._mountEl?.clientHeight || this._height || 420;
        const dpr = viewport.pixelRatio || this._dpr || 1;
        this._width = w;
        this._height = h;
        this._dpr = dpr;
        const pxW = Math.max(1, Math.round(w * dpr));
        const pxH = Math.max(1, Math.round(h * dpr));
        if (this._canvas) {
            this._canvas.width = pxW;
            this._canvas.height = pxH;
            if (this._canvas.style) {
                this._canvas.style.width = `${w}px`;
                this._canvas.style.height = `${h}px`;
            }
        }
        if (this._mainView) {
            this._mainView.setViewport([0, 0, pxW, pxH]);
        }
        this._syncCameraToFilament();
    }

    onEnterFrame(callback) {
        this._frameCallbacks.push(callback);
        return () => {
            const idx = this._frameCallbacks.indexOf(callback);
            if (idx >= 0) this._frameCallbacks.splice(idx, 1);
        };
    }

    _loop(timestamp) {
        const gen = this._generation;
        this._raf = null;
        this.requestRender(timestamp);
        if (!this._disposed && !this._contextLost && gen === this._generation && typeof globalThis.requestAnimationFrame === "function") {
            this._raf = globalThis.requestAnimationFrame(this._loop);
        }
    }

    renderFrame(dtSeconds = 0) {
        return this.requestRender(dtSeconds * 1000);
    }

    requestRender(timestamp = 0) {
        if (this._disposed || this._contextLost || !this._engine || !this._renderer || !this._swapChain) {
            return false;
        }
        const gen = this._generation;
        for (const cb of [...this._frameCallbacks]) {
            cb(timestamp);
            if (this._disposed || this._contextLost || gen !== this._generation) return false;
        }

        if (this._view) {
            this._view.alignBillboards(Array.from(this._mainCamera.getModelMatrix()));
        }

        if (!this._renderer.beginFrame(this._swapChain)) return false;
        try {
            // Render active offscreen portal RenderTarget views before main SwapChain view
            for (const preview of [...this._previews]) {
                if (!this._previews.has(preview) || preview.update === "NONE") continue;
                if (preview.update === "NEXT_FRAME_ONLY") preview.update = "NONE";
                if (preview.onBeforeRender) preview.onBeforeRender();
                if (this._disposed || gen !== this._generation) return false;
                if (preview._sceneView && preview.scene && preview.scene.revision !== preview._sceneRevision) {
                    const changes = preview.scene.changes(preview._sceneRevision);
                    if (changes === "all" ? preview._sceneView.refresh() : preview._sceneView.apply(changes)) {
                        preview._sceneRevision = preview.scene.revision;
                    }
                }
                if (preview._sceneView && preview._view?.camera) {
                    preview._sceneView.alignBillboards(Array.from(preview._view.camera.getModelMatrix()));
                }
                this._renderer.renderView(preview._view);
            }
            this._renderer.renderView(this._mainView);
        } finally {
            if (!this._disposed && this._renderer) {
                this._renderer.endFrame();
            }
        }
        return true;
    }

    getCapabilities() {
        return {
            engine: "filament",
            version: this._filamentVersion,
            backend: "filament-webgl2",
            splatRasterizerProof: null,
            features: {
                skinning: {
                    status: "supported",
                    level: "SkinningBuffer.setBonesFromMatrices + shared skeleton palette",
                    reason: "Consumes completed-pose/1 and avatar-render/1 poses with zero renderer-side animation clock.",
                },
                gltf: {
                    status: "supported",
                    level: "Scene-imported glTF 2.0 primitives, PBR materials, skins, and morph targets",
                    reason: "Draws plain Scene data imported by import/gltf/ without coupling to gltfio network fetches.",
                },
                physicalMaterials: {
                    status: "supported",
                    level: "GGX metallic-roughness PBR (.filamat OPAQUE/MASK/BLEND)",
                    reason: "Maps all 5 glTF PBR texture slots, factors, doubleSided, and alphaCutoff.",
                },
                classicMaterials: {
                    status: "supported",
                    level: "classicPhong.filamat",
                    reason: "Preserves authored X3D diffuse, specular, shininess, emissive, and ambientIntensity.",
                },
                unlitMaterials: {
                    status: "supported",
                    level: "unlitOpaque/unlitMasked/unlitBlend.filamat",
                    reason: "glTF KHR_materials_unlit shadingModel unlit with linear factor and sRGB texture.",
                },
                dynamicImages: {
                    status: "supported",
                    level: "1..1024 RGBA8 Texture.setImage level-0 in-place upload",
                    reason: "Updates dynamic panel textures in place without mipmaps or view rebuild.",
                },
                billboards: {
                    status: "supported",
                    level: "Axis-constrained and free camera-facing TransformManager alignment",
                    reason: "Applied per camera before renderView and pick() without mutating Scene.",
                },
                shadows: {
                    status: "supported",
                    level: "PCF cascaded directional/spot shadows (16-field ShadowOptions)",
                    reason: "Marshals mapSize, shadowCascades, constantBias, normalBias, and transform.",
                },
                environment: {
                    status: "supported",
                    level: "Host-resolved equirectangular float or KTX1 IBL -> IndirectLight",
                    reason: "Scene-global IndirectLight intensity applies uniformly to existing and newly added PBR materials.",
                    resolver: "supported",
                },
                portalPreview: {
                    status: "limited",
                    level: "Offscreen View + RenderTarget(COLOR+DEPTH)",
                    reason: "Supports ALWAYS, NEXT_FRAME_ONLY, and NONE preview targets; oblique portal clipping uses custom projection.",
                    limits: ["No through-portal pointer picking."],
                },
                directPose: {
                    status: "supported",
                    level: "Column-major float[16] bone and transform matrices",
                    reason: "Direct matrix upload with zero text-attribute serialization.",
                },
                picking: {
                    status: "supported",
                    level: "Synchronous CPU BVH surface raycast with top-left TEXCOORD_0 UV",
                    reason: "Answers { ref, distance, point, normal, primitive, uv } synchronously for allowed visible entities.",
                },
                clipping: {
                    status: "limited",
                    level: "Oblique near-plane custom projection and world clip plane",
                    reason: "Filament JS bindings expose no built-in arbitrary multi-plane View setter; single plane supported.",
                    limits: ["Single world/portal clip plane."],
                },
                ktx2: {
                    status: "supported",
                    level: "Native Ktx2Reader BasisU transcoding (ASTC/S3TC/ETC2/RGBA8)",
                    reason: "Transcodes compressed KTX2 textures via Engine.createTextureFromKtx2.",
                },
                avatars: {
                    skinnedMesh: {
                        status: "supported",
                        level: "v0.8 shared skeleton + baked-rigged-garments + triangleVisibilityMask",
                        reason: "Renders multi-mesh shared skeletons and non-destructive activeIndices IndexBuffer views.",
                    },
                    multiMeshSkeleton: {
                        status: "supported",
                        level: "Single bone palette shared across body and sorted garment renderables",
                        reason: "Deterministic (role, wearOrder, slotId) binding against assets.skeletons.",
                    },
                    proceduralGeometry: {
                        status: "supported",
                        level: "In-place POSITION/NORMAL->SHORT4 tangent upload + arity-2 MorphTargetBuffer + writeSkinBind",
                        reason: "Updates dynamic procedural meshes and morph weights without rebuilding world layers.",
                    },
                    articulatedSplat: {
                        status: "unavailable",
                        level: "Non-fatal notDrawn refusal in M6 WebGL2 baseline",
                        reason: "Core Filament WebGL2 has no native KHR_gaussian_splatting sorted EWA splat rasterizer; splat entities are recorded in notDrawn.",
                        limits: ["Tracked for custom WebGPU/WebGL2 radix-sorted instanced splat pass in milestone splatlay."],
                    },
                },
            },
        };
    }

    // --- Revision 3 Scene Contract ---

    attachScene(scene) {
        if (this._disposed) throw new Error("FilamentRenderAdapter is disposed");
        if (!scene || scene.schema !== "scene/0" || typeof scene.changes !== "function") {
            throw new TypeError("attachScene: expected a Scene");
        }
        if (this._attached && this._attached !== scene) {
            this.detachScene();
        }
        this._attached = scene;
        this._ledger.setDetachSceneCompleted(false);
    }

    syncScene() {
        if (this._disposed) throw new Error("FilamentRenderAdapter is disposed");
        const scene = this._attached;
        if (!scene) throw new Error("No attached Scene");
        this._ensureRuntimeBooted(this._canvas);

        if (this._view && this._view.scene === scene) {
            const changes = scene.changes(this._seen);
            if (changes === "all" ? this._view.refresh() : this._view.apply(changes)) {
                this._seen = scene.revision;
                return this._seen;
            }
            this._worldRebuilds += 1;
        }

        let nextView;
        try {
            nextView = createFilamentSceneView(this, scene, this._sceneOptions);
        } catch (error) {
            this._attached = this._view?.scene ?? null;
            throw error;
        }

        const prevView = this._view;
        this._view = null;
        prevView?.dispose();

        this._view = nextView;
        this._seen = scene.revision;
        return this._seen;
    }

    detach() {
        return this.detachScene();
    }

    detachScene() {
        this._generation += 1;
        const view = this._view;
        this._view = null;
        this._attached = null;
        this._seen = 0;
        view?.dispose();
        for (const skin of [...this._skins]) this.disposeSkin(skin);
        this._sceneRootHandle.userData.notDrawn = [];
        this._sceneRootHandle.userData.imagesReady = null;
        this._ledger.setDetachSceneCompleted(true);
    }

    /**
     * Synchronous surface ray picker (`cpu-bvh-surface`):
     * - `pick({ origin, direction, allowed })` for world-space rays (SCENE-CONTRACT sections 5, 15.5)
     * - `pick(x, y, allowed)` for viewport pixel coordinates (unprojected through active Camera)
     */
    pick(rayOrX, maybeY, maybeAllowed = []) {
        if (this._disposed || !this._view) throw new Error("No Scene is shown");
        if (typeof rayOrX === "number" && typeof maybeY === "number") {
            return this.pickScreen(rayOrX, maybeY, maybeAllowed);
        }
        const { hit, queryRecord } = this._view.pick(rayOrX);
        this._pickQueries.push(queryRecord);
        return hit;
    }

    pickPanelSurface(ray) {
        return this.pick(ray);
    }

    pickScreen(px, py, allowed = []) {
        if (this._disposed || !this._view) throw new Error("No Scene is shown");
        const modelMat = Array.from(this._mainCamera.getModelMatrix());
        const projMat = Array.from(this._mainCamera.getProjectionMatrix());
        const { origin, direction } = screenPointToWorldRay(px, py, modelMat, projMat, this._width, this._height);
        return this.pick({ origin, direction, allowed });
    }

    // --- Camera, Lighting, Environment, Fog, Clipping & Portals ---

    setCameraRig({ position, quaternion, fovDeg, near, far } = {}) {
        if (position) this._cameraState.position = [...position];
        if (quaternion) this._cameraState.quaternion = [...quaternion];
        if (fovDeg !== undefined) this._cameraState.fovDeg = Number(fovDeg);
        if (near !== undefined) this._cameraState.near = Number(near);
        if (far !== undefined) this._cameraState.far = Number(far);
        this._syncCameraToFilament();
    }

    getCameraTransform() {
        return {
            position: [...this._cameraState.position],
            quaternion: [...this._cameraState.quaternion],
            fovDeg: this._cameraState.fovDeg,
            near: this._cameraState.near,
            far: this._cameraState.far,
        };
    }

    getViewMatrix() {
        this._ensureRuntimeBooted(this._canvas);
        return this._mainCamera.getViewMatrix();
    }

    getProjectionMatrix() {
        this._ensureRuntimeBooted(this._canvas);
        return this._mainCamera.getProjectionMatrix();
    }

    setLighting(preset = {}) {
        if (this._disposed) throw new Error("FilamentRenderAdapter is disposed");
        if (
            preset.environment &&
            typeof preset.environment === "object" &&
            !preset.environment.asset &&
            !preset.environment.kind &&
            !(preset.environment.ktx1Bytes instanceof Uint8Array)
        ) {
            throw new TypeError("setLighting requires a neutral environment asset description");
        }
        this._ensureRuntimeBooted(this._canvas);
        this._lightingPreset = structuredClone({
            ...(preset.key ? { key: preset.key } : {}),
            ...(preset.fill ? { fill: preset.fill } : {}),
            ...(preset.exposure !== undefined ? { exposure: preset.exposure } : {}),
            ...(preset.shadows ? { shadows: preset.shadows } : {}),
        });

        const Filament = this._filament;
        const em = Filament.EntityManager.get();
        const tcm = this._engine.getTransformManager();

        if (preset.exposure !== undefined) {
            this._mainCamera.setExposureDirect(Number(preset.exposure));
        }

        if (preset.key) {
            if (!this._sunLightEntity) {
                this._sunLightEntity = em.create();
                tcm.create(this._sunLightEntity);
            } else {
                this._filamentScene.remove(this._sunLightEntity);
                this._engine.getLightManager().destroy(this._sunLightEntity);
            }
            const rgb = parseColorRgb(preset.key.color ?? "#ffffff");
            const dir = preset.key.direction ?? [-0.4, -0.8, -0.4];
            const builder = new Filament.LightManager.Builder(Filament.LightManager$Type.DIRECTIONAL)
                .color(rgb)
                .intensity((preset.key.intensity ?? 1.0) * Math.PI)
                .direction(dir);
            if (preset.shadows?.enabled) {
                builder.castShadows(true).shadowOptions({
                    mapSize: preset.shadows.mapSize ?? 1024,
                    shadowCascades: 1,
                    constantBias: Math.abs(preset.shadows.bias ?? 0.001),
                    normalBias: 1.0,
                });
            }
            builder.build(this._engine, this._sunLightEntity);
            this._filamentScene.addEntity(this._sunLightEntity);
        }

        if (preset.fill) {
            if (!this._fillLightEntity) {
                this._fillLightEntity = em.create();
                tcm.create(this._fillLightEntity);
            } else {
                this._filamentScene.remove(this._fillLightEntity);
                this._engine.getLightManager().destroy(this._fillLightEntity);
            }
            const rgb = parseColorRgb(preset.fill.color ?? "#aabbcc");
            new Filament.LightManager.Builder(Filament.LightManager$Type.DIRECTIONAL)
                .color(rgb)
                .intensity((preset.fill.intensity ?? 0.3) * Math.PI)
                .direction([0.4, -0.5, 0.6])
                .build(this._engine, this._fillLightEntity);
            this._filamentScene.addEntity(this._fillLightEntity);
        }

        if (preset.environment !== undefined) {
            if (preset.environment === null) {
                this.setEnvironment(null);
            } else if (typeof this._environmentResolver !== "function" && preset.environment.asset) {
                return {
                    supported: true,
                    status: "limited",
                    unsupported: [
                        { setting: "environment.asset", reason: "No environment resolver configured." },
                        ...(preset.environment.intensity !== undefined
                            ? [{ setting: "environment.intensity", reason: "Requires resolved environment asset." }]
                            : []),
                    ],
                };
            } else {
                this.setEnvironment(preset.environment);
            }
        }

        return { supported: true, status: "supported", unsupported: [] };
    }

    async setEnvironment(spec, { opId = null } = {}) {
        if (this._disposed) return { status: "discarded" };
        this._ensureRuntimeBooted(this._canvas);
        this._envToken += 1;
        const token = this._envToken;
        const gen = this._generation;
        this._envAbort?.abort();

        if (spec === null) {
            this._environmentSpec = null;
            this._releaseActiveIbl();
            return { status: "cleared" };
        }

        this._environmentSpec = structuredClone(spec);
        this._envAbort = new AbortController();
        const signal = this._envAbort.signal;
        const recordId = opId || `env-ibl-${token}-gen${gen}`;

        let resolved = spec;
        if (spec.asset && typeof this._environmentResolver === "function") {
            try {
                resolved = await this._environmentResolver(spec.asset, { signal });
            } catch (error) {
                const aborted = signal.aborted || error?.name === "AbortError";
                this._recordAsyncOp({
                    opId: recordId,
                    kind: "environment-ibl",
                    startedGeneration: gen,
                    settledGeneration: this._generation,
                    signalAborted: aborted,
                    outcome: aborted ? "aborted" : "failed",
                    mutatedAdapterState: false,
                    reason: error?.message ?? String(error),
                });
                return { status: aborted ? "aborted" : "failed" };
            }
        }

        // Generation & token guard upon async resumption
        if (this._disposed || signal.aborted || gen !== this._generation || token !== this._envToken) {
            this._recordAsyncOp({
                opId: recordId,
                kind: "environment-ibl",
                startedGeneration: gen,
                settledGeneration: this._generation,
                signalAborted: Boolean(signal.aborted),
                outcome: "discarded",
                mutatedAdapterState: false,
                reason: "Environment load superseded by newer generation or swap.",
            });
            return { status: "discarded" };
        }

        const Filament = this._filament;
        const intensity = Number(spec.intensity ?? resolved?.intensity ?? 1.0);
        let cubemapTex = null;
        let sh27 = new Float32Array(27);

        if (resolved?.ktx1Bytes instanceof Uint8Array) {
            const bundle = new Filament.Ktx1Bundle(resolved.ktx1Bytes);
            sh27 = bundle.getSphericalHarmonics();
            cubemapTex = this._engine.createTextureFromKtx1(bundle);
            bundle.delete(); // Immediately free WASM temp wrapper
        } else if (resolved?.kind === "equirect-linear-rgb" || resolved?.kind === "equirect-linear-rgba") {
            const channels = resolved.kind === "equirect-linear-rgb" ? 3 : 4;
            sh27 = computeSh27FromEquirect({
                data: resolved.data,
                width: resolved.width,
                height: resolved.height,
                channels,
            });
            cubemapTex = new Filament.Texture.Builder()
                .width(Math.max(1, resolved.width || 16))
                .height(Math.max(1, resolved.height || 8))
                .levels(1)
                .sampler(Filament.Texture$Sampler.SAMPLER_CUBEMAP)
                .format(Filament.Texture$InternalFormat.RGBA8)
                .build(this._engine);
        } else {
            sh27[0] = 0.72; sh27[1] = 0.78; sh27[2] = 0.88;
        }

        this._releaseActiveIbl();
        this._iblCubemapTex = cubemapTex;
        this._indirectLight = new Filament.IndirectLight.Builder()
            .reflections(cubemapTex)
            .irradianceSh(3, sh27)
            .intensity(intensity)
            .build(this._engine);
        this._filamentScene.setIndirectLight(this._indirectLight);

        this._recordAsyncOp({
            opId: recordId,
            kind: "environment-ibl",
            startedGeneration: gen,
            settledGeneration: this._generation,
            signalAborted: false,
            outcome: "published",
            mutatedAdapterState: true,
        });
        return { status: "published" };
    }

    _releaseActiveIbl() {
        if (!this._engine) return;
        if (this._filamentScene) this._filamentScene.setIndirectLight(null);
        if (this._indirectLight && this._ledger.isLive("indirectLights", this._indirectLight)) {
            this._engine.destroyIndirectLight(this._indirectLight);
        }
        this._indirectLight = null;
        if (this._iblCubemapTex && this._ledger.isLive("textures", this._iblCubemapTex)) {
            this._engine.destroyTexture(this._iblCubemapTex);
        }
        this._iblCubemapTex = null;
    }

    setFog(fogSpec) {
        this._ensureRuntimeBooted(this._canvas);
        if (!fogSpec || (fogSpec.visibilityRange ?? 0) <= 0) {
            this._mainView.setFogOptions({ enabled: false });
            return true;
        }
        const visRange = Number(fogSpec.visibilityRange);
        this._mainView.setFogOptions({
            enabled: true,
            color: fogSpec.color ? [...fogSpec.color] : [0.7, 0.75, 0.82],
            distance: 0,
            density: fogSpec.fogType === "EXPONENTIAL" ? (2.0 / visRange) : (1.2 / visRange),
            maximumOpacity: 1.0,
        });
        return true;
    }

    setClipPlane(normal, constant = 0, targetPreview = null) {
        const view = targetPreview && this._previews.has(targetPreview) ? targetPreview._view : this._mainView;
        if (!view) return { supported: false, status: "limited", reason: "Adapter not mounted." };
        if (!normal) {
            view.setClipPlane(null);
            return { supported: true, status: "limited" };
        }
        view.setClipPlane([normal[0], normal[1], normal[2], constant]);
        return {
            supported: true,
            status: "limited",
            reason: "Single world/oblique portal clip plane applied.",
        };
    }

    createRenderedTexture({ width = 256, height = 256 } = {}) {
        if (this._disposed) throw new Error("FilamentRenderAdapter is disposed");
        this._ensureRuntimeBooted(this._canvas);
        const w = Math.max(1, width | 0);
        const h = Math.max(1, height | 0);
        const Filament = this._filament;
        const colorTex = new Filament.Texture.Builder()
            .width(w)
            .height(h)
            .levels(1)
            .sampler(Filament.Texture$Sampler.SAMPLER_2D)
            .format(Filament.Texture$InternalFormat.RGBA8)
            .usage(Filament.Texture$Usage.COLOR_ATTACHMENT | Filament.Texture$Usage.SAMPLEABLE)
            .build(this._engine);
        const depthTex = new Filament.Texture.Builder()
            .width(w)
            .height(h)
            .levels(1)
            .sampler(Filament.Texture$Sampler.SAMPLER_2D)
            .format(Filament.Texture$InternalFormat.DEPTH24)
            .usage(Filament.Texture$Usage.DEPTH_ATTACHMENT)
            .build(this._engine);
        const rt = new Filament.RenderTarget.Builder()
            .texture(Filament.RenderTarget$AttachmentPoint.COLOR, colorTex)
            .texture(Filament.RenderTarget$AttachmentPoint.DEPTH, depthTex)
            .build(this._engine);
        const previewView = this._engine.createView();
        previewView.setViewport([0, 0, w, h]);
        previewView.setRenderTarget(rt);
        previewView.setColorGrading(this._colorGrading);
        previewView.setScene(this._filamentScene);
        previewView.setCamera(this._mainCamera);

        const preview = {
            id: this._ledger.nextHandleId("preview"),
            width: w,
            height: h,
            update: "ALWAYS",
            texture: { id: colorTex.id, width: w, height: h, _tex: colorTex, isRenderTarget: true },
            _colorTex: colorTex,
            _depthTex: depthTex,
            _rt: rt,
            _view: previewView,
            _ownedScene: null,
            _ownedSkybox: null,
            _sceneView: null,
            _sceneRevision: 0,
            _camEnt: null,
            _cam: null,
            scene: null,
            camera: null,
        };
        this._previews.add(preview);
        return preview;
    }

    resizeRenderedTexture(preview, { width, height } = {}) {
        if (!this._engine || !this._previews.has(preview)) return false;
        const w = Math.max(1, Math.round(Number(width) || preview.width));
        const h = Math.max(1, Math.round(Number(height) || preview.height));
        if (w === preview.width && h === preview.height) return false;
        preview._colorTex.resize(this._engine, w, h);
        preview._depthTex.resize(this._engine, w, h);
        preview._rt.width = w;
        preview._rt.height = h;
        preview.width = w;
        preview.height = h;
        preview.texture.width = w;
        preview.texture.height = h;
        preview._view.setViewport([0, 0, w, h]);
        return true;
    }

    _releasePreviewScene(preview) {
        if (preview._sceneView) {
            preview._sceneView.dispose();
            preview._sceneView = null;
        }
        if (preview._ownedScene) {
            preview._view?.setScene(null);
            preview._ownedScene.setSkybox(null);
            preview._ownedScene.setIndirectLight(null);
            if (this._engine && this._ledger.isLive("scenes", preview._ownedScene)) {
                this._engine.destroyScene(preview._ownedScene);
            }
            preview._ownedScene = null;
        }
        if (preview._ownedSkybox) {
            if (this._engine && this._ledger.isLive("skyboxes", preview._ownedSkybox)) {
                this._engine.destroySkybox(preview._ownedSkybox);
            }
            preview._ownedSkybox = null;
        }
        preview._sceneRevision = 0;
    }

    bindRenderedTextureScene(preview, sceneHandle, cameraHandle) {
        if (!this._engine || !this._previews.has(preview)) return false;
        preview.scene = sceneHandle;
        preview.camera = cameraHandle;
        if (sceneHandle && sceneHandle.schema === "scene/0" && typeof sceneHandle.changes === "function") {
            this._releasePreviewScene(preview);
            const defaultSky = [0.043, 0.063, 0.114, 1.0];
            const ownedScene = this._engine.createScene();
            const ownedSkybox = new this._filament.Skybox.Builder().color(defaultSky).build(this._engine);
            ownedScene.setSkybox(ownedSkybox);
            let sceneView;
            try {
                sceneView = createFilamentSceneView(this, sceneHandle, {
                    ...this._sceneOptions,
                    targetScene: ownedScene,
                    setSkyColor: (rgba) => ownedSkybox.setColor(rgba ?? defaultSky),
                    applyInitialCamera: false,
                });
            } catch (error) {
                ownedScene.setSkybox(null);
                this._engine.destroySkybox(ownedSkybox);
                this._engine.destroyScene(ownedScene);
                throw error;
            }
            preview._ownedScene = ownedScene;
            preview._ownedSkybox = ownedSkybox;
            preview._sceneView = sceneView;
            preview._sceneRevision = sceneHandle.revision;
            preview._view.setScene(ownedScene);
        } else if (sceneHandle?.__kind === "Scene") {
            this._releasePreviewScene(preview);
            preview._view.setScene(sceneHandle);
        }
        if (cameraHandle?._filamentCamera) preview._view.setCamera(cameraHandle._filamentCamera);
        return true;
    }

    setRenderedTextureUpdate(preview, updateMode) {
        if (!this._previews.has(preview)) return false;
        if (!["ALWAYS", "NEXT_FRAME_ONLY", "NONE"].includes(updateMode)) {
            throw new TypeError("Unknown rendered texture update mode");
        }
        preview.update = updateMode;
        return true;
    }

    disposeRenderedTexture(preview) {
        if (!this._previews.delete(preview)) return false;
        this._releasePreviewScene(preview);
        if (this._engine) {
            preview._view.setRenderTarget(null);
            preview._view.setScene(null);
            preview._view.setCamera(null);
            preview._view.setColorGrading(null);
            this._engine.destroyView(preview._view);
            this._engine.destroyRenderTarget(preview._rt);
            this._engine.destroyTexture(preview._colorTex);
            this._engine.destroyTexture(preview._depthTex);
        }
        preview.scene = null;
        preview.camera = null;
        return true;
    }

    // --- Legacy `avatar-render/1` Skin Bridge ---

    bindSkin(descriptor) {
        if (this._disposed) throw new Error("FilamentRenderAdapter is disposed");
        if (descriptor?.schema !== "avatar-render/1") {
            return { supported: false, reason: "Filament bindSkin expects an explicit avatar-render/1 descriptor." };
        }
        this._ensureRuntimeBooted(this._canvas);
        const Filament = this._filament;
        const em = Filament.EntityManager.get();
        const tcm = this._engine.getTransformManager();
        const rm = this._engine.getRenderableManager();

        const rig = descriptor.rig || descriptor;
        const jointIds = rig.jointIds || [];
        const parentJointIds = rig.parentJointIds || jointIds.map(() => null);
        const bindLocalMatrices = rig.bindLocalMatrices || jointIds.map(() => [...IDENTITY_MAT4]);
        let inverseBindMatrices = rig.inverseBindMatrices;
        if (!inverseBindMatrices) {
            const ibmByJoint = new Map();
            for (const skinEntry of descriptor.skins || []) {
                (skinEntry.jointIds || []).forEach((jId, idx) => {
                    if (!ibmByJoint.has(jId) && skinEntry.inverseBindMatrices?.[idx]) {
                        ibmByJoint.set(jId, [...skinEntry.inverseBindMatrices[idx]]);
                    }
                });
            }
            inverseBindMatrices = jointIds.map((jId) => ibmByJoint.get(jId) ?? [...IDENTITY_MAT4]);
        }

        const holderEnt = em.create();
        tcm.create(holderEnt);
        const sb = new Filament.SkinningBuffer.Builder()
            .boneCount(Math.max(1, jointIds.length))
            .build(this._engine);

        const renderEntities = [];
        const vbs = [];
        const ibs = [];
        const mis = [];
        const itemRootEntities = [];
        const itemsMap = new Map();

        const buildMeshHandle = ({ pos, norm, idx, joints0, weights0, baseColor, metallic, roughness, skinned, parentEnt, localMatrix, addToScene }) => {
            const vCount = Math.floor(pos.length / 3);
            const orient = new Filament.SurfaceOrientation$Builder().vertexCount(vCount).positions(pos).normals(norm).build();
            const quats = orient.getQuats();
            orient.delete();

            const vb = new Filament.VertexBuffer.Builder()
                .vertexCount(vCount)
                .bufferCount(2)
                .attribute(Filament.VertexAttribute.POSITION, 0, Filament.VertexBuffer$AttributeType.FLOAT3)
                .attribute(Filament.VertexAttribute.TANGENTS, 1, Filament.VertexBuffer$AttributeType.SHORT4)
                .normalized(Filament.VertexAttribute.TANGENTS, true)
                .build(this._engine);
            const pw = Filament.Buffer(pos); vb.setBufferAt(this._engine, 0, pw); pw.delete();
            const tw = Filament.Buffer(quats); vb.setBufferAt(this._engine, 1, tw); tw.delete();

            const ib = new Filament.IndexBuffer.Builder()
                .indexCount(idx.length)
                .bufferType(Filament.IndexBuffer$IndexType.UINT)
                .build(this._engine);
            const iw = Filament.Buffer(idx); ib.setBuffer(this._engine, iw); iw.delete();

            const mi = this._getBaseMaterial(skinned ? "skinnedPbr" : "physicallyBased").createInstance();
            mi.setFloat4Parameter("baseColor", baseColor);
            mi.setFloatParameter("metallic", metallic);
            mi.setFloatParameter("roughness", roughness);

            const rEnt = em.create();
            const rTcm = tcm.create(rEnt);
            tcm.setParent(rTcm, tcm.getInstance(parentEnt));
            if (localMatrix) tcm.setTransform(rTcm, localMatrix);

            const builder = new Filament.RenderableManager.Builder(1)
                .boundingBox(computeBounds(pos))
                .geometry(0, Filament.RenderableManager$PrimitiveType.TRIANGLES, vb, ib, 0, idx.length)
                .material(0, mi)
                .culling(false);
            if (skinned) builder.skinning(sb, Math.max(1, jointIds.length));
            builder.build(this._engine, rEnt);

            rm.setDeformMetadata(rm.getInstance(rEnt), { baseNormals: norm, joints0, weights0 });
            if (addToScene) this._filamentScene.addEntity(rEnt);

            vbs.push(vb);
            ibs.push(ib);
            mis.push(mi);
            return rEnt;
        };

        const meshSpecsFromResourceSet = (resSet) => {
            if (!resSet?.meshes?.length) return [];
            const geomById = new Map((resSet.geometries || []).map((g) => [g.id, g]));
            const matById = new Map((resSet.materials || []).map((m) => [m.id, m]));
            return resSet.meshes.map((m) => {
                const g = geomById.get(m.geometry);
                const mat = matById.get(m.materials?.[0]);
                const pos = Float32Array.from(g?.attributes?.position?.data || [0, 0, 0, 0.1, 0, 0, 0, 0.1, 0]);
                const vCount = Math.floor(pos.length / 3);
                const norm = g?.attributes?.normal?.data
                    ? Float32Array.from(g.attributes.normal.data)
                    : new Float32Array(pos.length).fill(0.577);
                const idx = g?.index?.data
                    ? Uint32Array.from(g.index.data)
                    : Uint32Array.from({ length: vCount }, (_, i) => i);
                const joints0 = g?.attributes?.skinIndex?.data ? Uint16Array.from(g.attributes.skinIndex.data) : null;
                const weights0 = g?.attributes?.skinWeight?.data ? Float32Array.from(g.attributes.skinWeight.data) : null;
                const color = Array.isArray(mat?.color) ? mat.color : [0.75, 0.78, 0.84];
                return {
                    pos,
                    norm,
                    idx,
                    joints0,
                    weights0,
                    baseColor: [color[0], color[1], color[2], Number.isFinite(mat?.opacity) ? mat.opacity : 1],
                    metallic: Number.isFinite(mat?.metalness) ? mat.metalness : 0.1,
                    roughness: Number.isFinite(mat?.roughness) ? mat.roughness : 0.65,
                    skinned: Boolean(m.skin),
                    localMatrix: Array.isArray(m.localMatrix) && m.localMatrix.length === 16 ? m.localMatrix : null,
                    visible: m.visible !== false,
                };
            });
        };

        if (Array.isArray(descriptor.meshes) && descriptor.meshes.length > 0) {
            for (const m of descriptor.meshes) {
                const pos = Float32Array.from(m.positions || m.attributes?.POSITION || [0, 0, 0, 0.1, 0, 0, 0, 0.1, 0]);
                const vCount = Math.floor(pos.length / 3);
                const norm = m.normals || m.attributes?.NORMAL
                    ? Float32Array.from(m.normals || m.attributes.NORMAL)
                    : new Float32Array(pos.length).fill(0.577);
                const idx = m.indices ? Uint32Array.from(m.indices) : Uint32Array.from({ length: vCount }, (_, i) => i);
                const joints0 = m.joints || m.attributes?.JOINTS_0 ? Uint16Array.from(m.joints || m.attributes.JOINTS_0) : null;
                const weights0 = m.weights || m.attributes?.WEIGHTS_0 ? Float32Array.from(m.weights || m.attributes.WEIGHTS_0) : null;
                renderEntities.push(buildMeshHandle({
                    pos,
                    norm,
                    idx,
                    joints0,
                    weights0,
                    baseColor: m.baseColorFactor ?? [0.75, 0.78, 0.84, 1],
                    metallic: m.metallicFactor ?? 0.1,
                    roughness: m.roughnessFactor ?? 0.65,
                    skinned: true,
                    parentEnt: holderEnt,
                    localMatrix: null,
                    addToScene: true,
                }));
            }
        } else if (descriptor.resources?.meshes?.length) {
            for (const spec of meshSpecsFromResourceSet(descriptor.resources)) {
                renderEntities.push(buildMeshHandle({
                    ...spec,
                    parentEnt: holderEnt,
                    addToScene: spec.visible,
                }));
            }
        }

        for (const [itemId, itemResources] of Object.entries(descriptor.resources?.items || {})) {
            const itemRootEnt = em.create();
            const itemTcm = tcm.create(itemRootEnt);
            tcm.setParent(itemTcm, tcm.getInstance(holderEnt));
            tcm.setTransform(itemTcm, IDENTITY_MAT4);
            itemRootEntities.push(itemRootEnt);
            const itemRenderEnts = [];
            for (const spec of meshSpecsFromResourceSet(itemResources)) {
                itemRenderEnts.push(buildMeshHandle({
                    ...spec,
                    skinned: false,
                    parentEnt: itemRootEnt,
                    addToScene: false,
                }));
            }
            itemsMap.set(itemId, {
                itemId,
                rootEnt: itemRootEnt,
                renderEntities: itemRenderEnts,
                localMatrix: [...IDENTITY_MAT4],
                worldMatrix: [...IDENTITY_MAT4],
                visible: false,
                role: null,
                bone: null,
                hanimSite: null,
            });
        }

        const skelState = { jointIds, parentJointIds, bindLocalMatrices, inverseBindMatrices, roleMap: rig.roleMap || {} };
        const jointWorldByRole = new Map();
        const rootHandle = { visible: true, userData: {} };

        const binding = {
            supported: true,
            explicit: true,
            root: rootHandle,
            items: itemsMap,
            _holderEnt: holderEnt,
            _sb: sb,
            _renderEntities: renderEntities,
            _itemRootEntities: itemRootEntities,
            _items: itemsMap,
            _vbs: vbs,
            _ibs: ibs,
            _mis: mis,
            _skelState: skelState,
            _jointWorldByRole: jointWorldByRole,
            getItemWorldMatrix: (itemId) => {
                const rec = itemsMap.get(itemId);
                return rec && rec.visible ? [...rec.worldMatrix] : null;
            },
            visibleItemIds: () => [...itemsMap.values()].filter((rec) => rec.visible).map((rec) => rec.itemId).sort(),
            _setVisible: (vis) => {
                rootHandle.visible = vis;
                for (const rEnt of renderEntities) {
                    if (vis) this._filamentScene.addEntity(rEnt);
                    else this._filamentScene.remove(rEnt);
                }
                for (const rec of itemsMap.values()) {
                    for (const rEnt of rec.renderEntities) {
                        if (vis && rec.visible) this._filamentScene.addEntity(rEnt);
                        else this._filamentScene.remove(rEnt);
                    }
                }
            },
            dispose: () => {
                for (const rec of itemsMap.values()) {
                    for (const rEnt of rec.renderEntities) {
                        this._filamentScene.remove(rEnt);
                        this._engine.destroyEntity(rEnt);
                        em.destroy(rEnt);
                    }
                    this._filamentScene.remove(rec.rootEnt);
                    this._engine.destroyEntity(rec.rootEnt);
                    em.destroy(rec.rootEnt);
                }
                itemsMap.clear();
                for (const rEnt of renderEntities) {
                    this._filamentScene.remove(rEnt);
                    this._engine.destroyEntity(rEnt);
                    em.destroy(rEnt);
                }
                this._filamentScene.remove(holderEnt);
                this._engine.destroyEntity(holderEnt);
                em.destroy(holderEnt);
                for (const mi of mis) this._engine.destroyMaterialInstance(mi);
                for (const ib of ibs) this._engine.destroyIndexBuffer(ib);
                for (const vb of vbs) this._engine.destroyVertexBuffer(vb);
                this._engine.destroySkinningBuffer(sb);
                return true;
            },
        };
        this._skins.add(binding);
        return binding;
    }

    setSkinPose(binding, pose) {
        if (this._disposed) throw new Error("FilamentRenderAdapter is disposed");
        if (!this._skins.has(binding)) throw new Error("Skin binding is retired or belongs to another adapter");
        const attachments = Array.isArray(pose?.attachments) ? pose.attachments : [];
        if (attachments.length > 0) {
            const seen = new Set();
            for (const spec of attachments) {
                if (!spec || typeof spec.itemId !== "string" || seen.has(spec.itemId)) {
                    throw new TypeError("Invalid or duplicate attachment itemId in skin pose");
                }
                seen.add(spec.itemId);
                if (binding._items.size > 0 && !binding._items.has(spec.itemId)) {
                    throw new TypeError(`Unknown attachment itemId ${spec.itemId} for bound avatar`);
                }
                if (spec.frame !== "avatar-holder" || spec.units !== "metres" || spec.matrixOrder !== "column-major") {
                    throw new TypeError(`Invalid attachment convention for ${spec.itemId}`);
                }
                if (!Array.isArray(spec.itemMatrix) || spec.itemMatrix.length !== 16 || !spec.itemMatrix.every(Number.isFinite)
                    || !Array.isArray(spec.parentMatrix) || spec.parentMatrix.length !== 16 || !spec.parentMatrix.every(Number.isFinite)) {
                    throw new RangeError(`Attachment ${spec.itemId} contains non-finite matrix values`);
                }
            }
        }
        const { rootMatrix, holderGlobals, paletteF32 } = evaluateSkinningPalette(binding._skelState, pose);
        if (!paletteF32.every(Number.isFinite) || !rootMatrix.every(Number.isFinite)) {
            throw new RangeError("Skin pose contains non-finite matrix values");
        }
        const tcm = this._engine.getTransformManager();
        tcm.setTransform(tcm.getInstance(binding._holderEnt), rootMatrix);
        binding._sb.setBonesFromMatrices(this._engine, paletteF32, 0);
        binding._jointWorldByRole.clear();
        const idxById = new Map(binding._skelState.jointIds.map((id, i) => [id, i]));
        for (const [role, jId] of Object.entries(binding._skelState.roleMap)) {
            const jIdx = idxById.get(jId);
            if (jIdx !== undefined && holderGlobals[jIdx]) {
                binding._jointWorldByRole.set(role, multiplyMat4(rootMatrix, holderGlobals[jIdx]));
            }
        }
        for (const rec of binding._items.values()) {
            rec.visible = false;
            for (const rEnt of rec.renderEntities) this._filamentScene.remove(rEnt);
        }
        for (const spec of attachments) {
            const rec = binding._items.get(spec.itemId);
            if (!rec) continue;
            rec.localMatrix = [...spec.itemMatrix];
            rec.worldMatrix = multiplyMat4(rootMatrix, spec.itemMatrix);
            rec.visible = true;
            rec.role = spec.role ?? null;
            rec.bone = spec.bone ?? null;
            rec.hanimSite = spec.hanimSite ? { ...spec.hanimSite } : null;
            tcm.setTransform(tcm.getInstance(rec.rootEnt), spec.itemMatrix);
            if (binding.root.visible) {
                for (const rEnt of rec.renderEntities) this._filamentScene.addEntity(rEnt);
            }
        }
        return true;
    }

    disposeSkin(binding) {
        if (!this._skins.delete(binding)) return false;
        return binding.dispose();
    }

    // --- Revision 1 Imperative Construction Surface (`RENDER_ADAPTER_METHODS`) ---

    createPerspectiveCamera({ fov = 50, aspect = 16 / 9, near = 0.1, far = 1000 } = {}) {
        this._ensureRuntimeBooted(this._canvas);
        const em = this._filament.EntityManager.get();
        const ent = em.create();
        this._engine.getTransformManager().create(ent);
        this._proceduralHandles.entities.add(ent);
        const cam = this._engine.createCamera(ent);
        cam.setProjectionFov(fov, aspect, near, far, this._filament.Camera$Fov.VERTICAL);
        return {
            kind: "filament-camera",
            fov,
            aspect,
            near,
            far,
            position: [0, 0, 0],
            quaternion: [0, 0, 0, 1],
            userData: {},
            _entity: ent,
            _filamentCamera: cam,
            updateProjectionMatrix() {
                cam.setProjectionFov(this.fov, this.aspect, this.near, this.far, 0);
            },
        };
    }

    setCameraPose(camera, { position, lookAt } = {}) {
        const targetCam = camera?._filamentCamera || this._mainCamera;
        if (!targetCam) return;
        const pos = position ? [...position] : (camera?.position ?? this._cameraState.position);
        if (camera) camera.position = [...pos];
        if (lookAt) {
            const mat = makeLookAtCameraMatrix(pos, lookAt, [0, 1, 0]);
            targetCam.setModelMatrix(mat);
            const dec = decomposeTRS(mat);
            if (camera) camera.quaternion = dec.quaternion;
            if (targetCam === this._mainCamera) {
                this._cameraState.position = dec.translation;
                this._cameraState.quaternion = dec.quaternion;
            }
        } else {
            const quat = camera?.quaternion ?? this._cameraState.quaternion;
            targetCam.setModelMatrix(composeTRS(pos, quat, [1, 1, 1]));
            if (targetCam === this._mainCamera) this._cameraState.position = [...pos];
        }
    }

    worldToScreen(cameraOrWorldPos, maybeWorldPos) {
        if (!this._width || !this._height) return null;
        this._ensureRuntimeBooted(this._canvas);
        const isOneArg = Array.isArray(cameraOrWorldPos) && maybeWorldPos === undefined;
        const worldPos = isOneArg ? cameraOrWorldPos : maybeWorldPos;
        const cam = (!isOneArg && cameraOrWorldPos?._filamentCamera) ? cameraOrWorldPos._filamentCamera : this._mainCamera;
        if (!cam || !worldPos) return null;
        return projectWorldToScreen(
            worldPos,
            Array.from(cam.getViewMatrix()),
            Array.from(cam.getProjectionMatrix()),
            this._width,
            this._height,
        );
    }

    cameraDistanceTo(cameraOrWorldPos, maybeWorldPos) {
        const isOneArg = Array.isArray(cameraOrWorldPos) && maybeWorldPos === undefined;
        const worldPos = isOneArg ? cameraOrWorldPos : maybeWorldPos;
        const camPos = (!isOneArg && Array.isArray(cameraOrWorldPos?.position))
            ? cameraOrWorldPos.position
            : this._cameraState.position;
        return Math.hypot(
            worldPos[0] - camPos[0],
            worldPos[1] - camPos[1],
            worldPos[2] - camPos[2],
        );
    }

    createGroup(name = "") {
        this._ensureRuntimeBooted(this._canvas);
        const ent = this._filament.EntityManager.get().create();
        this._engine.getTransformManager().create(ent);
        this._proceduralHandles.entities.add(ent);
        return {
            kind: "filament-node",
            name,
            position: [0, 0, 0],
            rotation: { x: 0, y: 0, z: 0 },
            quaternion: [0, 0, 0, 1],
            scale: [1, 1, 1],
            visible: true,
            children: [],
            parent: null,
            userData: {},
            _entity: ent,
        };
    }

    createInlineAsset(url, options = {}) {
        const node = this.createGroup(`inline:${url}`);
        const gen = this._generation;
        const opId = `inline-${url}-${gen}`;
        if (typeof options.loadGltf !== "function") {
            throw new Error("FilamentRenderAdapter.createInlineAsset: options.loadGltf is required");
        }
        const ready = Promise.resolve()
            .then(() => options.loadGltf(url))
            .then((loaded) => {
                if (options.signal?.aborted || this._disposed || gen !== this._generation) {
                    this._recordAsyncOp({
                        opId,
                        kind: "inline-asset",
                        startedGeneration: gen,
                        settledGeneration: this._generation,
                        signalAborted: true,
                        outcome: "discarded",
                        mutatedAdapterState: false,
                        reason: "Inline asset superseded before attachment.",
                    });
                    const err = new Error("Asset load superseded");
                    err.name = "AbortError";
                    throw err;
                }
                if (!loaded) throw new Error("loader returned no asset");
                node.children.push(loaded);
                this._recordAsyncOp({
                    opId,
                    kind: "inline-asset",
                    startedGeneration: gen,
                    settledGeneration: this._generation,
                    signalAborted: false,
                    outcome: "published",
                    mutatedAdapterState: true,
                });
                return node;
            });
        return { node, ready };
    }

    createColor(value) {
        return Object.freeze({ kind: "filament-color", rgb: parseColorRgb(value) });
    }

    multiplyColorScalar(color, scalar) {
        const rgb = parseColorRgb(color);
        return Object.freeze({ kind: "filament-color", rgb: [rgb[0] * scalar, rgb[1] * scalar, rgb[2] * scalar] });
    }

    colorToHexString(color) {
        return rgbToHex6(parseColorRgb(color));
    }

    createGeometry(desc) {
        this._ensureRuntimeBooted(this._canvas);
        const Filament = this._filament;
        const built = buildParametricGeometry(desc);
        const vCount = Math.floor(built.positions.length / 3);
        const orient = new Filament.SurfaceOrientation$Builder()
            .vertexCount(vCount)
            .positions(built.positions)
            .normals(built.normals)
            .build();
        const quats = orient.getQuats();
        orient.delete();

        const hasUv = Boolean(built.uvs && built.uvs.length >= vCount * 2);
        const vb = new Filament.VertexBuffer.Builder()
            .vertexCount(vCount)
            .bufferCount(hasUv ? 3 : 2)
            .attribute(Filament.VertexAttribute.POSITION, 0, Filament.VertexBuffer$AttributeType.FLOAT3)
            .attribute(Filament.VertexAttribute.TANGENTS, 1, Filament.VertexBuffer$AttributeType.SHORT4)
            .normalized(Filament.VertexAttribute.TANGENTS, true)
            .build(this._engine);
        const pw = Filament.Buffer(built.positions); vb.setBufferAt(this._engine, 0, pw); pw.delete();
        const tw = Filament.Buffer(quats); vb.setBufferAt(this._engine, 1, tw); tw.delete();
        if (hasUv) {
            const uw = Filament.Buffer(built.uvs); vb.setBufferAt(this._engine, 2, uw); uw.delete();
        }

        const ib = new Filament.IndexBuffer.Builder()
            .indexCount(built.indices.length)
            .bufferType(Filament.IndexBuffer$IndexType.UINT)
            .build(this._engine);
        const iw = Filament.Buffer(built.indices); ib.setBuffer(this._engine, iw); iw.delete();

        this._proceduralHandles.vbs.add(vb);
        this._proceduralHandles.ibs.add(ib);

        return {
            kind: "filament-geometry",
            positions: built.positions,
            normals: built.normals,
            indices: built.indices,
            mode: built.mode,
            bounds: computeBounds(built.positions),
            _vb: vb,
            _ib: ib,
            disposed: false,
        };
    }

    createMaterial(desc = {}) {
        this._ensureRuntimeBooted(this._canvas);
        const rgb = parseColorRgb(desc.color ?? 0xffffff);
        const opacity = desc.opacity ?? 1.0;
        const isUnlit = desc.type === "basic" || desc.type === "line" || desc.type === "sprite";
        const isBlend = Boolean(desc.transparent || opacity < 1);
        const matName = isUnlit
            ? (isBlend ? "unlitBlend" : "unlitOpaque")
            : (isBlend ? "physicallyBasedBlend" : "physicallyBased");
        const mi = this._getBaseMaterial(matName).createInstance();
        mi.setFloat4Parameter("baseColor", [rgb[0], rgb[1], rgb[2], opacity]);
        if (!isUnlit) {
            mi.setFloatParameter("metallic", desc.metalness ?? 0.0);
            mi.setFloatParameter("roughness", desc.roughness ?? 0.8);
            if (desc.emissive !== undefined) {
                const emRgb = parseColorRgb(desc.emissive);
                const mul = desc.emissiveIntensity ?? 1.0;
                mi.setFloat3Parameter("emissive", [emRgb[0] * mul, emRgb[1] * mul, emRgb[2] * mul]);
            }
        }
        mi.setDoubleSided(desc.side === "double");
        if (desc.map?._tex) {
            const samp = new this._filament.TextureSampler(
                this._filament.MinFilter.LINEAR,
                this._filament.MagFilter.LINEAR,
                this._filament.WrapMode.CLAMP_TO_EDGE,
            );
            mi.setTextureParameter("baseColorMap", desc.map._tex, samp);
        }
        if (isUnlit) {
            if (desc.projective) {
                mi.setIntParameter("projectiveUv", 1);
                mi.setFloat4Parameter("projectiveViewport", desc.projectiveViewport ?? [0, 0, 1, 1]);
            }
            if (desc.map?.isRenderTarget || desc.preEncodedSrgb) {
                mi.setIntParameter("preEncodedSrgb", 1);
            }
        }
        this._proceduralHandles.mis.add(mi);
        return { kind: "filament-material", color: rgb, opacity, _mi: mi, disposed: false };
    }

    createMesh(geometry, material) {
        const node = this.createGroup();
        node.geometry = geometry;
        node.material = material;
        const primType = geometry.mode === 1
            ? this._filament.RenderableManager$PrimitiveType.LINES
            : geometry.mode === 3
                ? this._filament.RenderableManager$PrimitiveType.LINE_STRIP
                : this._filament.RenderableManager$PrimitiveType.TRIANGLES;
        new this._filament.RenderableManager.Builder(1)
            .boundingBox(geometry.bounds)
            .geometry(0, primType, geometry._vb, geometry._ib, 0, geometry._ib.indexCount)
            .material(0, material._mi)
            .build(this._engine, node._entity);
        return node;
    }

    setGeometry(mesh, geometry) {
        mesh.geometry = geometry;
        const rm = this._engine.getRenderableManager();
        const inst = rm.getInstance(mesh._entity);
        if (inst) {
            rm.setGeometryAt(inst, 0, this._filament.RenderableManager$PrimitiveType.TRIANGLES, geometry._vb, geometry._ib, 0, geometry._ib.indexCount);
            rm.setAxisAlignedBoundingBox(inst, geometry.bounds);
        }
    }

    createLineSegments(geometry, material) {
        return this.createMesh({ ...geometry, mode: 1 }, material);
    }

    createLine(geometry, material) {
        return this.createMesh({ ...geometry, mode: 3 }, material);
    }

    createCanvasTexture(canvas, options = {}) {
        this._ensureRuntimeBooted(this._canvas);
        const Filament = this._filament;
        const w = Math.max(1, canvas?.width || 64);
        const h = Math.max(1, canvas?.height || 64);
        const tex = new Filament.Texture.Builder()
            .width(w)
            .height(h)
            .levels(1)
            .sampler(Filament.Texture$Sampler.SAMPLER_2D)
            .format(Filament.Texture$InternalFormat.SRGB8_A8)
            .usage(Filament.Texture$Usage.DEFAULT)
            .build(this._engine);

        const upload = () => {
            if (!this._ledger.isLive("textures", tex)) return;
            tex.setImage(this._engine, 0, canvas);
        };
        upload();
        this._proceduralHandles.textures.add(tex);
        return {
            kind: "filament-canvas-texture",
            id: tex.id,
            linearFilter: Boolean(options.linearFilter),
            _tex: tex,
            update: upload,
            dispose: () => {
                if (this._proceduralHandles.textures.delete(tex) && this._ledger.isLive("textures", tex)) {
                    this._engine.destroyTexture(tex);
                }
            },
        };
    }

    createSprite(material) {
        const quad = this.createGeometry({ type: "plane", width: 1, height: 1 });
        return this.createMesh(quad, material);
    }

    createGridHelper({ size = 10, divisions = 10, colorGrid = 0x444444, transparent = false, opacity = 1 } = {}) {
        const step = size / Math.max(1, divisions);
        const half = size * 0.5;
        const pts = [];
        for (let i = 0; i <= divisions; i++) {
            const p = -half + i * step;
            pts.push([-half, 0, p], [half, 0, p], [p, 0, -half], [p, 0, half]);
        }
        const geom = this.createGeometry({ type: "points", points: pts });
        const mat = this.createMaterial({ type: "line", color: colorGrid, transparent, opacity });
        return this.createLineSegments(geom, mat);
    }

    createAmbientLight({ color = 0xffffff, intensity = 0.5 } = {}) {
        const node = this.createGroup("ambient-light");
        node._ambient = { rgb: parseColorRgb(color), intensity };
        return node;
    }

    createDirectionalLight({ color = 0xffffff, intensity = 1, position = [0, 5, 5] } = {}) {
        const node = this.createGroup("directional-light");
        node.position = [...position];
        new this._filament.LightManager.Builder(this._filament.LightManager$Type.DIRECTIONAL)
            .color(parseColorRgb(color))
            .intensity(intensity * Math.PI)
            .direction([-position[0], -position[1] || -1, -position[2]])
            .build(this._engine, node._entity);
        return node;
    }

    add(parent, child) {
        if (!parent || !child) return;
        parent.children = parent.children || [];
        if (!parent.children.includes(child)) parent.children.push(child);
        child.parent = parent;
        if (parent._entity && child._entity) {
            const tcm = this._engine.getTransformManager();
            tcm.setParent(tcm.getInstance(child._entity), tcm.getInstance(parent._entity));
        }
        if (child._entity && (parent === this._sceneRootHandle || parent._inScene)) {
            this._markSubtreeInScene(child, true);
        }
    }

    remove(parent, child) {
        if (!parent || !child) return;
        const idx = parent.children ? parent.children.indexOf(child) : -1;
        if (idx >= 0) parent.children.splice(idx, 1);
        child.parent = null;
        if (child._entity) {
            this._markSubtreeInScene(child, false);
        }
    }

    _markSubtreeInScene(node, inScene) {
        node._inScene = inScene;
        if (node._entity) {
            if (inScene && node.visible !== false) this._filamentScene.addEntity(node._entity);
            else this._filamentScene.remove(node._entity);
        }
        for (const c of node.children || []) this._markSubtreeInScene(c, inScene);
    }

    setName(node, name) { if (node) node.name = name; }

    setPosition(node, x, y, z) {
        if (!node) return;
        node.position = [x, y, z];
        this._syncProceduralTransform(node);
    }

    setRotationAxis(node, axis, radians) {
        if (!node) return;
        const half = radians * 0.5;
        const s = Math.sin(half), c = Math.cos(half);
        node.quaternion = axis === "x" ? [s, 0, 0, c] : axis === "y" ? [0, s, 0, c] : [0, 0, s, c];
        this._syncProceduralTransform(node);
    }

    setLocalMatrix(node, matrix16) {
        if (!node?._entity || !this._engine) return;
        const tcm = this._engine.getTransformManager();
        tcm.setTransform(tcm.getInstance(node._entity), matrix16);
    }

    setScaleScalar(node, scale) {
        if (!node) return;
        node.scale = [scale, scale, scale];
        this._syncProceduralTransform(node);
    }

    _syncProceduralTransform(node) {
        if (!node?._entity || !this._engine) return;
        const mat = composeTRS(node.position || [0, 0, 0], node.quaternion || [0, 0, 0, 1], node.scale || [1, 1, 1]);
        const tcm = this._engine.getTransformManager();
        tcm.setTransform(tcm.getInstance(node._entity), mat);
    }

    setVisible(node, visible) {
        if (!node) return;
        node.visible = Boolean(visible);
        if (node._entity && this._filamentScene) {
            if (node.visible && node._inScene) this._filamentScene.addEntity(node._entity);
            else this._filamentScene.remove(node._entity);
        }
    }

    setUserData(node, key, value) {
        if (!node) return;
        node.userData = node.userData || {};
        node.userData[key] = value;
    }

    setMaterialProperty(material, key, value) {
        if (!material?._mi) return;
        if (key === "color") {
            const rgb = parseColorRgb(value);
            material.color = rgb;
            material._mi.setFloat4Parameter("baseColor", [rgb[0], rgb[1], rgb[2], material.opacity ?? 1]);
        } else if (key === "opacity") {
            material.opacity = Number(value);
            const rgb = material.color ?? [1, 1, 1];
            material._mi.setFloat4Parameter("baseColor", [rgb[0], rgb[1], rgb[2], material.opacity]);
        } else if (key === "projectiveViewport" && Array.isArray(value) && value.length === 4) {
            material._mi.setFloat4Parameter("projectiveViewport", value);
        }
    }

    recolorSubtreeMaterials(node, hexColor) {
        if (!node) return;
        if (node.material) this.setMaterialProperty(node.material, "color", hexColor);
        for (const c of node.children || []) this.recolorSubtreeMaterials(c, hexColor);
    }

    disposeGeometry(geometry) {
        if (!geometry || geometry.disposed) return;
        geometry.disposed = true;
        if (this._proceduralHandles.vbs.delete(geometry._vb)) this._engine.destroyVertexBuffer(geometry._vb);
        if (this._proceduralHandles.ibs.delete(geometry._ib)) this._engine.destroyIndexBuffer(geometry._ib);
    }

    disposeMaterial(material) {
        if (!material || material.disposed) return;
        material.disposed = true;
        if (this._proceduralHandles.mis.delete(material._mi)) this._engine.destroyMaterialInstance(material._mi);
    }

    disposeNode(node) {
        if (!node) return;
        if (node.geometry) this.disposeGeometry(node.geometry);
        if (node.material) this.disposeMaterial(node.material);
        for (const c of [...(node.children || [])]) this.disposeNode(c);
        if (node._entity && this._proceduralHandles.entities.delete(node._entity)) {
            this._filamentScene?.remove(node._entity);
            this._engine.destroyEntity(node._entity);
            this._filament.EntityManager.get().destroy(node._entity);
        }
    }

    // --- WebGL2 Context Loss & Deterministic Recovery (FILAMENT-RENDERER-SPEC-V0 section 5.4) ---

    _handleContextLost(event) {
        let prevented = false;
        if (typeof event?.preventDefault === "function") {
            event.preventDefault();
            prevented = true;
        }
        this._contextLost = true;
        this._contextState = "lost";
        this._generation += 1;
        this._envAbort?.abort();
        this._bootAbort?.abort();
        if (this._raf != null && typeof globalThis.cancelAnimationFrame === "function") {
            globalThis.cancelAnimationFrame(this._raf);
            this._raf = null;
        }

        // Release JS references to dead GL-backed wrappers without calling GL-mutating destructors
        this._view = null;
        this._seen = 0;
        this._previews.clear();
        this._skins.clear();
        this._proceduralHandles.entities.clear();
        this._proceduralHandles.vbs.clear();
        this._proceduralHandles.ibs.clear();
        this._proceduralHandles.mis.clear();
        this._proceduralHandles.textures.clear();
        this._baseMaterials.clear();
        this._engine = null;
        this._swapChain = null;
        this._renderer = null;
        this._filamentScene = null;
        this._mainView = null;
        this._mainCamera = null;
        this._mainCameraEntity = null;
        this._colorGrading = null;
        this._skybox = null;
        this._indirectLight = null;
        this._iblCubemapTex = null;
        this._sunLightEntity = null;
        this._fillLightEntity = null;

        this._ledger.discardDeadContextHandles();

        this._contextEvents.push({
            event: "webglcontextlost",
            preventDefaultCalled: prevented,
            beginFrameHalted: true,
            rebuiltFromSceneRevision: null,
        });
    }

    _handleContextRestored() {
        if (this._disposed) return;
        const gen = this._generation;
        this._ensureRuntimeBooted(this._canvas);
        this._contextLost = false;
        this._contextState = "restored";

        let rebuiltRev = 0;
        if (this._attached) {
            const savedCam = { ...this._cameraState };
            this._seen = 0; // Force full rebuild from scene.changes(0) === "all"
            rebuiltRev = this.syncScene();
            this.setCameraRig(savedCam);
        }
        if (this._lightingPreset) this.setLighting(this._lightingPreset);
        if (this._environmentSpec) this.setEnvironment(this._environmentSpec);

        this._contextEvents.push({
            event: "webglcontextrestored",
            preventDefaultCalled: false,
            beginFrameHalted: false,
            rebuiltFromSceneRevision: rebuiltRev,
        });
        this._recordAsyncOp({
            opId: `context-restore-${gen}`,
            kind: "context-restore",
            startedGeneration: gen,
            settledGeneration: this._generation,
            signalAborted: false,
            outcome: "published",
            mutatedAdapterState: true,
        });
    }

    simulateContextLoss() {
        let prevented = false;
        this._handleContextLost({ preventDefault() { prevented = true; } });
        return prevented;
    }

    simulateContextRestore() {
        this._handleContextRestored();
    }

    // --- 11-Step Reverse-Dependency C++/WASM & WebGL2 Disposal (FILAMENT-RENDERER-SPEC-V0 section 5.3) ---

    dispose() {
        if (this._disposed) return;

        // Step 1: Increment _generation, abort AbortControllers, remove listeners, halt renderFrame
        this._disposed = true;
        this._mounted = false;
        this._generation += 1;
        this._bootAbort?.abort();
        this._envAbort?.abort();
        if (this._raf != null && typeof globalThis.cancelAnimationFrame === "function") {
            globalThis.cancelAnimationFrame(this._raf);
            this._raf = null;
        }
        this._frameCallbacks = [];
        if (this._canvas?.removeEventListener) {
            this._canvas.removeEventListener("webglcontextlost", this._onContextLost, false);
            this._canvas.removeEventListener("webglcontextrestored", this._onContextRestored, false);
        }

        // Detach Scene view & skins first (destroys scene-owned entities, VBs, IBs, SkinningBuffers, MorphTargetBuffers, MIs, Textures)
        const view = this._view;
        this._view = null;
        this._attached = null;
        this._seen = 0;
        view?.dispose();
        for (const skin of [...this._skins]) this.disposeSkin(skin);
        this._ledger.setDetachSceneCompleted(true);

        if (this._engine && this._filament) {
            const em = this._filament.EntityManager.get();

            // Dispose offscreen portal preview Views & RenderTargets
            for (const preview of [...this._previews]) this.disposeRenderedTexture(preview);

            // Step 2: Detach skybox, indirectLight, colorGrading from Views & Scene
            if (this._mainView) {
                this._mainView.setColorGrading(null);
                this._mainView.setScene(null);
                this._mainView.setCamera(null);
            }
            if (this._filamentScene) {
                this._filamentScene.setSkybox(null);
                this._filamentScene.setIndirectLight(null);
            }

            // Step 3 & 4: Remove remaining entities from Filament.Scene and destroy component attachments + Entities
            const adapterEntities = [
                this._sunLightEntity,
                this._fillLightEntity,
                this._mainCameraEntity,
                ...this._proceduralHandles.entities,
            ].filter(Boolean);
            if (this._filamentScene && adapterEntities.length > 0) {
                this._filamentScene.removeEntities(adapterEntities);
            }
            for (const ent of adapterEntities) {
                this._engine.destroyEntity(ent);
                em.destroy(ent);
            }
            this._sunLightEntity = null;
            this._fillLightEntity = null;
            this._mainCameraEntity = null;
            this._mainCamera = null;
            this._proceduralHandles.entities.clear();

            // Step 5: Destroy remaining MaterialInstances
            for (const mi of [...this._proceduralHandles.mis]) {
                this._engine.destroyMaterialInstance(mi);
            }
            this._proceduralHandles.mis.clear();

            // Step 6: Destroy remaining VertexBuffers & IndexBuffers
            for (const ib of [...this._proceduralHandles.ibs]) {
                this._engine.destroyIndexBuffer(ib);
            }
            this._proceduralHandles.ibs.clear();
            for (const vb of [...this._proceduralHandles.vbs]) {
                this._engine.destroyVertexBuffer(vb);
            }
            this._proceduralHandles.vbs.clear();

            // Step 7: Destroy remaining Textures, IndirectLight, Skybox, RenderTargets, ColorGrading
            for (const tex of [...this._proceduralHandles.textures]) {
                if (this._ledger.isLive("textures", tex)) this._engine.destroyTexture(tex);
            }
            this._proceduralHandles.textures.clear();
            this._releaseActiveIbl();
            if (this._skybox && this._ledger.isLive("skyboxes", this._skybox)) {
                this._engine.destroySkybox(this._skybox);
            }
            this._skybox = null;
            if (this._colorGrading && this._ledger.isLive("colorGradings", this._colorGrading)) {
                this._engine.destroyColorGrading(this._colorGrading);
            }
            this._colorGrading = null;

            // Step 8: Destroy Views, Scene, Renderer, SwapChain
            if (this._mainView) this._engine.destroyView(this._mainView);
            this._mainView = null;
            if (this._filamentScene) this._engine.destroyScene(this._filamentScene);
            this._filamentScene = null;
            if (this._renderer) this._engine.destroyRenderer(this._renderer);
            this._renderer = null;
            if (this._swapChain) this._engine.destroySwapChain(this._swapChain);
            this._swapChain = null;

            // Step 9: Destroy base .filamat Material templates
            for (const mat of this._baseMaterials.values()) {
                this._engine.destroyMaterial(mat);
            }
            this._baseMaterials.clear();

            // Step 10: Verify wasmTempBuffers.live === 0, then Filament.Engine.destroy(engine)
            if (this._ledger.liveCount("wasmTempBuffers") !== 0) {
                throw new Error(
                    `Filament disposal fault: ${this._ledger.liveCount("wasmTempBuffers")} transient WASM buffers still live`,
                );
            }
            this._filament.Engine.destroy(this._engine);
            this._engine = null;
        }

        // Step 11: Remove owned <canvas> from containerEl and mark disposed
        if (this._canvas?.parentNode?.removeChild) {
            this._canvas.parentNode.removeChild(this._canvas);
        }
        this._ledger.setCanvasAttached(false);
        this._canvas = null;
        this._mountEl = null;
        this._contextState = "released";
    }

    /** Exports a plain JSON snapshot conforming to `filament-adapter-state/1` (`filament-adapter/1`). */
    exportAdapterState({ parityComparison = null, swapTrace = null } = {}) {
        const verifiedMaterials = this._verifiedMaterials.length > 0
            ? this._verifiedMaterials.map((m) => ({ ...m }))
            : Array.from(createMaterialPackageSuite(this._engineMaterialVersion, 1).values())
                .slice(0, 5)
                .map((pkg) => verifyFilamatPackage({
                    name: pkg.name,
                    path: pkg.path,
                    bytes: pkg.bytes,
                    expectedSha256: pkg.sha256,
                    engineMaterialVersion: this._engineMaterialVersion,
                }));

        const doc = {
            schema: "filament-adapter-state/1",
            adapterContract: "filament-adapter/1",
            renderAdapterContract: "render-adapter/1",
            sceneContract: "scene/0",
            avatarContract: "scene-avatar/1",
            registryEntry: {
                kind: FilamentRenderAdapter.info.kind,
                aliases: [...FilamentRenderAdapter.info.aliases],
                label: FilamentRenderAdapter.info.label,
                engine: FilamentRenderAdapter.info.engine,
                version: this._filamentVersion,
                licence: FilamentRenderAdapter.info.licence,
                source: `https://github.com/google/filament/releases/tag/v${this._filamentVersion}`,
                boot: FilamentRenderAdapter.info.boot,
            },
            wasmBundle: createDefaultWasmBundleManifest({
                filamentVersion: this._filamentVersion,
                engineMaterialVersion: this._engineMaterialVersion,
                backend: "webgl2",
                verifiedMaterials,
            }),
            capabilities: this.getCapabilities(),
            lifecycle: {
                activeGeneration: this._generation,
                mounted: this._mounted,
                readyResolved: this._readyResolved,
                disposed: this._disposed,
                contextState: this._contextState,
                ...(this._contextEvents.length > 0 ? { contextEvents: structuredClone(this._contextEvents) } : {}),
                attachedSceneRevision: this._attached ? this._seen : null,
                worldRebuilds: this._worldRebuilds,
                inPlaceSyncLog: structuredClone(this._inPlaceSyncLog),
                asyncOperations: structuredClone(this._asyncOperations),
            },
            notDrawn: structuredClone(this._view ? this._view.notDrawn : this._sceneRootHandle.userData.notDrawn),
            ...(this._pickQueries.length > 0 ? { pickQueries: structuredClone(this._pickQueries) } : {}),
            resourceLedger: this._ledger.snapshot(),
            ...((swapTrace || this._swapTrace.length > 0)
                ? { swapTrace: structuredClone(swapTrace || this._swapTrace) }
                : {}),
            ...(parityComparison ? { parityComparison: structuredClone(parityComparison) } : {}),
        };
        return doc;
    }
}
