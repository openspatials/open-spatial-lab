// The Three.js module's view of a Scene (docs/engine/SCENE-CONTRACT-V0.md, sections 5 and 18; LAYERS-CONTRACT-V0.md,
// sections 3, 5, 6 and 8). It builds Three objects from Scene data only, never writes the Scene and keeps no world
// state: everything here can be rebuilt from revision 0. It imports no reader.
// Every content layer (`world`, `overlay`, `application`, `extension`, `debug`) builds into its own isolated
// `THREE.Group` in `layerGroups` so `show`, `hide`, `addLayer`, and `removeLayer` update in place with zero unintended
// world rebuilds and deterministic active-environment handoff.

import {
    readSceneRtcFrame,
    resolveActiveEnvironment,
    resolveActiveNavigation,
    resolveArrivalCamera,
} from "../../scene/scene.mjs";
import {
    applyModularGeometryUpdate,
    applyModularSkinBind,
    applyModularTriangleMasks,
    bindModularSkin,
    bindSplatAvatar,
    setModularSkinPose,
    setSplatAvatarPose,
} from "./avatar-representations.mjs";
import { buildSplatField } from "./splat-field.mjs";

const isScene = (value) => value && typeof value === "object" && value.schema === "scene/0" && typeof value.changes === "function";
const where = (entity) => entity.source?.path ?? entity.id;
const key = (ref) => `${ref.layer}\u0000${ref.id}`;
// Entities that only carry data for other systems draw nothing.
const DATA_ONLY = ["camera", "sensor", "joint"];
// What a mover may carry besides its skin or splat: nothing else of it is drawn.
const MOVER_ONLY = ["skin", "splat", "meaning"];
// Change kinds the view applies in place; any other kind rebuilds it.
const MEMBERSHIP = ["entity-added", "entity-removed"];
const IN_PLACE = ["entity", "geometry", "skin-bind", "triangle-mask", "pose", "splat-mask", "layer-added", "layer-removed", "layer-visible", ...MEMBERSHIP, "image", "asset-added", "asset-removed"];
const isIdentity = ({ translation, rotation, scale }) => translation.every((v) => v === 0)
    && rotation[0] === 0 && rotation[1] === 0 && rotation[2] === 0 && rotation[3] === 1 && scale.every((v) => v === 1);
// glTF sampler numbers (the WebGL enums the format uses) and the five texture slots of the pbr model.
const FILTERS = { 9728: "NearestFilter", 9729: "LinearFilter", 9984: "NearestMipmapNearestFilter", 9985: "LinearMipmapNearestFilter", 9986: "NearestMipmapLinearFilter", 9987: "LinearMipmapLinearFilter" };
const WRAPS = { 33071: "ClampToEdgeWrapping", 33648: "MirroredRepeatWrapping", 10497: "RepeatWrapping" };
const SLOTS = [["baseColorTexture", "map", true], ["metallicRoughnessTexture", "metalnessMap", false], ["metallicRoughnessTexture", "roughnessMap", false],
    ["normalTexture", "normalMap", false], ["occlusionTexture", "aoMap", false], ["emissiveTexture", "emissiveMap", true]];

const slotSignatureOf = (skin) => JSON.stringify(skin.meshes.map((m) => [m.slotId, m.role, m.wearOrder ?? 0, m.primitives]));

/**
 * Builds one view of every visible layer of a Scene. `createCanvas` is the host's canvas factory, for text.
 * The view's `root` is a Three scene; `camera` is built for the resolved arrival camera entity (or framed defaults).
 * `root.userData.imagesReady` is a promise that settles when every texture image has been decoded (null when there
 * are none); `root.userData.notDrawn` lists what the view could not draw, with the reason.
 * @returns {{scene: object, root: object, camera: object, apply: Function, refresh: Function, dispose: Function}}
 */
export function createSceneView(adapter, scene, { createCanvas } = {}) {
    if (!isScene(scene)) throw new TypeError("Expected a Scene (scene/scene.mjs)");
    const THREE = adapter.raw, root = new THREE.Scene(), owned = new Set(), objects = new Map(), dynamic = new Map();
    // bodies: key(ref) -> { ref, kind, ... }, one per drawn avatar entity.
    const bodies = new Map();
    const shown = () => scene.layers().filter((name) => {
        const header = scene.layer(name);
        return header.visible && header.kind !== "meaning";
    });
    /** A layer that holds only movers and sets nothing for the view (no environment, navigation or defaults). */
    const isMoverLayer = (name) => {
        const header = scene.layer(name);
        if (header.environment?.background || header.environment?.color || header.navigation || header.defaults) return false;
        return scene.find({ layer: name }).every((ref) => {
            const components = scene.get(ref).components ?? {};
            return Boolean(components.skin || components.splat) && Object.keys(components).every((component) => MOVER_ONLY.includes(component));
        });
    };
    const shownMovers = () => shown().filter(isMoverLayer);
    /**
     * A layer a second writer owns (`source.format === "application"`, section 16, item 2) that sets no environment,
     * navigation or defaults.
     */
    const isLoose = (name) => {
        const header = scene.layer(name);
        return header.source?.format === "application" && !header.environment?.background && !header.environment?.color && !header.navigation && !header.defaults;
    };
    /**
     * Every content role (`world`, `overlay`, `application`, `extension`, `debug`) updates in place when the adapter
     * supports `inPlaceLayerToggle`; `source.format === "application"` layers remain gated on `isLoose`.
     */
    const isManagedInPlace = (name) => {
        const header = scene.layer(name);
        if (header.source?.format === "application") return isLoose(name);
        return adapter.getCapabilities?.()?.features?.layers?.inPlaceLayerToggle?.status !== "unavailable";
    };
    const layers = shown().filter((name) => !isMoverLayer(name));
    const worldHeaders = layers.filter((name) => !isManagedInPlace(name)).map((name) => scene.layer(name));
    const looseHeaders = new Map(layers.filter(isManagedInPlace).map((name) => [name, scene.layer(name)]));
    let fresh = new Set();
    let disposed = false, camera = null, arrival = null;
    let activeEnvLayer = null, envBackground = null, envAmbient = null, headlightRig = null;
    let activeRtcFrame = readSceneRtcFrame(scene);
    const rtcOffsetForLayer = (layerName, frame = activeRtcFrame) => {
        const off = frame?.layerRtcOffsetsEusM?.[layerName];
        if (!Array.isArray(off) || off.length !== 3 || !off.every((n) => typeof n === "number" && Number.isFinite(n))) {
            return [0, 0, 0];
        }
        return off;
    };
    const shiftPoseByRtc = (layerName, pose) => {
        const off = rtcOffsetForLayer(layerName);
        if (!pose || (off[0] === 0 && off[1] === 0 && off[2] === 0)) return pose;
        const rootMatrix = [...pose.rootMatrix];
        rootMatrix[12] += off[0];
        rootMatrix[13] += off[1];
        rootMatrix[14] += off[2];
        return { ...pose, rootMatrix };
    };
    const applySplatRtc = (binding, layerName) => {
        const off = rtcOffsetForLayer(layerName);
        binding.root.position.set(off[0], off[1], off[2]);
        binding.root.updateMatrixWorld(true);
    };
    const applyLegacyBodyRtc = (binding, layerName) => {
        const off = rtcOffsetForLayer(layerName);
        if (off[0] === 0 && off[1] === 0 && off[2] === 0) return;
        if (binding?.root?.matrixAutoUpdate === false && binding.root.matrix?.elements) {
            binding.root.matrix.elements[12] += off[0];
            binding.root.matrix.elements[13] += off[1];
            binding.root.matrix.elements[14] += off[2];
            binding.root.updateMatrixWorld(true);
        } else if (binding?.root?.position) {
            binding.root.position.x += off[0];
            binding.root.position.y += off[1];
            binding.root.position.z += off[2];
            binding.root.updateMatrixWorld(true);
        }
    };
    const layerGroups = new Map(), containers = new Map(), pieces = new Map();
    let collecting = null;
    const own = (resource) => { owned.add(resource); collecting?.push(resource); return resource; };
    const decoded = new Map(), textures = new Map(), pbrMaterials = new Map(), notDrawn = [];
    const imageTextures = new Map(), anchors = new Map(), billboards = new Map(), sources = new Map();
    let viewer = null;
    root.userData.layerGroups = layerGroups;

    const updateImagesReady = () => {
        const pending = [...textures.values()].filter(Boolean).map((texture) => texture.userData.pending).filter(Boolean);
        root.userData.imagesReady = pending.length ? Promise.all(pending).then(() => undefined) : null;
    };

    const recordNotDrawn = (entry) => {
        if (!notDrawn.some((e) => e.layer === entry.layer && e.id === entry.id && e.key === entry.key && e.reason === entry.reason)) {
            notDrawn.push(entry);
        }
    };
    const unavailableAvatarCap = (capKeys) => {
        const avatarCaps = adapter.getCapabilities?.()?.features?.avatars;
        if (!avatarCaps) return null;
        for (const capKey of capKeys) {
            if (avatarCaps[capKey]?.status === "unavailable") {
                return { capKey, reason: avatarCaps[capKey].reason || `avatar capability ${capKey} is unavailable` };
            }
        }
        return null;
    };

    /** Synchronizes the winning active sky/environment and navigation headlight in place without rebuilding layers. */
    const syncEnvironment = () => {
        const resolvedEnv = resolveActiveEnvironment(scene);
        activeEnvLayer = resolvedEnv?.layer ?? null;
        const env = resolvedEnv?.environment ?? null;
        if (env?.background?.skyColor) {
            envBackground = new THREE.Color().fromArray(env.background.skyColor);
            root.background = envBackground;
        } else {
            if (root.background === envBackground) root.background = null;
            envBackground = null;
        }
        if (envAmbient) {
            envAmbient.removeFromParent();
            envAmbient = null;
        }
        if (env?.color) {
            envAmbient = new THREE.AmbientLight(new THREE.Color().fromArray(env.color), env.intensity ?? 1);
            envAmbient.name = "scene-active-environment-ambient";
            root.add(envAmbient);
        }
        root.userData.activeEnvironmentLayer = activeEnvLayer;

        const resolvedNav = resolveActiveNavigation(scene);
        root.userData.activeNavigationLayer = resolvedNav?.layer ?? null;
        if (camera) {
            const wantHeadlight = Boolean(resolvedNav?.navigation?.headlight);
            if (wantHeadlight && !headlightRig) {
                const headlight = new THREE.DirectionalLight(0xffffff, 1);
                headlight.target.position.set(0, 0, -1);
                headlightRig = { light: headlight, target: headlight.target };
                camera.add(headlight, headlight.target);
                if (camera.parent !== root) root.add(camera);
            } else if (!wantHeadlight && headlightRig) {
                headlightRig.light.removeFromParent();
                headlightRig.target.removeFromParent();
                headlightRig = null;
            }
        }
    };

    const dispose = () => {
        if (disposed) return false;
        disposed = true;
        const failures = [];
        for (const body of [...bodies.values()]) { try { freeBody(body); } catch (error) { failures.push(error); } }
        root.removeFromParent(); root.clear();
        for (const resource of owned) { try { resource.dispose(); } catch (error) { failures.push(error); } }
        for (const pending of decoded.values()) pending.then((bitmap) => bitmap?.close?.(), () => {});
        owned.clear(); objects.clear(); dynamic.clear(); decoded.clear(); textures.clear(); pbrMaterials.clear();
        layerGroups.clear(); containers.clear(); pieces.clear(); imageTextures.clear(); anchors.clear(); billboards.clear();
        sources.clear();
        if (failures.length) throw new AggregateError(failures, "X3D scene disposal failed");
        return true;
    };
    const register = (object, entity, layer) => {
        object.name = entity.name || entity.source?.type || entity.id;
        object.userData.ref = Object.freeze({ layer, id: entity.id });
        object.userData.source = entity.source ?? null;
        objects.set(key(object.userData.ref), object);
        return object;
    };
    /**
     * Builds a skinned or splat avatar entity under the view's root: `pose.rootMatrix` places it in the world,
     * and non-fatal capability or validation refusals record in `notDrawn` without stopping the frame (section 18.7).
     */
    const buildBody = (ref) => {
        const entity = scene.get(ref);
        if (entity.components?.splat) {
            const splatComp = entity.components.splat, splatKey = splatComp.asset;
            const denied = unavailableAvatarCap(["articulatedSplat"]);
            if (denied) {
                recordNotDrawn({ layer: ref.layer, id: ref.id, key: splatKey, reason: denied.reason });
                return;
            }
            try {
                const splatAsset = scene.asset(ref.layer, "splats", splatKey);
                const skeletonKey = splatAsset.binding.mode === "joint-weights" ? splatAsset.binding.skeleton : null;
                const cageKey = splatAsset.binding.mode === "cage-deform" ? splatAsset.binding.cageGeometry : null;
                const skeletonAsset = skeletonKey ? scene.asset(ref.layer, "skeletons", skeletonKey) : null;
                const cageGeometryAsset = cageKey ? scene.asset(ref.layer, "geometries", cageKey) : null;
                const binding = bindSplatAvatar(THREE, { splatAsset, skeletonAsset, cageGeometryAsset });
                binding.root.userData.ref = Object.freeze({ layer: ref.layer, id: ref.id });
                binding.root.visible = entity.visible !== false;
                setSplatAvatarPose(binding, { splatAsset, splatComponent: splatComp, skeletonAsset, cageGeometryAsset });
                applySplatRtc(binding, ref.layer);
                bodies.set(key(ref), { ref, kind: "splat", splatKey, skeletonKey, cageKey, asset: splatAsset, binding, freed: false });
                root.add(binding.root);
            } catch (error) {
                recordNotDrawn({ layer: ref.layer, id: ref.id, key: splatKey, reason: error?.message ?? String(error) });
            }
            return;
        }
        const skin = entity.components.skin;
        if (!Object.hasOwn(skin, "body")) {
            const reqCaps = ["skinnedMesh"];
            if (skin.meshes.length > 1 || skin.meshes.some((m) => m.hiding)) reqCaps.push("multiMeshSkeleton");
            if (skin.representation === "procedural-mesh") reqCaps.push("proceduralGeometry");
            const denied = unavailableAvatarCap(reqCaps);
            if (denied) {
                recordNotDrawn({ layer: ref.layer, id: ref.id, key: skin.skeleton, reason: denied.reason });
                return;
            }
            try {
                const skeletonAsset = scene.asset(ref.layer, "skeletons", skin.skeleton);
                const binding = bindModularSkin(THREE, {
                    skin,
                    skeletonAsset,
                    getGeometry: (gKey) => scene.asset(ref.layer, "geometries", gKey),
                    getMaterial: (mKey) => scene.asset(ref.layer, "materials", mKey),
                    resolveTexture: (tKey, srgb) => textureFor(ref.layer, tKey, srgb),
                });
                binding.root.userData.ref = Object.freeze({ layer: ref.layer, id: ref.id });
                binding.root.visible = entity.visible !== false;
                setModularSkinPose(THREE, binding, shiftPoseByRtc(ref.layer, skin.pose));
                bodies.set(key(ref), {
                    ref,
                    kind: "modular-skin",
                    skeletonKey: skin.skeleton,
                    slotSignature: slotSignatureOf(skin),
                    binding,
                    freed: false,
                });
                root.add(binding.root);
            } catch (error) {
                recordNotDrawn({ layer: ref.layer, id: ref.id, key: skin.skeleton, reason: error?.message ?? String(error) });
            }
            return;
        }
        const bodyKey = skin.body;
        const denied = unavailableAvatarCap(["skinnedMesh"]);
        if (denied) {
            recordNotDrawn({ layer: ref.layer, id: ref.id, key: bodyKey, reason: denied.reason });
            return;
        }
        const asset = scene.asset(ref.layer, "bodies", bodyKey);
        const binding = adapter.bindSkin(asset);
        if (!binding?.supported || !binding.root) {
            recordNotDrawn({ layer: ref.layer, id: ref.id, key: bodyKey, reason: `no body: ${binding?.reason ?? "the adapter built none"}` });
            return;
        }
        binding.root.userData.ref = Object.freeze({ layer: ref.layer, id: ref.id });
        binding.root.visible = entity.visible !== false;
        bodies.set(key(ref), { ref, kind: "legacy-skin", bodyKey, asset, binding, freed: false });
        root.add(binding.root);
        adapter.setSkinPose(binding, entity.components.skin.pose);
        applyLegacyBodyRtc(binding, ref.layer);
    };
    const updateSplatInPlace = (body) => {
        const splatComp = scene.get(body.ref).components?.splat;
        if (!splatComp) return;
        const splatAsset = scene.asset(body.ref.layer, "splats", body.splatKey);
        const skeletonAsset = body.skeletonKey ? scene.asset(body.ref.layer, "skeletons", body.skeletonKey) : null;
        const cageGeometryAsset = body.cageKey ? scene.asset(body.ref.layer, "geometries", body.cageKey) : null;
        setSplatAvatarPose(body.binding, { splatAsset, splatComponent: splatComp, skeletonAsset, cageGeometryAsset });
        applySplatRtc(body.binding, body.ref.layer);
    };
    /** The latest pose of a drawn body. */
    const setPose = (ref) => {
        const body = bodies.get(key(ref));
        if (!body) return;
        if (body.kind === "splat") {
            try { updateSplatInPlace(body); }
            catch (error) { freeBody(body); recordNotDrawn({ layer: ref.layer, id: ref.id, key: body.splatKey, reason: error?.message ?? String(error) }); }
            return;
        }
        if (body.kind === "modular-skin") {
            try { setModularSkinPose(THREE, body.binding, shiftPoseByRtc(ref.layer, scene.get(ref).components.skin.pose)); }
            catch (error) { freeBody(body); recordNotDrawn({ layer: ref.layer, id: ref.id, key: body.skeletonKey, reason: error?.message ?? String(error) }); }
            return;
        }
        adapter.setSkinPose(body.binding, scene.get(ref).components.skin.pose);
        applyLegacyBodyRtc(body.binding, ref.layer);
    };
    const setTriangleMask = (ref) => {
        const body = bodies.get(key(ref));
        if (body?.kind === "modular-skin") applyModularTriangleMasks(THREE, body.binding, scene.get(ref).components.skin);
    };
    const setSplatMask = (ref) => {
        const body = bodies.get(key(ref));
        if (body?.kind === "splat") updateSplatInPlace(body);
    };
    const setSkinBind = (skeletonRefKey) => {
        const [layer, skeletonKey] = skeletonRefKey.split("\u0000");
        let skeletonAsset;
        try { skeletonAsset = scene.asset(layer, "skeletons", skeletonKey); } catch { return; }
        for (const body of bodies.values()) {
            if (body.ref.layer !== layer || body.skeletonKey !== skeletonKey) continue;
            if (body.kind === "modular-skin") {
                applyModularSkinBind(body.binding, skeletonAsset);
                setModularSkinPose(THREE, body.binding, shiftPoseByRtc(body.ref.layer, scene.get(body.ref).components.skin.pose));
            } else if (body.kind === "splat") {
                updateSplatInPlace(body);
            }
        }
    };
    /** Frees a body once; the adapter may already have retired it (a rebuild retires every skin it holds). */
    const freeBody = (body) => {
        if (body.freed) return;
        body.freed = true;
        bodies.delete(key(body.ref));
        if (body.kind === "legacy-skin") adapter.disposeSkin(body.binding);
        else body.binding.dispose();
    };
    const canKeepBody = (body, entity) => {
        if (body.kind === "splat") {
            const splat = entity.components?.splat;
            return !!splat && splat.asset === body.splatKey && scene.asset(body.ref.layer, "splats", splat.asset) === body.asset;
        }
        const skin = entity.components?.skin;
        if (!skin) return false;
        if (body.kind === "legacy-skin") {
            return Object.hasOwn(skin, "body") && skin.body === body.bodyKey && scene.asset(body.ref.layer, "bodies", skin.body) === body.asset;
        }
        return !Object.hasOwn(skin, "body") && skin.skeleton === body.skeletonKey && slotSignatureOf(skin) === body.slotSignature;
    };
    const syncExistingBody = (body) => {
        const entity = scene.get(body.ref);
        body.binding.root.visible = entity.visible !== false;
        if (body.kind === "splat") {
            updateSplatInPlace(body);
            return;
        }
        if (body.kind === "modular-skin") {
            const skin = entity.components.skin;
            const skeletonAsset = scene.asset(body.ref.layer, "skeletons", body.skeletonKey);
            applyModularSkinBind(body.binding, skeletonAsset);
            for (const [geomName, entries] of body.binding.dynamicGeometries) {
                const g = scene.asset(body.ref.layer, "geometries", geomName);
                const attrs = new Set(["POSITION"]);
                if (g.attributes.NORMAL) attrs.add("NORMAL");
                if (g.morphWeights) attrs.add("MORPH_WEIGHTS");
                applyModularGeometryUpdate(THREE, entries, g, attrs);
            }
            applyModularTriangleMasks(THREE, body.binding, skin);
            setModularSkinPose(THREE, body.binding, skin.pose);
            return;
        }
        setPose(body.ref);
    };
    /**
     * Reconciles visible layers and mover bodies in place:
     * - Drops hidden or removed layer subgroups and disposes their GPU resources once.
     * - Builds newly shown or added layer subgroups in stack order without touching sibling layers or skins.
     * - Updates active environment/sky and navigation headlight in place (or requests rebuild only if an adapter
     *   explicitly declares `inPlaceEnvironmentSwap` limited/unavailable).
     */
    const reconcile = () => {
        const world = shown().filter((name) => !isMoverLayer(name));
        const fixed = world.filter((name) => !isManagedInPlace(name));
        if (fixed.length !== worldHeaders.length || fixed.some((name, i) => scene.layer(name) !== worldHeaders[i])) return false;

        const nextEnvLayer = resolveActiveEnvironment(scene)?.layer ?? null;
        if (nextEnvLayer !== activeEnvLayer) {
            const swapStatus = adapter.getCapabilities?.()?.features?.layers?.inPlaceEnvironmentSwap?.status ?? "supported";
            if (swapStatus === "limited" || swapStatus === "unavailable") return false;
        }

        fresh = new Set();
        for (const [name, header] of [...looseHeaders]) if (!world.includes(name) || scene.layer(name) !== header) dropLayer(name);
        for (const name of world) {
            if (!isManagedInPlace(name) || looseHeaders.has(name)) continue;
            for (const body of [...bodies.values()]) if (body.ref.layer === name) freeBody(body);
            buildLayer(name); layers.push(name); looseHeaders.set(name, scene.layer(name)); fresh.add(name);
        }
        const wanted = new Map();
        for (const name of shownMovers()) {
            for (const ref of scene.find({ component: "skin", layer: name })) wanted.set(key(ref), ref);
            for (const ref of scene.find({ component: "splat", layer: name })) wanted.set(key(ref), ref);
        }
        for (const body of [...bodies.values()]) {
            if (layers.includes(body.ref.layer)) continue;
            const ref = wanted.get(key(body.ref)), entity = ref && scene.get(ref);
            const keep = !!entity && canKeepBody(body, entity);
            if (!keep) freeBody(body);
        }
        for (const ref of wanted.values()) {
            if (bodies.has(key(ref))) syncExistingBody(bodies.get(key(ref)));
            else buildBody(ref);
        }
        syncEnvironment();
        return true;
    };
    const place = (object, { translation, rotation, scale }) => {
        object.position.fromArray(translation); object.quaternion.fromArray(rotation); object.scale.fromArray(scale);
    };
    const materialFor = (description, doubleSide = false, layer = null, { vertexColors = false } = {}) => {
        if (description.model !== "classic") throw new Error(`${description.model} materials are not drawn by this view yet`);
        const transparency = description.transparency ?? 0;
        const opacity = Math.max(0, Math.min(1, 1 - transparency));
        const material = own(new THREE.MeshPhongMaterial({
            color: new THREE.Color().fromArray(description.diffuseColor),
            emissive: new THREE.Color().fromArray(description.emissiveColor),
            specular: new THREE.Color().fromArray(description.specularColor),
            shininess: description.shininess * 128,
            opacity,
            transparent: transparency > 0,
            depthWrite: transparency <= 0,
            vertexColors,
            side: doubleSide || description.doubleSided ? THREE.DoubleSide : THREE.FrontSide,
        }));
        if (layer && description.baseColorTexture) {
            const tex = textureFor(layer, description.baseColorTexture.texture, true);
            if (tex) material.map = tex;
        }
        material.userData.x3dAmbientIntensity = description.ambientIntensity;
        material.onBeforeCompile = (shader) => {
            shader.uniforms.x3dAmbientIntensity = { value: description.ambientIntensity };
            const chunk = THREE.ShaderChunk.lights_fragment_begin;
            const needle = "getAmbientLightIrradiance( ambientLightColor )";
            if (!chunk.includes(needle)) throw new Error("Unsupported Three ambient shader layout");
            shader.fragmentShader = "uniform float x3dAmbientIntensity;\n" + shader.fragmentShader.replace("#include <lights_fragment_begin>",
                chunk.replace(needle, `${needle} * x3dAmbientIntensity`));
        };
        material.customProgramCacheKey = () => "x3d-classic-ambient-1";
        return material;
    };
    /** The unlit model (glTF's KHR_materials_unlit): the factor times the texture, untouched by light or tone mapping. */
    const unlitMaterial = (materialKey, description, layer, { vertexColors = false } = {}) => {
        const [r, g, b, a] = description.baseColorFactor;
        const material = own(new THREE.MeshBasicMaterial({ color: new THREE.Color().setRGB(r, g, b, THREE.LinearSRGBColorSpace), opacity: a,
            side: description.doubleSided ? THREE.DoubleSide : THREE.FrontSide, transparent: description.alphaMode === "BLEND", vertexColors, toneMapped: false, fog: false }));
        if (description.alphaMode === "BLEND") material.depthWrite = false;
        if (description.alphaMode === "MASK") material.alphaTest = description.alphaCutoff ?? 0.5;
        if (description.baseColorTexture) material.map = textureFor(layer, description.baseColorTexture.texture, true);
        material.name = materialKey;
        return material;
    };
    const textMesh = (entity, layer) => {
        const text = entity.components.text;
        if (typeof createCanvas !== "function") throw new Error(`${where(entity)}: authored Text requires a canvas factory`);
        const [horizontal = "BEGIN", vertical = "FIRST"] = text.justify;
        if (horizontal === "FIRST") throw new Error(`${where(entity)}: FIRST horizontal justification is unsupported`);
        const canvas = createCanvas(), context = canvas?.getContext?.("2d");
        if (!context) throw new Error(`${where(entity)}: no 2D text context`);
        const pixels = 64, spacing = pixels, pad = 8, lines = text.string;
        context.font = `${pixels}px serif`;
        const widths = lines.map((line) => context.measureText(line).width), width = Math.max(1, ...widths), height = Math.max(pixels, lines.length * spacing);
        if (!Number.isFinite(width) || width > 8192 || height > 8192) throw new Error(`${where(entity)}: text texture exceeds supported size`);
        canvas.width = Math.ceil(width + pad * 2); canvas.height = Math.ceil(height + pad * 2);
        context.clearRect(0, 0, canvas.width, canvas.height); context.font = `${pixels}px serif`;
        context.textBaseline = "alphabetic"; context.fillStyle = "white";
        lines.forEach((line, i) => context.fillText(line, pad + (horizontal === "MIDDLE" ? (width - widths[i]) / 2 : horizontal === "END" ? width - widths[i] : 0), pad + pixels * 0.8 + i * spacing));
        const texture = own(adapter.createCanvasTexture(canvas, { linearFilter: true }));
        const scale = text.size / pixels;
        const geometry = own(new THREE.PlaneGeometry(canvas.width * scale, canvas.height * scale));
        const left = horizontal === "MIDDLE" ? -width / 2 : horizontal === "END" ? -width : 0;
        const top = vertical === "MIDDLE" ? height / 2 : vertical === "END" ? height : vertical === "BEGIN" ? 0 : pixels * 0.8;
        geometry.translate((left + width / 2) * scale, (top - height / 2) * scale, 0);
        const material = materialFor(scene.asset(layer, "materials", text.material), true);
        material.map = texture; material.emissiveMap = texture; material.transparent = true; material.alphaTest = 0.01;
        const mesh = new THREE.Mesh(geometry, material);
        mesh.userData.text = { lines: [...lines], size: text.size, justify: [...text.justify], baselineApproximation: "serif canvas at 64 pixels per em" };
        return mesh;
    };
    const primitiveMesh = ({ geometry: geometryKey, material: materialKey }, layer) => {
        const g = scene.asset(layer, "geometries", geometryKey), material = scene.asset(layer, "materials", materialKey);
        let description;
        switch (g.type) {
            case "box": description = { type: "box", width: g.size[0], height: g.size[1], depth: g.size[2] }; break;
            case "cylinder": description = { type: "cylinder", radiusTop: g.radius, radiusBottom: g.radius, height: g.height, radialSegments: 32 }; break;
            case "sphere": description = { type: "sphere", radius: g.radius, widthSegments: 32, heightSegments: 16 }; break;
            case "mesh": {
                if (!Number.isInteger(g.mode) || g.mode < 0 || g.mode > 6) throw new Error(`${geometryKey}: mode ${g.mode} is not a mesh mode`);
                const geometry = own(new THREE.BufferGeometry()), { NORMAL, TEXCOORD_0, COLOR_0 } = g.attributes;
                geometry.setAttribute("position", new THREE.Float32BufferAttribute(g.attributes.POSITION, 3));
                const count = g.attributes.POSITION.length / 3;
                if (NORMAL) geometry.setAttribute("normal", new THREE.Float32BufferAttribute(NORMAL, 3));
                if (TEXCOORD_0) { geometry.setAttribute("uv", new THREE.Float32BufferAttribute(TEXCOORD_0, 2)); geometry.userData.texcoord = true; }
                if (COLOR_0) geometry.setAttribute("color", new THREE.Float32BufferAttribute(COLOR_0, COLOR_0.length / count));
                const indices = g.mode === 5 || g.mode === 6 ? fanOrStrip(g.indices, count, g.mode) : g.indices;
                if (indices) geometry.setIndex(Array.from(indices));
                if (!NORMAL && g.mode >= 4) geometry.computeVertexNormals();
                geometry.computeBoundingBox(); geometry.computeBoundingSphere();
                const drawn = material.model === "pbr" ? pbrMaterial(materialKey, material, layer, { vertexColors: !!COLOR_0, flat: !NORMAL })
                    : material.model === "unlit" ? unlitMaterial(materialKey, material, layer, { vertexColors: !!COLOR_0 }) : materialFor(material, false, layer, { vertexColors: !!COLOR_0 });
                let mesh;
                if (g.mode >= 4) {
                    mesh = new THREE.Mesh(geometry, drawn);
                } else {
                    const basic = own(g.mode === 0 ? new THREE.PointsMaterial({ size: 2, sizeAttenuation: false }) : new THREE.LineBasicMaterial());
                    basic.color.copy(drawn.color); basic.map = drawn.map ?? null; basic.vertexColors = !!COLOR_0;
                    mesh = new (g.mode === 0 ? THREE.Points : g.mode === 1 ? THREE.LineSegments : g.mode === 2 ? THREE.LineLoop : THREE.Line)(geometry, basic);
                }
                if (Array.isArray(g.morphTargets) && g.morphTargets.length > 0) {
                    geometry.morphTargetsRelative = true;
                    geometry.morphAttributes.position = g.morphTargets.map((mt) => new THREE.Float32BufferAttribute(Float32Array.from(mt.POSITION), 3));
                    if (g.morphTargets.some((mt) => mt.NORMAL)) {
                        geometry.morphAttributes.normal = g.morphTargets.map((mt) => new THREE.Float32BufferAttribute(mt.NORMAL ? Float32Array.from(mt.NORMAL) : new Float32Array(g.attributes.POSITION.length), 3));
                    }
                    if (typeof mesh.updateMorphTargets === "function") {
                        mesh.updateMorphTargets();
                        g.morphTargets.forEach((mt, idx) => { mesh.morphTargetDictionary[mt.name] = idx; mesh.morphTargetInfluences[idx] = g.morphWeights?.[idx] ?? 0; });
                    }
                }
                if (g.dynamic) { const list = dynamic.get(`${layer}\u0000${geometryKey}`) ?? []; list.push({ geometry, mesh }); dynamic.set(`${layer}\u0000${geometryKey}`, list); }
                return mesh;
            }
            default: throw new Error(`${geometryKey}: geometry type ${g.type} is not drawn`);
        }
        const geometry = own(adapter.createGeometry(description));
        return adapter.createMesh(geometry, material.model === "pbr" ? pbrMaterial(materialKey, material, layer, {})
            : material.model === "unlit" ? unlitMaterial(materialKey, material, layer) : materialFor(material, false, layer));
    };
    /** Triangle-strip (5) and triangle-fan (6) indices as a triangle list. */
    const fanOrStrip = (indices, count, mode) => {
        const at = (i) => (indices ? indices[i] : i), n = indices ? indices.length : count, out = [];
        for (let i = 2; i < n; i++) {
            if (mode === 6) out.push(at(0), at(i - 1), at(i));
            else if (i % 2 === 0) out.push(at(i - 2), at(i - 1), at(i));
            else out.push(at(i - 1), at(i - 2), at(i));
        }
        return out;
    };
    /** Decodes one image of the Scene once; the bytes stay as they are in the Scene. */
    const decodeImage = (layer, imageKey) => {
        const id = `${layer}\u0000${imageKey}`;
        if (!decoded.has(id)) {
            const image = scene.asset(layer, "images", imageKey);
            sources.set(`${layer}\u0000images\u0000${imageKey}`, image);
            const pending = typeof createImageBitmap !== "function"
                ? Promise.reject(new Error("this host has no image decoder"))
                : createImageBitmap(new Blob([image.bytes], { type: image.mimeType ?? "" }), { premultiplyAlpha: "none", colorSpaceConversion: "none" });
            pending.catch((error) => notDrawn.push({ layer, key: imageKey, reason: `image not decoded: ${error?.message ?? error}` }));
            decoded.set(id, pending);
        }
        return decoded.get(id);
    };
    /** A texture of the Scene in one colour space: glTF's sampler, no vertical flip (glTF's texture origin is top left). */
    const textureFor = (layer, textureKey, srgb) => {
        const id = `${layer}\u0000${textureKey}\u0000${srgb}`;
        if (textures.has(id)) return textures.get(id);
        const description = scene.asset(layer, "textures", textureKey);
        if (!description.image) { notDrawn.push({ layer, key: textureKey, reason: "the texture has no image the Scene holds" }); textures.set(id, null); return null; }
        const image = scene.asset(layer, "images", description.image);
        sources.set(`${layer}\u0000textures\u0000${textureKey}`, description);
        if (image.dynamic) {
            const texture = own(new THREE.DataTexture(image.pixels, image.width, image.height, THREE.RGBAFormat, THREE.UnsignedByteType));
            texture.flipY = false; texture.generateMipmaps = false;
            texture.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
            texture.magFilter = texture.minFilter = THREE.LinearFilter;
            texture.wrapS = texture.wrapT = THREE.ClampToEdgeWrapping;
            texture.name = textureKey; texture.needsUpdate = true;
            const imageId = `${layer}\u0000${description.image}`;
            if (!imageTextures.has(imageId)) imageTextures.set(imageId, new Set());
            imageTextures.get(imageId).add(texture);
            textures.set(id, texture);
            return texture;
        }
        if (image.mimeType === "image/ktx2" && Array.isArray(image.mipLevels) && image.mipLevels.length > 0) {
            sources.set(`${layer}\u0000images\u0000${description.image}`, image);
            const mips = image.mipLevels.map((m) => ({
                data: m.bytes instanceof Uint8Array ? m.bytes : new Uint8Array(m.bytes),
                width: m.width,
                height: m.height,
            }));
            const { magFilter, minFilter, wrapS, wrapT } = description.sampler ?? {};
            const fmt = image.transcodedFormat ?? "rgba8-unorm";
            let texture;
            if (fmt === "rgba8-unorm") {
                texture = own(new THREE.DataTexture(mips[0].data, image.width, image.height, THREE.RGBAFormat, THREE.UnsignedByteType));
                if (mips.length > 1) texture.mipmaps = mips;
                texture.generateMipmaps = false;
            } else {
                const gpuFormat = fmt.startsWith("astc-4x4") ? THREE.RGBA_ASTC_4x4_Format
                    : fmt.startsWith("bc7") ? THREE.RGBA_BPTC_Format
                    : fmt.startsWith("etc2") ? THREE.RGBA_ETC2_EAC_Format
                    : THREE.RGBAFormat;
                texture = own(new THREE.CompressedTexture(mips, image.width, image.height, gpuFormat, THREE.UnsignedByteType));
                texture.generateMipmaps = false;
            }
            texture.flipY = false;
            texture.colorSpace = (srgb || image.colorSpace === "srgb") ? THREE.SRGBColorSpace : THREE.NoColorSpace;
            texture.magFilter = THREE[FILTERS[magFilter]] ?? THREE.LinearFilter;
            texture.minFilter = mips.length > 1 ? (THREE[FILTERS[minFilter]] ?? THREE.LinearMipmapLinearFilter) : THREE.LinearFilter;
            texture.wrapS = THREE[WRAPS[wrapS]] ?? THREE.RepeatWrapping;
            texture.wrapT = THREE[WRAPS[wrapT]] ?? THREE.RepeatWrapping;
            texture.name = textureKey;
            texture.needsUpdate = true;
            textures.set(id, texture);
            return texture;
        }
        const texture = own(new THREE.Texture());
        texture.flipY = false;
        texture.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
        const { magFilter, minFilter, wrapS, wrapT } = description.sampler ?? {};
        texture.magFilter = THREE[FILTERS[magFilter]] ?? THREE.LinearFilter;
        texture.minFilter = THREE[FILTERS[minFilter]] ?? THREE.LinearMipmapLinearFilter;
        texture.wrapS = THREE[WRAPS[wrapS]] ?? THREE.RepeatWrapping;
        texture.wrapT = THREE[WRAPS[wrapT]] ?? THREE.RepeatWrapping;
        texture.name = textureKey;
        texture.userData.pending = decodeImage(layer, description.image).then((bitmap) => {
            if (disposed || !textures.has(id)) {
                bitmap?.close?.();
                return;
            }
            texture.image = bitmap; texture.needsUpdate = true;
        }, () => {});
        textures.set(id, texture);
        return texture;
    };
    /** glTF's metallic-roughness material as a Standard material, set up the way Three.js's own glTF loader sets it up. */
    const pbrMaterial = (materialKey, description, layer, { vertexColors = false, flat = false }) => {
        const id = `${layer}\u0000${materialKey}\u0000${vertexColors}\u0000${flat}`;
        if (pbrMaterials.has(id)) return pbrMaterials.get(id);
        const [r, g, b, a] = description.baseColorFactor, linear = THREE.LinearSRGBColorSpace;
        sources.set(`${layer}\u0000materials\u0000${materialKey}`, description);
        const material = own(new THREE.MeshStandardMaterial({
            color: new THREE.Color().setRGB(r, g, b, linear), opacity: a, metalness: description.metallicFactor, roughness: description.roughnessFactor,
            emissive: new THREE.Color().setRGB(...description.emissiveFactor, linear), side: description.doubleSided ? THREE.DoubleSide : THREE.FrontSide,
            transparent: description.alphaMode === "BLEND", vertexColors, flatShading: flat }));
        if (description.alphaMode === "BLEND") material.depthWrite = false;
        if (description.alphaMode === "MASK") material.alphaTest = description.alphaCutoff ?? 0.5;
        for (const [slot, property, srgb] of SLOTS) {
            const ref = description[slot];
            if (!ref) continue;
            if ((ref.texCoord ?? 0) !== 0) { notDrawn.push({ layer, key: `${materialKey}/${slot}`, reason: `uses TEXCOORD_${ref.texCoord}; only TEXCOORD_0 is drawn` }); continue; }
            const texture = textureFor(layer, ref.texture, srgb);
            if (texture) material[property] = texture;
        }
        if (material.normalMap) material.normalScale.set(description.normalTexture.scale ?? 1, -(description.normalTexture.scale ?? 1));
        if (material.aoMap) material.aoMapIntensity = description.occlusionTexture.strength ?? 1;
        material.name = materialKey;
        pbrMaterials.set(id, material);
        return material;
    };
    const surfaceOf = (entity, layer) => {
        const { mesh, text } = entity.components;
        if (text) return textMesh(entity, layer);
        if (!mesh) return null;
        if (mesh.primitives.length === 1) return primitiveMesh(mesh.primitives[0], layer);
        const group = new THREE.Group();
        mesh.primitives.forEach((primitive, i) => { const made = primitiveMesh(primitive, layer); made.userData.primitive = i; group.add(made); });
        return group;
    };
    /** What an entity draws: its mesh or text, and its still splats (section 18.6.4). */
    const shapeOf = (entity, layer) => {
        const surface = surfaceOf(entity, layer), names = entity.components.splatField?.splats;
        if (!names) return surface;
        const group = new THREE.Group();
        if (surface) group.add(surface);
        for (const name of names) {
            const asset = scene.asset(layer, "splats", name), field = buildSplatField(THREE, asset, own);
            field.name = name;
            group.add(field);
            if (asset.attributes.SH_1) recordNotDrawn({ layer, id: entity.id, key: name, reason: "color that changes with the viewing direction (bands 1 to 3) is not drawn; each splat has its base color" });
        }
        return group;
    };
    const addLight = (entity, parent, layer) => {
        const light = entity.components.light;
        if (light.type !== "directional") throw new Error(`${where(entity)}: ${light.type} lights are drawn by nodeLight`);
        if (entity.parent !== null && light.scope !== "global") throw new Error(`${where(entity)}: subtree-scoped lighting is unsupported`);
        const directional = new THREE.DirectionalLight(new THREE.Color().fromArray(light.color), light.intensity);
        place(directional, entity.transform);
        directional.target.position.copy(directional.position).add(new THREE.Vector3().fromArray(light.direction).applyQuaternion(directional.quaternion));
        parent.add(register(directional, entity, layer), directional.target);
        if (light.ambientIntensity) parent.add(new THREE.AmbientLight(new THREE.Color().fromArray(light.color), light.ambientIntensity));
    };
    const nodeLight = (entity, into, layer) => {
        const light = entity.components.light, color = new THREE.Color().setRGB(...light.color, THREE.LinearSRGBColorSpace);
        const group = register(new THREE.Group(), entity, layer);
        place(group, entity.transform); into.add(group);
        let made;
        if (light.type === "point") made = new THREE.PointLight(color, light.intensity, light.range ?? 0, 2);
        else if (light.type === "spot") {
            const { innerConeAngle = 0, outerConeAngle = Math.PI / 4 } = light.spot ?? {};
            made = new THREE.SpotLight(color, light.intensity, light.range ?? 0, outerConeAngle, 1 - innerConeAngle / outerConeAngle, 2);
        } else if (light.type === "directional") made = new THREE.DirectionalLight(color, light.intensity);
        else throw new Error(`${where(entity)}: ${light.type} lights are not drawn by this view`);
        if (made.target) { made.target.position.fromArray(light.direction ?? [0, 0, -1]); made.add(made.target); }
        group.add(made);
        if (light.ambientIntensity) group.add(new THREE.AmbientLight(color, light.ambientIntensity));
        const shape = shapeOf(entity, layer);
        if (shape) group.add(shape);
        return group;
    };
    /** True when an entity is drawn as far as attaching goes: it exists, its layer is shown, its ancestors are visible, and so is its root's target. */
    const drawnTarget = (ref, seen = new Set()) => {
        if (seen.has(key(ref)) || !exists(ref) || !scene.layer(ref.layer).visible) return false;
        seen.add(key(ref));
        let entity = scene.get(ref);
        if (entity.visible === false) return false;
        while (entity.parent !== null) {
            entity = scene.get({ layer: ref.layer, id: entity.parent });
            if (entity.visible === false) return false;
        }
        return entity.attach != null ? drawnTarget(entity.attach, seen) : true;
    };
    /** An anchor follows its target's world matrix; it is hidden while the target is gone, hidden or not drawn. */
    const syncLayerRtcTransform = (parent, layerName, frame = activeRtcFrame) => {
        const header = scene.layer(layerName);
        const offset = rtcOffsetForLayer(layerName, frame);
        const tr = header.placement.translation;
        parent.position.set(tr[0] + offset[0], tr[1] + offset[1], tr[2] + offset[2]);
        parent.userData.rtcOffsetEusM = [...offset];
        parent.updateMatrixWorld(true);
    };
    const placeAnchor = (anchor) => {
        const matrix = drawnTarget(anchor.target) ? scene.worldMatrix(anchor.target) : null;
        anchor.group.visible = !!matrix;
        if (matrix) {
            const offset = rtcOffsetForLayer(anchor.target.layer);
            const shifted = [...matrix];
            shifted[12] += offset[0];
            shifted[13] += offset[1];
            shifted[14] += offset[2];
            anchor.group.matrix.fromArray(shifted);
        }
        anchor.group.updateMatrixWorld(true);
    };
    /** The object an entity with no parent that is attached to another sits in (section 15.1); null for any other. */
    const anchorFor = (ref, entity) => {
        if (entity.parent !== null || entity.attach == null || entity.components?.skin || entity.components?.splat) return null;
        const anchor = { group: new THREE.Group(), target: entity.attach };
        anchor.group.matrixAutoUpdate = false;
        root.add(anchor.group);
        anchors.set(key(ref), anchor);
        placeAnchor(anchor);
        return anchor.group;
    };
    /** Puts every still splat field in drawing order for this camera, before Three.js uploads the frame's numbers. */
    const sortFields = (drawnWith) => { root.traverseVisible((node) => node.userData.sortSplats?.(drawnWith)); };
    /** Turns every billboard to face a viewer (section 15.3). */
    const face = (viewerMatrix) => {
        const eye = new THREE.Vector3().setFromMatrixPosition(viewerMatrix), up = new THREE.Vector3(0, 1, 0).transformDirection(viewerMatrix);
        for (const { object, ref } of billboards.values()) {
            const entity = scene.get(ref), { rotation, translation, scale } = entity.transform, axis = entity.components.billboard.axis;
            object.parent?.updateWorldMatrix(true, false);
            const frame = new THREE.Matrix4().compose(new THREE.Vector3().fromArray(translation), new THREE.Quaternion().fromArray(rotation), new THREE.Vector3().fromArray(scale));
            if (object.parent) frame.premultiply(object.parent.matrixWorld);
            const inverse = frame.clone().invert(), toward = eye.clone().applyMatrix4(inverse), turn = new THREE.Quaternion();
            if (axis) {
                const a = new THREE.Vector3().fromArray(axis).normalize(), z = new THREE.Vector3(0, 0, 1);
                const v = toward.clone().addScaledVector(a, -toward.dot(a)), w = z.clone().addScaledVector(a, -z.dot(a));
                if (v.lengthSq() > 1e-18 && w.lengthSq() > 1e-18) turn.setFromAxisAngle(a, Math.atan2(a.dot(w.clone().cross(v)), w.dot(v)));
            } else if (toward.lengthSq() > 1e-18) {
                const localUp = up.clone().transformDirection(inverse);
                turn.setFromRotationMatrix(new THREE.Matrix4().lookAt(toward, new THREE.Vector3(), localUp));
            }
            object.quaternion.fromArray(rotation).multiply(turn);
            object.updateMatrixWorld(true);
        }
    };
    const buildEntity = (ref, asParent = false) => {
        const entity = scene.get(ref), components = entity.components ?? {}, layer = ref.layer;
        const into = (entity.parent !== null && containers.get(key({ layer, id: entity.parent }))) || anchorFor(ref, entity) || layerGroups.get(layer);
        const start = into.children.length, resources = [];
        let container = into;
        const built = { set: (_id, object) => { container = object; } };
        collecting = resources;
        try {
            do {
                if (components.camera?.arrival && !arrival) arrival = ref;
                if (components.skin || components.splat) { buildBody(ref); continue; }
                if (DATA_ONLY.some((name) => components[name]) && !components.mesh && !components.text && !components.light && !asParent) continue;
                if (components.light && (components.light.type !== "directional" || components.mesh || components.text || asParent || !isIdentity(entity.transform))) {
                    built.set(entity.id, nodeLight(entity, into, layer)); continue;
                }
                if (components.light) { addLight(entity, into, layer); continue; }
                const shape = shapeOf(entity, layer);
                if (shape) { place(shape, entity.transform); into.add(register(shape, entity, layer)); built.set(entity.id, shape); continue; }
                const group = register(new THREE.Group(), entity, layer);
                place(group, entity.transform); into.add(group); built.set(entity.id, group);
            } while (false);
        } finally { collecting = null; }
        const added = into.children.slice(start);
        if (entity.visible === false) for (const obj of added) obj.visible = false;
        containers.set(key(ref), container);
        if (components.billboard && container !== into) billboards.set(key(ref), { object: container, ref });
        pieces.set(key(ref), { layer, added, resources, own: container !== into });
    };
    /** Frees one entity of a layer in place: its body once, its objects, and the resources only it used. */
    const freeEntity = (entityKey) => {
        const body = bodies.get(entityKey);
        if (body) freeBody(body);
        const piece = pieces.get(entityKey);
        if (!piece) return;
        pieces.delete(entityKey); containers.delete(entityKey); objects.delete(entityKey); billboards.delete(entityKey);
        for (const object of piece.added) object.removeFromParent();
        anchors.get(entityKey)?.group.removeFromParent(); anchors.delete(entityKey);
        const cached = new Set([...pbrMaterials.values(), ...textures.values()]);
        for (const resource of piece.resources) {
            if (cached.has(resource)) continue;
            owned.delete(resource);
            for (const list of dynamic.values()) {
                for (let at = list.length - 1; at >= 0; at--) if (list[at].geometry === resource) list.splice(at, 1);
            }
            resource.dispose();
        }
    };
    const exists = (ref) => { try { scene.get(ref); return true; } catch { return false; } };
    /** Builds an entity added to a shown layer; a parent built without an object of its own is rebuilt with one. */
    const placeIn = (ref) => {
        const parent = scene.get(ref).parent;
        if (parent !== null) {
            const parentRef = { layer: ref.layer, id: parent }, piece = pieces.get(key(parentRef));
            if (piece && !piece.own && !bodies.has(key(parentRef))) { freeEntity(key(parentRef)); buildEntity(parentRef, true); }
        }
        buildEntity(ref);
    };
    /** Frees a layer in place: every entity built for it, its bodies, its cached GPU materials/textures/bitmaps, and its group. */
    const dropLayer = (name) => {
        for (const [entityKey, piece] of [...pieces]) if (piece.layer === name) freeEntity(entityKey);
        for (const body of [...bodies.values()]) if (body.ref.layer === name) freeBody(body);
        const prefix = `${name}\u0000`;
        for (const cache of [pbrMaterials, textures]) {
            for (const [cachedKey, resource] of [...cache]) {
                if (!cachedKey.startsWith(prefix)) continue;
                cache.delete(cachedKey);
                if (!resource) continue;
                if (owned.delete(resource)) resource.dispose();
            }
        }
        for (const [decodedKey, pending] of [...decoded]) {
            if (!decodedKey.startsWith(prefix)) continue;
            decoded.delete(decodedKey);
            pending.then((bitmap) => bitmap?.close?.(), () => {});
        }
        for (const [imgKey] of [...imageTextures]) if (imgKey.startsWith(prefix)) imageTextures.delete(imgKey);
        for (const [srcKey] of [...sources]) if (srcKey.startsWith(prefix)) sources.delete(srcKey);
        for (const [dynKey] of [...dynamic]) if (dynKey.startsWith(prefix)) dynamic.delete(dynKey);
        const group = layerGroups.get(name);
        if (group && group !== root) group.removeFromParent();
        layerGroups.delete(name); looseHeaders.delete(name);
        const idx = layers.indexOf(name);
        if (idx >= 0) layers.splice(idx, 1);
    };
    const buildLayer = (layer) => {
        const header = scene.layer(layer);
        const parent = new THREE.Group();
        parent.name = `layer:${layer}`;
        parent.userData.layer = layer;
        parent.userData.role = header.role ?? null;
        place(parent, header.placement);
        syncLayerRtcTransform(parent, layer);
        root.add(parent);
        layerGroups.set(layer, parent);
        const refs = scene.find({ layer });
        const parents = new Set(refs.map((ref) => scene.get(ref).parent).filter((id) => id !== null));
        for (const ref of refs) buildEntity(ref, parents.has(ref.id));
        return header;
    };

    try {
        for (const layer of layers) buildLayer(layer);
        reconcile();
        const resolvedArrival = resolveArrivalCamera(scene);
        const arrivalRef = resolvedArrival?.ref ?? arrival;
        const fallback = resolvedArrival?.source === "defaults" ? resolvedArrival.camera : null;
        const lens = arrivalRef ? scene.get(arrivalRef).components.camera : fallback;
        const pose = new THREE.Matrix4(), position = new THREE.Vector3(), quaternion = new THREE.Quaternion(), scale = new THREE.Vector3(1, 1, 1);
        if (arrivalRef) pose.fromArray(scene.worldMatrix(arrivalRef)).decompose(position, quaternion, scale);
        else if (fallback) { position.fromArray(fallback.position); quaternion.fromArray(fallback.rotation ?? [0, 0, 0, 1]); }
        const worldScale = (Math.abs(scale.x) + Math.abs(scale.y) + Math.abs(scale.z)) / 3;
        const farChosen = lens ? lens.zfar == null : true;
        const near = (lens?.znear ?? 0.1) * (lens ? worldScale : 1), far = farChosen ? 1000 : lens.zfar * worldScale;
        camera = adapter.createPerspectiveCamera({ fov: (lens?.yfov ?? Math.PI / 4) * 180 / Math.PI, aspect: 1, near, far });
        camera.userData.lens = Object.freeze({ near, far, farChosen, worldScale, from: arrivalRef ? "entity" : fallback ? "defaults" : "none" });
        if (arrivalRef || fallback) { camera.position.copy(position); camera.quaternion.copy(quaternion); }
        syncEnvironment();
        root.onBeforeRender = (_renderer, _scene, drawnWith) => { viewer = drawnWith.matrixWorld.clone(); face(viewer); sortFields(drawnWith); };
        root.updateMatrixWorld(true);
        updateImagesReady();
        root.userData.notDrawn = notDrawn;
    } catch (error) { try { dispose(); } catch (cleanup) { throw new AggregateError([error, cleanup], "X3D construction and rollback failed"); } throw error; }

    const alive = () => { if (disposed) throw new Error("X3D scene disposed"); };
    const setEntityState = (ref) => {
        const entity = scene.get(ref);
        const visible = entity.visible !== false;
        const body = bodies.get(key(ref));
        if (body) body.binding.root.visible = visible;
        const piece = pieces.get(key(ref));
        if (piece) for (const obj of piece.added) obj.visible = visible;
        const object = objects.get(key(ref));
        if (!object) return;
        place(object, entity.transform);
        object.visible = visible;
        object.updateMatrixWorld(true);
    };
    const setGeometry = (geometryKey, writtenAttrs) => {
        const [layer, name] = geometryKey.split("\u0000");
        let g;
        try { g = scene.asset(layer, "geometries", name); } catch { return; }
        const worldEntries = dynamic.get(geometryKey) ?? [];
        if (worldEntries.length) applyModularGeometryUpdate(THREE, worldEntries, g, writtenAttrs);
        for (const body of bodies.values()) {
            if (body.ref.layer !== layer) continue;
            if (body.kind === "modular-skin") {
                const entries = body.binding.dynamicGeometries.get(name);
                if (entries) applyModularGeometryUpdate(THREE, entries, g, writtenAttrs);
            } else if (body.kind === "splat" && body.cageKey === name) {
                updateSplatInPlace(body);
            }
        }
    };
    /** A dynamic image's latest pixels into every texture drawn from it, uploaded at the next draw. */
    const setPixels = (imageId) => {
        const [layer, name] = imageId.split("\u0000"), image = scene.asset(layer, "images", name);
        for (const texture of imageTextures.get(imageId) ?? []) { texture.image = { data: image.pixels, width: image.width, height: image.height }; texture.needsUpdate = true; }
    };
    /** What the view cached for an asset the Scene no longer holds (nothing drawn uses it: the Scene refuses that). */
    const forgetAsset = ({ layer, id }, kind) => {
        const drop = (cache, prefix) => {
            for (const [cached, resource] of [...cache]) {
                if (!cached.startsWith(prefix)) continue;
                cache.delete(cached);
                if (!resource) continue;
                owned.delete(resource); resource.dispose();
                for (const set of imageTextures.values()) set.delete(resource);
            }
        };
        sources.delete(`${layer}\u0000${kind}\u0000${id}`);
        if (kind === "textures") drop(textures, `${layer}\u0000${id}\u0000`);
        if (kind === "materials") drop(pbrMaterials, `${layer}\u0000${id}\u0000`);
        if (kind === "images") {
            const imageId = `${layer}\u0000${id}`;
            decoded.get(imageId)?.then((bitmap) => bitmap?.close?.(), () => {});
            decoded.delete(imageId); imageTextures.delete(imageId);
        }
    };
    const follow = () => { for (const anchor of anchors.values()) placeAnchor(anchor); if (viewer) face(viewer); };
    const applyRtcFrame = (nextRtcFrame = readSceneRtcFrame(scene)) => {
        alive();
        activeRtcFrame = nextRtcFrame ?? null;
        const updatedLayers = new Set();
        for (const [layerName, parentGroup] of layerGroups.entries()) {
            syncLayerRtcTransform(parentGroup, layerName, activeRtcFrame);
            updatedLayers.add(layerName);
        }
        for (const body of bodies.values()) {
            if (body.freed) continue;
            updatedLayers.add(body.ref.layer);
            if (body.kind === "splat") applySplatRtc(body.binding, body.ref.layer);
            else if (exists(body.ref)) setPose(body.ref);
        }
        if (camera && activeRtcFrame?.cameraRelActiveOriginEusM) {
            camera.position.fromArray(activeRtcFrame.cameraRelActiveOriginEusM);
            if (activeRtcFrame.cameraQuaternion) {
                camera.quaternion.fromArray(activeRtcFrame.cameraQuaternion);
            }
            camera.updateMatrixWorld(true);
        }
        root.userData.rtcFrame = activeRtcFrame ? Object.freeze({
            activeOriginEcefM: activeRtcFrame.activeOriginEcefM ? [...activeRtcFrame.activeOriginEcefM] : null,
            frameCommitMode: "atomic-single-frame",
            vertexBuffersRebuilt: 0,
        }) : null;
        follow();
        root.updateMatrixWorld(true);
        return Object.freeze({
            frameCommitMode: "atomic-single-frame",
            vertexBuffersRebuilt: 0,
            updatedLayers: [...updatedLayers],
        });
    };
    if (activeRtcFrame) applyRtcFrame(activeRtcFrame);
    return {
        scene, root, camera,
        applyRtcFrame,
        apply(changes) {
            alive();
            if (changes.some((change) => !IN_PLACE.includes(change.kind))) return false;
            fresh = new Set();
            if (changes.some((change) => change.kind.startsWith("layer-") || MEMBERSHIP.includes(change.kind)) && !reconcile()) return false;
            const shownLayers = new Set(shown());
            const transforms = new Map(), geometries = new Map(), skinBinds = new Set(), poses = new Map();
            const triangleMasks = new Map(), splatMasks = new Map(), touched = new Map(), images = new Set(), removed = [];
            for (const change of changes) {
                if (change.kind === "pose") { poses.set(key(change.ref), change.ref); continue; }
                if (change.kind === "triangle-mask") { triangleMasks.set(key(change.ref), change.ref); continue; }
                if (change.kind === "splat-mask") { splatMasks.set(key(change.ref), change.ref); continue; }
                if (change.kind === "skin-bind") { if (shownLayers.has(change.ref.layer)) skinBinds.add(key(change.ref)); continue; }
                if (change.kind === "geometry") {
                    if (shownLayers.has(change.ref.layer)) {
                        const gKey = key(change.ref), attrs = geometries.get(gKey) ?? new Set();
                        attrs.add(change.component ?? "POSITION");
                        geometries.set(gKey, attrs);
                    }
                    continue;
                }
                if (change.kind === "asset-removed") { removed.push(change); continue; }
                if (change.kind === "entity" && shownLayers.has(change.ref.layer) && bodies.has(key(change.ref))) {
                    transforms.set(key(change.ref), change.ref);
                    continue;
                }
                if (!layers.includes(change.ref.layer)) continue;
                // A layer built by this reconcile already holds what the Scene holds.
                if (MEMBERSHIP.includes(change.kind)) { if (!fresh.has(change.ref.layer)) touched.set(key(change.ref), change.ref); }
                else if (change.kind === "entity") transforms.set(key(change.ref), change.ref);
                else if (change.kind === "image") images.add(key(change.ref));
            }
            for (const change of removed) forgetAsset(change.ref, change.component);
            for (const [entityKey, ref] of touched) { freeEntity(entityKey); if (exists(ref)) placeIn(ref); }
            for (const ref of transforms.values()) setEntityState(ref);
            for (const [geometryKey, writtenAttrs] of geometries) setGeometry(geometryKey, writtenAttrs);
            for (const skeletonRefKey of skinBinds) setSkinBind(skeletonRefKey);
            for (const ref of poses.values()) setPose(ref);
            for (const ref of triangleMasks.values()) setTriangleMask(ref);
            for (const ref of splatMasks.values()) setSplatMask(ref);
            for (const imageId of images) setPixels(imageId);
            const latestRtc = readSceneRtcFrame(scene);
            if (latestRtc) applyRtcFrame(latestRtc);
            else follow();
            updateImagesReady();
            return true;
        },
        refresh() {
            alive();
            if (!reconcile()) return false;
            const current = (source) => { const [layer, kind, name] = source.split("\u0000"); try { return scene.asset(layer, kind, name); } catch { return null; } };
            if ([...sources].some(([source, asset]) => current(source) !== asset)) return false;
            for (const layer of layers) {
                const present = new Set(scene.find({ layer }).map(key));
                for (const [entityKey, piece] of [...pieces]) if (piece.layer === layer && !present.has(entityKey)) freeEntity(entityKey);
                for (const ref of scene.find({ layer })) if (!pieces.has(key(ref))) placeIn(ref);
            }
            for (const layer of layers) for (const ref of scene.find({ layer })) setEntityState(ref);
            for (const geometryKey of dynamic.keys()) {
                const [layer, name] = geometryKey.split("\u0000");
                let g;
                try { g = scene.asset(layer, "geometries", name); } catch { continue; }
                const attrs = new Set(["POSITION"]);
                if (g.attributes.NORMAL) attrs.add("NORMAL");
                if (g.morphWeights) attrs.add("MORPH_WEIGHTS");
                setGeometry(geometryKey, attrs);
            }
            for (const body of bodies.values()) syncExistingBody(body);
            for (const imageId of imageTextures.keys()) setPixels(imageId);
            const latestRtc = readSceneRtcFrame(scene);
            if (latestRtc) applyRtcFrame(latestRtc);
            else follow();
            updateImagesReady();
            return true;
        },
        dispose,
    };
}
