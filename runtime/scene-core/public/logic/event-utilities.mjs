// X3D 4.0 TimeSensor and EventUtilities deterministic state transformers for scene-logic/1.
// Zero browser timer calls (setTimeout/setInterval/requestAnimationFrame/performance.now); driven solely by Engine clock.

export const EVENT_UTILITY_OPCODES = new Set([
    "x3d/booleanFilter",
    "x3d/booleanToggle",
    "x3d/booleanTrigger",
    "x3d/integerTrigger",
    "x3d/integerSequencer",
    "x3d/booleanSequencer",
    "x3d/timeTrigger",
]);

/**
 * Creates initial runtime state for an X3D TimeSensor descriptor.
 */
export function createTimeSensorState(sensorDef, node) {
    const p = node?.params ?? {};
    return {
        id: sensorDef?.id ?? node.id,
        enabled: sensorDef?.enabled ?? p.enabled ?? true,
        cycleInterval_s: sensorDef?.cycleInterval_s ?? p.cycleInterval_s ?? 1.0,
        loop: sensorDef?.loop ?? p.loop ?? false,
        startTime_s: sensorDef?.startTime_s ?? p.startTime_s ?? 0.0,
        stopTime_s: sensorDef?.stopTime_s ?? p.stopTime_s ?? 0.0,
        isActive: false,
        lastTimestamp_s: null,
        lastCycleIndex: -1,
    };
}

/**
 * Advances an X3D TimeSensor using ONLY Engine Clock `{ timestamp_s, paused }`.
 * Contract rule (ISO 19775-1 sec 8.2):
 *  - When `paused === true`, phase is frozen and ZERO outputs are emitted.
 *  - When `enabled === false` (including at t = 0), emits ZERO initial `fraction_changed` / `time`.
 * @returns {Array<{socket: string, value: *}>}
 */
export function stepTimeSensor(state, { timestamp_s, paused }) {
    if (paused === true) {
        return [];
    }
    if (typeof timestamp_s !== "number" || !Number.isFinite(timestamp_s) || timestamp_s < 0) {
        throw new TypeError(`x3d/timeSensor: invalid timestamp_s ${JSON.stringify(timestamp_s)}`);
    }

    const outputs = [];
    if (!state.enabled) {
        if (state.isActive) {
            state.isActive = false;
            outputs.push({ socket: "isActive", value: false });
        }
        state.lastTimestamp_s = timestamp_s;
        return outputs;
    }

    const interval = state.cycleInterval_s > 0 ? state.cycleInterval_s : 1.0;
    const hasStop = state.stopTime_s > state.startTime_s;
    const beforeStart = timestamp_s < state.startTime_s;
    const pastStop = hasStop && timestamp_s >= state.stopTime_s;

    if (beforeStart || pastStop) {
        if (state.isActive) {
            state.isActive = false;
            outputs.push({ socket: "isActive", value: false });
        }
        state.lastTimestamp_s = timestamp_s;
        return outputs;
    }

    const elapsed = timestamp_s - state.startTime_s;
    if (!state.loop && elapsed >= interval) {
        if (state.isActive) {
            outputs.push({ socket: "fraction_changed", value: 1.0 });
            outputs.push({ socket: "time", value: timestamp_s });
            outputs.push({ socket: "isActive", value: false });
            state.isActive = false;
        }
        state.lastTimestamp_s = timestamp_s;
        return outputs;
    }

    const cycleIndex = Math.floor(elapsed / interval);
    let fraction = (elapsed % interval) / interval;
    if (elapsed > 0 && Math.abs(fraction) < 1e-12 && state.loop) {
        fraction = 1.0;
    }

    if (!state.isActive) {
        state.isActive = true;
        state.lastCycleIndex = cycleIndex;
        outputs.push({ socket: "isActive", value: true });
        outputs.push({ socket: "cycleTime", value: timestamp_s });
    } else if (cycleIndex > state.lastCycleIndex) {
        state.lastCycleIndex = cycleIndex;
        outputs.push({ socket: "cycleTime", value: timestamp_s });
    }

    outputs.push({ socket: "fraction_changed", value: Math.max(0.0, Math.min(1.0, fraction)) });
    outputs.push({ socket: "time", value: timestamp_s });
    state.lastTimestamp_s = timestamp_s;
    return outputs;
}

/**
 * Applies an incoming route field update (`enabled`, `startTime`, `stopTime`, `cycleInterval`, `loop`) to a TimeSensor.
 */
export function updateTimeSensorInput(state, toSocket, value) {
    if (toSocket === "enabled" || toSocket === "set_enabled") {
        state.enabled = Boolean(value);
        return true;
    }
    if (toSocket === "startTime" || toSocket === "set_startTime") {
        if (typeof value === "number" && Number.isFinite(value)) state.startTime_s = value;
        return true;
    }
    if (toSocket === "stopTime" || toSocket === "set_stopTime") {
        if (typeof value === "number" && Number.isFinite(value)) state.stopTime_s = value;
        return true;
    }
    if (toSocket === "cycleInterval" || toSocket === "set_cycleInterval") {
        if (typeof value === "number" && Number.isFinite(value) && value > 0) state.cycleInterval_s = value;
        return true;
    }
    if (toSocket === "loop" || toSocket === "set_loop") {
        state.loop = Boolean(value);
        return true;
    }
    return false;
}

/**
 * Creates initial runtime state for one of the 7 X3D EventUtilities nodes.
 */
export function createEventUtilityState(node, getVar, setVar) {
    const p = node.params ?? {};
    let toggleVal = Boolean(p.toggle ?? false);
    if (node.op === "x3d/booleanToggle" && node.variableId && typeof getVar === "function") {
        toggleVal = Boolean(getVar(node.variableId));
    }
    return {
        toggle: toggleVal,
        integerKey: Number.isInteger(p.integerKey) ? p.integerKey : 0,
        keys: Array.isArray(node.keyframes?.keys) ? [...node.keyframes.keys] : (Array.isArray(p.keys) ? [...p.keys] : [0, 1]),
        keyValues: Array.isArray(node.keyframes?.values) ? [...node.keyframes.values] : (Array.isArray(p.keyValues) ? [...p.keyValues] : []),
        seqIndex: 0,
        getToggle: () => (node.variableId && typeof getVar === "function" ? Boolean(getVar(node.variableId)) : null),
        setToggle: (next) => {
            if (node.variableId && typeof setVar === "function") setVar(node.variableId, Boolean(next));
        },
    };
}

function selectSequencerIndex(keys, fraction) {
    if (!keys.length) return -1;
    let idx = 0;
    for (let i = 0; i < keys.length; i++) {
        if (fraction >= keys[i]) idx = i;
    }
    return idx;
}

/**
 * Evaluates one X3D EventUtility node on an incoming socket message.
 * @returns {Array<{socket: string, value: *}>}
 */
export function evaluateEventUtility(node, state, socket, value, clock) {
    switch (node.op) {
        case "x3d/booleanFilter": {
            const b = Boolean(value);
            const outs = [{ socket: "inputNegate", value: !b }];
            if (b) outs.push({ socket: "inputTrue", value: true });
            else outs.push({ socket: "inputFalse", value: false });
            return outs;
        }
        case "x3d/booleanToggle": {
            if (socket === "toggle" || socket === "set_toggle") {
                state.toggle = Boolean(value);
                state.setToggle(state.toggle);
                return [{ socket: "toggle_changed", value: state.toggle }];
            }
            if (Boolean(value)) {
                const current = state.getToggle();
                const next = !(current !== null ? current : state.toggle);
                state.toggle = next;
                state.setToggle(next);
                return [{ socket: "toggle_changed", value: next }];
            }
            return [];
        }
        case "x3d/booleanTrigger": {
            if (typeof value === "number" && !Number.isFinite(value)) {
                throw new TypeError("x3d/booleanTrigger: non-finite triggerTime");
            }
            return [{ socket: "triggerTrue", value: true }];
        }
        case "x3d/integerTrigger": {
            if (socket === "set_integerKey") {
                if (typeof value === "number" && Number.isFinite(value)) state.integerKey = Math.trunc(value);
                return [];
            }
            if (Boolean(value)) {
                return [{ socket: "triggerValue", value: state.integerKey }];
            }
            return [];
        }
        case "x3d/integerSequencer":
        case "x3d/booleanSequencer": {
            const isBool = node.op === "x3d/booleanSequencer";
            const vals = state.keyValues;
            if (!vals.length) return [];
            if (socket === "next" && Boolean(value)) {
                state.seqIndex = (state.seqIndex + 1) % vals.length;
            } else if (socket === "previous" && Boolean(value)) {
                state.seqIndex = (state.seqIndex - 1 + vals.length) % vals.length;
            } else if (socket === "set_fraction") {
                if (typeof value !== "number" || !Number.isFinite(value)) {
                    throw new TypeError(`${node.op}: non-finite set_fraction`);
                }
                const picked = selectSequencerIndex(state.keys, value);
                if (picked < 0 || picked >= vals.length) return [];
                state.seqIndex = picked;
            } else {
                return [];
            }
            const rawOut = vals[state.seqIndex];
            return [{ socket: "value_changed", value: isBool ? Boolean(rawOut) : Math.trunc(rawOut) }];
        }
        case "x3d/timeTrigger": {
            if (Boolean(value) || socket === "set_boolean") {
                return [{ socket: "triggerTime", value: clock.timestamp_s }];
            }
            return [];
        }
        default:
            throw new TypeError(`evaluateEventUtility: unsupported opcode ${node.op}`);
    }
}
