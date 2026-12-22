// Interaction (docs/engine/SCENE-CONTRACT-V0.md, section 6; LAYERS-CONTRACT-V0.md, sections 3.1 and 4.3): steps
// proximity sensors and activates links. It reads sensor and link components, layer/entity visibility, and world
// matrices from the Scene and never writes to it. Events and link intents are returned to the caller; the application
// decides what they may do.
// Select (contract section 15.4): a press and a release on the same selectable entity become one event; a second
// writer's layer gives out nothing else, so pickLink and the proximity sensors refuse such a layer, and debug/meaning
// layers give out no events at all.
import { composeTRS, decomposeTRS, multiplyMat4, transformPoint } from "../core/math.mjs";
import { freezeDeep as sealX3dValue, validateField as validateX3dField } from "../scene/check.mjs";
import { isSecondWriterLayer } from "../scene/scene.mjs";

/** Refuses a layer whose writer is not an importer or whose payload is meaning-only: it gives out no proximity or link events. */
function worldLayerOnly(scene, layer, what) {
    const header = scene.layer(layer);
    if (isSecondWriterLayer(header)) throw new TypeError(`${what}: layer ${JSON.stringify(layer)} is a second writer's layer; it gives out select events only`);
    if (header.kind === "meaning") throw new TypeError(`${what}: meaning layer ${JSON.stringify(layer)} holds no sensors or links`);
}

/** True when `ref`, its layer, its intra-layer ancestors, and any cross-layer `attach` target chain are present and visible. */
function isEntityDrawn(scene, ref, seen = new Set()) {
    const pair = `${ref?.layer}\u0000${ref?.id}`;
    if (!ref || seen.has(pair) || !scene.layers().includes(ref.layer)) return false;
    const header = scene.layer(ref.layer);
    if (!header.visible || header.kind === "meaning") return false;
    seen.add(pair);
    let entity;
    try { entity = scene.get(ref); } catch { return false; }
    if (entity.visible === false) return false;
    while (entity.parent !== null) {
        try { entity = scene.get({ layer: ref.layer, id: entity.parent }); } catch { return false; }
        if (entity.visible === false) return false;
    }
    return entity.attach != null ? isEntityDrawn(scene, entity.attach, seen) : true;
}

function rotationQuaternion([x, y, z, angle]) {
    const scale = Math.sin(angle / 2) / (Math.hypot(x, y, z) || 1);
    return [x * scale, y * scale, z * scale, Math.cos(angle / 2)];
}

function quaternionRotation(q) {
    const length = Math.hypot(...q), w = Math.min(1, Math.max(-1, q[3] / length));
    const sine = Math.sqrt(Math.max(0, 1 - w * w));
    return sine < 1e-10 ? [0, 0, 1, 0] : [q[0] / length / sine, q[1] / length / sine, q[2] / length / sine, 2 * Math.acos(w)];
}

// The admitted Transform vocabulary has translation/rotation only: R^-1 = R^T.
function inverseRigidTransform(m) {
    const inverse = [m[0], m[4], m[8], 0, m[1], m[5], m[9], 0, m[2], m[6], m[10], 0, 0, 0, 0, 1];
    const p = transformPoint(inverse, [-m[12], -m[13], -m[14]]);
    inverse.splice(12, 3, ...p);
    return inverse;
}

function interpolateQuaternion(a, b, fraction) {
    let dot = a.reduce((sum, v, i) => sum + v * b[i], 0);
    if (dot < 0) { b = b.map((v) => -v); dot = -dot; }
    if (dot > 0.9995) {
        const q = a.map((v, i) => v + (b[i] - v) * fraction), norm = Math.hypot(...q);
        return q.map((v) => v / norm);
    }
    const angle = Math.acos(Math.min(1, dot)), sine = Math.sin(angle);
    return a.map((v, i) => (v * Math.sin((1 - fraction) * angle) + b[i] * Math.sin(fraction * angle)) / sine);
}

function segmentBoxInterval(start, end, center, size) {
    let enter = 0, exit = 1;
    for (let axis = 0; axis < 3; axis++) {
        const low = center[axis] - size[axis] / 2, high = center[axis] + size[axis] / 2;
        const delta = end[axis] - start[axis];
        if (Math.abs(delta) < 1e-14) {
            if (start[axis] < low || start[axis] > high) return null;
        } else {
            const a = (low - start[axis]) / delta, b = (high - start[axis]) / delta;
            enter = Math.max(enter, Math.min(a, b)); exit = Math.min(exit, Math.max(a, b));
            if (enter > exit) return null;
        }
    }
    return [enter, exit];
}

/**
 * Host-driven sensors and links of one Scene layer. Time is seconds, coordinates are metres.
 * step returns events and optional Lab portal intents; it performs no I/O.
 * portalBindings explicitly associate entity names (X3D DEF names), outside X3D event semantics.
 * Intents require an allowedAnchors host allowlist (visible and accessible) of link entity ids or names.
 * cancel invalidates old generations and resets history; dispose is terminal.
 * @param {object} scene A Scene (scene/scene.mjs).
 * @param {{layer?: string, portalBindings?: Array<{sensor: string, anchor: string}>}} options
 * @returns {object}
 */
const M5_SUPPORTED_SENSORS = new Set([
    "proximity",
    "touch",
    "visibility",
    "cylinder-drag",
    "plane-drag",
    "sphere-drag",
]);

function axisAngleToUnitQuat([ax = 0, ay = 1, az = 0], angleRad = 0) {
    const len = Math.hypot(ax, ay, az);
    if (len <= 1e-12 || angleRad === 0) return [0, 0, 0, 1];
    const s = Math.sin(angleRad * 0.5) / len;
    const q = [ax * s, ay * s, az * s, Math.cos(angleRad * 0.5)];
    const qLen = Math.hypot(...q) || 1;
    return q.map((v) => v / qLen);
}

/**
 * Normalizes and Quiet-Discovery-validates a raw interaction event targeting `layer`.
 * On second-writer layers (`extension`, `application`, `debug`), any event type other than `"select"` is refused.
 */
export function normalizeSensorInteractionEvent(scene, layer, evt) {
    if (!evt || typeof evt !== "object") throw new TypeError("normalizeSensorInteractionEvent: expected event object");
    const header = scene.layer(layer);
    if (header.role === "debug" || header.kind === "meaning") {
        throw new TypeError(`quiet-discovery-hover-gaze-leak: layer ${JSON.stringify(layer)} gives out no events`);
    }
    if (isSecondWriterLayer(header) && evt.type !== "select") {
        throw new TypeError(`quiet-discovery-hover-gaze-leak: layer ${JSON.stringify(layer)} is a second writer's layer; only "select" is permitted`);
    }
    return sealX3dValue({
        eventId: evt.eventId ?? `evt-sensor-${evt.type}`,
        type: evt.type,
        targetRef: { layer, id: evt.targetRef?.id ?? evt.nodeId },
        targetLayerFormat: evt.targetLayerFormat ?? (isSecondWriterLayer(header) ? "application" : "lab-scene"),
        triggerGesture: evt.triggerGesture ?? (evt.type === "drag" ? "pointer-drag" : "click"),
        ...(Array.isArray(evt.point_m) ? { point_m: [...evt.point_m] } : {}),
        ...(Array.isArray(evt.uv) ? { uv: [...evt.uv] } : {}),
        ...(typeof evt.dragAngle_rad === "number" ? { dragAngle_rad: evt.dragAngle_rad } : {}),
        ...(Array.isArray(evt.dragOffset_m) ? { dragOffset_m: [...evt.dragOffset_m] } : {}),
    });
}

export function createSensors(scene, { layer = "world", portalBindings = [] } = {}) {
    worldLayerOnly(scene, layer, "createSensors");
    const sensors = [], interactiveSensors = [], anchors = new Map();
    for (const ref of scene.find({ component: "sensor", layer })) {
        const entity = scene.get(ref), sensor = entity.components.sensor;
        if (sensor.type === "select") continue; // createSelect's
        if (!M5_SUPPORTED_SENSORS.has(sensor.type)) throw new TypeError(`${entity.id}: sensor type ${sensor.type} is unsupported`);
        if (sensor.type === "proximity") {
            if (entity.name !== null && sensors.some((s) => s.node.def === entity.name)) throw new TypeError(`${entity.source?.path ?? entity.id}: multiply instanced ProximitySensor is unsupported`);
            const node = { id: entity.id, def: entity.name, fields: sensor };
            const matrix = scene.worldMatrix(ref);
            sensors.push({ ref, node, instance: entity.source?.instance ?? entity.id, inverse: matrix ? inverseRigidTransform(matrix) : null, active: false, previous: null, enabled: sensor.enabled, position: null, orientation: null });
        } else {
            const node = { id: entity.id, def: entity.name, fields: sensor };
            interactiveSensors.push({
                kind: sensor.type,
                ref,
                node,
                instance: entity.source?.instance ?? entity.id,
                active: false,
                enabled: sensor.enabled ?? true,
                rotation: [0, 0, 0, 1],
                translation: [0, 0, 0],
            });
        }
    }
    for (const ref of scene.find({ component: "link", layer })) {
        const entity = scene.get(ref);
        const node = { ref, id: entity.id, fields: entity.components.link, children: { metadata: entity.components.link.metadata ?? null } };
        anchors.set(entity.id, node);
        if (entity.name !== null) anchors.set(entity.name, node);
    }
    const bindings = new Map();
    if (!Array.isArray(portalBindings)) throw new TypeError("portalBindings: expected array");
    for (const binding of portalBindings) {
        const sensor = sensors.find((s) => s.node.def === binding?.sensor), anchor = anchors.get(binding?.anchor);
        if (!sensor || !anchor || bindings.has(sensor)) throw new TypeError("portalBindings: expected unique sensor and existing Anchor DEF names");
        bindings.set(sensor, anchor);
    }
    let disposed = false, generation = 0, sequence = 0, lastTime = null;
    const ensureLive = () => { if (disposed) throw new Error("runtime is disposed"); };
    const intent = (anchor, via, time) => sealX3dValue({ kind: "anchor", anchorId: anchor.id, via, time, generation, sequence: ++sequence,
        urls: [...anchor.fields.url], parameters: [...anchor.fields.parameter], description: anchor.fields.description, metadata: anchor.children.metadata });
    const allowedSet = (list) => {
        validateX3dField("strings", list, "allowedAnchors");
        if (!list.every((name) => anchors.has(name))) throw new TypeError("allowedAnchors: expected known Anchor IDs or DEF names");
        return new Set(list.map((name) => anchors.get(name)));
    };
    const reset = () => {
        generation++;
        lastTime = null;
        for (const sensor of sensors) Object.assign(sensor, { active: false, previous: null, enabled: sensor.node.fields.enabled, position: null, orientation: null });
    };
    return Object.freeze({
        get generation() { return generation; },
        isCurrent(value) { return !disposed && value === generation; },
        get disposed() { return disposed; },
        step({ time, position, orientation = [0, 0, 1, 0], sensorEnabled = {}, allowedAnchors = [], paused = false, interactionEvents = [], dragInputs = [], visibleEntities = null } = {}) {
            ensureLive();
            if (!Number.isFinite(time) || (lastTime !== null && time < lastTime)) throw new TypeError("time: expected monotonic finite seconds");
            validateX3dField("vec3", position, "viewer.position");
            validateX3dField("rotation", orientation, "viewer.orientation");
            if (typeof paused !== "boolean") throw new TypeError("paused: expected boolean");
            if (!sensorEnabled || typeof sensorEnabled !== "object" || Array.isArray(sensorEnabled)) throw new TypeError("sensorEnabled: expected object");
            for (const [name, value] of Object.entries(sensorEnabled)) {
                const known = sensors.some((s) => s.node.def === name || s.node.id === name)
                    || interactiveSensors.some((s) => s.node.def === name || s.node.id === name);
                if (!known || typeof value !== "boolean") throw new TypeError(`sensorEnabled.${name}: expected known sensor and boolean`);
            }
            const allowed = allowedSet(allowedAnchors), events = [], intents = [];
            if (paused) {
                // A resumed host frame starts a new segment, never sweeps the paused gap.
                for (const sensor of sensors) sensor.previous = null;
                lastTime = time;
                return sealX3dValue({ events, intents, generation });
            }
            const viewerQuaternion = rotationQuaternion(orientation);
            const layerMountedAndVisible = scene.layers().includes(layer) && scene.layer(layer).visible;
            for (const sensor of sensors) {
                const { node } = sensor, { center, size } = node.fields;
                const drawn = layerMountedAndVisible && isEntityDrawn(scene, sensor.ref);
                const liveMatrix = drawn ? scene.worldMatrix(sensor.ref) : null;
                const inverse = liveMatrix ? inverseRigidTransform(liveMatrix) : sensor.inverse;
                const current = inverse
                    ? { time, position: transformPoint(inverse, position), quaternion: decomposeTRS(multiplyMat4(inverse, composeTRS([0, 0, 0], viewerQuaternion, [1, 1, 1]))).quaternion }
                    : { time, position: [...position], quaternion: [...viewerQuaternion] };
                const enabled = Object.hasOwn(sensorEnabled, node.def) ? sensorEnabled[node.def]
                    : Object.hasOwn(sensorEnabled, node.id) ? sensorEnabled[node.id] : node.fields.enabled;
                const usable = drawn && Boolean(inverse) && enabled && size.every((n) => n > 0);
                const inside = usable && current.position.every((v, axis) => Math.abs(v - center[axis]) <= size[axis] / 2 + 1e-12);
                const emit = (field, value, when) => events.push({ nodeId: node.id, instance: sensor.instance, field, value, time: when });
                const sample = (at) => {
                    for (const [field, key, value] of [["position_changed", "position", at.position], ["orientation_changed", "orientation", quaternionRotation(at.quaternion)]]) {
                        if (!sensor[key] || value.some((v, i) => Math.abs(v - sensor[key][i]) > 1e-10)) { emit(field, value, at.time); sensor[key] = value; }
                    }
                };
                const transition = (active, at) => {
                    sensor.active = active;
                    emit("isActive", active, at.time); emit(active ? "enterTime" : "exitTime", at.time, at.time);
                    if (active) {
                        sensor.position = sensor.orientation = null;
                        sample(at);
                        const anchor = bindings.get(sensor);
                        if (anchor && allowed.has(anchor) && isEntityDrawn(scene, anchor.ref)) intents.push(intent(anchor, "proximity", at.time));
                    }
                };
                const previous = sensor.enabled && usable ? sensor.previous : null;
                const interval = previous ? segmentBoxInterval(previous.position, current.position, center, size) : null;
                const atFraction = (f) => ({ time: previous.time + (time - previous.time) * f,
                    position: previous.position.map((v, i) => v + (current.position[i] - v) * f),
                    quaternion: interpolateQuaternion(previous.quaternion, current.quaternion, f) });
                if (!usable) {
                    if (sensor.active) transition(false, current);
                } else if (!previous) {
                    if (sensor.active !== inside) transition(inside, current);
                    if (inside) sample(current);
                } else {
                    if (!sensor.active && interval && (inside || interval[1] > interval[0])) transition(true, atFraction(interval[0]));
                    if (sensor.active && !inside) transition(false, interval ? atFraction(interval[1]) : current);
                    if (inside) sample(current);
                }
                sensor.previous = usable ? current : null;
                sensor.enabled = enabled;
            }
            const combinedInputs = [
                ...(Array.isArray(interactionEvents) ? interactionEvents : []),
                ...(Array.isArray(dragInputs) ? dragInputs : []),
            ];
            for (const s of interactiveSensors) {
                const { node } = s;
                const drawn = layerMountedAndVisible && isEntityDrawn(scene, s.ref);
                const enabled = Object.hasOwn(sensorEnabled, node.def) ? sensorEnabled[node.def]
                    : Object.hasOwn(sensorEnabled, node.id) ? sensorEnabled[node.id] : (node.fields.enabled ?? true);
                s.enabled = enabled;
                if (!drawn || !enabled) {
                    if (s.active) {
                        s.active = false;
                        events.push({ nodeId: node.id, instance: s.instance, field: "isActive", value: false, time });
                    }
                    continue;
                }
                const matchesTarget = (ev) => ev?.targetRef?.layer === layer && (ev.targetRef.id === node.id || ev.targetRef.id === `DEF:${node.def}` || ev.sensorId === node.id);
                if (s.kind === "touch") {
                    for (const ev of combinedInputs) {
                        if (ev?.type === "select" && matchesTarget(ev)) {
                            events.push({ nodeId: node.id, instance: s.instance, field: "isActive", value: true, time });
                            events.push({ nodeId: node.id, instance: s.instance, field: "touchTime", value: time, time });
                            if (Array.isArray(ev.point_m)) events.push({ nodeId: node.id, instance: s.instance, field: "hitPoint_changed", value: [...ev.point_m], time });
                            if (Array.isArray(ev.uv)) events.push({ nodeId: node.id, instance: s.instance, field: "hitTexCoord_changed", value: [...ev.uv], time });
                        }
                    }
                } else if (s.kind === "visibility") {
                    const size = Array.isArray(node.fields.size) ? node.fields.size : [1, 1, 1];
                    let insideView = false;
                    if (visibleEntities instanceof Set) insideView = visibleEntities.has(node.id);
                    else if (visibleEntities && typeof visibleEntities === "object") insideView = Boolean(visibleEntities[node.id]);
                    else {
                        const mat = scene.worldMatrix(s.ref);
                        const boxCenter = mat ? [mat[12], mat[13], mat[14]] : (node.fields.center ?? [0, 0, 0]);
                        const dist = Math.hypot(position[0] - boxCenter[0], position[1] - boxCenter[1], position[2] - boxCenter[2]);
                        insideView = size.every((d) => d > 0) && dist <= 100.0;
                    }
                    if (insideView !== s.active) {
                        s.active = insideView;
                        events.push({ nodeId: node.id, instance: s.instance, field: "isActive", value: insideView, time });
                        events.push({ nodeId: node.id, instance: s.instance, field: insideView ? "enterTime" : "exitTime", value: time, time });
                    }
                } else if (s.kind === "cylinder-drag") {
                    for (const ev of combinedInputs) {
                        if (ev?.type === "drag" && matchesTarget(ev)) {
                            const raw = typeof ev.dragAngle_rad === "number" && Number.isFinite(ev.dragAngle_rad) ? ev.dragAngle_rad : 0.0;
                            const minA = typeof node.fields.minAngle === "number" ? node.fields.minAngle : -Math.PI * 2;
                            const maxA = typeof node.fields.maxAngle === "number" ? node.fields.maxAngle : Math.PI * 2;
                            const clamped = Math.max(minA, Math.min(maxA, raw));
                            const axis = Array.isArray(node.fields.axis) ? node.fields.axis : [0, 1, 0];
                            const quat = axisAngleToUnitQuat(axis, clamped);
                            s.rotation = quat;
                            s.active = true;
                            events.push({ nodeId: node.id, instance: s.instance, field: "isActive", value: true, time });
                            events.push({ nodeId: node.id, instance: s.instance, field: "rotation_changed", value: quat, dragAngle_rad: clamped, time });
                        }
                    }
                } else if (s.kind === "plane-drag") {
                    for (const ev of combinedInputs) {
                        if (ev?.type === "drag" && matchesTarget(ev)) {
                            const off = Array.isArray(ev.dragOffset_m) ? ev.dragOffset_m : [0, 0, 0];
                            const minP = Array.isArray(node.fields.minPosition) ? node.fields.minPosition : [-Infinity, -Infinity];
                            const maxP = Array.isArray(node.fields.maxPosition) ? node.fields.maxPosition : [Infinity, Infinity];
                            const clamped = [
                                Math.max(minP[0], Math.min(maxP[0], Number(off[0] ?? 0))),
                                Math.max(minP[1], Math.min(maxP[1], Number(off[1] ?? 0))),
                                Number.isFinite(off[2]) ? off[2] : 0,
                            ];
                            s.translation = clamped;
                            s.active = true;
                            events.push({ nodeId: node.id, instance: s.instance, field: "isActive", value: true, time });
                            events.push({ nodeId: node.id, instance: s.instance, field: "translation_changed", value: clamped, time });
                        }
                    }
                } else if (s.kind === "sphere-drag") {
                    for (const ev of combinedInputs) {
                        if (ev?.type === "drag" && matchesTarget(ev)) {
                            let quat = [0, 0, 0, 1];
                            if (Array.isArray(ev.dragRotationQuat) && ev.dragRotationQuat.length === 4) {
                                const len = Math.hypot(...ev.dragRotationQuat) || 1;
                                quat = ev.dragRotationQuat.map((v) => v / len);
                            } else if (typeof ev.dragAngle_rad === "number" && Number.isFinite(ev.dragAngle_rad)) {
                                quat = axisAngleToUnitQuat([0, 1, 0], ev.dragAngle_rad);
                            }
                            s.rotation = quat;
                            s.active = true;
                            events.push({ nodeId: node.id, instance: s.instance, field: "isActive", value: true, time });
                            events.push({ nodeId: node.id, instance: s.instance, field: "rotation_changed", value: quat, time });
                        }
                    }
                }
            }
            lastTime = time;
            return sealX3dValue({ events, intents, generation });
        },
        activate(anchorId, { time, allowedAnchors = [] } = {}) {
            ensureLive();
            if (!Number.isFinite(time) || (lastTime !== null && time < lastTime)) throw new TypeError("time: expected monotonic finite seconds");
            const anchor = anchors.get(anchorId);
            if (!anchor) throw new TypeError("unknown Anchor");
            const permitted = allowedSet(allowedAnchors).has(anchor) && isEntityDrawn(scene, anchor.ref);
            lastTime = time;
            return permitted ? intent(anchor, "activate", time) : null;
        },
        cancel() { ensureLive(); reset(); return generation; },
        dispose() { if (disposed) return false; reset(); disposed = true; return true; },
    });
}

/**
 * A pick for links: the host's allowlist of node ids or link ids becomes refs, the renderer's revision 3 pick finds
 * the first allowed visible entity on the ray, and the answer names that entity and its nearest link, as the drawing
 * code's pickRay did. Moved from the adapter; the renderer only answers with a ref.
 * @param {object} scene A Scene. @param {{pick: Function}} renderer A revision 3 renderer showing that Scene.
 */
export function pickLink(scene, renderer, { origin, direction, allowedIds = [] }, { layer = "world" } = {}) {
    validateX3dField("vec3", origin, "ray.origin"); validateX3dField("direction", direction, "ray.direction"); validateX3dField("strings", allowedIds, "ray.allowedIds");
    worldLayerOnly(scene, layer, "pickLink");
    if (!scene.layer(layer).visible) return null;
    const allow = new Set(allowedIds), nodeIdOf = (entity) => entity.source?.def ? `DEF:${entity.source.def}` : entity.source?.path ?? entity.id;
    const linkOf = (entity) => {
        for (let at = entity; at; at = at.parent === null ? null : scene.get({ layer, id: at.parent })) if (at.components?.link) return nodeIdOf(at);
        return null;
    };
    const allowed = scene.find({ layer }).filter((ref) => {
        if (!isEntityDrawn(scene, ref)) return false;
        const entity = scene.get(ref);
        return allow.has(nodeIdOf(entity)) || allow.has(linkOf(entity));
    });
    const hit = allow.size && allowed.length ? renderer.pick({ origin, direction, allowed }) : null;
    if (!hit) return null;
    const entity = scene.get(hit.ref);
    return { nodeId: nodeIdOf(entity), type: entity.source?.type ?? null, instance: entity.source?.instance ?? entity.id, anchorId: linkOf(entity),
        distance: hit.distance, point: hit.point, frame: "world", normal: hit.normal, ...surface(hit) };
}

/** The renderer's surface point, passed through when it gave one. */
const surface = (hit) => (hit.uv ? { uv: [...hit.uv], primitive: hit.primitive } : {});

/**
 * Select (contract section 15.4) for one layer: press and release are the viewer's pointer going down and up, each as
 * a ray. A press remembers what it hit and gives out nothing; a release on the same entity gives one event,
 * { type: "select", ref, point, uv, primitive, distance }, and any other release gives null. Selectable: an entity with
 * an enabled `select` sensor or a `link`, and the entities under it. The event goes back to the application, which hands
 * it to the owner of ref.layer.
 * @param {object} scene A Scene. @param {{pick: Function}} renderer A revision 3 renderer showing that Scene.
 */
export function createSelect(scene, renderer, { layer }) {
    const header = scene.layer(layer);
    if (header.role === "debug" || header.kind === "meaning") {
        throw new TypeError(`createSelect: layer ${JSON.stringify(layer)} (${header.role ?? header.kind}) gives out no select events`);
    }
    let pressed = null, disposed = false;
    const live = () => { if (disposed) throw new Error("select is disposed"); };
    const selectable = (entity) => {
        const allowTouch = !isSecondWriterLayer(header);
        for (let at = entity; at; at = at.parent === null ? null : scene.get({ layer, id: at.parent })) {
            const { link, sensor } = at.components ?? {};
            if (link || (sensor?.type === "select" && sensor.enabled) || (allowTouch && sensor?.type === "touch" && sensor.enabled)) return true;
        }
        return false;
    };
    const hit = ({ origin, direction } = {}) => {
        validateX3dField("vec3", origin, "ray.origin"); validateX3dField("direction", direction, "ray.direction");
        if (!scene.layers().includes(layer) || !scene.layer(layer).visible) return null;
        const allowed = scene.find({ layer }).filter((ref) => isEntityDrawn(scene, ref) && selectable(scene.get(ref)));
        return allowed.length ? renderer.pick({ origin, direction, allowed }) : null;
    };
    return Object.freeze({
        press(ray) { live(); pressed = hit(ray)?.ref ?? null; },
        release(ray) {
            live();
            const was = pressed, found = hit(ray);
            pressed = null;
            if (!was || !found || found.ref.layer !== was.layer || found.ref.id !== was.id) return null;
            return sealX3dValue({ type: "select", ref: { ...found.ref }, point: [...found.point], ...surface(found), distance: found.distance });
        },
        cancel() { live(); pressed = null; },
        dispose() { if (disposed) return false; disposed = true; pressed = null; return true; },
    });
}
