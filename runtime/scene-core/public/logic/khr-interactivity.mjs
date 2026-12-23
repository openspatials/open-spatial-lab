// glTF KHR_interactivity (E1) value DAG & structured control-flow handlers for scene-logic/1.
// Zero DOM, WebAudio, renderer, eval, Function, or network dependencies; loop bounds strictly enforced.

import { normalizeQuaternion, slerpQuaternions } from "./interpolators.mjs";

export const KHR_FLOW_OPCODES = new Set([
    "khr/lifecycle/onStart",
    "khr/lifecycle/onTick",
    "khr/event/onSelect",
    "khr/event/receive",
    "khr/event/send",
    "khr/flow/branch",
    "khr/flow/sequence",
    "khr/flow/switch",
    "khr/flow/forLoop",
    "khr/flow/whileLoop",
    "khr/flow/doN",
    "khr/flow/delay",
    "khr/flow/throttle",
    "khr/variable/set",
    "khr/pointer/set",
    "khr/animation/start",
    "khr/animation/stop",
    "khr/animation/setSpeed",
]);

export const KHR_VALUE_OPCODES = new Set([
    "khr/variable/get",
    "khr/pointer/get",
    "khr/math/float",
    "khr/math/vec3",
    "khr/math/quat",
    "khr/math/compare",
    "khr/math/select",
]);

function assertFinite(n, label) {
    if (typeof n !== "number" || !Number.isFinite(n)) {
        throw new TypeError(`${label}: non-finite number ${JSON.stringify(n)}`);
    }
    return n;
}

function assertVec(v, len, label) {
    if (!Array.isArray(v) || v.length !== len) {
        throw new TypeError(`${label}: expected vec${len}`);
    }
    for (let i = 0; i < len; i++) assertFinite(v[i], `${label}[${i}]`);
    return v;
}

/**
 * Validates and coerces/checks a value against a scene-logic/1 variable type.
 */
export function validateVariableValue(type, value, label) {
    switch (type) {
        case "bool":
            if (typeof value !== "boolean") throw new TypeError(`${label}: expected bool`);
            return value;
        case "int":
            if (typeof value !== "number" || !Number.isInteger(value)) throw new TypeError(`${label}: expected integer`);
            return value;
        case "float":
            return assertFinite(value, label);
        case "vec2":
            return [...assertVec(value, 2, label)];
        case "vec3":
        case "color3":
            return [...assertVec(value, 3, label)];
        case "vec4":
            return [...assertVec(value, 4, label)];
        case "quat": {
            assertVec(value, 4, label);
            const norm = Math.hypot(value[0], value[1], value[2], value[3]);
            if (Math.abs(norm - 1.0) > 1e-3) {
                throw new TypeError(`${label}: quaternion norm ${norm} != 1.0`);
            }
            return normalizeQuaternion(value);
        }
        default:
            throw new TypeError(`${label}: unsupported variable type ${type}`);
    }
}

/** Two values are equal when they are the same number or boolean, or vectors with the same numbers. */
const sameValue = (a, b) => a === b || (Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => x === b[i]));

/**
 * Evaluates a pure value-socket node on demand, enforcing cycle guards and budget accounting.
 */
export function evaluateValueNode(node, socketName, pullSocket, ctx) {
    const p = node.params ?? {};
    ctx.recordNodeEval(node.id);

    switch (node.op) {
        case "khr/variable/get":
            return ctx.getVariable(node.variableId);

        case "khr/pointer/get":
            return ctx.readScenePointer(node.targetRef, node.targetProperty);

        case "khr/math/float": {
            const mode = p.op ?? "constant";
            if (mode === "constant") return assertFinite(p.value ?? 0, `${node.id}.value`);
            const a = assertFinite(pullSocket(node.id, "a") ?? p.a ?? 0, `${node.id}.a`);
            if (mode === "neg") return -a;
            if (mode === "abs") return Math.abs(a);
            if (mode === "sin") return Math.sin(a);
            if (mode === "cos") return Math.cos(a);
            if (mode === "sqrt") {
                if (a < 0) throw new TypeError(`${node.id}: negative sqrt input`);
                return Math.sqrt(a);
            }
            const b = assertFinite(pullSocket(node.id, "b") ?? p.b ?? 0, `${node.id}.b`);
            if (mode === "add") return a + b;
            if (mode === "sub") return a - b;
            if (mode === "mul") return a * b;
            if (mode === "div") {
                if (Math.abs(b) < 1e-12) throw new TypeError(`${node.id}: division by zero`);
                return a / b;
            }
            if (mode === "min") return Math.min(a, b);
            if (mode === "max") return Math.max(a, b);
            if (mode === "clamp") {
                const c = assertFinite(pullSocket(node.id, "c") ?? p.c ?? 1, `${node.id}.c`);
                return Math.max(b, Math.min(c, a));
            }
            throw new TypeError(`${node.id}: unknown float math op ${mode}`);
        }

        case "khr/math/vec3": {
            const mode = p.op ?? "constant";
            if (mode === "constant") return [...assertVec(p.value ?? [0, 0, 0], 3, `${node.id}.value`)];
            if (mode === "compose") {
                return [
                    assertFinite(pullSocket(node.id, "x") ?? p.x ?? 0, `${node.id}.x`),
                    assertFinite(pullSocket(node.id, "y") ?? p.y ?? 0, `${node.id}.y`),
                    assertFinite(pullSocket(node.id, "z") ?? p.z ?? 0, `${node.id}.z`),
                ];
            }
            const a = assertVec(pullSocket(node.id, "a") ?? p.a ?? [0, 0, 0], 3, `${node.id}.a`);
            if (mode === "normalize") {
                const len = Math.hypot(a[0], a[1], a[2]);
                return len > 1e-12 ? [a[0] / len, a[1] / len, a[2] / len] : [0, 0, 0];
            }
            if (mode === "length") return Math.hypot(a[0], a[1], a[2]);
            if (mode === "scale") {
                const s = assertFinite(pullSocket(node.id, "s") ?? p.s ?? 1, `${node.id}.s`);
                return [a[0] * s, a[1] * s, a[2] * s];
            }
            const b = assertVec(pullSocket(node.id, "b") ?? p.b ?? [0, 0, 0], 3, `${node.id}.b`);
            if (mode === "add") return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
            if (mode === "sub") return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
            if (mode === "dot") return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
            if (mode === "cross") {
                return [
                    a[1] * b[2] - a[2] * b[1],
                    a[2] * b[0] - a[0] * b[2],
                    a[0] * b[1] - a[1] * b[0],
                ];
            }
            if (mode === "lerp") {
                const t = assertFinite(pullSocket(node.id, "t") ?? p.t ?? 0, `${node.id}.t`);
                return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
            }
            throw new TypeError(`${node.id}: unknown vec3 math op ${mode}`);
        }

        case "khr/math/quat": {
            const mode = p.op ?? "constant";
            if (mode === "constant") return normalizeQuaternion(p.value ?? [0, 0, 0, 1]);
            if (mode === "axisAngle") {
                const axis = assertVec(pullSocket(node.id, "axis") ?? p.axis ?? [0, 1, 0], 3, `${node.id}.axis`);
                const angle = assertFinite(pullSocket(node.id, "angle") ?? p.angle ?? 0, `${node.id}.angle`);
                const len = Math.hypot(axis[0], axis[1], axis[2]);
                if (len <= 1e-12) return [0, 0, 0, 1];
                const s = Math.sin(angle * 0.5) / len;
                return normalizeQuaternion([axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(angle * 0.5)]);
            }
            const a = normalizeQuaternion(pullSocket(node.id, "a") ?? p.a ?? [0, 0, 0, 1]);
            if (mode === "normalize") return a;
            const b = normalizeQuaternion(pullSocket(node.id, "b") ?? p.b ?? [0, 0, 0, 1]);
            if (mode === "slerp") {
                const t = assertFinite(pullSocket(node.id, "t") ?? p.t ?? 0, `${node.id}.t`);
                return slerpQuaternions(a, b, t);
            }
            if (mode === "mul") {
                return normalizeQuaternion([
                    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
                    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
                    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
                    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
                ]);
            }
            throw new TypeError(`${node.id}: unknown quat math op ${mode}`);
        }

        case "khr/math/compare": {
            const mode = p.op ?? "eq";
            const a = pullSocket(node.id, "a") ?? p.a ?? 0;
            const b = pullSocket(node.id, "b") ?? p.b ?? 0;
            if (mode === "eq") return sameValue(a, b);
            if (mode === "neq") return !sameValue(a, b);
            assertFinite(a, `${node.id}.a`);
            assertFinite(b, `${node.id}.b`);
            if (mode === "lt") return a < b;
            if (mode === "lte") return a <= b;
            if (mode === "gt") return a > b;
            if (mode === "gte") return a >= b;
            throw new TypeError(`${node.id}: unknown compare op ${mode}`);
        }

        case "khr/math/select": {
            const cond = Boolean(pullSocket(node.id, "condition") ?? p.condition ?? false);
            return cond ? (pullSocket(node.id, "a") ?? p.a) : (pullSocket(node.id, "b") ?? p.b);
        }

        default:
            return ctx.getNodeOutput(node.id, socketName);
    }
}

/**
 * Executes one KHR_interactivity flow/action node within an active tick cascade.
 */
export function executeKhrFlowNode(node, entrySocket, payload, ctx) {
    const p = node.params ?? {};

    switch (node.op) {
        case "khr/lifecycle/onStart":
        case "khr/lifecycle/onTick":
        case "khr/event/onSelect":
        case "khr/event/receive":
            return [{ socket: "out", value: payload }];

        case "khr/event/send": {
            const customEventId = p.eventId ?? node.id;
            ctx.emitInternalEvent(customEventId, pullOrPayload(node, "value", payload, ctx));
            return [{ socket: "out", value: payload }];
        }

        case "khr/flow/branch": {
            const cond = Boolean(ctx.pullInput(node.id, "condition") ?? p.condition ?? false);
            return [{ socket: cond ? "true" : "false", value: payload }];
        }

        case "khr/flow/sequence": {
            const outEdges = ctx.getFlowOutSockets(node.id);
            return outEdges.map((sock) => ({ socket: sock, value: payload }));
        }

        case "khr/flow/switch": {
            const sel = ctx.pullInput(node.id, "selection") ?? p.selection ?? 0;
            const caseKey = String(sel);
            const outs = ctx.getFlowOutSockets(node.id);
            if (outs.includes(caseKey)) return [{ socket: caseKey, value: payload }];
            if (outs.includes("default")) return [{ socket: "default", value: payload }];
            return [];
        }

        case "khr/flow/forLoop": {
            const bound = node.loopBound;
            if (!Number.isInteger(bound) || bound < 1) {
                throw new TypeError(`${node.id}: khr/flow/forLoop requires positive integer loopBound`);
            }
            const start = Number.isInteger(p.startIndex) ? p.startIndex : 0;
            const requestedEnd = Number.isInteger(p.endIndex) ? p.endIndex : start + bound;
            const limit = Math.min(requestedEnd, start + bound);
            let count = 0;
            for (let i = start; i < limit; i++) {
                ctx.checkLoopStep(count + 1);
                count++;
                ctx.setNodeOutput(node.id, "index", i);
                ctx.runInlineFlowBranch(node.id, "loopBody", i);
                if (ctx.isAborted()) return [];
            }
            ctx.recordLoopIterations(count);
            return [{ socket: "completed", value: count }];
        }

        case "khr/flow/whileLoop": {
            const bound = node.loopBound;
            if (!Number.isInteger(bound) || bound < 1) {
                throw new TypeError(`${node.id}: khr/flow/whileLoop requires positive integer loopBound`);
            }
            let count = 0;
            while (count < bound) {
                const cond = Boolean(ctx.pullInput(node.id, "condition") ?? false);
                if (!cond) break;
                ctx.checkLoopStep(count + 1);
                count++;
                ctx.runInlineFlowBranch(node.id, "loopBody", count - 1);
                if (ctx.isAborted()) return [];
            }
            ctx.recordLoopIterations(count);
            return [{ socket: "completed", value: count }];
        }

        case "khr/flow/doN": {
            const maxN = Number.isInteger(p.n) && p.n >= 0 ? p.n : 1;
            const st = ctx.getFlowState(node.id, () => ({ count: 0 }));
            if (entrySocket === "reset") {
                st.count = 0;
                return [];
            }
            if (st.count < maxN) {
                st.count += 1;
                ctx.setNodeOutput(node.id, "count", st.count);
                return [{ socket: "out", value: st.count }];
            }
            return [];
        }

        case "khr/flow/delay": {
            if (ctx.clock.paused) {
                return [];
            }
            const delayS = typeof node.delay_s === "number" ? node.delay_s : (typeof p.delay_s === "number" ? p.delay_s : 0);
            const st = ctx.getFlowState(node.id, () => ({ active: false, elapsed_s: 0.0 }));
            if (entrySocket === "in" || entrySocket === "start") {
                if (delayS <= 0) return [{ socket: "done", value: payload }];
                st.active = true;
                st.elapsed_s = 0.0;
                return [];
            }
            if (entrySocket === "__tick_advance" && st.active) {
                st.elapsed_s += ctx.effectiveDt_s;
                if (st.elapsed_s + 1e-12 >= delayS) {
                    st.active = false;
                    st.elapsed_s = 0.0;
                    return [{ socket: "done", value: true }, { socket: "out", value: true }];
                }
            }
            return [];
        }

        case "khr/flow/throttle": {
            const minInterval = typeof p.minInterval_s === "number" && p.minInterval_s >= 0 ? p.minInterval_s : 0.0;
            const st = ctx.getFlowState(node.id, () => ({ lastFired_s: -Infinity }));
            if (ctx.clock.timestamp_s - st.lastFired_s + 1e-12 >= minInterval) {
                st.lastFired_s = ctx.clock.timestamp_s;
                return [{ socket: "out", value: payload }];
            }
            return [];
        }

        case "khr/variable/set": {
            const varDef = ctx.getVariableDef(node.variableId);
            if (!varDef.mutable) {
                throw new TypeError(`${node.id}: variable ${JSON.stringify(node.variableId)} is immutable`);
            }
            let nextVal = ctx.pullInput(node.id, "value");
            if (nextVal === undefined) {
                if (p.value !== undefined) nextVal = p.value;
                else if (varDef.type === "bool") nextVal = typeof payload === "boolean" ? payload : !ctx.getVariable(node.variableId);
                else if (varDef.type === "int") nextVal = typeof payload === "number" && Number.isInteger(payload) ? payload + 1 : ctx.getVariable(node.variableId) + 1;
                else nextVal = payload;
            }
            const validated = validateVariableValue(varDef.type, nextVal, `${node.id}.value`);
            ctx.setVariable(node.variableId, validated);
            ctx.setNodeOutput(node.id, "value", validated);
            return [{ socket: "out", value: validated }];
        }

        case "khr/pointer/set": {
            const val = entrySocket === "value"
                ? payload
                : (ctx.pullInput(node.id, "value") ?? p.value);
            if (val !== undefined) {
                ctx.stageWrite(node.targetRef, node.targetProperty, val, node.id);
            }
            return [{ socket: "out", value: payload }];
        }

        case "khr/animation/start":
        case "khr/animation/stop":
        case "khr/animation/setSpeed": {
            const clipId = node.clipId ?? p.clipId;
            if (clipId) {
                ctx.stageHostIntent({
                    kind: "clip-playback",
                    layerName: ctx.ownedLayer,
                    clipId,
                });
            }
            return [{ socket: "out", value: payload }];
        }

        default:
            throw new TypeError(`executeKhrFlowNode: unsupported opcode ${node.op}`);
    }
}

function pullOrPayload(node, socketName, payload, ctx) {
    const pulled = ctx.pullInput(node.id, socketName);
    if (pulled !== undefined) return pulled;
    if (node.params && Object.hasOwn(node.params, "value")) return node.params.value;
    return undefined;
}
