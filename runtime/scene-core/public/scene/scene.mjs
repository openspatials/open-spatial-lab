// The Scene, version 0.2 (docs/engine/SCENE-CONTRACT-V0.md, sections 2, 3 and 12): an ordered stack of layers of
// plain data. Importers write layers, systems read them through the calls below. Every write raises the revision by
// one and records a change; a system that asks for changes older than the kept log gets "all" and rebuilds.
// Version 0.2 adds skins: a layer's `bodies` assets (each an avatar-render/1 bind description, unchanged), the `skin`
// component `{ body, pose }` (the avatar-render/1 completed pose) and `writePose`, which records a change of kind "pose".
// Version 0.3 (section 13, item 1) adds `addEntity` and `removeEntity`, which record "entity-added" and "entity-removed".
// Versions 0.4 and 0.5 (sections 14 and 15) add `writeImage` ("image") for an image made with `dynamic: true`, `addAsset`
// and `removeAsset` ("asset-added", "asset-removed"), `attach: ref` on an entity with no parent, the "unlit" material
// model, the `billboard` component and the "select" sensor, the only sensor type a second writer's layer may hold.
import { composeTRS, multiplyMat4 } from "../core/math.mjs";
import { freezeDeep, validateField } from "./check.mjs";

export const SCENE_SCHEMA = "scene/0";
const KEPT_CHANGES = 4096;
const IDENTITY_PLACEMENT = Object.freeze({ translation: Object.freeze([0, 0, 0]), rotation: Object.freeze([0, 0, 0, 1]), scale: Object.freeze([1, 1, 1]) });
const LAYER_KINDS = ["content", "meaning"];
const ASSET_KINDS = ["geometries", "materials", "textures", "images", "bodies"];
// What addAsset may add, and where one asset names another: a texture its image, a material its textures.
const ADDABLE = ["geometries", "materials", "textures", "images"];
const MATERIAL_MODELS = ["pbr", "classic", "unlit"];
const TEXTURE_SLOTS = ["baseColorTexture", "metallicRoughnessTexture", "normalTexture", "occlusionTexture", "emissiveTexture"];
const ALPHA_MODES = ["OPAQUE", "MASK", "BLEND"];
// A dynamic image is 1 to 1024 pixels a side, RGBA at 8 bits a channel, rows top to bottom (section 15.6).
const IMAGE_SIDE = 1024;
/**
 * A layer written by something that is not an importer (section 15.1): the application's own layers, such as
 * `visitors`, and the extension mount's `extensions`. They say so with `source.format: "application"`. Such a layer may
 * hold `select` sensors and no other sensor type (section 15.4).
 */
export const SECOND_WRITER_FORMAT = "application";
export const isSecondWriterLayer = (header) => header?.source?.format === SECOND_WRITER_FORMAT;

function checkTransform(value, path) {
    if (!value || typeof value !== "object") throw new TypeError(`${path}: expected transform`);
    validateField("vec3", value.translation, `${path}.translation`);
    validateField("quaternion", value.rotation, `${path}.rotation`);
    validateField("vec3", value.scale, `${path}.scale`);
    return freezeDeep({ translation: [...value.translation], rotation: [...value.rotation], scale: [...value.scale] });
}

/**
 * The plain shape of an avatar-render/1 completed pose, copied: the matrices are numbers in arrays of 16, one per joint.
 * The full validation of the format stays with the renderer that draws it (Renderer contract revision 2).
 */
function checkPose(pose, path) {
    if (!pose || typeof pose !== "object") throw new TypeError(`${path}: expected an avatar-render/1 completed pose`);
    validateField("numbers", pose.rootMatrix, `${path}.rootMatrix`);
    if (pose.rootMatrix.length !== 16) throw new TypeError(`${path}.rootMatrix: expected 16 numbers`);
    validateField("strings", pose.jointIds, `${path}.jointIds`);
    if (!Array.isArray(pose.jointLocalMatrices) || pose.jointLocalMatrices.length !== pose.jointIds.length) throw new TypeError(`${path}.jointLocalMatrices: expected one matrix per joint`);
    pose.jointLocalMatrices.forEach((matrix, i) => { validateField("numbers", matrix, `${path}.jointLocalMatrices[${i}]`); if (matrix.length !== 16) throw new TypeError(`${path}.jointLocalMatrices[${i}]: expected 16 numbers`); });
    if (!Array.isArray(pose.attachments)) throw new TypeError(`${path}.attachments: expected an array`);
    return freezeDeep(structuredClone(pose));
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

/** The unlit material model (section 15.2, glTF's KHR_materials_unlit). */
function checkUnlit(material, path) {
    validateField("numbers", material.baseColorFactor, `${path}.baseColorFactor`);
    if (material.baseColorFactor.length !== 4 || material.baseColorFactor.some((v) => v < 0 || v > 1)) throw new TypeError(`${path}.baseColorFactor: expected four numbers from 0 to 1`);
    if (!ALPHA_MODES.includes(material.alphaMode)) throw new TypeError(`${path}.alphaMode: expected "OPAQUE", "MASK" or "BLEND"`);
    if (typeof material.doubleSided !== "boolean") throw new TypeError(`${path}.doubleSided: expected a boolean`);
    if (material.alphaCutoff !== undefined) validateField("nonnegative", material.alphaCutoff, `${path}.alphaCutoff`);
    const texture = material.baseColorTexture;
    if (texture != null && (typeof texture.texture !== "string" || (texture.texCoord ?? 0) !== 0)) throw new TypeError(`${path}.baseColorTexture: expected { texture, texCoord: 0 }`);
}

/** What section 15 adds to an entity: `attach` on an entity with no parent, `billboard`, and the sensor a layer may hold. */
function checkEntityAdditions(entity, header, path) {
    if (entity.attach != null) {
        if (entity.parent !== null) throw new TypeError(`${path}.attach: only an entity with no parent may attach`);
        if (typeof entity.attach.layer !== "string" || typeof entity.attach.id !== "string") throw new TypeError(`${path}.attach: expected a ref { layer, id }`);
    }
    const { billboard, sensor } = entity.components ?? {};
    if (billboard !== undefined && billboard?.axis !== null) validateField("direction", billboard?.axis, `${path}.billboard.axis`);
    if (sensor?.type === "select" && typeof sensor.enabled !== "boolean") throw new TypeError(`${path}.sensor.enabled: expected a boolean`);
    if (sensor && isSecondWriterLayer(header) && sensor.type !== "select") throw new TypeError(`${path}.sensor: a second writer's layer may hold only "select" sensors, not ${JSON.stringify(sensor.type)}`);
}

const isIdentity = ({ translation, rotation, scale }) => translation.every((v) => v === 0)
    && rotation[0] === 0 && rotation[1] === 0 && rotation[2] === 0 && rotation[3] === 1 && scale.every((v) => v === 1);

/** A new, empty Scene. */
export function createScene() {
    const layers = new Map(); // name -> { header, entities: Map(id -> entity), order: [id], assets }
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
    // An attached entity's matrix depends on another layer's, so every write that moves or adds or removes clears all.
    const clearMatrices = () => { for (const layer of layers.values()) layer.matrices.clear(); };
    const local = (entity) => composeTRS(entity.transform.translation, entity.transform.rotation, entity.transform.scale);
    /** The world matrix of one entity, or null when it, or the target an entity on its way up is attached to, is gone. */
    const worldOf = (layerName, id) => {
        const layer = layerOf(layerName);
        if (layer.matrices.has(id)) return layer.matrices.get(id);
        const entity = layer.entities.get(id);
        if (!entity) throw new TypeError(`scene: unknown entity ${JSON.stringify(id)}`);
        // A skinned entity is placed by its pose's rootMatrix, in the world frame (section 13, item 3; section 16, item 13).
        const skin = entity.components?.skin;
        if (skin) { layer.matrices.set(id, skin.pose.rootMatrix); return skin.pose.rootMatrix; }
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
     * root entity, then to the target that root is attached to, and so on (section 15.1).
     */
    const checkAttach = (start, target, lookup, call) => {
        if (!lookup(target)) throw new TypeError(`${call}: ${start.id} attaches to a missing entity ${JSON.stringify(target.id)} in layer ${JSON.stringify(target.layer)}`);
        const seen = new Set([`${start.layer}\u0000${start.id}`]);
        for (let at = target; at;) {
            let entity = lookup(at), id = at.id;
            while (entity && entity.parent !== null) { id = entity.parent; entity = lookup({ layer: at.layer, id }); }
            const root = `${at.layer}\u0000${id}`;
            if (seen.has(root)) throw new TypeError(`${call}: the attach of ${start.id} leads back to itself`);
            seen.add(root);
            at = entity?.attach ?? null;
        }
    };
    /** What in a layer uses one asset: entities by their mesh, text and collider; textures by image; materials by texture. */
    const usersOf = (layer, kind, key) => {
        const users = [];
        if (kind === "geometries" || kind === "materials") {
            for (const entity of layer.entities.values()) {
                const { mesh, text, collider } = entity.components ?? {};
                const uses = kind === "geometries" ? [...(mesh?.primitives ?? []).map((p) => p.geometry), collider?.shape]
                    : [...(mesh?.primitives ?? []).map((p) => p.material), text?.material];
                if (uses.includes(key)) users.push(`entity ${JSON.stringify(entity.id)}`);
            }
        }
        if (kind === "images") for (const [name, texture] of Object.entries(layer.assets.textures)) if (texture?.image === key) users.push(`textures ${JSON.stringify(name)}`);
        if (kind === "textures") for (const [name, material] of Object.entries(layer.assets.materials)) if (TEXTURE_SLOTS.some((slot) => material?.[slot]?.texture === key)) users.push(`materials ${JSON.stringify(name)}`);
        return users;
    };

    const scene = {
        schema: SCENE_SCHEMA,
        get revision() { return revision; },
        addLayer(layer, { name = layer?.name, placement = IDENTITY_PLACEMENT, visible = true } = {}) {
            if (!layer || typeof layer !== "object" || !Array.isArray(layer.entities)) throw new TypeError("scene.addLayer: expected a layer with entities");
            if (typeof name !== "string" || !name) throw new TypeError("scene.addLayer: a layer needs a name");
            if (layers.has(name)) throw new TypeError(`scene.addLayer: layer ${JSON.stringify(name)} already exists`);
            if (!LAYER_KINDS.includes(layer.kind)) throw new TypeError(`scene.addLayer: layer kind ${JSON.stringify(layer.kind)} is not in version 0`);
            if (typeof visible !== "boolean") throw new TypeError("scene.addLayer: visible must be a boolean");
            const entities = new Map(), order = [];
            for (const entity of layer.entities) {
                if (typeof entity?.id !== "string" || entities.has(entity.id)) throw new TypeError(`scene.addLayer: entity ids must be unique strings (${JSON.stringify(entity?.id)})`);
                entities.set(entity.id, freezeDeep(entity));
                order.push(entity.id);
            }
            for (const entity of entities.values()) {
                if (entity.parent !== null && !entities.has(entity.parent)) throw new TypeError(`scene.addLayer: ${entity.id} names a missing parent ${entity.parent}`);
                checkEntityAdditions(entity, layer, `scene.addLayer: ${entity.id}`);
            }
            const lookup = (ref) => (ref?.layer === name ? entities.get(ref.id) : layers.get(ref?.layer)?.entities.get(ref?.id));
            for (const entity of entities.values()) if (entity.attach != null) checkAttach({ layer: name, id: entity.id }, entity.attach, lookup, "scene.addLayer");
            for (const [key, image] of Object.entries(layer.assets?.images ?? {})) if (image?.dynamic === true) throw new TypeError(`scene.addLayer: images ${JSON.stringify(key)}: a dynamic image begins with scene.addAsset`);
            for (const [key, material] of Object.entries(layer.assets?.materials ?? {})) if (material?.model === "unlit") checkUnlit(material, `scene.addLayer: materials ${JSON.stringify(key)}`);
            const assets = Object.fromEntries(ASSET_KINDS.map((kind) => [kind, { ...layer.assets?.[kind] }]));
            for (const group of Object.values(assets)) for (const value of Object.values(group)) freezeDeep(value);
            for (const [key, body] of Object.entries(assets.bodies)) if (body?.schema !== "avatar-render/1") throw new TypeError(`scene.addLayer: bodies ${JSON.stringify(key)} is not an avatar-render/1 bind description`);
            for (const entity of entities.values()) {
                const skin = entity.components?.skin;
                if (!skin) continue;
                if (!Object.hasOwn(assets.bodies, skin.body)) throw new TypeError(`scene.addLayer: ${entity.id} names a missing bodies entry ${JSON.stringify(skin.body)}`);
                checkPose(skin.pose, `${entity.id}.skin.pose`);
            }
            const { entities: _entities, assets: _assets, ...rest } = layer;
            layers.set(name, { header: freezeDeep({ ...rest, name, visible, placement: checkTransform(placement, "placement") }), entities, order, assets, matrices: new Map() });
            clearMatrices();
            return record("layer-added", { layer: name });
        },
        removeLayer(name) {
            layerOf(name);
            layers.delete(name);
            clearMatrices();
            return record("layer-removed", { layer: name });
        },
        setLayerVisible(name, visible) {
            const layer = layerOf(name);
            if (typeof visible !== "boolean") throw new TypeError("scene.setLayerVisible: visible must be a boolean");
            if (layer.header.visible === visible) return revision;
            layer.header = header(layer, { visible });
            return record("layer-visible", { layer: name });
        },
        /** The layer names, bottom of the stack first. */
        layers() { return [...layers.keys()]; },
        /** A layer without its entities and assets: name, kind, visible, placement, source, info, navigation, environment, report. */
        layer(name) { return layerOf(name).header; },
        /** One asset of a layer: kind is "geometries", "materials", "textures", "images" or "bodies". */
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
         * when that target is gone the answer is null. A skinned entity answers its latest pose's rootMatrix.
         */
        worldMatrix(ref) {
            const matrix = worldOf(ref?.layer, ref?.id);
            return matrix ? [...matrix] : null;
        },
        write(ref, component, value) {
            if (component !== "transform") throw new TypeError(`scene.write: only "transform" is writable in version 0`);
            const layer = layerOf(ref?.layer), entity = entityOf(ref);
            layer.entities.set(entity.id, freezeDeep({ ...entity, transform: checkTransform(value, "transform") }));
            clearMatrices();
            return record("entity", { layer: ref.layer, id: entity.id }, "transform");
        },
        /**
         * The Animator's write (contract section 12): the entity's latest completed pose, replaced whole. The Scene keeps
         * a frozen copy, so the writer may reuse its own object.
         */
        writePose(ref, pose) {
            const layer = layerOf(ref?.layer), entity = entityOf(ref), skin = entity.components?.skin;
            if (!skin) throw new TypeError(`scene.writePose: ${JSON.stringify(entity.id)} has no skin`);
            const latest = checkPose(pose, "pose");
            layer.entities.set(entity.id, freezeDeep({ ...entity, components: { ...entity.components, skin: { ...skin, pose: latest } } }));
            clearMatrices();
            return record("pose", { layer: ref.layer, id: entity.id }, "skin");
        },
        /**
         * One entity put into a layer (contract section 13, item 1). The entity is checked as addLayer checks one (a new
         * unique id, a parent already in the layer or null, a skin that names a bodies entry of the layer and carries a
         * completed pose), frozen and put last in the layer's order. Records one change of kind "entity-added".
         * Who may write: the writer of the layer, as for addLayer (section 13, item 4): the application for the layers it
         * owns, such as `visitors`; the Scene Manager for the layers importers made.
         */
        addEntity(name, entity) {
            const layer = layerOf(name);
            if (!entity || typeof entity !== "object") throw new TypeError("scene.addEntity: expected an entity");
            if (typeof entity.id !== "string" || !entity.id) throw new TypeError("scene.addEntity: an entity needs a string id");
            if (layer.entities.has(entity.id)) throw new TypeError(`scene.addEntity: ${JSON.stringify(entity.id)} is already in layer ${JSON.stringify(name)}`);
            if (entity.parent !== null && !layer.entities.has(entity.parent)) throw new TypeError(`scene.addEntity: ${entity.id} names a missing parent ${entity.parent}`);
            checkEntityAdditions(entity, layer.header, `scene.addEntity: ${entity.id}`);
            if (entity.attach != null) checkAttach({ layer: name, id: entity.id }, entity.attach, (ref) => layers.get(ref?.layer)?.entities.get(ref?.id), "scene.addEntity");
            const skin = entity.components?.skin;
            if (skin) {
                if (!Object.hasOwn(layer.assets.bodies, skin.body)) throw new TypeError(`scene.addEntity: ${entity.id} names a missing bodies entry ${JSON.stringify(skin.body)}`);
                checkPose(skin.pose, `${entity.id}.skin.pose`);
            }
            layer.entities.set(entity.id, freezeDeep(entity));
            layer.order.push(entity.id);
            clearMatrices();
            return record("entity-added", { layer: name, id: entity.id });
        },
        /**
         * One entity taken out of its layer (contract section 13, item 1). An entity that another names as its parent is
         * refused: its children go first. Records one change of kind "entity-removed". Who may write: as for addEntity.
         */
        removeEntity(ref) {
            const layer = layerOf(ref?.layer), entity = entityOf(ref);
            for (const other of layer.entities.values()) if (other.parent === entity.id) throw new TypeError(`scene.removeEntity: ${entity.id} is the parent of ${other.id}`);
            layer.entities.delete(entity.id);
            layer.order.splice(layer.order.indexOf(entity.id), 1);
            clearMatrices();
            return record("entity-removed", { layer: ref.layer, id: entity.id });
        },
        /**
         * One asset added to a layer after the layer exists (section 15.1). kind is "geometries", "materials",
         * "textures" or "images". A key that exists is refused; so is a texture that names a missing image and a material
         * that names a missing texture. A dynamic image (section 15.6) is 1 to 1024 pixels a side; left out, its pixels
         * are clear. Records one change of kind "asset-added". Who may write: the writer of the layer.
         */
        addAsset(name, kind, key, asset) {
            const layer = layerOf(name);
            if (!ADDABLE.includes(kind)) throw new TypeError(`scene.addAsset: kind ${JSON.stringify(kind)} is not "geometries", "materials", "textures" or "images"`);
            if (typeof key !== "string" || !key) throw new TypeError("scene.addAsset: an asset needs a string key");
            if (Object.hasOwn(layer.assets[kind], key)) throw new TypeError(`scene.addAsset: ${kind} ${JSON.stringify(key)} already exists in layer ${JSON.stringify(name)}`);
            if (!asset || typeof asset !== "object") throw new TypeError("scene.addAsset: expected an asset");
            let kept = asset;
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
         * One asset taken out of a layer (section 15.1). Refused while an entity or another asset of the layer uses it.
         * Records one change of kind "asset-removed".
         */
        removeAsset(name, kind, key) {
            const layer = layerOf(name);
            if (!ADDABLE.includes(kind) || !Object.hasOwn(layer.assets[kind], key)) throw new TypeError(`scene: unknown ${kind} asset ${JSON.stringify(key)}`);
            const user = usersOf(layer, kind, key)[0];
            if (user) throw new TypeError(`scene.removeAsset: ${kind} ${JSON.stringify(key)} is still used by ${user}`);
            delete layer.assets[kind][key];
            return record("asset-removed", { layer: name, id: key }, kind);
        },
        writeGeometry(name, key, attribute, array) {
            if (attribute !== "POSITION") throw new TypeError(`scene.writeGeometry: only POSITION is writable in version 0`);
            const layer = layerOf(name), geometry = layer.assets.geometries[key];
            if (!geometry || geometry.type !== "mesh" || geometry.dynamic !== true) throw new TypeError(`scene.writeGeometry: ${key} is not a dynamic mesh`);
            validateField("numbers", Array.from(array ?? []), "POSITION");
            if (array.length !== geometry.attributes.POSITION.length) throw new TypeError(`scene.writeGeometry: ${key} vertex count changed`);
            const POSITION = Float32Array.from(array);
            layer.assets.geometries[key] = freezeDeep({ ...geometry, attributes: { ...geometry.attributes, POSITION } });
            return record("geometry", { layer: name, id: key }, "POSITION");
        },
        /**
         * A dynamic image's pixels replaced whole (section 14): RGBA, 8 bits a channel, rows top to bottom, the same width
         * and height the image was added with. The Scene keeps the array it is handed; the writer hands a new one for
         * each write. Records one change of kind "image". One writer for each dynamic image.
         */
        writeImage(name, key, { width, height, pixels } = {}) {
            const layer = layerOf(name), image = layer.assets.images[key];
            if (!image || image.dynamic !== true) throw new TypeError(`scene.writeImage: ${key} is not a dynamic image`);
            if (width !== image.width || height !== image.height) throw new TypeError(`scene.writeImage: ${key} is ${image.width} x ${image.height}; to change the size, remove the image and add a new one`);
            checkPixels(pixels, width, height, "scene.writeImage: pixels");
            layer.assets.images[key] = freezeDeep({ ...image, pixels });
            return record("image", { layer: name, id: key }, "pixels");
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
