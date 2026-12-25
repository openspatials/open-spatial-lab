// The Scene, version 0.8 (docs/engine/SCENE-CONTRACT-V0.md, sections 2, 3, 12 to 18): an ordered stack of layers of
// plain data. Importers write layers, systems read them through the calls below. Every write raises the revision by
// one and records a change; a system that asks for changes older than the kept log gets "all" and rebuilds.
// Version 0.2 adds skins: a layer's `bodies` assets (avatar-render/1 bind descriptions), the `skin` component and
// `writePose`, which records a change of kind "pose".
// Version 0.3 (section 13, item 1) adds `addEntity` and `removeEntity`, which record "entity-added" and "entity-removed".
// Versions 0.4 and 0.5 (sections 14 and 15) add `writeImage` ("image") for an image made with `dynamic: true`, `addAsset`
// and `removeAsset` ("asset-added", "asset-removed"), `attach: ref` on an entity with no parent, the "unlit" material
// model, the `billboard` component and the "select" sensor, the only sensor type a second writer's layer may hold.
// Version 0.8 (section 18, scene-avatar/1) adds neutral `skeletons` and `splats` asset tables, modular multi-mesh `skin`
// and articulated `splat` components, extended `writeGeometry` ("POSITION", "NORMAL", "MORPH_WEIGHTS"), `writeSkinBind`
// ("skin-bind"), `writeTriangleMask` ("triangle-mask") and `writeSplatMask` ("splat-mask").
import { composeTRS, multiplyMat4 } from "../core/math.mjs";
import { REQUIRED_ROLES, ROLE_ORDER } from "../core/humanoid-roles.mjs";
import { freezeDeep, validateField } from "./check.mjs";

export const SCENE_SCHEMA = "scene/0";
const KEPT_CHANGES = 4096;
const IDENTITY_PLACEMENT = Object.freeze({ translation: Object.freeze([0, 0, 0]), rotation: Object.freeze([0, 0, 0, 1]), scale: Object.freeze([1, 1, 1]) });
const LAYER_KINDS = ["content", "meaning"];
export const LAYER_ROLES = Object.freeze(["world", "overlay", "application", "extension", "debug"]);
export const ROLE_TO_WRITER_KIND = Object.freeze({
    world: "scene-manager",
    overlay: "scene-manager",
    application: "application",
    extension: "extension-mount",
    debug: "diagnostics",
});
export const CANONICAL_ASSET_ADD_ORDER = Object.freeze([
    "images",
    "textures",
    "materials",
    "geometries",
    "skeletons",
    "splats",
]);
const LAYER_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const ASSET_KINDS = ["geometries", "materials", "textures", "images", "bodies", "skeletons", "splats"];
// What addAsset may add, and where one asset names another: a texture its image, a material its textures, a skin or splat its assets.
const ADDABLE = ["geometries", "materials", "textures", "images", "bodies", "skeletons", "splats"];
const PRUNE_ASSET_ORDER = ["splats", "skeletons", "bodies", "geometries", "materials", "textures", "images"];
const MATERIAL_MODELS = ["pbr", "classic", "unlit"];
const TEXTURE_SLOTS = ["baseColorTexture", "metallicRoughnessTexture", "normalTexture", "occlusionTexture", "emissiveTexture"];
const ALPHA_MODES = ["OPAQUE", "MASK", "BLEND"];
const GEOMETRY_WRITABLE = ["POSITION", "NORMAL", "MORPH_WEIGHTS"];
const VRM_ROLES = new Set(ROLE_ORDER);
const WEAR_REGIONS = new Set(["head", "face", "upper", "arm_l", "arm_r", "hand_l", "hand_r", "lower", "leg_l", "leg_r", "foot_l", "foot_r"]);
const FORBIDDEN_RENDERER_KEYS = new Set([
    "isObject3D", "isBone", "isSkinnedMesh", "isMesh", "isBufferGeometry",
    "isMaterial", "isTexture", "matrixWorld", "modelViewMatrix", "threeConstructor",
]);
// A dynamic image is 1 to 1024 pixels a side, RGBA at 8 bits a channel, rows top to bottom (section 15.6).
const IMAGE_SIDE = 1024;
/**
 * A layer written by something that is not an importer (section 15.1): the application's own layers, such as
 * `visitors`, and the extension mount's `extensions`. They say so with `source.format: "application"`. Such a layer may
 * hold `select` sensors and no other sensor type (section 15.4).
 */
export const SECOND_WRITER_FORMAT = "application";
export const isSecondWriterLayer = (header) => header?.source?.format === SECOND_WRITER_FORMAT;

/** Backward-compatible operational role inference when legacy callers omit `layer.role`. */
export function inferLayerRole(layer, name = layer?.name) {
    if (typeof layer?.role === "string") return layer.role;
    if (layer?.source?.format === SECOND_WRITER_FORMAT) {
        if (name === "extensions") return "extension";
        if (name === "debug") return "debug";
        return "application";
    }
    return name === "world" ? "world" : "overlay";
}

/** True when a layer header defines at least one active sky, ambient colour, or IBL environment field. */
export function hasActiveEnvironment(header) {
    const env = header?.environment;
    if (!env || typeof env !== "object") return false;
    return Boolean(env.background != null || env.image != null || env.color != null);
}

function evaluateActiveEnvironment(headers, call = "scene") {
    const candidates = headers.filter((h) => h.visible === true && hasActiveEnvironment(h));
    if (!candidates.length) return null;
    if (candidates.length === 1) {
        return { layer: candidates[0].name, environment: candidates[0].environment, precedence: candidates[0].environmentPrecedence ?? null };
    }
    const missing = candidates.filter((c) => !Number.isSafeInteger(c.environmentPrecedence) || c.environmentPrecedence < 0).map((c) => c.name);
    if (missing.length) {
        throw new TypeError(`${call}: multiple visible environment layers (${candidates.map((c) => c.name).join(", ")}) lack integer environmentPrecedence on ${missing.join(", ")} (conflicting-active-environment)`);
    }
    const maxPrec = Math.max(...candidates.map((c) => c.environmentPrecedence));
    const winners = candidates.filter((c) => c.environmentPrecedence === maxPrec);
    if (winners.length > 1) {
        throw new TypeError(`${call}: tied maximum environmentPrecedence=${maxPrec} across visible layers (${winners.map((w) => w.name).join(", ")}) (conflicting-active-environment)`);
    }
    return { layer: winners[0].name, environment: winners[0].environment, precedence: maxPrec };
}

/** Resolves the single active sky/IBL/ambient environment across visible Scene layers. */
export function resolveActiveEnvironment(scene) {
    const headers = scene.layers().map((name) => scene.layer(name));
    const resolved = evaluateActiveEnvironment(headers, "resolveActiveEnvironment");
    return resolved ? freezeDeep(resolved) : null;
}

function rankedNavigationHeaders(scene) {
    return scene.layers()
        .map((name, index) => ({ header: scene.layer(name), index }))
        .filter(({ header }) => header.visible === true && header.kind === "content" && (header.role === "world" || header.role === "overlay"))
        .sort((a, b) => {
            const rankA = Number.isSafeInteger(a.header.navigationPrecedence) ? a.header.navigationPrecedence : (a.header.role === "world" ? 1 : 0);
            const rankB = Number.isSafeInteger(b.header.navigationPrecedence) ? b.header.navigationPrecedence : (b.header.role === "world" ? 1 : 0);
            return rankB !== rankA ? rankB - rankA : a.index - b.index;
        })
        .map(({ header }) => header);
}

/** Resolves the single active navigation configuration across visible content layers (authored beats defaults). */
export function resolveActiveNavigation(scene) {
    const ranked = rankedNavigationHeaders(scene);
    const authored = ranked.find((h) => h.navigation != null);
    if (authored) return freezeDeep({ layer: authored.name, navigation: authored.navigation, source: "authored" });
    const defaulted = ranked.find((h) => h.defaults?.navigation != null);
    if (defaulted) return freezeDeep({ layer: defaulted.name, navigation: defaulted.defaults.navigation, source: "defaults" });
    return null;
}

/** Resolves the arrival viewpoint entity ref (or framed default camera) across visible content layers. */
export function resolveArrivalCamera(scene) {
    const ranked = rankedNavigationHeaders(scene);
    for (const header of ranked) {
        for (const ref of scene.find({ component: "camera", layer: header.name })) {
            const entity = scene.get(ref);
            if (entity.visible === false) continue;
            if (entity.components?.camera?.arrival === true) {
                return freezeDeep({ ref: { layer: ref.layer, id: ref.id }, layer: header.name, camera: entity.components.camera, source: "entity" });
            }
        }
    }
    for (const header of ranked) {
        if (header.defaults?.camera != null) {
            return freezeDeep({ ref: null, layer: header.name, camera: header.defaults.camera, source: "defaults" });
        }
    }
    return null;
}

/** Lists cross-layer attached entity refs whose target chain is currently missing from the Scene. */
export function orphanedAttachments(scene, layerName = null) {
    const presentLayers = new Set(scene.layers());
    const targetNames = layerName === null ? [...presentLayers] : [scene.layer(layerName).name];
    const targetAlive = (ref, seen) => {
        const pair = `${ref?.layer}\u0000${ref?.id}`;
        if (!ref || seen.has(pair) || !presentLayers.has(ref.layer)) return false;
        seen.add(pair);
        let entity;
        try { entity = scene.get(ref); } catch { return false; }
        while (entity.parent !== null) {
            try { entity = scene.get({ layer: ref.layer, id: entity.parent }); } catch { return false; }
        }
        return entity.attach != null ? targetAlive(entity.attach, seen) : true;
    };
    const orphaned = [];
    for (const name of targetNames) {
        for (const ref of scene.find({ layer: name })) {
            const entity = scene.get(ref);
            if (entity.attach == null) continue;
            if (!targetAlive(entity.attach, new Set([`${name}\u0000${entity.id}`]))) {
                orphaned.push(Object.freeze({ layer: name, id: entity.id }));
            }
        }
    }
    return Object.freeze(orphaned);
}

/** Creates a single-layer capability-attenuated writer handle scoped strictly to `layerName`. */
export function createLayerWriter(scene, layerName, ownerInput = null) {
    if (!scene || typeof scene.layer !== "function") throw new TypeError("createLayerWriter: expected a Scene");
    if (typeof layerName !== "string" || !layerName) throw new TypeError("createLayerWriter: expected a layer name");
    const initialHeader = scene.layer(layerName);
    const actor = Object.freeze({
        writerKind: ownerInput?.writerKind ?? initialHeader.owner.writerKind,
        writerId: ownerInput?.writerId ?? initialHeader.owner.writerId,
        ownedLayer: layerName,
    });
    if (actor.writerKind !== initialHeader.owner.writerKind || actor.writerId !== initialHeader.owner.writerId) {
        throw new TypeError(`createLayerWriter: actor (${JSON.stringify(actor.writerKind)}, ${JSON.stringify(actor.writerId)}) does not match layer ${JSON.stringify(layerName)} owner (cross-layer-mutation-leak)`);
    }
    const scopedRef = (idOrRef, opName) => {
        if (typeof idOrRef === "string" && idOrRef) return { layer: layerName, id: idOrRef };
        if (idOrRef && typeof idOrRef === "object") {
            if (idOrRef.layer !== undefined && idOrRef.layer !== layerName) {
                throw new TypeError(`${opName}: writer for ${JSON.stringify(layerName)} cannot mutate foreign layer ${JSON.stringify(idOrRef.layer)} (cross-layer-mutation-leak)`);
            }
            if (typeof idOrRef.id === "string" && idOrRef.id) return { layer: layerName, id: idOrRef.id };
        }
        throw new TypeError(`${opName}: expected an entity id or scoped ref for layer ${JSON.stringify(layerName)}`);
    };
    return Object.freeze({
        get layer() { return layerName; },
        get owner() { return actor; },
        addEntity(entity) { return scene.addEntity(layerName, entity, { actor }); },
        removeEntity(idOrRef) { return scene.removeEntity(scopedRef(idOrRef, "writer.removeEntity"), { actor }); },
        write(idOrRef, component, value) { return scene.write(scopedRef(idOrRef, "writer.write"), component, value, { actor }); },
        writePose(idOrRef, pose) { return scene.writePose(scopedRef(idOrRef, "writer.writePose"), pose, { actor }); },
        writeGeometry(key, attribute, array) { return scene.writeGeometry(layerName, key, attribute, array, { actor }); },
        writeImage(key, payload) { return scene.writeImage(layerName, key, payload, { actor }); },
        writeSkinBind(key, bind) { return scene.writeSkinBind(layerName, key, bind, { actor }); },
        writeTriangleMask(idOrRef, slotId, hiding) { return scene.writeTriangleMask(scopedRef(idOrRef, "writer.writeTriangleMask"), slotId, hiding, { actor }); },
        writeSplatMask(idOrRef, hiding) { return scene.writeSplatMask(scopedRef(idOrRef, "writer.writeSplatMask"), hiding, { actor }); },
        addAsset(kind, key, asset) { return scene.addAsset(layerName, kind, key, asset, { actor }); },
        removeAsset(kind, key) { return scene.removeAsset(layerName, kind, key, { actor }); },
        setVisible(visible) { return scene.setLayerVisible(layerName, visible, { actor }); },
        close() { return scene.removeLayer(layerName, { actor }); },
        orphanedAttachments() { return orphanedAttachments(scene, layerName); },
        pruneOrphans({ removeUnusedAssets = false, candidateAssets = null } = {}) {
            const orphanRoots = new Set(orphanedAttachments(scene, layerName).map((r) => r.id));
            if (!orphanRoots.size) return freezeDeep({ removedEntityIds: [], removedAssets: {} });
            const allEntities = scene.find({ layer: layerName }).map((r) => scene.get(r));
            const childrenByParent = new Map();
            for (const ent of allEntities) {
                if (ent.parent === null) continue;
                const list = childrenByParent.get(ent.parent) ?? [];
                list.push(ent.id);
                childrenByParent.set(ent.parent, list);
            }
            const removedEntityIds = [];
            const visitPostOrder = (id) => {
                for (const childId of childrenByParent.get(id) ?? []) visitPostOrder(childId);
                scene.removeEntity({ layer: layerName, id }, { actor });
                removedEntityIds.push(id);
            };
            for (const rootId of orphanRoots) visitPostOrder(rootId);
            const removedAssets = {};
            if (removeUnusedAssets && candidateAssets && typeof candidateAssets === "object") {
                for (const kind of PRUNE_ASSET_ORDER) {
                    for (const key of candidateAssets[kind] ?? []) {
                        try {
                            scene.removeAsset(layerName, kind, key, { actor });
                            (removedAssets[kind] ??= []).push(key);
                        } catch {
                            // Asset is still referenced by remaining entities in this layer; leave intact.
                        }
                    }
                }
            }
            return freezeDeep({ removedEntityIds, removedAssets });
        },
    });
}

function checkNoRendererLeak(value, path, seen = new WeakSet()) {
    if (typeof value === "function") throw new TypeError(`${path}: functions are forbidden in Scene data (three-object-leak)`);
    if (typeof value === "string") {
        if (value.startsWith("THREE.")) throw new TypeError(`${path}: forbidden renderer tag ${JSON.stringify(value)} (three-object-leak)`);
        return;
    }
    if (!value || typeof value !== "object" || ArrayBuffer.isView(value) || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) checkNoRendererLeak(value[i], `${path}[${i}]`, seen);
        return;
    }
    for (const [k, v] of Object.entries(value)) {
        const sub = `${path}.${k}`;
        if (FORBIDDEN_RENDERER_KEYS.has(k)) throw new TypeError(`${sub}: forbidden renderer handle key ${JSON.stringify(k)} (three-object-leak)`);
        checkNoRendererLeak(v, sub, seen);
    }
}

function checkTransform(value, path) {
    if (!value || typeof value !== "object") throw new TypeError(`${path}: expected transform`);
    validateField("vec3", value.translation, `${path}.translation`);
    validateField("quaternion", value.rotation, `${path}.rotation`);
    validateField("vec3", value.scale, `${path}.scale`);
    return freezeDeep({ translation: [...value.translation], rotation: [...value.rotation], scale: [...value.scale] });
}

function checkMat4List(matrices, count, path) {
    if (!Array.isArray(matrices) || matrices.length !== count) throw new TypeError(`${path}: expected ${count} matrices`);
    matrices.forEach((matrix, i) => {
        validateField("numbers", matrix, `${path}[${i}]`);
        if (matrix.length !== 16) throw new TypeError(`${path}[${i}]: expected 16 numbers`);
    });
}

function isNumberSequence(seq) {
    return Array.isArray(seq) || (ArrayBuffer.isView(seq) && !(seq instanceof DataView));
}

function checkFiniteSequence(seq, expectedLength, path, predicate = null) {
    if (!isNumberSequence(seq) || seq.length !== expectedLength) {
        throw new TypeError(`${path}: expected ${expectedLength} numbers, got ${seq?.length}`);
    }
    for (let i = 0; i < expectedLength; i++) {
        const v = seq[i];
        if (typeof v !== "number" || !Number.isFinite(v) || (predicate && !predicate(v))) {
            throw new TypeError(`${path}[${i}]: invalid number ${v}`);
        }
    }
}

function checkUnitQuat(quat, path) {
    checkFiniteSequence(quat, 4, path);
    const norm = Math.hypot(quat[0], quat[1], quat[2], quat[3]);
    if (Math.abs(norm - 1) > 1e-3) throw new TypeError(`${path}: quaternion norm ${norm} differs from 1`);
}

function checkJointHierarchy(jointIds, parentJointIds, path) {
    if (!Array.isArray(jointIds) || jointIds.length < 1 || !jointIds.every((id) => typeof id === "string" && id.length > 0) || new Set(jointIds).size !== jointIds.length) {
        throw new TypeError(`${path}.jointIds: expected non-empty unique strings`);
    }
    if (!Array.isArray(parentJointIds) || parentJointIds.length !== jointIds.length) {
        throw new TypeError(`${path}.parentJointIds: expected ${jointIds.length} entries`);
    }
    const indexById = new Map(jointIds.map((id, i) => [id, i]));
    for (let i = 0; i < jointIds.length; i++) {
        const seen = new Set([jointIds[i]]);
        let parent = parentJointIds[i];
        while (parent !== null) {
            if (typeof parent !== "string" || !indexById.has(parent) || seen.has(parent)) {
                throw new TypeError(`${path}.parentJointIds: invalid or cyclic parent ${JSON.stringify(parent)}`);
            }
            seen.add(parent);
            parent = parentJointIds[indexById.get(parent)];
        }
    }
    return indexById;
}

/**
 * The plain shape of a completed avatar pose, copied: the matrices are numbers in arrays of 16, one per joint, plus
 * optional rigid proxy transforms (`completed-pose/1`). Full format validation stays with the renderer that draws it.
 */
function checkPose(pose, path) {
    if (!pose || typeof pose !== "object") throw new TypeError(`${path}: expected a completed pose`);
    validateField("numbers", pose.rootMatrix, `${path}.rootMatrix`);
    if (pose.rootMatrix.length !== 16) throw new TypeError(`${path}.rootMatrix: expected 16 numbers`);
    validateField("strings", pose.jointIds, `${path}.jointIds`);
    if (!Array.isArray(pose.jointLocalMatrices) || pose.jointLocalMatrices.length !== pose.jointIds.length) throw new TypeError(`${path}.jointLocalMatrices: expected one matrix per joint`);
    pose.jointLocalMatrices.forEach((matrix, i) => { validateField("numbers", matrix, `${path}.jointLocalMatrices[${i}]`); if (matrix.length !== 16) throw new TypeError(`${path}.jointLocalMatrices[${i}]: expected 16 numbers`); });
    if (!Array.isArray(pose.attachments)) throw new TypeError(`${path}.attachments: expected an array`);
    if (pose.proxyTransforms !== undefined) {
        if (!pose.proxyTransforms || typeof pose.proxyTransforms !== "object" || Array.isArray(pose.proxyTransforms)) {
            throw new TypeError(`${path}.proxyTransforms: expected a proxy transform map`);
        }
        for (const [proxyId, entry] of Object.entries(pose.proxyTransforms)) {
            const pPath = `${path}.proxyTransforms.${proxyId}`;
            if (!proxyId || !entry || typeof entry !== "object") throw new TypeError(`${pPath}: expected proxy transform entry`);
            if (typeof entry.role !== "string" || !VRM_ROLES.has(entry.role)) throw new TypeError(`${pPath}.role: invalid humanoid role ${JSON.stringify(entry.role)}`);
            validateField("vec3", entry.position_m, `${pPath}.position_m`);
            checkUnitQuat(entry.rotation, `${pPath}.rotation`);
            validateField("vec3", entry.scale, `${pPath}.scale`);
            validateField("numbers", entry.localOrHolderMatrix, `${pPath}.localOrHolderMatrix`);
            if (entry.localOrHolderMatrix.length !== 16) throw new TypeError(`${pPath}.localOrHolderMatrix: expected 16 numbers`);
        }
    }
    return freezeDeep(structuredClone(pose));
}

/** Validates a legacy `avatar-render/1` body asset (section 12). */
function checkBody(body, path) {
    if (!body || typeof body !== "object" || body.schema !== "avatar-render/1") {
        throw new TypeError(`${path} is not an avatar-render/1 bind description`);
    }
}

/** Validates a neutral `assets.skeletons` entry (section 18.4.1). */
function checkSkeleton(skeleton, path) {
    if (!skeleton || typeof skeleton !== "object" || skeleton.type !== "skeleton") {
        throw new TypeError(`${path}: expected type "skeleton"`);
    }
    if (typeof skeleton.roleSet !== "string" || !skeleton.roleSet) throw new TypeError(`${path}.roleSet: expected a non-empty string`);
    if (skeleton.dynamicBind !== undefined && typeof skeleton.dynamicBind !== "boolean") throw new TypeError(`${path}.dynamicBind: expected a boolean`);
    const indexById = checkJointHierarchy(skeleton.jointIds, skeleton.parentJointIds, path);
    checkMat4List(skeleton.bindLocalMatrices, skeleton.jointIds.length, `${path}.bindLocalMatrices`);
    checkMat4List(skeleton.inverseBindMatrices, skeleton.jointIds.length, `${path}.inverseBindMatrices`);
    if (skeleton.roleMap !== undefined) {
        if (!skeleton.roleMap || typeof skeleton.roleMap !== "object" || Array.isArray(skeleton.roleMap)) {
            throw new TypeError(`${path}.roleMap: expected an object`);
        }
        for (const [role, jointId] of Object.entries(skeleton.roleMap)) {
            if (skeleton.roleSet === "vrm-humanoid/1" && !VRM_ROLES.has(role)) {
                throw new TypeError(`${path}.roleMap: unknown vrm-humanoid/1 role ${JSON.stringify(role)}`);
            }
            if (typeof jointId !== "string" || !indexById.has(jointId)) {
                throw new TypeError(`${path}.roleMap.${role}: unknown joint ${JSON.stringify(jointId)}`);
            }
        }
        if (skeleton.roleSet === "vrm-humanoid/1") {
            for (const req of REQUIRED_ROLES) {
                if (!Object.hasOwn(skeleton.roleMap, req)) {
                    throw new TypeError(`${path}.roleMap: missing required role ${JSON.stringify(req)}`);
                }
            }
        }
    }
}

function checkWearRegionList(regions, path, requireUnique = false) {
    if (!Array.isArray(regions) || !regions.every((r) => typeof r === "string" && WEAR_REGIONS.has(r))) {
        throw new TypeError(`${path}: expected canonical wear regions`);
    }
    if (requireUnique && new Set(regions).size !== regions.length) {
        throw new TypeError(`${path}: duplicate wear regions`);
    }
}

/** Validates extended mesh geometry fields (`JOINTS_0`, `WEIGHTS_0`, `triangleRegions`, `morphTargets`, `morphWeights`). */
function checkGeometry(geometry, path) {
    if (!geometry || typeof geometry !== "object") throw new TypeError(`${path}: expected a geometry asset`);
    if (geometry.type !== "mesh") return;
    if (geometry.dynamic !== undefined && typeof geometry.dynamic !== "boolean") throw new TypeError(`${path}.dynamic: expected a boolean`);
    const attrs = geometry.attributes;
    if (!attrs || typeof attrs !== "object") throw new TypeError(`${path}.attributes: expected mesh attributes`);
    const pos = attrs.POSITION;
    if (!isNumberSequence(pos) || pos.length < 3 || pos.length % 3 !== 0) {
        throw new TypeError(`${path}.attributes.POSITION: length must be a positive multiple of 3`);
    }
    checkFiniteSequence(pos, pos.length, `${path}.attributes.POSITION`);
    const vertexCount = pos.length / 3;
    if (attrs.NORMAL !== undefined) checkFiniteSequence(attrs.NORMAL, 3 * vertexCount, `${path}.attributes.NORMAL`);
    if (attrs.JOINTS_0 !== undefined) checkFiniteSequence(attrs.JOINTS_0, 4 * vertexCount, `${path}.attributes.JOINTS_0`, (v) => Number.isSafeInteger(v) && v >= 0);
    if (attrs.WEIGHTS_0 !== undefined) checkFiniteSequence(attrs.WEIGHTS_0, 4 * vertexCount, `${path}.attributes.WEIGHTS_0`, (v) => v >= 0);
    // glTF leaves the index list out when the vertices are drawn in order; its importer says so with null.
    if (geometry.indices !== undefined && geometry.indices !== null) {
        if (!isNumberSequence(geometry.indices) || geometry.indices.length < 1) throw new TypeError(`${path}.indices: expected non-empty index array`);
        checkFiniteSequence(geometry.indices, geometry.indices.length, `${path}.indices`, (v) => Number.isSafeInteger(v) && v >= 0 && v < vertexCount);
    }
    if (geometry.triangleRegions !== undefined) {
        const triCount = geometry.indices ? Math.floor(geometry.indices.length / 3) : Math.floor(vertexCount / 3);
        checkWearRegionList(geometry.triangleRegions, `${path}.triangleRegions`);
        if (geometry.triangleRegions.length !== triCount) throw new TypeError(`${path}.triangleRegions: expected ${triCount} entries`);
    }
    if (geometry.morphTargets !== undefined) {
        if (!Array.isArray(geometry.morphTargets)) throw new TypeError(`${path}.morphTargets: expected an array`);
        geometry.morphTargets.forEach((mt, i) => {
            if (!mt || typeof mt !== "object" || typeof mt.name !== "string" || !mt.name) throw new TypeError(`${path}.morphTargets[${i}]: expected named morph target`);
            checkFiniteSequence(mt.POSITION, 3 * vertexCount, `${path}.morphTargets[${i}].POSITION`);
            if (mt.NORMAL !== undefined) checkFiniteSequence(mt.NORMAL, 3 * vertexCount, `${path}.morphTargets[${i}].NORMAL`);
        });
    }
    if (geometry.morphWeights !== undefined) {
        const targetCount = Array.isArray(geometry.morphTargets) ? geometry.morphTargets.length : 0;
        checkFiniteSequence(geometry.morphWeights, targetCount, `${path}.morphWeights`);
    }
}

/** Validates a neutral `assets.splats` entry and its articulation binding (section 18.6.1). */
function checkSplatAsset(splat, assets, path) {
    if (!splat || typeof splat !== "object" || splat.type !== "splat") throw new TypeError(`${path}: expected type "splat"`);
    if (splat.kernel !== "ellipse") throw new TypeError(`${path}.kernel: expected "ellipse"`);
    if (splat.colorSpace !== "lin_rec709_display" && splat.colorSpace !== "srgb_rec709_display") {
        throw new TypeError(`${path}.colorSpace: expected "lin_rec709_display" or "srgb_rec709_display"`);
    }
    if (splat.scaleSpace !== "linear" && splat.scaleSpace !== "log") {
        throw new TypeError(`${path}.scaleSpace: expected "linear" or "log"`);
    }
    const { count } = splat;
    if (!Number.isSafeInteger(count) || count < 1) throw new TypeError(`${path}.count: expected integer >= 1`);
    if (splat.dynamic !== undefined && typeof splat.dynamic !== "boolean") throw new TypeError(`${path}.dynamic: expected a boolean`);
    if (splat.splatRegions !== undefined) {
        checkWearRegionList(splat.splatRegions, `${path}.splatRegions`);
        if (splat.splatRegions.length !== count) throw new TypeError(`${path}.splatRegions: expected ${count} entries`);
    }
    const attrs = splat.attributes;
    if (!attrs || typeof attrs !== "object") throw new TypeError(`${path}.attributes: expected splat attributes`);
    checkFiniteSequence(attrs.POSITION, 3 * count, `${path}.attributes.POSITION`);
    checkFiniteSequence(attrs.ROTATION, 4 * count, `${path}.attributes.ROTATION`);
    for (let i = 0; i < count; i++) {
        const o = 4 * i;
        const norm = Math.hypot(attrs.ROTATION[o], attrs.ROTATION[o + 1], attrs.ROTATION[o + 2], attrs.ROTATION[o + 3]);
        if (Math.abs(norm - 1) > 1e-3) throw new TypeError(`${path}.attributes.ROTATION[${i}]: quaternion norm ${norm} differs from 1`);
    }
    checkFiniteSequence(attrs.SCALE, 3 * count, `${path}.attributes.SCALE`, splat.scaleSpace === "linear" ? (v) => v >= 0 : null);
    checkFiniteSequence(attrs.OPACITY, count, `${path}.attributes.OPACITY`, (v) => v >= 0 && v <= 1);
    checkFiniteSequence(attrs.SH_0, 3 * count, `${path}.attributes.SH_0`);
    if (attrs.SH_1 !== undefined) checkFiniteSequence(attrs.SH_1, 9 * count, `${path}.attributes.SH_1`);
    if (attrs.SH_2 !== undefined) {
        if (attrs.SH_1 === undefined) throw new TypeError(`${path}.attributes.SH_2: requires SH_1`);
        checkFiniteSequence(attrs.SH_2, 15 * count, `${path}.attributes.SH_2`);
    }
    if (attrs.SH_3 !== undefined) {
        if (attrs.SH_1 === undefined || attrs.SH_2 === undefined) throw new TypeError(`${path}.attributes.SH_3: requires SH_1 and SH_2`);
        checkFiniteSequence(attrs.SH_3, 21 * count, `${path}.attributes.SH_3`);
    }
    const binding = splat.binding;
    if (!binding || typeof binding !== "object") throw new TypeError(`${path}.binding: missing splat binding (splat-missing-binding)`);
    if (binding.mode === "static") {
        // A photo scan: nothing moves its splats; its entity's own transform places it (section 18.6.4).
    } else if (binding.mode === "joint-weights") {
        const skel = assets.skeletons?.[binding.skeleton];
        if (!skel) throw new TypeError(`${path}.binding: missing skeleton ${JSON.stringify(binding.skeleton)} (splat-missing-binding)`);
        const jointCount = skel.jointIds.length;
        checkFiniteSequence(binding.JOINTS_0, 4 * count, `${path}.binding.JOINTS_0`, (v) => Number.isSafeInteger(v) && v >= 0 && v < jointCount);
        checkFiniteSequence(binding.WEIGHTS_0, 4 * count, `${path}.binding.WEIGHTS_0`, (v) => v >= 0);
        for (let i = 0; i < count; i++) {
            const o = 4 * i;
            if (binding.WEIGHTS_0[o] + binding.WEIGHTS_0[o + 1] + binding.WEIGHTS_0[o + 2] + binding.WEIGHTS_0[o + 3] <= 0) {
                throw new TypeError(`${path}.binding.WEIGHTS_0: splat ${i} has zero total weight (splat-missing-binding)`);
            }
        }
    } else if (binding.mode === "rigid-proxies") {
        const { proxyIds, proxyRoles, PROXY_INDEX } = binding;
        if (!Array.isArray(proxyIds) || proxyIds.length < 1 || !proxyIds.every((id) => typeof id === "string" && id.length > 0) || new Set(proxyIds).size !== proxyIds.length) {
            throw new TypeError(`${path}.binding.proxyIds: expected non-empty unique strings (splat-missing-binding)`);
        }
        if (!proxyRoles || typeof proxyRoles !== "object" || Array.isArray(proxyRoles)) {
            throw new TypeError(`${path}.binding.proxyRoles: expected role map (splat-missing-binding)`);
        }
        const roleKeys = Object.keys(proxyRoles);
        if (roleKeys.length !== proxyIds.length || proxyIds.some((id) => !Object.hasOwn(proxyRoles, id))) {
            throw new TypeError(`${path}.binding.proxyRoles: keys do not match proxyIds (splat-missing-binding)`);
        }
        for (const [pid, role] of Object.entries(proxyRoles)) {
            if (typeof role !== "string" || !VRM_ROLES.has(role)) {
                throw new TypeError(`${path}.binding.proxyRoles.${pid}: invalid role ${JSON.stringify(role)} (splat-missing-binding)`);
            }
        }
        if (!isNumberSequence(PROXY_INDEX) || PROXY_INDEX.length !== count) {
            throw new TypeError(`${path}.binding.PROXY_INDEX: expected ${count} proxy indices (splat-missing-binding)`);
        }
        for (let i = 0; i < count; i++) {
            const idx = PROXY_INDEX[i];
            if (!Number.isSafeInteger(idx) || idx < 0 || idx >= proxyIds.length) {
                throw new TypeError(`${path}.binding.PROXY_INDEX[${i}]: index ${idx} out of range (splat-missing-binding)`);
            }
        }
        if (binding.proxyRestInverseMatrices !== undefined) {
            checkMat4List(binding.proxyRestInverseMatrices, proxyIds.length, `${path}.binding.proxyRestInverseMatrices`);
        }
    } else if (binding.mode === "cage-deform") {
        const cage = assets.geometries?.[binding.cageGeometry];
        if (!cage || cage.type !== "mesh") throw new TypeError(`${path}.binding: missing mesh cageGeometry ${JSON.stringify(binding.cageGeometry)} (splat-missing-binding)`);
        const k = binding.weightsPerSplat;
        if (k !== 4 && k !== 8) throw new TypeError(`${path}.binding.weightsPerSplat: expected 4 or 8 (splat-missing-binding)`);
        const cageVertexCount = cage.attributes.POSITION.length / 3;
        checkFiniteSequence(binding.CAGE_INDICES, k * count, `${path}.binding.CAGE_INDICES`, (v) => Number.isSafeInteger(v) && v >= 0 && v < cageVertexCount);
        checkFiniteSequence(binding.CAGE_WEIGHTS, k * count, `${path}.binding.CAGE_WEIGHTS`);
    } else {
        throw new TypeError(`${path}.binding.mode: unsupported mode ${JSON.stringify(binding.mode)} (splat-missing-binding)`);
    }
}

function normalizeBinaryMask(mask, expectedLength, path) {
    if (!isNumberSequence(mask) || mask.length !== expectedLength) {
        throw new TypeError(`${path}: expected length ${expectedLength}, got ${mask?.length}`);
    }
    for (let i = 0; i < expectedLength; i++) {
        if (mask[i] !== 0 && mask[i] !== 1) throw new TypeError(`${path}[${i}]: expected 0 or 1`);
    }
    return mask instanceof Uint8Array ? new Uint8Array(mask) : Array.from(mask);
}

function resolvePrimitiveHiding(hiding, pIndex, geomKey) {
    if (!hiding || typeof hiding !== "object" || Array.isArray(hiding)) return hiding;
    if (hiding.byPrimitive !== undefined) {
        const byPrim = hiding.byPrimitive;
        if (Array.isArray(byPrim)) return byPrim[pIndex];
        if (byPrim && typeof byPrim === "object") {
            if (geomKey && Object.hasOwn(byPrim, geomKey)) return byPrim[geomKey];
            if (Object.hasOwn(byPrim, pIndex)) return byPrim[pIndex];
            if (Object.hasOwn(byPrim, String(pIndex))) return byPrim[String(pIndex)];
        }
        return undefined;
    }
    return hiding;
}

function normalizeSlotTriangleHiding(hiding, primitives, geometries, path) {
    if (!hiding || typeof hiding !== "object" || Array.isArray(hiding)) throw new TypeError(`${path}: expected triangle hiding descriptor`);
    if (hiding.byPrimitive === undefined) {
        let first = null;
        for (let pIndex = 0; pIndex < primitives.length; pIndex++) {
            const prim = primitives[pIndex];
            const geom = geometries?.[prim?.geometry];
            const normalized = normalizeTriangleHiding(hiding, geom, primitives.length > 1 ? `${path}[${pIndex}]` : path);
            if (!first) first = normalized;
        }
        return first;
    }
    if (hiding.hidingMode !== undefined && hiding.hidingMode !== "triangle-mask") {
        throw new TypeError(`${path}.hidingMode: expected "triangle-mask"`);
    }
    const rawByPrim = hiding.byPrimitive;
    if (!rawByPrim || typeof rawByPrim !== "object") {
        throw new TypeError(`${path}.byPrimitive: expected an object or array of per-primitive hiding descriptors`);
    }
    if (Array.isArray(rawByPrim) && rawByPrim.length > primitives.length) {
        throw new TypeError(`${path}.byPrimitive: length ${rawByPrim.length} exceeds slot primitives (${primitives.length})`);
    }
    if (!Array.isArray(rawByPrim)) {
        const validGeomKeys = new Set(primitives.map((p) => p.geometry));
        for (const k of Object.keys(rawByPrim)) {
            const asIndex = /^(?:0|[1-9]\d*)$/.test(k) ? Number(k) : -1;
            const validIdx = asIndex >= 0 && asIndex < primitives.length;
            if (!validGeomKeys.has(k) && !validIdx) {
                throw new TypeError(`${path}.byPrimitive: unknown primitive key ${JSON.stringify(k)}`);
            }
        }
    }
    const byPrimitive = {};
    const hiddenRegionSet = new Set();
    for (let pIndex = 0; pIndex < primitives.length; pIndex++) {
        const prim = primitives[pIndex];
        const entry = resolvePrimitiveHiding(hiding, pIndex, prim.geometry);
        if (entry === undefined) continue;
        const geom = geometries?.[prim?.geometry];
        const normalized = normalizeTriangleHiding(entry, geom, `${path}.byPrimitive[${JSON.stringify(prim.geometry)}]`);
        byPrimitive[prim.geometry] = normalized;
        for (const region of normalized.hiddenRegions) hiddenRegionSet.add(region);
    }
    if (!Object.keys(byPrimitive).length) {
        throw new TypeError(`${path}.byPrimitive: expected at least one primitive triangle hiding descriptor`);
    }
    return {
        outerMeshSchemaRef: hiding.outerMeshSchemaRef ?? "avatar-outer-mesh/0",
        hidingMode: "triangle-mask",
        hiddenRegions: [...hiddenRegionSet],
        byPrimitive,
    };
}

function normalizeTriangleHiding(hiding, geometry, path) {
    if (!hiding || typeof hiding !== "object" || Array.isArray(hiding)) throw new TypeError(`${path}: expected triangle hiding descriptor`);
    if (hiding.hidingMode !== undefined && hiding.hidingMode !== "triangle-mask") {
        throw new TypeError(`${path}.hidingMode: expected "triangle-mask"`);
    }
    const hiddenRegions = hiding.hiddenRegions ?? [];
    checkWearRegionList(hiddenRegions, `${path}.hiddenRegions`, true);
    const vertexCount = geometry.attributes.POSITION.length / 3;
    const baseIndices = geometry.indices ? Array.from(geometry.indices) : Array.from({ length: vertexCount }, (_, i) => i);
    const triCount = Math.floor(baseIndices.length / 3);
    const mask = normalizeBinaryMask(hiding.triangleVisibilityMask, triCount, `${path}.triangleVisibilityMask`);
    const derivedActive = [];
    for (let t = 0; t < triCount; t++) {
        if (mask[t] === 1) derivedActive.push(baseIndices[3 * t], baseIndices[3 * t + 1], baseIndices[3 * t + 2]);
    }
    if (hiding.activeIndices !== undefined) {
        if (!isNumberSequence(hiding.activeIndices) || hiding.activeIndices.length !== derivedActive.length) {
            throw new TypeError(`${path}.activeIndices: length ${hiding.activeIndices?.length} does not match derived visible indices (${derivedActive.length})`);
        }
        for (let i = 0; i < derivedActive.length; i++) {
            if (hiding.activeIndices[i] !== derivedActive[i]) {
                throw new TypeError(`${path}.activeIndices[${i}]: expected ${derivedActive[i]}, got ${hiding.activeIndices[i]}`);
            }
        }
    }
    return {
        outerMeshSchemaRef: hiding.outerMeshSchemaRef ?? "avatar-outer-mesh/0",
        hidingMode: "triangle-mask",
        hiddenRegions: [...hiddenRegions],
        triangleVisibilityMask: mask,
        activeIndices: derivedActive,
    };
}

function normalizeSplatHiding(hiding, count, path) {
    if (!hiding || typeof hiding !== "object" || Array.isArray(hiding)) throw new TypeError(`${path}: expected splat hiding descriptor`);
    if (hiding.hidingMode !== undefined && hiding.hidingMode !== "alpha-or-splat-cull") {
        throw new TypeError(`${path}.hidingMode: expected "alpha-or-splat-cull"`);
    }
    const hiddenRegions = hiding.hiddenRegions ?? [];
    checkWearRegionList(hiddenRegions, `${path}.hiddenRegions`, true);
    const mask = normalizeBinaryMask(hiding.splatVisibilityMask, count, `${path}.splatVisibilityMask`);
    return {
        outerMeshSchemaRef: hiding.outerMeshSchemaRef ?? "avatar-outer-mesh/0",
        hidingMode: "alpha-or-splat-cull",
        hiddenRegions: [...hiddenRegions],
        splatVisibilityMask: mask,
    };
}

function checkSkinComponent(skin, assets, entityId, call) {
    if (Object.hasOwn(skin, "body")) {
        if (!Object.hasOwn(assets.bodies, skin.body)) throw new TypeError(`${call}: ${entityId} names a missing bodies entry ${JSON.stringify(skin.body)}`);
        checkPose(skin.pose, `${entityId}.skin.pose`);
        return;
    }
    if (skin.representation !== "skinned-mesh" && skin.representation !== "procedural-mesh") {
        throw new TypeError(`${call}: ${entityId}.skin.representation must be "skinned-mesh" or "procedural-mesh"`);
    }
    if (skin.bodyKind !== "glb-body" && skin.bodyKind !== "procedural-body") {
        throw new TypeError(`${call}: ${entityId}.skin.bodyKind must be "glb-body" or "procedural-body"`);
    }
    const skel = assets.skeletons?.[skin.skeleton];
    if (!skel) throw new TypeError(`${call}: ${entityId} names a missing skeletons entry ${JSON.stringify(skin.skeleton)}`);
    checkPose(skin.pose, `${entityId}.skin.pose`);
    if (skin.pose.jointIds.length !== skel.jointIds.length || skin.pose.jointIds.some((id, i) => id !== skel.jointIds[i])) {
        throw new TypeError(`${call}: ${entityId}.skin.pose.jointIds does not match skeleton ${JSON.stringify(skin.skeleton)}`);
    }
    if (!Array.isArray(skin.meshes) || skin.meshes.length < 1) throw new TypeError(`${call}: ${entityId}.skin.meshes must be a non-empty array`);
    const slotIds = new Set();
    for (let i = 0; i < skin.meshes.length; i++) {
        const entry = skin.meshes[i], mPath = `${call}: ${entityId}.skin.meshes[${i}]`;
        if (!entry || typeof entry !== "object" || typeof entry.slotId !== "string" || !entry.slotId || slotIds.has(entry.slotId)) {
            throw new TypeError(`${mPath}.slotId: expected a unique non-empty string`);
        }
        slotIds.add(entry.slotId);
        if (entry.role !== "body" && entry.role !== "garment") throw new TypeError(`${mPath}.role: expected "body" or "garment"`);
        if (entry.wearOrder !== undefined && (!Number.isSafeInteger(entry.wearOrder) || entry.wearOrder < 0)) {
            throw new TypeError(`${mPath}.wearOrder: expected a non-negative integer`);
        }
        if (!Array.isArray(entry.primitives) || entry.primitives.length < 1) throw new TypeError(`${mPath}.primitives: expected a non-empty array`);
        for (const prim of entry.primitives) {
            const geom = assets.geometries?.[prim?.geometry];
            if (!geom || geom.type !== "mesh") throw new TypeError(`${mPath}: missing mesh geometry ${JSON.stringify(prim?.geometry)}`);
            if (!Object.hasOwn(assets.materials, prim?.material)) throw new TypeError(`${mPath}: missing material ${JSON.stringify(prim?.material)}`);
        }
        if (entry.hiding !== undefined) normalizeSlotTriangleHiding(entry.hiding, entry.primitives, assets.geometries, `${mPath}.hiding`);
    }
}

function checkSplatComponent(splat, assets, entityId, call) {
    if (!splat || typeof splat !== "object") throw new TypeError(`${call}: ${entityId}.splat: expected object`);
    if (splat.representation !== "articulated-splat" || splat.bodyKind !== "ragdoll-splat-body") {
        throw new TypeError(`${call}: ${entityId}.splat: expected representation "articulated-splat" and bodyKind "ragdoll-splat-body"`);
    }
    const asset = assets.splats?.[splat.asset];
    if (!asset) throw new TypeError(`${call}: ${entityId}.splat names a missing splats entry ${JSON.stringify(splat.asset)} (splat-missing-binding)`);
    if (asset.binding.mode === "static") throw new TypeError(`${call}: ${entityId}.splat names the still splats ${JSON.stringify(splat.asset)}; a body needs bound ones (splat-missing-binding)`);
    checkPose(splat.pose, `${entityId}.splat.pose`);
    const sop = splat.skeletonOrProxy;
    if (!sop || typeof sop !== "object") throw new TypeError(`${call}: ${entityId}.splat.skeletonOrProxy: expected object (splat-missing-binding)`);
    if (sop.kind === "proxy-set") {
        const assetProxies = asset.binding?.proxyIds ?? [];
        if (!Array.isArray(sop.proxyIds) || sop.proxyIds.length !== assetProxies.length || sop.proxyIds.some((id, i) => id !== assetProxies[i])) {
            throw new TypeError(`${call}: ${entityId}.splat.skeletonOrProxy.proxyIds does not match splat binding (splat-missing-binding)`);
        }
        const poseProxies = splat.pose.proxyTransforms ?? {};
        for (const pid of sop.proxyIds) {
            if (!Object.hasOwn(poseProxies, pid)) {
                throw new TypeError(`${call}: ${entityId}.splat.pose.proxyTransforms missing ${JSON.stringify(pid)} (splat-missing-binding)`);
            }
        }
    } else if (sop.kind === "skeleton") {
        const skel = assets.skeletons?.[sop.skeleton];
        if (!skel) throw new TypeError(`${call}: ${entityId}.splat.skeletonOrProxy names missing skeleton ${JSON.stringify(sop.skeleton)} (splat-missing-binding)`);
        if (asset.binding.mode === "joint-weights" && asset.binding.skeleton !== sop.skeleton) {
            throw new TypeError(`${call}: ${entityId}.splat.skeletonOrProxy.skeleton mismatches asset binding (splat-missing-binding)`);
        }
        if (splat.pose.jointIds.length !== skel.jointIds.length || splat.pose.jointIds.some((id, i) => id !== skel.jointIds[i])) {
            throw new TypeError(`${call}: ${entityId}.splat.pose.jointIds does not match skeleton`);
        }
    } else if (sop.kind === "cage") {
        if (!Object.hasOwn(assets.geometries, sop.cageGeometry)) {
            throw new TypeError(`${call}: ${entityId}.splat.skeletonOrProxy names missing cageGeometry ${JSON.stringify(sop.cageGeometry)} (splat-missing-binding)`);
        }
    } else {
        throw new TypeError(`${call}: ${entityId}.splat.skeletonOrProxy.kind ${JSON.stringify(sop.kind)} is unsupported (splat-missing-binding)`);
    }
    if (splat.hiding !== undefined) normalizeSplatHiding(splat.hiding, asset.count, `${call}: ${entityId}.splat.hiding`);
}

/** Validates `components.splatField`: still splats placed by the entity's own transform (section 18.6.4). */
function checkSplatField(field, assets, entityId, call) {
    if (!Array.isArray(field?.splats) || field.splats.length < 1) throw new TypeError(`${call}: ${entityId}.splatField.splats: expected a non-empty array`);
    for (const name of field.splats) {
        const asset = Object.hasOwn(assets.splats, name) ? assets.splats[name] : null;
        if (!asset) throw new TypeError(`${call}: ${entityId}.splatField names a missing splats entry ${JSON.stringify(name)}`);
        if (asset.binding.mode !== "static") throw new TypeError(`${call}: ${entityId}.splatField names ${JSON.stringify(name)}, whose binding is ${JSON.stringify(asset.binding.mode)}, not "static"`);
    }
}

function checkPixels(pixels, width, height, path) {
    if (!(pixels instanceof Uint8Array || pixels instanceof Uint8ClampedArray)) throw new TypeError(`${path}: expected RGBA bytes (a Uint8Array)`);
    if (pixels.length !== width * height * 4) throw new TypeError(`${path}: expected ${width * height * 4} bytes for ${width} x ${height} RGBA, not ${pixels.length}`);
    return pixels;
}

/** A dynamic image (section 15.6): its size, and its pixels, which are kept as handed (clear when left out). */
function checkDynamicImage(image, path) {
    for (const side of ["width", "height"]) {
        if (!Number.isSafeInteger(image[side]) || image[side] < 1 || image[side] > IMAGE_SIDE) throw new TypeError(`${path}.${side}: a dynamic image is 1 to ${IMAGE_SIDE} pixels a side`);
    }
    const pixels = image.pixels === undefined ? new Uint8Array(image.width * image.height * 4) : checkPixels(image.pixels, image.width, image.height, `${path}.pixels`);
    return { ...image, pixels };
}

/** The unlit material model (section 15.2 and section 16.9, glTF's KHR_materials_unlit; no `colorSpace` field). */
function checkUnlit(material, path) {
    if (Object.hasOwn(material, "colorSpace")) throw new TypeError(`${path}.colorSpace: unlit material has no colorSpace (unlit-colorspace-forbidden)`);
    validateField("numbers", material.baseColorFactor, `${path}.baseColorFactor`);
    if (material.baseColorFactor.length !== 4 || material.baseColorFactor.some((v) => v < 0 || v > 1)) throw new TypeError(`${path}.baseColorFactor: expected four numbers from 0 to 1`);
    if (!ALPHA_MODES.includes(material.alphaMode)) throw new TypeError(`${path}.alphaMode: expected "OPAQUE", "MASK" or "BLEND"`);
    if (typeof material.doubleSided !== "boolean") throw new TypeError(`${path}.doubleSided: expected a boolean`);
    if (material.alphaCutoff !== undefined) validateField("nonnegative", material.alphaCutoff, `${path}.alphaCutoff`);
    const texture = material.baseColorTexture;
    if (texture != null && (typeof texture.texture !== "string" || (texture.texCoord ?? 0) !== 0)) throw new TypeError(`${path}.baseColorTexture: expected { texture, texCoord: 0 }`);
}

/** What section 15 and M3 add to an entity: `visible`, `attach` on an entity with no parent, `billboard`, and role-gated sensors/links. */
function checkEntityAdditions(entity, header, role, path) {
    if (entity.visible !== undefined && typeof entity.visible !== "boolean") {
        throw new TypeError(`${path}.visible: expected a boolean`);
    }
    if (entity.attach != null) {
        if (entity.parent !== null) throw new TypeError(`${path}.attach: only an entity with no parent may attach (attach-with-parent)`);
        if (typeof entity.attach.layer !== "string" || typeof entity.attach.id !== "string") throw new TypeError(`${path}.attach: expected a ref { layer, id }`);
        if (entity.components?.skin || entity.components?.splat) {
            throw new TypeError(`${path}.attach: skin and splat entities use pose.rootMatrix and cannot set attach (attach-on-skinned-mover)`);
        }
    }
    const { billboard, sensor, link } = entity.components ?? {};
    if (billboard !== undefined && billboard?.axis !== null) validateField("direction", billboard?.axis, `${path}.billboard.axis`);
    if (sensor?.type === "select" && typeof sensor.enabled !== "boolean") throw new TypeError(`${path}.sensor.enabled: expected a boolean`);
    if (role === "debug") {
        if (sensor !== undefined) throw new TypeError(`${path}.sensor: a debug layer may hold no sensors (debug-sensor-violation)`);
        if (link !== undefined) throw new TypeError(`${path}.link: a debug layer may hold no links (debug-sensor-violation)`);
    } else if (isSecondWriterLayer(header) || role === "application" || role === "extension") {
        if (sensor && sensor.type !== "select") throw new TypeError(`${path}.sensor: a second writer's layer may hold only "select" sensors, not ${JSON.stringify(sensor.type)}`);
        if (link !== undefined) throw new TypeError(`${path}.link: a second writer's layer may hold no world portal links (second-writer-link-violation)`);
    }
}

function checkMeaningEntries(entries, lookupLayer, path, { retainOrphans = false } = {}) {
    if (!Array.isArray(entries)) throw new TypeError(`${path}.entries: expected an array`);
    entries.forEach((entry, i) => {
        const ePath = `${path}.entries[${i}]`;
        if (!entry || typeof entry !== "object") throw new TypeError(`${ePath}: expected meaning entry`);
        const t = entry.target;
        if (!t || typeof t !== "object" || typeof t.layer !== "string" || !t.layer || typeof t.id !== "string" || !t.id) {
            throw new TypeError(`${ePath}.target: expected ref { layer, id }`);
        }
        if (!retainOrphans) {
            const tLayer = lookupLayer(t.layer);
            if (!tLayer || !tLayer.entities.has(t.id)) {
                throw new TypeError(`${ePath}.target: missing target ${t.layer}:${t.id} (dangling-meaning-target)`);
            }
        }
        if (!entry.meaning || typeof entry.meaning !== "object" || Array.isArray(entry.meaning)) {
            throw new TypeError(`${ePath}.meaning: expected an object`);
        }
    });
}

function checkActorPermission(actor, targetLayerName, targetHeader, opName) {
    if (actor == null) return;
    if (typeof actor !== "object" || Array.isArray(actor)) {
        throw new TypeError(`${opName}: invalid writer actor (cross-layer-mutation-leak)`);
    }
    const { writerKind, writerId, ownedLayer } = actor;
    if (typeof writerKind !== "string" || typeof writerId !== "string" || !writerId) {
        throw new TypeError(`${opName}: actor requires writerKind and writerId (cross-layer-mutation-leak)`);
    }
    if (ownedLayer === "*") {
        if (writerKind !== "scene-manager") {
            throw new TypeError(`${opName}: only "scene-manager" may hold wildcard ownedLayer "*" (cross-layer-mutation-leak)`);
        }
    } else if (ownedLayer !== targetLayerName) {
        throw new TypeError(`${opName}: actor ${JSON.stringify(writerId)} (ownedLayer=${JSON.stringify(ownedLayer)}) attempted mutation on foreign layer ${JSON.stringify(targetLayerName)} (cross-layer-mutation-leak)`);
    }
    if (targetHeader != null) {
        if ((opName === "scene.setLayerVisible" || opName === "scene.removeLayer") && writerKind === "scene-manager") return;
        const owner = targetHeader.owner;
        if (owner && (owner.writerKind !== writerKind || owner.writerId !== writerId)) {
            throw new TypeError(`${opName}: actor (${JSON.stringify(writerKind)}, ${JSON.stringify(writerId)}) does not match layer ${JSON.stringify(targetLayerName)} owner (${JSON.stringify(owner.writerKind)}, ${JSON.stringify(owner.writerId)}) (cross-layer-mutation-leak)`);
        }
    }
}

const isIdentity = ({ translation, rotation, scale }) => translation.every((v) => v === 0)
    && rotation[0] === 0 && rotation[1] === 0 && rotation[2] === 0 && rotation[3] === 1 && scale.every((v) => v === 1);

/** A new, empty Scene. */
export function createScene() {
    const layers = new Map(); // name -> { header, entities: Map(id -> entity), order: [id], assets, matrices: Map }
    let revision = 0, changes = [];
    const record = (kind, ref = null, component = null) => {
        revision += 1;
        changes.push(Object.freeze({ revision, kind, ref: ref && Object.freeze({ ...ref }), component }));
        if (changes.length > KEPT_CHANGES) changes = changes.slice(-KEPT_CHANGES);
        return revision;
    };
    const layerOf = (name) => {
        const layer = layers.get(name);
        if (!layer) throw new TypeError(`scene: unknown layer ${JSON.stringify(name)}`);
        return layer;
    };
    const entityOf = (ref) => {
        const entity = layerOf(ref?.layer).entities.get(ref?.id);
        if (!entity) throw new TypeError(`scene: unknown entity ${JSON.stringify(ref?.id)} in layer ${JSON.stringify(ref?.layer)}`);
        return entity;
    };
    const header = (layer, changed) => freezeDeep({ ...layer.header, ...changed });
    const insertLayerSorted = (name, entry) => {
        const all = [...layers.entries()];
        layers.clear();
        let inserted = false;
        for (const [existingName, existingEntry] of all) {
            if (!inserted && entry.header.order < existingEntry.header.order) {
                layers.set(name, entry);
                inserted = true;
            }
            layers.set(existingName, existingEntry);
        }
        if (!inserted) layers.set(name, entry);
    };
    // An attached entity's matrix depends on another layer's, so every write that moves or adds or removes clears all.
    const clearMatrices = () => { for (const layer of layers.values()) layer.matrices.clear(); };
    const local = (entity) => composeTRS(entity.transform.translation, entity.transform.rotation, entity.transform.scale);
    /** The world matrix of one entity, or null when it, or the target an entity on its way up is attached to, is gone. */
    const worldOf = (layerName, id) => {
        const layer = layerOf(layerName);
        if (layer.matrices.has(id)) return layer.matrices.get(id);
        const entity = layer.entities.get(id);
        if (!entity) throw new TypeError(`scene: unknown entity ${JSON.stringify(id)}`);
        // A skinned or splat avatar entity is placed by its pose's rootMatrix, in the world frame (sections 13, 16, 18).
        const skin = entity.components?.skin;
        if (skin) { layer.matrices.set(id, skin.pose.rootMatrix); return skin.pose.rootMatrix; }
        const splat = entity.components?.splat;
        if (splat) { layer.matrices.set(id, splat.pose.rootMatrix); return splat.pose.rootMatrix; }
        const placement = layer.header.placement;
        let parent = null, placed = true;
        if (entity.parent !== null) placed = !!(parent = worldOf(layerName, entity.parent));
        else if (entity.attach != null) placed = !!(parent = layers.get(entity.attach.layer)?.entities.has(entity.attach.id) ? worldOf(entity.attach.layer, entity.attach.id) : null);
        else if (!isIdentity(placement)) parent = composeTRS(placement.translation, placement.rotation, placement.scale);
        const matrix = !placed ? null : parent ? multiplyMat4(parent, local(entity)) : local(entity);
        layer.matrices.set(id, matrix);
        return matrix;
    };
    /**
     * Refuses an attach whose target is missing, or one that leads back to where it starts: from the target, up to its
     * root entity, then to the target that root is attached to, and so on (section 15.1 and LAYERS-CONTRACT-V0 section 6.1).
     */
    const checkAttach = (start, target, lookup, call, requireTarget = true) => {
        if (!lookup(target)) {
            if (!requireTarget) return;
            throw new TypeError(`${call}: ${start.id} attaches to a missing entity ${JSON.stringify(target.id)} in layer ${JSON.stringify(target.layer)} (dangling-attach-target)`);
        }
        const seen = new Set([`${start.layer}\u0000${start.id}`]);
        for (let at = target; at;) {
            let entity = lookup(at);
            if (!entity) break;
            let id = at.id;
            while (entity && entity.parent !== null) { id = entity.parent; entity = lookup({ layer: at.layer, id }); }
            const root = `${at.layer}\u0000${id}`;
            if (seen.has(root)) throw new TypeError(`${call}: the attach of ${start.id} leads back to itself (attach-cycle)`);
            seen.add(root);
            at = entity?.attach ?? null;
        }
    };
    /** What in a layer uses one asset: entities by their mesh, text, collider, skin and splat; splats by skeleton/cage; textures by image; materials by texture. */
    const usersOf = (layer, kind, key) => {
        const users = [];
        if (kind === "geometries" || kind === "materials") {
            for (const entity of layer.entities.values()) {
                const { mesh, text, collider, skin, splat } = entity.components ?? {};
                const skinPrims = Array.isArray(skin?.meshes) ? skin.meshes.flatMap((m) => m.primitives ?? []) : [];
                const uses = kind === "geometries"
                    ? [...(mesh?.primitives ?? []).map((p) => p.geometry), ...skinPrims.map((p) => p.geometry), collider?.shape, splat?.skeletonOrProxy?.cageGeometry]
                    : [...(mesh?.primitives ?? []).map((p) => p.material), ...skinPrims.map((p) => p.material), text?.material];
                if (uses.includes(key)) users.push(`entity ${JSON.stringify(entity.id)}`);
            }
            if (kind === "geometries") {
                for (const [name, splat] of Object.entries(layer.assets.splats)) {
                    if (splat?.binding?.cageGeometry === key) users.push(`splats ${JSON.stringify(name)}`);
                }
            }
        }
        if (kind === "bodies") for (const entity of layer.entities.values()) if (entity.components?.skin?.body === key) users.push(`entity ${JSON.stringify(entity.id)}`);
        if (kind === "skeletons") {
            for (const entity of layer.entities.values()) {
                if (entity.components?.skin?.skeleton === key || entity.components?.splat?.skeletonOrProxy?.skeleton === key) {
                    users.push(`entity ${JSON.stringify(entity.id)}`);
                }
            }
            for (const [name, splat] of Object.entries(layer.assets.splats)) {
                if (splat?.binding?.skeleton === key) users.push(`splats ${JSON.stringify(name)}`);
            }
        }
        if (kind === "splats") for (const entity of layer.entities.values()) if (entity.components?.splat?.asset === key || entity.components?.splatField?.splats.includes(key)) users.push(`entity ${JSON.stringify(entity.id)}`);
        if (kind === "images") for (const [name, texture] of Object.entries(layer.assets.textures)) if (texture?.image === key) users.push(`textures ${JSON.stringify(name)}`);
        if (kind === "textures") for (const [name, material] of Object.entries(layer.assets.materials)) if (TEXTURE_SLOTS.some((slot) => material?.[slot]?.texture === key)) users.push(`materials ${JSON.stringify(name)}`);
        return users;
    };

    const scene = {
        schema: SCENE_SCHEMA,
        get revision() { return revision; },
        addLayer(layer, {
            name = layer?.name,
            placement = layer?.placement ?? IDENTITY_PLACEMENT,
            visible = layer?.visible ?? true,
            role: roleOpt = undefined,
            owner: ownerOpt = undefined,
            order: orderOpt = undefined,
            environmentPrecedence: envPrecOpt = undefined,
            navigationPrecedence: navPrecOpt = undefined,
            exportable: exportableOpt = undefined,
            actor = null,
        } = {}) {
            if (!layer || typeof layer !== "object" || !Array.isArray(layer.entities)) throw new TypeError("scene.addLayer: expected a layer with entities");
            checkNoRendererLeak(layer, "scene.addLayer: layer");
            checkNoRendererLeak(placement, "scene.addLayer: placement");
            if (typeof name !== "string" || !name) throw new TypeError("scene.addLayer: a layer needs a name");
            if (name.includes("+") || !LAYER_NAME_PATTERN.test(name)) {
                throw new TypeError(`scene.addLayer: invalid layer name ${JSON.stringify(name)} (invalid-layer-name)`);
            }
            if (layers.has(name)) throw new TypeError(`scene.addLayer: layer ${JSON.stringify(name)} already exists (duplicate-layer-name)`);
            if (!LAYER_KINDS.includes(layer.kind)) throw new TypeError(`scene.addLayer: layer kind ${JSON.stringify(layer.kind)} is not in version 0`);
            if (typeof visible !== "boolean") throw new TypeError("scene.addLayer: visible must be a boolean");

            const explicitRole = roleOpt ?? layer.role;
            const role = explicitRole ?? inferLayerRole(layer, name);
            if (!LAYER_ROLES.includes(role)) throw new TypeError(`scene.addLayer: layer role ${JSON.stringify(role)} is unsupported`);

            const expectedWriterKind = ROLE_TO_WRITER_KIND[role];
            const givenOwner = ownerOpt ?? layer.owner;
            if (givenOwner !== undefined && givenOwner !== null) {
                if (typeof givenOwner !== "object" || Array.isArray(givenOwner) || typeof givenOwner.writerKind !== "string" || typeof givenOwner.writerId !== "string" || !givenOwner.writerId) {
                    throw new TypeError("scene.addLayer: owner must be { writerKind, writerId }");
                }
                if (givenOwner.writerKind !== expectedWriterKind) {
                    throw new TypeError(`scene.addLayer: role ${JSON.stringify(role)} requires owner.writerKind ${JSON.stringify(expectedWriterKind)}, got ${JSON.stringify(givenOwner.writerKind)} (cross-layer-mutation-leak)`);
                }
            }
            const owner = givenOwner
                ? { writerKind: givenOwner.writerKind, writerId: givenOwner.writerId }
                : { writerKind: expectedWriterKind, writerId: expectedWriterKind === "scene-manager" ? "engine:scene-host" : `${expectedWriterKind}:${name}` };
            checkActorPermission(actor, name, { owner }, "scene.addLayer");

            const sourceFormat = layer.source?.format ?? null;
            if (role === "application" || role === "extension" || role === "debug") {
                if (sourceFormat !== SECOND_WRITER_FORMAT) {
                    throw new TypeError(`scene.addLayer: role ${JSON.stringify(role)} requires source.format "application", got ${JSON.stringify(sourceFormat)} (role-format-mismatch)`);
                }
                if (layer.environment != null || layer.navigation != null || layer.defaults != null) {
                    throw new TypeError(`scene.addLayer: role ${JSON.stringify(role)} must not set environment, navigation or defaults (forbidden-layer-env)`);
                }
                if ((exportableOpt ?? layer.exportable) === true) {
                    throw new TypeError(`scene.addLayer: role ${JSON.stringify(role)} must not set exportable=true (forbidden-exportable)`);
                }
                if (role === "debug" && explicitRole !== undefined && layer.exportable !== undefined && layer.exportable !== false) {
                    throw new TypeError("scene.addLayer: debug layer must set exportable: false (forbidden-exportable)");
                }
            } else if (sourceFormat === SECOND_WRITER_FORMAT) {
                throw new TypeError(`scene.addLayer: role ${JSON.stringify(role)} must name an importer format, not "application" (role-format-mismatch)`);
            }

            const exportable = exportableOpt ?? layer.exportable ?? !(role === "application" || role === "extension" || role === "debug");
            if (typeof exportable !== "boolean") throw new TypeError("scene.addLayer: exportable must be a boolean");

            const environmentPrecedence = envPrecOpt !== undefined ? envPrecOpt : (layer.environmentPrecedence ?? null);
            if (environmentPrecedence !== null && (!Number.isSafeInteger(environmentPrecedence) || environmentPrecedence < 0)) {
                throw new TypeError("scene.addLayer: environmentPrecedence must be a non-negative integer or null");
            }
            const navigationPrecedence = navPrecOpt !== undefined ? navPrecOpt : (layer.navigationPrecedence ?? null);
            if (navigationPrecedence !== null && (!Number.isSafeInteger(navigationPrecedence) || navigationPrecedence < 0)) {
                throw new TypeError("scene.addLayer: navigationPrecedence must be a non-negative integer or null");
            }

            const maxExistingOrder = layers.size ? Math.max(...[...layers.values()].map((l) => l.header.order ?? 0)) : -10;
            const layerOrder = orderOpt !== undefined ? orderOpt : (layer.order !== undefined ? layer.order : maxExistingOrder + 10);
            if (!Number.isSafeInteger(layerOrder) || layerOrder < 0) {
                throw new TypeError("scene.addLayer: order must be a non-negative integer");
            }

            const checkedPlacement = checkTransform(placement, "placement");
            if (layer.kind === "meaning" && !isIdentity(checkedPlacement)) {
                throw new TypeError("scene.addLayer: meaning layer requires identity placement (invalid-placement)");
            }
            if (name === "visitors" && explicitRole !== undefined && !isIdentity(checkedPlacement)) {
                throw new TypeError("scene.addLayer: visitors layer requires identity placement (invalid-placement)");
            }

            if (layer.kind === "meaning") {
                if (role !== "overlay") throw new TypeError("scene.addLayer: meaning layer must use role \"overlay\" (meaning-role-mismatch)");
                if (layer.entities.length > 0) throw new TypeError("scene.addLayer: meaning layer owns no entities (meaning-has-entities)");
                if (hasActiveEnvironment(layer) || layer.navigation != null) {
                    throw new TypeError("scene.addLayer: meaning layer cannot set environment or navigation (meaning-has-env)");
                }
                if (layer.entries !== undefined) {
                    const retainOrphans = layer.schema === "world-model-layer/1"
                        || layer.orphanHandlingMode === "retain-inactive-orphan"
                        || layer.immutabilityPolicy?.orphanHandlingMode === "retain-inactive-orphan";
                    checkMeaningEntries(layer.entries, (lName) => layers.get(lName), `scene.addLayer: ${name}`, { retainOrphans });
                }
            }

            const entities = new Map(), order = [];
            for (const entity of layer.entities) {
                if (typeof entity?.id !== "string" || !entity.id || entities.has(entity.id)) throw new TypeError(`scene.addLayer: entity ids must be unique strings (${JSON.stringify(entity?.id)})`);
                checkTransform(entity.transform, `scene.addLayer: ${entity.id}.transform`);
                entities.set(entity.id, freezeDeep(entity));
                order.push(entity.id);
            }
            for (const entity of entities.values()) {
                if (entity.parent !== null && !entities.has(entity.parent)) throw new TypeError(`scene.addLayer: ${entity.id} names a missing parent ${entity.parent}`);
                const seenParents = new Set([entity.id]);
                for (let cur = entity.parent; cur !== null; cur = entities.get(cur)?.parent ?? null) {
                    if (seenParents.has(cur)) throw new TypeError(`scene.addLayer: ${entity.id} has an intra-layer parent cycle (entity-parent-cycle)`);
                    seenParents.add(cur);
                }
                checkEntityAdditions(entity, layer, role, `scene.addLayer: ${entity.id}`);
            }
            const lookup = (ref) => (ref?.layer === name ? entities.get(ref.id) : layers.get(ref?.layer)?.entities.get(ref?.id));
            for (const entity of entities.values()) {
                if (entity.attach != null) checkAttach({ layer: name, id: entity.id }, entity.attach, lookup, "scene.addLayer", true);
            }
            // Verify that rebinding any previously orphaned attachments in existing layers cannot form a cross-layer cycle.
            for (const [otherName, otherLayer] of layers.entries()) {
                for (const otherEntity of otherLayer.entities.values()) {
                    if (otherEntity.attach != null) checkAttach({ layer: otherName, id: otherEntity.id }, otherEntity.attach, lookup, "scene.addLayer", false);
                }
            }

            for (const [key, image] of Object.entries(layer.assets?.images ?? {})) if (image?.dynamic === true) throw new TypeError(`scene.addLayer: images ${JSON.stringify(key)}: a dynamic image begins with scene.addAsset`);
            for (const [key, material] of Object.entries(layer.assets?.materials ?? {})) if (material?.model === "unlit") checkUnlit(material, `scene.addLayer: materials ${JSON.stringify(key)}`);
            const assets = Object.fromEntries(ASSET_KINDS.map((kind) => [kind, { ...layer.assets?.[kind] }]));
            for (const [key, texture] of Object.entries(assets.textures)) {
                if (texture?.image != null && !Object.hasOwn(assets.images, texture.image)) {
                    throw new TypeError(`scene.addLayer: textures ${JSON.stringify(key)} names a missing image ${JSON.stringify(texture.image)} (asset-missing-ref)`);
                }
            }
            for (const [key, material] of Object.entries(assets.materials)) {
                for (const slot of TEXTURE_SLOTS) {
                    const texKey = material?.[slot]?.texture;
                    if (texKey != null && !Object.hasOwn(assets.textures, texKey)) {
                        throw new TypeError(`scene.addLayer: materials ${JSON.stringify(key)} names a missing texture ${JSON.stringify(texKey)} (asset-missing-ref)`);
                    }
                }
            }
            for (const [key, geometry] of Object.entries(assets.geometries)) checkGeometry(geometry, `scene.addLayer: geometries ${JSON.stringify(key)}`);
            for (const [key, body] of Object.entries(assets.bodies)) checkBody(body, `scene.addLayer: bodies ${JSON.stringify(key)}`);
            for (const [key, skeleton] of Object.entries(assets.skeletons)) checkSkeleton(skeleton, `scene.addLayer: skeletons ${JSON.stringify(key)}`);
            for (const [key, splat] of Object.entries(assets.splats)) checkSplatAsset(splat, assets, `scene.addLayer: splats ${JSON.stringify(key)}`);
            for (const group of Object.values(assets)) for (const value of Object.values(group)) freezeDeep(value);
            for (const entity of entities.values()) {
                if (entity.components?.skin) checkSkinComponent(entity.components.skin, assets, entity.id, "scene.addLayer");
                if (entity.components?.splat) checkSplatComponent(entity.components.splat, assets, entity.id, "scene.addLayer");
                if (entity.components?.splatField) checkSplatField(entity.components.splatField, assets, entity.id, "scene.addLayer");
            }

            const { entities: _entities, assets: _assets, ...rest } = layer;
            const nextHeader = freezeDeep({
                ...rest,
                name,
                role,
                order: layerOrder,
                visible,
                placement: checkedPlacement,
                owner,
                environmentPrecedence,
                navigationPrecedence,
                exportable,
                ...(layer.kind === "meaning" ? { entries: layer.entries ?? [] } : {}),
            });
            evaluateActiveEnvironment([...[...layers.values()].map((l) => l.header), nextHeader], "scene.addLayer");

            insertLayerSorted(name, { header: nextHeader, entities, order, assets, matrices: new Map() });
            clearMatrices();
            return record("layer-added", { layer: name });
        },
        removeLayer(name, { actor = null } = {}) {
            const target = layerOf(name);
            checkActorPermission(actor, name, target.header, "scene.removeLayer");
            layers.delete(name);
            clearMatrices();
            return record("layer-removed", { layer: name });
        },
        setLayerVisible(name, visible, { actor = null } = {}) {
            const layer = layerOf(name);
            checkActorPermission(actor, name, layer.header, "scene.setLayerVisible");
            if (typeof visible !== "boolean") throw new TypeError("scene.setLayerVisible: visible must be a boolean");
            if (layer.header.visible === visible) return revision;
            const candidateHeader = header(layer, { visible });
            if (visible) {
                const candidateHeaders = [...layers.entries()].map(([lName, entry]) => (lName === name ? candidateHeader : entry.header));
                evaluateActiveEnvironment(candidateHeaders, "scene.setLayerVisible");
            }
            layer.header = candidateHeader;
            clearMatrices();
            return record("layer-visible", { layer: name });
        },
        /** The layer names, bottom of the stack first. */
        layers() { return [...layers.keys()]; },
        /** A layer without its entities and assets: name, kind, role, order, visible, placement, owner, source, info, navigation, environment, report. */
        layer(name) { return layerOf(name).header; },
        /** One asset of a layer: kind is "geometries", "materials", "textures", "images", "bodies", "skeletons" or "splats". */
        asset(name, kind, key) {
            const group = layerOf(name).assets[kind];
            if (!group || !Object.hasOwn(group, key)) throw new TypeError(`scene: unknown ${kind} asset ${JSON.stringify(key)}`);
            return group[key];
        },
        get(ref) { return entityOf(ref); },
        /** Refs of the entities of one layer (or of every layer, in stack order) that carry the component, in source order. */
        find({ component = null, layer = null } = {}) {
            const refs = [];
            for (const name of layer === null ? layers.keys() : [layerOf(layer) && layer]) {
                const { entities, order } = layers.get(name);
                for (const id of order) if (component === null || Object.hasOwn(entities.get(id).components ?? {}, component)) refs.push(Object.freeze({ layer: name, id }));
            }
            return refs;
        },
        /**
         * The entity's placement in the world: layer placement, then every parent, then its own transform. An entity
         * attached to another (section 15.1) starts from the world matrix of its target instead of its layer's placement;
         * when that target is gone the answer is null. A skinned or splat avatar entity answers its latest pose's rootMatrix.
         */
        worldMatrix(ref) {
            const matrix = worldOf(ref?.layer, ref?.id);
            return matrix ? [...matrix] : null;
        },
        write(ref, component, value, { actor = null } = {}) {
            if (component !== "transform" && component !== "visible") {
                throw new TypeError(`scene.write: only "transform" and "visible" are writable in version 0`);
            }
            checkNoRendererLeak(value, "scene.write: value");
            const layer = layerOf(ref?.layer), entity = entityOf(ref);
            checkActorPermission(actor, ref.layer, layer.header, "scene.write");
            if (component === "visible") {
                if (typeof value !== "boolean") throw new TypeError("scene.write: visible must be a boolean");
                layer.entities.set(entity.id, freezeDeep({ ...entity, visible: value }));
                clearMatrices();
                return record("entity", { layer: ref.layer, id: entity.id }, "visible");
            }
            layer.entities.set(entity.id, freezeDeep({ ...entity, transform: checkTransform(value, "transform") }));
            clearMatrices();
            return record("entity", { layer: ref.layer, id: entity.id }, "transform");
        },
        /**
         * The Animator's write (contract sections 12 and 18.6.2): the entity's latest completed pose, replaced whole on
         * `components.skin` or `components.splat`. The Scene keeps a frozen copy, so the writer may reuse its own object.
         */
        writePose(ref, pose, { actor = null } = {}) {
            checkNoRendererLeak(pose, "scene.writePose: pose");
            const layer = layerOf(ref?.layer), entity = entityOf(ref);
            checkActorPermission(actor, ref.layer, layer.header, "scene.writePose");
            const skin = entity.components?.skin, splat = entity.components?.splat;
            if (!skin && !splat) throw new TypeError(`scene.writePose: ${JSON.stringify(entity.id)} has no skin or splat`);
            const latest = checkPose(pose, "pose");
            if (splat && !skin) {
                const asset = layer.assets.splats[splat.asset];
                checkSplatComponent({ ...splat, pose: latest }, layer.assets, entity.id, "scene.writePose");
                void asset;
                layer.entities.set(entity.id, freezeDeep({ ...entity, components: { ...entity.components, splat: { ...splat, pose: latest } } }));
                clearMatrices();
                return record("pose", { layer: ref.layer, id: entity.id }, "splat");
            }
            if (!Object.hasOwn(skin, "body")) {
                const skel = layer.assets.skeletons[skin.skeleton];
                if (latest.jointIds.length !== skel.jointIds.length || latest.jointIds.some((id, i) => id !== skel.jointIds[i])) {
                    throw new TypeError(`scene.writePose: ${entity.id}.skin.pose.jointIds does not match skeleton ${JSON.stringify(skin.skeleton)}`);
                }
            }
            layer.entities.set(entity.id, freezeDeep({ ...entity, components: { ...entity.components, skin: { ...skin, pose: latest } } }));
            clearMatrices();
            return record("pose", { layer: ref.layer, id: entity.id }, "skin");
        },
        /**
         * One entity put into a layer (contract section 13, item 1). The entity is checked as addLayer checks one,
         * frozen and put last in the layer's order. Records one change of kind "entity-added".
         */
        addEntity(name, entity, { actor = null } = {}) {
            const layer = layerOf(name);
            checkActorPermission(actor, name, layer.header, "scene.addEntity");
            if (layer.header.kind === "meaning") throw new TypeError(`scene.addEntity: meaning layer ${JSON.stringify(name)} owns no entities (meaning-has-entities)`);
            if (!entity || typeof entity !== "object") throw new TypeError("scene.addEntity: expected an entity");
            checkNoRendererLeak(entity, "scene.addEntity: entity");
            if (typeof entity.id !== "string" || !entity.id) throw new TypeError("scene.addEntity: an entity needs a string id");
            if (layer.entities.has(entity.id)) throw new TypeError(`scene.addEntity: ${JSON.stringify(entity.id)} is already in layer ${JSON.stringify(name)}`);
            checkTransform(entity.transform, `scene.addEntity: ${entity.id}.transform`);
            if (entity.parent !== null && !layer.entities.has(entity.parent)) throw new TypeError(`scene.addEntity: ${entity.id} names a missing parent ${entity.parent}`);
            checkEntityAdditions(entity, layer.header, layer.header.role, `scene.addEntity: ${entity.id}`);
            const existingLookup = (ref) => layers.get(ref?.layer)?.entities.get(ref?.id);
            const candidateLookup = (ref) => (ref?.layer === name && ref?.id === entity.id ? entity : existingLookup(ref));
            if (entity.attach != null) {
                if (!existingLookup(entity.attach)) {
                    throw new TypeError(`scene.addEntity: ${entity.id} attaches to a missing entity ${JSON.stringify(entity.attach.id)} in layer ${JSON.stringify(entity.attach.layer)} (dangling-attach-target)`);
                }
                checkAttach({ layer: name, id: entity.id }, entity.attach, candidateLookup, "scene.addEntity", true);
            }
            for (const [otherName, otherLayer] of layers.entries()) {
                for (const otherEntity of otherLayer.entities.values()) {
                    if (otherEntity.attach != null) checkAttach({ layer: otherName, id: otherEntity.id }, otherEntity.attach, candidateLookup, "scene.addEntity", false);
                }
            }
            if (entity.components?.skin) checkSkinComponent(entity.components.skin, layer.assets, entity.id, "scene.addEntity");
            if (entity.components?.splat) checkSplatComponent(entity.components.splat, layer.assets, entity.id, "scene.addEntity");
            if (entity.components?.splatField) checkSplatField(entity.components.splatField, layer.assets, entity.id, "scene.addEntity");
            layer.entities.set(entity.id, freezeDeep(entity));
            layer.order.push(entity.id);
            clearMatrices();
            return record("entity-added", { layer: name, id: entity.id });
        },
        /**
         * One entity taken out of its layer (contract section 13, item 1). An entity that another names as its parent is
         * refused: its children go first. Records one change of kind "entity-removed".
         */
        removeEntity(ref, { actor = null } = {}) {
            const layer = layerOf(ref?.layer), entity = entityOf(ref);
            checkActorPermission(actor, ref.layer, layer.header, "scene.removeEntity");
            for (const other of layer.entities.values()) if (other.parent === entity.id) throw new TypeError(`scene.removeEntity: ${entity.id} is the parent of ${other.id}`);
            layer.entities.delete(entity.id);
            layer.order.splice(layer.order.indexOf(entity.id), 1);
            clearMatrices();
            return record("entity-removed", { layer: ref.layer, id: entity.id });
        },
        /**
         * One asset added to a layer after the layer exists (sections 15.1 and 18). kind is "geometries", "materials",
         * "textures", "images", "bodies", "skeletons" or "splats". Records one change of kind "asset-added".
         */
        addAsset(name, kind, key, asset, { actor = null } = {}) {
            const layer = layerOf(name);
            checkActorPermission(actor, name, layer.header, "scene.addAsset");
            if (!ADDABLE.includes(kind)) throw new TypeError(`scene.addAsset: kind ${JSON.stringify(kind)} is not "geometries", "materials", "textures", "images", "bodies", "skeletons" or "splats"`);
            if (typeof key !== "string" || !key) throw new TypeError("scene.addAsset: an asset needs a string key");
            if (Object.hasOwn(layer.assets[kind], key)) throw new TypeError(`scene.addAsset: ${kind} ${JSON.stringify(key)} already exists in layer ${JSON.stringify(name)}`);
            if (!asset || typeof asset !== "object") throw new TypeError("scene.addAsset: expected an asset");
            checkNoRendererLeak(asset, `scene.addAsset: ${kind} ${JSON.stringify(key)}`);
            let kept = asset;
            if (kind === "geometries") checkGeometry(asset, `scene.addAsset: geometries ${JSON.stringify(key)}`);
            if (kind === "bodies") checkBody(asset, `scene.addAsset: bodies ${JSON.stringify(key)}`);
            if (kind === "skeletons") checkSkeleton(asset, `scene.addAsset: skeletons ${JSON.stringify(key)}`);
            if (kind === "splats") checkSplatAsset(asset, layer.assets, `scene.addAsset: splats ${JSON.stringify(key)}`);
            if (kind === "images" && asset.dynamic === true) kept = checkDynamicImage(asset, `scene.addAsset: images ${JSON.stringify(key)}`);
            if (kind === "textures" && asset.image != null && !Object.hasOwn(layer.assets.images, asset.image)) throw new TypeError(`scene.addAsset: textures ${JSON.stringify(key)} names a missing image ${JSON.stringify(asset.image)}`);
            if (kind === "materials") {
                if (!MATERIAL_MODELS.includes(asset.model)) throw new TypeError(`scene.addAsset: materials ${JSON.stringify(key)}: model ${JSON.stringify(asset.model)} is not "pbr", "classic" or "unlit"`);
                if (asset.model === "unlit") checkUnlit(asset, `scene.addAsset: materials ${JSON.stringify(key)}`);
                for (const slot of TEXTURE_SLOTS) {
                    const texture = asset[slot]?.texture;
                    if (texture != null && !Object.hasOwn(layer.assets.textures, texture)) throw new TypeError(`scene.addAsset: materials ${JSON.stringify(key)} names a missing texture ${JSON.stringify(texture)}`);
                }
            }
            layer.assets[kind][key] = freezeDeep(kept);
            return record("asset-added", { layer: name, id: key }, kind);
        },
        /**
         * One asset taken out of a layer (sections 15.1 and 18). Refused while an entity or another asset of the layer uses it.
         * Records one change of kind "asset-removed".
         */
        removeAsset(name, kind, key, { actor = null } = {}) {
            const layer = layerOf(name);
            checkActorPermission(actor, name, layer.header, "scene.removeAsset");
            if (!ADDABLE.includes(kind) || !Object.hasOwn(layer.assets[kind], key)) throw new TypeError(`scene: unknown ${kind} asset ${JSON.stringify(key)}`);
            const user = usersOf(layer, kind, key)[0];
            if (user) throw new TypeError(`scene.removeAsset: ${kind} ${JSON.stringify(key)} is still used by ${user}`);
            delete layer.assets[kind][key];
            return record("asset-removed", { layer: name, id: key }, kind);
        },
        /**
         * Replaces `POSITION`, `NORMAL` or `MORPH_WEIGHTS` on a `dynamic: true` mesh geometry in place (sections 3 and 18.5).
         * Records one change of kind "geometry" with `component: attribute`.
         */
        writeGeometry(name, key, attribute, array, { actor = null } = {}) {
            if (!GEOMETRY_WRITABLE.includes(attribute)) {
                throw new TypeError(`scene.writeGeometry: attribute ${JSON.stringify(attribute)} is not "POSITION", "NORMAL" or "MORPH_WEIGHTS"`);
            }
            checkNoRendererLeak(array, `scene.writeGeometry: ${attribute}`);
            const layer = layerOf(name), geometry = layer.assets.geometries[key];
            checkActorPermission(actor, name, layer.header, "scene.writeGeometry");
            if (!geometry || geometry.type !== "mesh" || geometry.dynamic !== true) throw new TypeError(`scene.writeGeometry: ${key} is not a dynamic mesh`);
            validateField("numbers", Array.from(array ?? []), attribute);
            if (attribute === "MORPH_WEIGHTS") {
                if (!Array.isArray(geometry.morphTargets) || !array || array.length !== geometry.morphTargets.length) {
                    throw new TypeError(`scene.writeGeometry: ${key} morphWeights count changed`);
                }
                const morphWeights = Float32Array.from(array);
                layer.assets.geometries[key] = freezeDeep({ ...geometry, morphWeights });
                return record("geometry", { layer: name, id: key }, "MORPH_WEIGHTS");
            }
            if (!array || array.length !== geometry.attributes.POSITION.length) throw new TypeError(`scene.writeGeometry: ${key} vertex count changed`);
            const values = Float32Array.from(array);
            layer.assets.geometries[key] = freezeDeep({ ...geometry, attributes: { ...geometry.attributes, [attribute]: values } });
            return record("geometry", { layer: name, id: key }, attribute);
        },
        /**
         * A dynamic image's pixels replaced whole (section 14): RGBA, 8 bits a channel, rows top to bottom, the same width
         * and height the image was added with. The Scene keeps the array it is handed; the writer hands a new one for
         * each write. Records one change of kind "image". One writer for each dynamic image.
         */
        writeImage(name, key, { width, height, pixels } = {}, { actor = null } = {}) {
            const layer = layerOf(name), image = layer.assets.images[key];
            checkActorPermission(actor, name, layer.header, "scene.writeImage");
            if (!image || image.dynamic !== true) throw new TypeError(`scene.writeImage: ${key} is not a dynamic image`);
            if (width !== image.width || height !== image.height) throw new TypeError(`scene.writeImage: ${key} is ${image.width} x ${image.height}; to change the size, remove the image and add a new one`);
            checkPixels(pixels, width, height, "scene.writeImage: pixels");
            layer.assets.images[key] = freezeDeep({ ...image, pixels });
            return record("image", { layer: name, id: key }, "pixels");
        },
        /**
         * Updates `bindLocalMatrices` and `inverseBindMatrices` in place on a skeleton asset declared with `dynamicBind: true`
         * (section 18.5, item 3). Records one change of kind "skin-bind" with `component: "skeleton"`.
         */
        writeSkinBind(name, key, bind = {}, { actor = null } = {}) {
            checkNoRendererLeak(bind, "scene.writeSkinBind");
            const layer = layerOf(name), skeleton = layer.assets.skeletons[key];
            checkActorPermission(actor, name, layer.header, "scene.writeSkinBind");
            if (!skeleton || skeleton.dynamicBind !== true) {
                throw new TypeError(`scene.writeSkinBind: ${JSON.stringify(key)} is not a dynamicBind skeleton`);
            }
            if (!bind || typeof bind !== "object" || Array.isArray(bind)) throw new TypeError("scene.writeSkinBind: expected { bindLocalMatrices, inverseBindMatrices }");
            const count = skeleton.jointIds.length;
            checkMat4List(bind.bindLocalMatrices, count, "scene.writeSkinBind.bindLocalMatrices");
            checkMat4List(bind.inverseBindMatrices, count, "scene.writeSkinBind.inverseBindMatrices");
            layer.assets.skeletons[key] = freezeDeep({
                ...skeleton,
                bindLocalMatrices: bind.bindLocalMatrices.map((m) => [...m]),
                inverseBindMatrices: bind.inverseBindMatrices.map((m) => [...m]),
            });
            return record("skin-bind", { layer: name, id: key }, "skeleton");
        },
        /**
         * Updates a modular skin slot's non-destructive `triangleVisibilityMask` and derived `activeIndices` in place without
         * mutating `assets.geometries` (section 18.5, item 4). Records one change of kind "triangle-mask".
         */
        writeTriangleMask(ref, slotId, hiding, { actor = null } = {}) {
            checkNoRendererLeak(hiding, "scene.writeTriangleMask");
            const layer = layerOf(ref?.layer), entity = entityOf(ref), skin = entity.components?.skin;
            checkActorPermission(actor, ref.layer, layer.header, "scene.writeTriangleMask");
            if (!skin || !Array.isArray(skin.meshes)) throw new TypeError(`scene.writeTriangleMask: ${JSON.stringify(entity.id)} has no modular skin meshes`);
            if (typeof slotId !== "string" || !slotId) throw new TypeError("scene.writeTriangleMask: expected a non-empty slotId");
            const slotIndex = skin.meshes.findIndex((m) => m.slotId === slotId);
            if (slotIndex < 0) throw new TypeError(`scene.writeTriangleMask: unknown slotId ${JSON.stringify(slotId)} on ${JSON.stringify(entity.id)}`);
            const slot = skin.meshes[slotIndex];
            const normalized = normalizeSlotTriangleHiding(hiding, slot.primitives, layer.assets.geometries, `scene.writeTriangleMask: ${entity.id}.${slotId}.hiding`);
            const nextMeshes = skin.meshes.map((m, idx) => (idx === slotIndex ? { ...m, hiding: normalized } : m));
            layer.entities.set(entity.id, freezeDeep({ ...entity, components: { ...entity.components, skin: { ...skin, meshes: nextMeshes } } }));
            return record("triangle-mask", { layer: ref.layer, id: entity.id }, "skin");
        },
        /**
         * Updates an articulated splat entity's `splatVisibilityMask` in place without mutating `assets.splats`
         * (section 18.6.2). Records one change of kind "splat-mask".
         */
        writeSplatMask(ref, hiding, { actor = null } = {}) {
            checkNoRendererLeak(hiding, "scene.writeSplatMask");
            const layer = layerOf(ref?.layer), entity = entityOf(ref), splat = entity.components?.splat;
            checkActorPermission(actor, ref.layer, layer.header, "scene.writeSplatMask");
            if (!splat) throw new TypeError(`scene.writeSplatMask: ${JSON.stringify(entity.id)} has no splat component`);
            const asset = layer.assets.splats[splat.asset];
            const normalized = normalizeSplatHiding(hiding, asset.count, `scene.writeSplatMask: ${entity.id}.splat.hiding`);
            layer.entities.set(entity.id, freezeDeep({ ...entity, components: { ...entity.components, splat: { ...splat, hiding: normalized } } }));
            return record("splat-mask", { layer: ref.layer, id: entity.id }, "splat");
        },
        /** The changes after `since`, oldest first, or "all" when `since` is older than the kept log. */
        changes(since) {
            if (!Number.isSafeInteger(since) || since < 0 || since > revision) throw new TypeError("scene.changes: expected a revision this Scene has had");
            if (since === revision) return [];
            if (since === 0 || !changes.length || changes[0].revision > since + 1) return "all";
            return changes.filter((change) => change.revision > since);
        },
    };
    return Object.freeze(scene);
}

const sceneRtcFrames = new WeakMap();

/**
 * Store frame-atomic float64-derived Relative-to-Center (RTC) layer offsets and camera pose
 * for a Scene instance without mutating layer headers, entities, or geometry buffers.
 */
export function setSceneRtcFrame(sceneObj, rtcFrame) {
    if (!sceneObj || typeof sceneObj !== "object" || sceneObj.schema !== "scene/0") {
        throw new TypeError("setSceneRtcFrame: expected a scene/0 instance");
    }
    const offsets = {};
    for (const [layerName, vec] of Object.entries(rtcFrame?.layerRtcOffsetsEusM ?? {})) {
        if (!Array.isArray(vec) || vec.length !== 3 || !vec.every((n) => typeof n === "number" && Number.isFinite(n))) {
            throw new RangeError(`setSceneRtcFrame: non-finite RTC offset for layer ${layerName}`);
        }
        offsets[layerName] = [vec[0], vec[1], vec[2]];
    }
    const camPos = rtcFrame?.cameraRelActiveOriginEusM ?? null;
    if (camPos !== null && (!Array.isArray(camPos) || camPos.length !== 3 || !camPos.every((n) => typeof n === "number" && Number.isFinite(n)))) {
        throw new RangeError("setSceneRtcFrame: non-finite cameraRelActiveOriginEusM");
    }
    const camQuat = rtcFrame?.cameraQuaternion ?? null;
    if (camQuat !== null && (!Array.isArray(camQuat) || camQuat.length !== 4 || !camQuat.every((n) => typeof n === "number" && Number.isFinite(n)))) {
        throw new RangeError("setSceneRtcFrame: non-finite cameraQuaternion");
    }
    const activeOrigin = rtcFrame?.activeOriginEcefM ?? null;
    if (activeOrigin !== null && (!Array.isArray(activeOrigin) || activeOrigin.length !== 3 || !activeOrigin.every((n) => typeof n === "number" && Number.isFinite(n)))) {
        throw new RangeError("setSceneRtcFrame: non-finite activeOriginEcefM");
    }
    const frame = freezeDeep({
        frameCommitMode: "atomic-single-frame",
        activeOriginEcefM: activeOrigin ? [activeOrigin[0], activeOrigin[1], activeOrigin[2]] : null,
        layerRtcOffsetsEusM: offsets,
        cameraRelActiveOriginEusM: camPos ? [camPos[0], camPos[1], camPos[2]] : null,
        cameraQuaternion: camQuat ? [camQuat[0], camQuat[1], camQuat[2], camQuat[3]] : null,
        vertexBuffersRebuilt: 0,
    });
    sceneRtcFrames.set(sceneObj, frame);
    return frame;
}

/**
 * Read the current RTC frame associated with a Scene instance (used by Three.js and Filament views).
 */
export function readSceneRtcFrame(sceneObj) {
    if (!sceneObj || typeof sceneObj !== "object") return null;
    return sceneRtcFrames.get(sceneObj) ?? null;
}

/**
 * Inspect active vs orphaned semantic entries on a `kind: "meaning"` layer non-destructively.
 */
export function inspectMeaningLayerOrphans(sceneObj, layerName) {
    if (!sceneObj || typeof sceneObj !== "object" || sceneObj.schema !== "scene/0") {
        throw new TypeError("inspectMeaningLayerOrphans: expected a scene/0 instance");
    }
    const header = sceneObj.layer(layerName);
    if (header.kind !== "meaning") {
        throw new TypeError(`inspectMeaningLayerOrphans: layer ${JSON.stringify(layerName)} is not kind="meaning"`);
    }
    const activeEntries = [];
    const orphanedTargets = [];
    const entries = Array.isArray(header.entries) ? header.entries : [];
    entries.forEach((entry, i) => {
        const target = entry?.target;
        const entryId = entry?.entryId ?? `meaning:${i}`;
        const layerExists = target?.layer ? sceneObj.layers().includes(target.layer) : false;
        let entityExists = false;
        if (layerExists && target?.id) {
            try { entityExists = Boolean(sceneObj.get(target)); } catch { entityExists = false; }
        }
        if (layerExists && entityExists) {
            activeEntries.push({ entryId, target, state: "active", meaning: entry.meaning });
        } else {
            orphanedTargets.push({
                entryId,
                target,
                reason: layerExists ? "target-entity-removed" : "target-layer-removed",
                retainedInactive: true,
            });
        }
    });
    return freezeDeep({ layerName, activeEntries, orphanedTargets });
}
