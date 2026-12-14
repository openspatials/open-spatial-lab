// Pure X3D 4.0 interpolator evaluators for scene-logic/1.
// Zero DOM, WebAudio, renderer, timer, or network dependencies; all numerics validated finite.

export const INTERPOLATOR_OPCODES = new Set([
    "x3d/positionInterpolator",
    "x3d/orientationInterpolator",
    "x3d/scalarInterpolator",
    "x3d/colorInterpolator",
    "x3d/coordinateInterpolator",
    "x3d/normalInterpolator",
]);

function assertFiniteNumber(value, label) {
    if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new TypeError(`${label}: expected finite number, got ${JSON.stringify(value)}`);
    }
}

function assertFiniteArray(value, label, expectedLength = null) {
    if (!Array.isArray(value)) {
        throw new TypeError(`${label}: expected array`);
    }
    if (expectedLength !== null && value.length !== expectedLength) {
        throw new TypeError(`${label}: expected length ${expectedLength}, got ${value.length}`);
    }
    for (let i = 0; i < value.length; i++) {
        assertFiniteNumber(value[i], `${label}[${i}]`);
    }
}

/**
 * Validates unit quaternion norm within 1e-3 and finite entries.
 * Returns any non-finite or unit-norm fault objects.
 */
export function checkUnitQuaternion(q, path) {
    if (!Array.isArray(q) || q.length !== 4 || q.some((x) => typeof x !== "number" || !Number.isFinite(x))) {
        return [{ tag: "non-finite-or-invalid-numeric", detail: `${path}: expected 4 finite numbers` }];
    }
    const norm = Math.hypot(q[0], q[1], q[2], q[3]);
    if (Math.abs(norm - 1.0) > 1e-3) {
        return [{ tag: "non-finite-or-invalid-numeric", detail: `${path}: quaternion norm ${norm.toFixed(6)} != 1.0` }];
    }
    return [];
}

/**
 * Normalizes a 4-element quaternion to unit length.
 */
export function normalizeQuaternion(q) {
    assertFiniteArray(q, "quaternion", 4);
    const norm = Math.hypot(q[0], q[1], q[2], q[3]);
    if (norm <= 1e-12) return [0, 0, 0, 1];
    return [q[0] / norm, q[1] / norm, q[2] / norm, q[3] / norm];
}

/**
 * Shortest-arc unit quaternion spherical linear interpolation (SLERP).
 */
export function slerpQuaternions(a, b, t) {
    assertFiniteArray(a, "slerp.a", 4);
    assertFiniteArray(b, "slerp.b", 4);
    assertFiniteNumber(t, "slerp.t");
    let [bx, by, bz, bw] = b;
    let dot = a[0] * bx + a[1] * by + a[2] * bz + a[3] * bw;
    if (dot < 0) {
        bx = -bx;
        by = -by;
        bz = -bz;
        bw = -bw;
        dot = -dot;
    }
    if (dot > 0.9995) {
        return normalizeQuaternion([
            a[0] + (bx - a[0]) * t,
            a[1] + (by - a[1]) * t,
            a[2] + (bz - a[2]) * t,
            a[3] + (bw - a[3]) * t,
        ]);
    }
    const theta = Math.acos(Math.min(1.0, Math.max(-1.0, dot)));
    const sinTheta = Math.sin(theta);
    if (sinTheta <= 1e-12) {
        return normalizeQuaternion(a);
    }
    const w0 = Math.sin((1.0 - t) * theta) / sinTheta;
    const w1 = Math.sin(t * theta) / sinTheta;
    return normalizeQuaternion([
        a[0] * w0 + bx * w1,
        a[1] * w0 + by * w1,
        a[2] * w0 + bz * w1,
        a[3] * w0 + bw * w1,
    ]);
}

/**
 * Validates interpolator keyframes against scene-logic/1 invariants.
 * Returns an array of structured fault objects `{ tag, detail }`.
 */
export function validateInterpolatorKeyframes(op, keyframes, path) {
    const faults = [];
    if (!keyframes || typeof keyframes !== "object") {
        faults.push({ tag: "non-finite-or-invalid-numeric", detail: `${path}.keyframes: missing object` });
        return faults;
    }
    const { keys, values } = keyframes;
    if (!Array.isArray(keys) || keys.length < 2) {
        faults.push({ tag: "non-finite-or-invalid-numeric", detail: `${path}.keyframes.keys: expected >= 2 keys` });
        return faults;
    }
    for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        if (typeof k !== "number" || !Number.isFinite(k) || k < 0.0 || k > 1.0) {
            faults.push({ tag: "non-finite-or-invalid-numeric", detail: `${path}.keyframes.keys[${i}] outside [0, 1]` });
        } else if (i > 0 && keys[i - 1] > k) {
            faults.push({ tag: "non-monotonic-keyframes", detail: `${path}.keyframes.keys must be non-decreasing` });
        }
    }
    if (!Array.isArray(values) || values.length !== keys.length) {
        faults.push({ tag: "non-finite-or-invalid-numeric", detail: `${path}.keyframes.values must match keys.length` });
        return faults;
    }
    let expectedStride = null;
    for (let i = 0; i < values.length; i++) {
        const v = values[i];
        if (op === "x3d/scalarInterpolator") {
            if (typeof v !== "number" || !Number.isFinite(v)) {
                faults.push({ tag: "non-finite-or-invalid-numeric", detail: `${path}.keyframes.values[${i}]: expected finite number` });
            }
        } else if (op === "x3d/orientationInterpolator") {
            faults.push(...checkUnitQuaternion(v, `${path}.keyframes.values[${i}]`));
        } else if (op === "x3d/positionInterpolator" || op === "x3d/colorInterpolator") {
            if (!Array.isArray(v) || v.length !== 3 || v.some((n) => typeof n !== "number" || !Number.isFinite(n))) {
                faults.push({ tag: "non-finite-or-invalid-numeric", detail: `${path}.keyframes.values[${i}]: expected vec3 finite numbers` });
            }
        } else if (op === "x3d/coordinateInterpolator" || op === "x3d/normalInterpolator") {
            if (!Array.isArray(v) || v.length < 3 || v.length % 3 !== 0 || v.some((n) => typeof n !== "number" || !Number.isFinite(n))) {
                faults.push({ tag: "non-finite-or-invalid-numeric", detail: `${path}.keyframes.values[${i}]: expected flat 3*N finite numbers` });
            } else if (expectedStride === null) {
                expectedStride = v.length;
            } else if (v.length !== expectedStride) {
                faults.push({ tag: "non-finite-or-invalid-numeric", detail: `${path}.keyframes.values[${i}]: inconsistent coordinate/normal stride` });
            }
        }
    }
    return faults;
}

function locateSegment(keys, fraction) {
    const n = keys.length;
    if (fraction <= keys[0]) return [0, 0, 0.0];
    if (fraction >= keys[n - 1]) return [n - 1, n - 1, 0.0];
    let idx = 0;
    while (idx < n - 2 && keys[idx + 1] <= fraction) {
        idx++;
    }
    const k0 = keys[idx];
    const k1 = keys[idx + 1];
    const span = k1 - k0;
    const t = span > 1e-12 ? (fraction - k0) / span : 0.0;
    return [idx, idx + 1, t];
}

function lerpVec(a, b, t) {
    const out = new Array(a.length);
    for (let i = 0; i < a.length; i++) {
        out[i] = a[i] + (b[i] - a[i]) * t;
    }
    return out;
}

function normalizeTriplets(arr) {
    const out = new Array(arr.length);
    for (let i = 0; i < arr.length; i += 3) {
        const x = arr[i];
        const y = arr[i + 1];
        const z = arr[i + 2];
        const len = Math.hypot(x, y, z);
        if (len > 1e-12) {
            out[i] = x / len;
            out[i + 1] = y / len;
            out[i + 2] = z / len;
        } else {
            out[i] = 0;
            out[i + 1] = 0;
            out[i + 2] = 1;
        }
    }
    return out;
}

/**
 * Evaluates one of the 6 X3D interpolator opcodes at a given finite fraction.
 */
export function evaluateInterpolator(op, keyframes, fraction) {
    if (!INTERPOLATOR_OPCODES.has(op)) {
        throw new TypeError(`evaluateInterpolator: unsupported opcode ${JSON.stringify(op)}`);
    }
    assertFiniteNumber(fraction, "set_fraction");
    const clamped = Math.max(0.0, Math.min(1.0, fraction));
    const { keys, values } = keyframes;
    const [i0, i1, t] = locateSegment(keys, clamped);
    const v0 = values[i0];
    const v1 = values[i1];

    switch (op) {
        case "x3d/scalarInterpolator":
            return v0 + (v1 - v0) * t;
        case "x3d/positionInterpolator":
            return lerpVec(v0, v1, t);
        case "x3d/colorInterpolator":
            return lerpVec(v0, v1, t).map((c) => Math.max(0.0, Math.min(1.0, c)));
        case "x3d/orientationInterpolator":
            return i0 === i1 ? normalizeQuaternion(v0) : slerpQuaternions(v0, v1, t);
        case "x3d/coordinateInterpolator":
            return i0 === i1 ? [...v0] : lerpVec(v0, v1, t);
        case "x3d/normalInterpolator":
            return normalizeTriplets(i0 === i1 ? v0 : lerpVec(v0, v1, t));
        default:
            throw new TypeError(`evaluateInterpolator: unhandled opcode ${op}`);
    }
}
