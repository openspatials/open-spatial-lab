// The Scene, version 0.2 (docs/engine/SCENE-CONTRACT-V0.md, sections 2, 3 and 12): an ordered stack of layers of
// plain data. Importers write layers, systems read them through the calls below. Every write raises the revision by
// one and records a change; a system that asks for changes older than the kept log gets "all" and rebuilds.
// Version 0.2 adds skins: a layer's `bodies` assets (each an avatar-render/1 bind description, unchanged), the `skin`
// component `{ body, pose }` (the avatar-render/1 completed pose) and `writePose`, which records a change of kind "pose".
// Version 0.3 (section 13, item 1) adds `addEntity` and `removeEntity`, which record "entity-added" and "entity-removed".
import { composeTRS, multiplyMat4 } from "../core/math.mjs";
import { freezeDeep, validateField } from "./check.mjs";

export const SCENE_SCHEMA = "scene/0";
const KEPT_CHANGES = 4096;
const IDENTITY_PLACEMENT = Object.freeze({ translation: Object.freeze([0, 0, 0]), rotation: Object.freeze([0, 0, 0, 1]), scale: Object.freeze([1, 1, 1]) });
const LAYER_KINDS = ["content", "meaning"];
const ASSET_KINDS = ["geometries", "materials", "textures", "images", "bodies"];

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
            }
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
            return record("layer-added", { layer: name });
        },
        removeLayer(name) {
            layerOf(name);
            layers.delete(name);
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
        /** The entity's placement in the world: layer placement, then every parent, then its own transform. */
        worldMatrix(ref) {
            const layer = layerOf(ref?.layer);
            const local = (entity) => composeTRS(entity.transform.translation, entity.transform.rotation, entity.transform.scale);
            const world = (id) => {
                if (layer.matrices.has(id)) return layer.matrices.get(id);
                const entity = layer.entities.get(id);
                if (!entity) throw new TypeError(`scene: unknown entity ${JSON.stringify(id)}`);
                const placement = layer.header.placement;
                const parent = entity.parent !== null ? world(entity.parent)
                    : isIdentity(placement) ? null : composeTRS(placement.translation, placement.rotation, placement.scale);
                const matrix = parent ? multiplyMat4(parent, local(entity)) : local(entity);
                layer.matrices.set(id, matrix);
                return matrix;
            };
            return [...world(ref?.id)];
        },
        write(ref, component, value) {
            if (component !== "transform") throw new TypeError(`scene.write: only "transform" is writable in version 0`);
            const layer = layerOf(ref?.layer), entity = entityOf(ref);
            layer.entities.set(entity.id, freezeDeep({ ...entity, transform: checkTransform(value, "transform") }));
            layer.matrices.clear();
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
            const skin = entity.components?.skin;
            if (skin) {
                if (!Object.hasOwn(layer.assets.bodies, skin.body)) throw new TypeError(`scene.addEntity: ${entity.id} names a missing bodies entry ${JSON.stringify(skin.body)}`);
                checkPose(skin.pose, `${entity.id}.skin.pose`);
            }
            layer.entities.set(entity.id, freezeDeep(entity));
            layer.order.push(entity.id);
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
            layer.matrices.delete(entity.id);
            return record("entity-removed", { layer: ref.layer, id: entity.id });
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
