// Synchronous renderer-neutral CPU AABB/BVH + Möller-Trumbore surface UV picker, parametric mesh
// builders, LBS/morph evaluator, and camera-facing billboard math for the Filament renderer adapter
// (SCENE-CONTRACT-V0.md sections 5, 14, 15.3, 15.5, 16.12, 18.4; FILAMENT-RENDERER-SPEC-V0.md section 4.7).
// Imports zero Three.js modules, zero importers, and zero DOM globals.

import { composeTRS, IDENTITY_MAT4, multiplyMat4, transformPoint } from "../../core/math.mjs";
import { validateField } from "../../scene/check.mjs";

const EPS = 1e-9;

export function invertMat4(m) {
    const a00 = m[0], a01 = m[1], a02 = m[2], a03 = m[3];
    const a10 = m[4], a11 = m[5], a12 = m[6], a13 = m[7];
    const a20 = m[8], a21 = m[9], a22 = m[10], a23 = m[11];
    const a30 = m[12], a31 = m[13], a32 = m[14], a33 = m[15];

    const b00 = a00 * a11 - a01 * a10;
    const b01 = a00 * a12 - a02 * a10;
    const b02 = a00 * a13 - a03 * a10;
    const b03 = a01 * a12 - a02 * a11;
    const b04 = a01 * a13 - a03 * a11;
    const b05 = a02 * a13 - a03 * a12;
    const b06 = a20 * a31 - a21 * a30;
    const b07 = a20 * a32 - a22 * a30;
    const b08 = a20 * a33 - a23 * a30;
    const b09 = a21 * a32 - a22 * a31;
    const b10 = a21 * a33 - a23 * a31;
    const b11 = a22 * a33 - a23 * a32;

    let det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
    if (Math.abs(det) < 1e-18) return null;
    det = 1.0 / det;

    return [
        (a11 * b11 - a12 * b10 + a13 * b09) * det,
        (a02 * b10 - a01 * b11 - a03 * b09) * det,
        (a31 * b05 - a32 * b04 + a33 * b03) * det,
        (a22 * b04 - a21 * b05 - a23 * b03) * det,
        (a12 * b08 - a10 * b11 - a13 * b07) * det,
        (a00 * b11 - a02 * b08 + a03 * b07) * det,
        (a32 * b02 - a30 * b05 - a33 * b01) * det,
        (a20 * b05 - a22 * b02 + a23 * b01) * det,
        (a10 * b10 - a11 * b08 + a13 * b06) * det,
        (a01 * b08 - a00 * b10 - a03 * b06) * det,
        (a30 * b04 - a31 * b02 + a33 * b00) * det,
        (a21 * b02 - a20 * b04 - a23 * b00) * det,
        (a11 * b07 - a10 * b09 - a12 * b06) * det,
        (a00 * b09 - a01 * b07 + a02 * b06) * det,
        (a31 * b01 - a30 * b03 - a32 * b00) * det,
        (a20 * b03 - a21 * b01 + a22 * b00) * det,
    ];
}

export function transformDirection(m, v) {
    const x = m[0] * v[0] + m[4] * v[1] + m[8] * v[2];
    const y = m[1] * v[0] + m[5] * v[1] + m[9] * v[2];
    const z = m[2] * v[0] + m[6] * v[1] + m[10] * v[2];
    const len = Math.hypot(x, y, z) || 1;
    return [x / len, y / len, z / len];
}

export function transformNormalWorld(worldMat, localNormal) {
    const inv = invertMat4(worldMat);
    if (!inv) return normalizeVec3(localNormal);
    // Inverse-transpose 3x3: transpose of inv means rows of inv's upper-left 3x3
    const nx = inv[0] * localNormal[0] + inv[1] * localNormal[1] + inv[2] * localNormal[2];
    const ny = inv[4] * localNormal[0] + inv[5] * localNormal[1] + inv[6] * localNormal[2];
    const nz = inv[8] * localNormal[0] + inv[9] * localNormal[1] + inv[10] * localNormal[2];
    return normalizeVec3([nx, ny, nz]);
}

export function normalizeVec3(v) {
    const len = Math.hypot(v[0], v[1], v[2]);
    return len > 1e-15 ? [v[0] / len, v[1] / len, v[2] / len] : [0, 0, 1];
}

function crossVec3(a, b) {
    return [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ];
}

function dotVec3(a, b) {
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

export function multiplyQuat(a, b) {
    return [
        a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
        a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
        a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
        a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
    ];
}

function quatFromAxisAngle(axis, angle) {
    const half = angle * 0.5;
    const s = Math.sin(half);
    return [axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(half)];
}

function quatFromBasis(xAxis, yAxis, zAxis) {
    const m11 = xAxis[0], m12 = yAxis[0], m13 = zAxis[0];
    const m21 = xAxis[1], m22 = yAxis[1], m23 = zAxis[1];
    const m31 = xAxis[2], m32 = yAxis[2], m33 = zAxis[2];
    const trace = m11 + m22 + m33;
    let x, y, z, w;
    if (trace > 0) {
        const s = 0.5 / Math.sqrt(trace + 1.0);
        w = 0.25 / s;
        x = (m32 - m23) * s;
        y = (m13 - m31) * s;
        z = (m21 - m12) * s;
    } else if (m11 > m22 && m11 > m33) {
        const s = 2.0 * Math.sqrt(1.0 + m11 - m22 - m33);
        w = (m32 - m23) / s;
        x = 0.25 * s;
        y = (m12 + m21) / s;
        z = (m13 + m31) / s;
    } else if (m22 > m33) {
        const s = 2.0 * Math.sqrt(1.0 + m22 - m11 - m33);
        w = (m13 - m31) / s;
        x = (m12 + m21) / s;
        y = 0.25 * s;
        z = (m23 + m32) / s;
    } else {
        const s = 2.0 * Math.sqrt(1.0 + m33 - m11 - m22);
        w = (m21 - m12) / s;
        x = (m13 + m31) / s;
        y = (m23 + m32) / s;
        z = 0.25 * s;
    }
    const len = Math.hypot(x, y, z, w) || 1;
    return [x / len, y / len, z / len, w / len];
}

/**
 * Computes the camera-facing world matrix for a billboard entity without mutating Scene
 * (exact match to Three.js `face(viewerMatrix)` in `render/three/scene-view.mjs`).
 */
export function computeBillboardWorldMatrix(localTrs, parentWorldMatrix, axis, viewerMatrix) {
    const parentMat = parentWorldMatrix || IDENTITY_MAT4;
    const baseLocal = composeTRS(localTrs.translation, localTrs.rotation, localTrs.scale);
    const frame = multiplyMat4(parentMat, baseLocal);
    const inverse = invertMat4(frame);
    if (!inverse) return frame;

    const eye = [viewerMatrix[12], viewerMatrix[13], viewerMatrix[14]];
    const upWorld = transformDirection(viewerMatrix, [0, 1, 0]);
    const toward = transformPoint(inverse, eye);
    let turn = [0, 0, 0, 1];

    if (axis) {
        const a = normalizeVec3(axis);
        const z = [0, 0, 1];
        const tDotA = dotVec3(toward, a);
        const zDotA = dotVec3(z, a);
        const v = [toward[0] - a[0] * tDotA, toward[1] - a[1] * tDotA, toward[2] - a[2] * tDotA];
        const w = [z[0] - a[0] * zDotA, z[1] - a[1] * zDotA, z[2] - a[2] * zDotA];
        const vLen2 = dotVec3(v, v);
        const wLen2 = dotVec3(w, w);
        if (vLen2 > 1e-18 && wLen2 > 1e-18) {
            const wCrossV = crossVec3(w, v);
            const angle = Math.atan2(dotVec3(a, wCrossV), dotVec3(w, v));
            turn = quatFromAxisAngle(a, angle);
        }
    } else if (dotVec3(toward, toward) > 1e-18) {
        // Three.js Matrix4.lookAt(eye=toward, target=[0,0,0], up=localUp): zAxis = normalize(eye - target) = normalize(toward)
        const localUp = transformDirection(inverse, upWorld);
        const zAxis = normalizeVec3(toward);
        let xAxis = crossVec3(localUp, zAxis);
        if (dotVec3(xAxis, xAxis) < 1e-18) {
            const fallback = Math.abs(localUp[2]) < 0.999 ? [0, 0, 1] : [1, 0, 0];
            xAxis = crossVec3(fallback, zAxis);
        }
        xAxis = normalizeVec3(xAxis);
        const yAxis = crossVec3(zAxis, xAxis);
        turn = quatFromBasis(xAxis, yAxis, zAxis);
    }

    const turnedQuat = multiplyQuat(localTrs.rotation, turn);
    const turnedLocal = composeTRS(localTrs.translation, turnedQuat, localTrs.scale);
    return multiplyMat4(parentMat, turnedLocal);
}

/** Perspective projection matrix (column-major, OpenGL [-1, 1] clip Z matching Three.js & Filament WebGL2). */
export function makePerspectiveMatrix(fovDeg, aspect, near, far) {
    const fovRad = (fovDeg * Math.PI) / 180;
    const f = 1.0 / Math.tan(fovRad * 0.5);
    const nf = 1.0 / (near - far);
    return [
        f / (aspect || 1), 0, 0, 0,
        0, f, 0, 0,
        0, 0, (far + near) * nf, -1,
        0, 0, 2 * far * near * nf, 0,
    ];
}

/** Look-at camera model matrix (column-major world transform where camera looks along local -Z). */
export function makeLookAtCameraMatrix(position, target, up = [0, 1, 0]) {
    const zx = position[0] - target[0];
    const zy = position[1] - target[1];
    const zz = position[2] - target[2];
    const zAxis = Math.hypot(zx, zy, zz) > 1e-12 ? normalizeVec3([zx, zy, zz]) : [0, 0, 1];
    let xAxis = crossVec3(up, zAxis);
    if (dotVec3(xAxis, xAxis) < 1e-12) {
        xAxis = crossVec3(Math.abs(zAxis[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0], zAxis);
    }
    xAxis = normalizeVec3(xAxis);
    const yAxis = crossVec3(zAxis, xAxis);
    return [
        xAxis[0], xAxis[1], xAxis[2], 0,
        yAxis[0], yAxis[1], yAxis[2], 0,
        zAxis[0], zAxis[1], zAxis[2], 0,
        position[0], position[1], position[2], 1,
    ];
}

/** Projects a 3D world position to viewport pixel coordinates `{ x, y, visible }` matching ThreeRenderAdapter. */
export function projectWorldToScreen(worldPos, viewMatrix, projMatrix, width, height) {
    if (!width || !height) return null;
    const vp = multiplyMat4(projMatrix, viewMatrix);
    const x = worldPos[0], y = worldPos[1], z = worldPos[2];
    const cx = vp[0] * x + vp[4] * y + vp[8] * z + vp[12];
    const cy = vp[1] * x + vp[5] * y + vp[9] * z + vp[13];
    const cz = vp[2] * x + vp[6] * y + vp[10] * z + vp[14];
    const cw = vp[3] * x + vp[7] * y + vp[11] * z + vp[15];
    if (Math.abs(cw) < 1e-12) return null;
    const ndcX = cx / cw;
    const ndcY = cy / cw;
    const ndcZ = cz / cw;
    return {
        x: (ndcX * 0.5 + 0.5) * width,
        y: (-ndcY * 0.5 + 0.5) * height,
        visible: cw > 0 && ndcZ <= 1,
    };
}

/** Unprojects viewport pixel `(px, py)` (top-left `[0, 0]`) into a normalized world ray `{ origin, direction }`. */
export function screenPointToWorldRay(px, py, cameraModelMatrix, projMatrix, width, height) {
    const ndcX = (px / (width || 1)) * 2 - 1;
    const ndcY = 1 - (py / (height || 1)) * 2;
    const invProj = invertMat4(projMatrix) || IDENTITY_MAT4;
    const clipNear = [ndcX, ndcY, -1, 1];
    const vx = invProj[0] * clipNear[0] + invProj[4] * clipNear[1] + invProj[8] * clipNear[2] + invProj[12];
    const vy = invProj[1] * clipNear[0] + invProj[5] * clipNear[1] + invProj[9] * clipNear[2] + invProj[13];
    const vz = invProj[2] * clipNear[0] + invProj[6] * clipNear[1] + invProj[10] * clipNear[2] + invProj[14];
    const vw = invProj[3] * clipNear[0] + invProj[7] * clipNear[1] + invProj[11] * clipNear[2] + invProj[15] || 1;
    const viewTarget = [vx / vw, vy / vw, vz / vw];
    const worldTarget = transformPoint(cameraModelMatrix, viewTarget);
    const origin = [cameraModelMatrix[12], cameraModelMatrix[13], cameraModelMatrix[14]];
    const direction = normalizeVec3([
        worldTarget[0] - origin[0],
        worldTarget[1] - origin[1],
        worldTarget[2] - origin[2],
    ]);
    return { origin, direction };
}

/** Computes flat/smooth vertex normals when a triangle mesh omits `NORMAL`. */
export function computeVertexNormals(positions, triangleIndices) {
    const normals = new Float32Array(positions.length);
    for (let i = 0; i + 2 < triangleIndices.length; i += 3) {
        const i0 = triangleIndices[i] * 3;
        const i1 = triangleIndices[i + 1] * 3;
        const i2 = triangleIndices[i + 2] * 3;
        const e1x = positions[i1] - positions[i0];
        const e1y = positions[i1 + 1] - positions[i0 + 1];
        const e1z = positions[i1 + 2] - positions[i0 + 2];
        const e2x = positions[i2] - positions[i0];
        const e2y = positions[i2 + 1] - positions[i0 + 1];
        const e2z = positions[i2 + 2] - positions[i0 + 2];
        const nx = e1y * e2z - e1z * e2y;
        const ny = e1z * e2x - e1x * e2z;
        const nz = e1x * e2y - e1y * e2x;
        normals[i0] += nx; normals[i0 + 1] += ny; normals[i0 + 2] += nz;
        normals[i1] += nx; normals[i1 + 1] += ny; normals[i1 + 2] += nz;
        normals[i2] += nx; normals[i2 + 1] += ny; normals[i2 + 2] += nz;
    }
    for (let v = 0; v < normals.length; v += 3) {
        const len = Math.hypot(normals[v], normals[v + 1], normals[v + 2]);
        if (len > 1e-12) {
            normals[v] /= len;
            normals[v + 1] /= len;
            normals[v + 2] /= len;
        } else {
            normals[v + 2] = 1;
        }
    }
    return normals;
}

/**
 * Packs vertex normals (and optional glTF `vec4` tangents) into Filament's normalized `SHORT4`
 * tangent-space unit quaternions (`Int16Array(vertexCount * 4)`).
 */
export function packSurfaceOrientationQuats(positions, normals, tangents = null) {
    const vertexCount = Math.floor(positions.length / 3);
    const out = new Int16Array(vertexCount * 4);
    for (let i = 0; i < vertexCount; i++) {
        const nx = normals ? normals[i * 3] : 0;
        const ny = normals ? normals[i * 3 + 1] : 0;
        const nz = normals ? normals[i * 3 + 2] : 1;
        const n = normalizeVec3([nx, ny, nz]);
        let t;
        let handedness = 1;
        if (tangents && tangents.length >= vertexCount * 4) {
            const tx = tangents[i * 4];
            const ty = tangents[i * 4 + 1];
            const tz = tangents[i * 4 + 2];
            handedness = tangents[i * 4 + 3] < 0 ? -1 : 1;
            const proj = tx * n[0] + ty * n[1] + tz * n[2];
            t = normalizeVec3([tx - n[0] * proj, ty - n[1] * proj, tz - n[2] * proj]);
        } else {
            const up = Math.abs(n[1]) < 0.999 ? [0, 1, 0] : [1, 0, 0];
            t = normalizeVec3(crossVec3(up, n));
        }
        const b = crossVec3(n, t);
        let q = quatFromBasis(t, b, n);
        // Ensure non-negative scalar w (or encode handedness in sign of w per Filament convention)
        if ((q[3] < 0 && handedness > 0) || (q[3] > 0 && handedness < 0)) {
            q = [-q[0], -q[1], -q[2], -q[3]];
        }
        if (q[3] === 0 && handedness < 0) q[3] = -1e-5;
        out[i * 4] = Math.max(-32767, Math.min(32767, Math.round(q[0] * 32767)));
        out[i * 4 + 1] = Math.max(-32767, Math.min(32767, Math.round(q[1] * 32767)));
        out[i * 4 + 2] = Math.max(-32767, Math.min(32767, Math.round(q[2] * 32767)));
        out[i * 4 + 3] = Math.max(-32767, Math.min(32767, Math.round(q[3] * 32767)));
    }
    return out;
}

/** Converts glTF primitive modes (including 2=LINE_LOOP, 5=TRIANGLE_STRIP, 6=TRIANGLE_FAN) to standard buffers. */
export function normalizePrimitiveTopology(rawIndices, vertexCount, mode = 4) {
    const at = (i) => (rawIndices ? rawIndices[i] : i);
    const n = rawIndices ? rawIndices.length : vertexCount;
    if (mode === 5 || mode === 6) {
        const tris = [];
        for (let i = 2; i < n; i++) {
            if (mode === 6) tris.push(at(0), at(i - 1), at(i));
            else if (i % 2 === 0) tris.push(at(i - 2), at(i - 1), at(i));
            else tris.push(at(i - 1), at(i - 2), at(i));
        }
        return { drawMode: 4, indices: Uint32Array.from(tris) };
    }
    if (mode === 2) {
        const loop = [];
        for (let i = 0; i < n; i++) loop.push(at(i));
        if (n > 0) loop.push(at(0));
        return { drawMode: 3, indices: Uint32Array.from(loop) };
    }
    const indices = rawIndices
        ? Uint32Array.from(rawIndices)
        : Uint32Array.from({ length: vertexCount }, (_, k) => k);
    return { drawMode: mode, indices };
}

/** Deterministic parametric geometry builders matching Three.js dimensions, orientations, and AABBs within 1e-6 m. */
export function buildParametricGeometry(desc) {
    const type = desc.type;
    if (type === "box") {
        const hx = (desc.width ?? desc.size?.[0] ?? 1) * 0.5;
        const hy = (desc.height ?? desc.size?.[1] ?? 1) * 0.5;
        const hz = (desc.depth ?? desc.size?.[2] ?? 1) * 0.5;
        const faces = [
            { n: [0, 0, 1], v: [[-hx, -hy, hz], [hx, -hy, hz], [hx, hy, hz], [-hx, hy, hz]] },
            { n: [0, 0, -1], v: [[hx, -hy, -hz], [-hx, -hy, -hz], [-hx, hy, -hz], [hx, hy, -hz]] },
            { n: [0, 1, 0], v: [[-hx, hy, hz], [hx, hy, hz], [hx, hy, -hz], [-hx, hy, -hz]] },
            { n: [0, -1, 0], v: [[-hx, -hy, -hz], [hx, -hy, -hz], [hx, -hy, hz], [-hx, -hy, hz]] },
            { n: [1, 0, 0], v: [[hx, -hy, hz], [hx, -hy, -hz], [hx, hy, -hz], [hx, hy, hz]] },
            { n: [-1, 0, 0], v: [[-hx, -hy, -hz], [-hx, -hy, hz], [-hx, hy, hz], [-hx, hy, -hz]] },
        ];
        const pos = [], norm = [], uv = [], idx = [];
        const faceUvs = [[0, 1], [1, 1], [1, 0], [0, 0]];
        faces.forEach((f, fi) => {
            const base = fi * 4;
            f.v.forEach((p, vi) => {
                pos.push(p[0], p[1], p[2]);
                norm.push(f.n[0], f.n[1], f.n[2]);
                uv.push(faceUvs[vi][0], faceUvs[vi][1]);
            });
            idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
        });
        return {
            geometryType: "box",
            parametric: true,
            hasTexcoord0: false,
            mode: 4,
            positions: new Float32Array(pos),
            normals: new Float32Array(norm),
            uvs: new Float32Array(uv),
            indices: new Uint32Array(idx),
        };
    }

    if (type === "plane") {
        const hx = (desc.width ?? 1) * 0.5;
        const hy = (desc.height ?? 1) * 0.5;
        const ox = desc.offsetX ?? 0;
        const oy = desc.offsetY ?? 0;
        return {
            geometryType: "mesh",
            parametric: false,
            hasTexcoord0: Boolean(desc.withTexcoord),
            mode: 4,
            positions: new Float32Array([
                -hx + ox, -hy + oy, 0,
                hx + ox, -hy + oy, 0,
                hx + ox, hy + oy, 0,
                -hx + ox, hy + oy, 0,
            ]),
            normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]),
            uvs: new Float32Array([0, 1, 1, 1, 1, 0, 0, 0]),
            indices: new Uint32Array([0, 1, 2, 0, 2, 3]),
        };
    }

    if (type === "sphere" || type === "octahedron" || type === "capsule") {
        const radius = desc.radius ?? 1;
        const halfLen = type === "capsule" ? (desc.length ?? 0.7) * 0.5 : 0;
        const wSeg = Math.max(4, desc.widthSegments ?? (type === "octahedron" ? 4 : 32));
        const hSeg = Math.max(2, desc.heightSegments ?? (type === "octahedron" ? 2 : 16));
        const pos = [], norm = [], uv = [], idx = [];
        for (let iy = 0; iy <= hSeg; iy++) {
            const v = iy / hSeg;
            const phi = v * Math.PI;
            const sinPhi = Math.sin(phi);
            const cosPhi = Math.cos(phi);
            const yShift = cosPhi >= 0 ? halfLen : -halfLen;
            for (let ix = 0; ix <= wSeg; ix++) {
                const u = ix / wSeg;
                const theta = u * Math.PI * 2;
                const nx = -Math.cos(theta) * sinPhi;
                const ny = cosPhi;
                const nz = Math.sin(theta) * sinPhi;
                pos.push(radius * nx, radius * ny + yShift, radius * nz);
                norm.push(nx, ny, nz);
                uv.push(u, v);
            }
        }
        for (let iy = 0; iy < hSeg; iy++) {
            for (let ix = 0; ix < wSeg; ix++) {
                const a = iy * (wSeg + 1) + ix + 1;
                const b = iy * (wSeg + 1) + ix;
                const c = (iy + 1) * (wSeg + 1) + ix;
                const d = (iy + 1) * (wSeg + 1) + ix + 1;
                if (iy !== 0) idx.push(a, b, d);
                if (iy !== hSeg - 1) idx.push(b, c, d);
            }
        }
        return {
            geometryType: type === "sphere" ? "sphere" : "mesh",
            parametric: type === "sphere",
            hasTexcoord0: false,
            mode: 4,
            positions: new Float32Array(pos),
            normals: new Float32Array(norm),
            uvs: new Float32Array(uv),
            indices: new Uint32Array(idx),
        };
    }

    if (type === "cylinder" || type === "cone") {
        const rTop = type === "cone" ? 0 : (desc.radiusTop ?? desc.radius ?? 1);
        const rBot = desc.radiusBottom ?? desc.radius ?? (type === "cone" ? 0.5 : 1);
        const height = desc.height ?? 1;
        const halfH = height * 0.5;
        const rSeg = Math.max(3, desc.radialSegments ?? 32);
        const pos = [], norm = [], uv = [], idx = [];
        const slope = (rBot - rTop) / (height || 1);

        // Torso
        for (let y = 0; y <= 1; y++) {
            const v = y;
            const r = v * (rBot - rTop) + rTop;
            const py = halfH - v * height;
            for (let x = 0; x <= rSeg; x++) {
                const u = x / rSeg;
                const theta = u * Math.PI * 2;
                const sinT = Math.sin(theta);
                const cosT = Math.cos(theta);
                pos.push(r * sinT, py, r * cosT);
                const n = normalizeVec3([sinT, slope, cosT]);
                norm.push(n[0], n[1], n[2]);
                uv.push(u, v);
            }
        }
        for (let x = 0; x < rSeg; x++) {
            const a = x;
            const b = (rSeg + 1) + x;
            const c = (rSeg + 1) + x + 1;
            const d = x + 1;
            if (rTop > 0) idx.push(a, b, d);
            if (rBot > 0) idx.push(b, c, d);
        }

        const addCap = (top) => {
            const r = top ? rTop : rBot;
            if (r <= 0) return;
            const py = top ? halfH : -halfH;
            const ny = top ? 1 : -1;
            const centerIndex = pos.length / 3;
            pos.push(0, py, 0);
            norm.push(0, ny, 0);
            uv.push(0.5, 0.5);
            for (let x = 0; x <= rSeg; x++) {
                const theta = (x / rSeg) * Math.PI * 2;
                const sinT = Math.sin(theta);
                const cosT = Math.cos(theta);
                pos.push(r * sinT, py, r * cosT);
                norm.push(0, ny, 0);
                uv.push(cosT * 0.5 + 0.5, sinT * 0.5 * ny + 0.5);
            }
            for (let x = 0; x < rSeg; x++) {
                const i1 = centerIndex + 1 + x;
                const i2 = centerIndex + 1 + x + 1;
                if (top) idx.push(i1, i2, centerIndex);
                else idx.push(i2, i1, centerIndex);
            }
        };
        addCap(true);
        addCap(false);

        return {
            geometryType: type,
            parametric: true,
            hasTexcoord0: false,
            mode: 4,
            positions: new Float32Array(pos),
            normals: new Float32Array(norm),
            uvs: new Float32Array(uv),
            indices: new Uint32Array(idx),
        };
    }

    if (type === "circle" || type === "torus") {
        const radius = desc.radius ?? 1;
        const seg = Math.max(6, desc.segments ?? desc.tubularSegments ?? 32);
        if (type === "circle") {
            const pos = [0, 0, 0], norm = [0, 0, 1], uv = [0.5, 0.5], idx = [];
            for (let i = 0; i <= seg; i++) {
                const a = (i / seg) * Math.PI * 2;
                pos.push(Math.cos(a) * radius, Math.sin(a) * radius, 0);
                norm.push(0, 0, 1);
                uv.push((Math.cos(a) + 1) * 0.5, 1 - (Math.sin(a) + 1) * 0.5);
            }
            for (let i = 1; i <= seg; i++) idx.push(i, i + 1, 0);
            return {
                geometryType: "mesh",
                parametric: true,
                hasTexcoord0: false,
                mode: 4,
                positions: new Float32Array(pos),
                normals: new Float32Array(norm),
                uvs: new Float32Array(uv),
                indices: new Uint32Array(idx),
            };
        }
        const tube = desc.tube ?? 0.1;
        const rSeg = Math.max(4, desc.radialSegments ?? 16);
        const pos = [], norm = [], uv = [], idx = [];
        for (let j = 0; j <= rSeg; j++) {
            for (let i = 0; i <= seg; i++) {
                const u = (i / seg) * Math.PI * 2;
                const v = (j / rSeg) * Math.PI * 2;
                const cx = (radius + tube * Math.cos(v)) * Math.cos(u);
                const cy = (radius + tube * Math.cos(v)) * Math.sin(u);
                const cz = tube * Math.sin(v);
                const center = [radius * Math.cos(u), radius * Math.sin(u), 0];
                const n = normalizeVec3([cx - center[0], cy - center[1], cz]);
                pos.push(cx, cy, cz);
                norm.push(n[0], n[1], n[2]);
                uv.push(i / seg, j / rSeg);
            }
        }
        for (let j = 1; j <= rSeg; j++) {
            for (let i = 1; i <= seg; i++) {
                const a = (seg + 1) * j + i - 1;
                const b = (seg + 1) * (j - 1) + i - 1;
                const c = (seg + 1) * (j - 1) + i;
                const d = (seg + 1) * j + i;
                idx.push(a, b, d, b, c, d);
            }
        }
        return {
            geometryType: "mesh",
            parametric: true,
            hasTexcoord0: false,
            mode: 4,
            positions: new Float32Array(pos),
            normals: new Float32Array(norm),
            uvs: new Float32Array(uv),
            indices: new Uint32Array(idx),
        };
    }

    if (type === "points") {
        const pts = desc.points || [];
        const pos = new Float32Array(pts.length * 3);
        const norm = new Float32Array(pts.length * 3);
        const indices = new Uint32Array(pts.length);
        for (let i = 0; i < pts.length; i++) {
            pos[i * 3] = pts[i][0];
            pos[i * 3 + 1] = pts[i][1];
            pos[i * 3 + 2] = pts[i][2];
            norm[i * 3 + 2] = 1;
            indices[i] = i;
        }
        return {
            geometryType: "mesh",
            parametric: true,
            hasTexcoord0: false,
            mode: 3,
            positions: pos,
            normals: norm,
            uvs: null,
            indices,
        };
    }

    if (type === "edges") {
        if (!desc.from?.positions || !desc.from?.indices) {
            throw new Error('Filament createGeometry: "edges" requires a valid `from` geometry handle');
        }
        const srcIdx = desc.from.indices;
        const edgeIdx = [];
        for (let i = 0; i + 2 < srcIdx.length; i += 3) {
            edgeIdx.push(srcIdx[i], srcIdx[i + 1], srcIdx[i + 1], srcIdx[i + 2], srcIdx[i + 2], srcIdx[i]);
        }
        return {
            geometryType: "mesh",
            parametric: true,
            hasTexcoord0: false,
            mode: 1,
            positions: Float32Array.from(desc.from.positions),
            normals: Float32Array.from(desc.from.normals || new Float32Array(desc.from.positions.length)),
            uvs: null,
            indices: Uint32Array.from(edgeIdx),
        };
    }

    throw new Error(`Filament createGeometry: unknown type "${type}"`);
}

export function computeBounds(positions) {
    if (!positions || positions.length < 3) {
        return { min: [0, 0, 0], max: [0, 0, 0], center: [0, 0, 0], halfExtent: [0, 0, 0] };
    }
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let i = 0; i < positions.length; i += 3) {
        const x = positions[i], y = positions[i + 1], z = positions[i + 2];
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (z < minZ) minZ = z;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
        if (z > maxZ) maxZ = z;
    }
    return {
        min: [minX, minY, minZ],
        max: [maxX, maxY, maxZ],
        center: [(minX + maxX) * 0.5, (minY + maxY) * 0.5, (minZ + maxZ) * 0.5],
        halfExtent: [(maxX - minX) * 0.5, (maxY - minY) * 0.5, (maxZ - minZ) * 0.5],
    };
}

/** Computes active triangle index buffer from `triangleVisibilityMask` or `activeIndices`. */
export function buildActiveTriangleIndices(baseIndices, hiding) {
    if (!hiding || hiding.hidingMode !== "triangle-mask") return Uint32Array.from(baseIndices);
    if (Array.isArray(hiding.activeIndices) || ArrayBuffer.isView(hiding.activeIndices)) {
        return Uint32Array.from(hiding.activeIndices);
    }
    const mask = hiding.triangleVisibilityMask;
    if (!mask) return Uint32Array.from(baseIndices);
    const triCount = Math.floor(baseIndices.length / 3);
    const out = [];
    for (let t = 0; t < triCount; t++) {
        if (mask[t] === 1) {
            out.push(baseIndices[t * 3], baseIndices[t * 3 + 1], baseIndices[t * 3 + 2]);
        }
    }
    return Uint32Array.from(out);
}

/**
 * Evaluates holder-space joint matrices $G_j$ and LBS palette $M_j = G_j \cdot \text{IBM}_j$
 * topologically for `completed-pose/1` and `avatar-render/1` skeletons.
 */
export function evaluateSkinningPalette(skeleton, pose) {
    const { jointIds, parentJointIds, bindLocalMatrices, inverseBindMatrices } = skeleton;
    const count = jointIds.length;
    const indexById = new Map(jointIds.map((id, i) => [id, i]));
    const poseLocalById = new Map();
    if (Array.isArray(pose?.jointIds) && Array.isArray(pose?.jointLocalMatrices)) {
        pose.jointIds.forEach((id, idx) => {
            if (pose.jointLocalMatrices[idx]) poseLocalById.set(id, pose.jointLocalMatrices[idx]);
        });
    } else if (Array.isArray(pose?.jointLocalMatrices) && pose.jointLocalMatrices.length === count) {
        jointIds.forEach((id, idx) => poseLocalById.set(id, pose.jointLocalMatrices[idx]));
    }

    const holderGlobals = new Array(count).fill(null);
    const evalJoint = (idx) => {
        if (holderGlobals[idx]) return holderGlobals[idx];
        const local = poseLocalById.get(jointIds[idx]) ?? bindLocalMatrices[idx] ?? IDENTITY_MAT4;
        const pId = parentJointIds[idx];
        if (pId == null) {
            holderGlobals[idx] = Array.from(local);
        } else {
            const pIdx = indexById.get(pId);
            const parentGlobal = pIdx !== undefined ? evalJoint(pIdx) : IDENTITY_MAT4;
            holderGlobals[idx] = multiplyMat4(parentGlobal, local);
        }
        return holderGlobals[idx];
    };

    const paletteF32 = new Float32Array(count * 16);
    for (let j = 0; j < count; j++) {
        const gMat = evalJoint(j);
        const ibm = inverseBindMatrices[j] ?? IDENTITY_MAT4;
        const mMat = multiplyMat4(gMat, ibm);
        paletteF32.set(mMat, j * 16);
    }

    const rootMatrix = Array.isArray(pose?.rootMatrix) && pose.rootMatrix.length === 16
        ? Array.from(pose.rootMatrix)
        : Array.from(IDENTITY_MAT4);

    return { rootMatrix, holderGlobals, paletteF32 };
}

/**
 * Evaluates deformed vertex positions and normals in holder or world space after relative morph targets
 * and 4-weight linear blend skinning (matches standard GPU skinning to `< 1e-6 m`).
 */
export function evaluateDeformedMesh({
    basePositions,
    baseNormals = null,
    morphTargets = null,
    morphWeights = null,
    joints0 = null,
    weights0 = null,
    paletteF32 = null,
    rootMatrix = null,
}) {
    const vCount = Math.floor(basePositions.length / 3);
    const pos = Float32Array.from(basePositions);
    const norm = baseNormals ? Float32Array.from(baseNormals) : null;

    if (Array.isArray(morphTargets) && morphTargets.length > 0 && morphWeights) {
        for (let m = 0; m < morphTargets.length; m++) {
            const w = Number(morphWeights[m] ?? 0);
            if (Math.abs(w) < 1e-12) continue;
            const mtPos = morphTargets[m].POSITION;
            if (mtPos) {
                for (let k = 0; k < pos.length; k++) pos[k] += mtPos[k] * w;
            }
            const mtNorm = morphTargets[m].NORMAL;
            if (norm && mtNorm) {
                for (let k = 0; k < norm.length; k++) norm[k] += mtNorm[k] * w;
            }
        }
    }

    const hasLbs = Boolean(joints0 && weights0 && paletteF32 && paletteF32.length >= 16);
    if (hasLbs) {
        const boneCount = Math.floor(paletteF32.length / 16);
        for (let i = 0; i < vCount; i++) {
            const px = pos[i * 3], py = pos[i * 3 + 1], pz = pos[i * 3 + 2];
            const nx = norm ? norm[i * 3] : 0, ny = norm ? norm[i * 3 + 1] : 0, nz = norm ? norm[i * 3 + 2] : 1;
            let sx = 0, sy = 0, sz = 0;
            let snx = 0, sny = 0, snz = 0;
            let wSum = 0;
            for (let k = 0; k < 4; k++) {
                const w = weights0[i * 4 + k];
                if (w === 0) continue;
                const jIdx = Math.min(boneCount - 1, Math.max(0, joints0[i * 4 + k]));
                const b = jIdx * 16;
                wSum += w;
                sx += (paletteF32[b + 0] * px + paletteF32[b + 4] * py + paletteF32[b + 8] * pz + paletteF32[b + 12]) * w;
                sy += (paletteF32[b + 1] * px + paletteF32[b + 5] * py + paletteF32[b + 9] * pz + paletteF32[b + 13]) * w;
                sz += (paletteF32[b + 2] * px + paletteF32[b + 6] * py + paletteF32[b + 10] * pz + paletteF32[b + 14]) * w;
                if (norm) {
                    snx += (paletteF32[b + 0] * nx + paletteF32[b + 4] * ny + paletteF32[b + 8] * nz) * w;
                    sny += (paletteF32[b + 1] * nx + paletteF32[b + 5] * ny + paletteF32[b + 9] * nz) * w;
                    snz += (paletteF32[b + 2] * nx + paletteF32[b + 6] * ny + paletteF32[b + 10] * nz) * w;
                }
            }
            if (wSum > 0) {
                pos[i * 3] = sx;
                pos[i * 3 + 1] = sy;
                pos[i * 3 + 2] = sz;
                if (norm) {
                    const nLen = Math.hypot(snx, sny, snz) || 1;
                    norm[i * 3] = snx / nLen;
                    norm[i * 3 + 1] = sny / nLen;
                    norm[i * 3 + 2] = snz / nLen;
                }
            }
        }
    }

    if (rootMatrix) {
        for (let i = 0; i < vCount; i++) {
            const p = transformPoint(rootMatrix, [pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]]);
            pos[i * 3] = p[0];
            pos[i * 3 + 1] = p[1];
            pos[i * 3 + 2] = p[2];
            if (norm) {
                const n = transformNormalWorld(rootMatrix, [norm[i * 3], norm[i * 3 + 1], norm[i * 3 + 2]]);
                norm[i * 3] = n[0];
                norm[i * 3 + 1] = n[1];
                norm[i * 3 + 2] = n[2];
            }
        }
    } else if (norm) {
        for (let i = 0; i < vCount; i++) {
            const len = Math.hypot(norm[i * 3], norm[i * 3 + 1], norm[i * 3 + 2]) || 1;
            norm[i * 3] /= len;
            norm[i * 3 + 1] /= len;
            norm[i * 3 + 2] /= len;
        }
    }

    return { positions: pos, normals: norm };
}

/** Builds a median-split AABB BVH over triangles for fast ray pruning. */
export function buildTriangleBvh(positions, triangleIndices) {
    const triCount = Math.floor(triangleIndices.length / 3);
    if (triCount === 0) return null;

    const triBoxes = new Float64Array(triCount * 6);
    const centroids = new Float64Array(triCount * 3);
    const order = new Uint32Array(triCount);

    for (let t = 0; t < triCount; t++) {
        order[t] = t;
        const i0 = triangleIndices[t * 3] * 3;
        const i1 = triangleIndices[t * 3 + 1] * 3;
        const i2 = triangleIndices[t * 3 + 2] * 3;
        const x0 = positions[i0], y0 = positions[i0 + 1], z0 = positions[i0 + 2];
        const x1 = positions[i1], y1 = positions[i1 + 1], z1 = positions[i1 + 2];
        const x2 = positions[i2], y2 = positions[i2 + 1], z2 = positions[i2 + 2];
        const minX = Math.min(x0, x1, x2), maxX = Math.max(x0, x1, x2);
        const minY = Math.min(y0, y1, y2), maxY = Math.max(y0, y1, y2);
        const minZ = Math.min(z0, z1, z2), maxZ = Math.max(z0, z1, z2);
        triBoxes[t * 6] = minX; triBoxes[t * 6 + 1] = minY; triBoxes[t * 6 + 2] = minZ;
        triBoxes[t * 6 + 3] = maxX; triBoxes[t * 6 + 4] = maxY; triBoxes[t * 6 + 5] = maxZ;
        centroids[t * 3] = (x0 + x1 + x2) / 3;
        centroids[t * 3 + 1] = (y0 + y1 + y2) / 3;
        centroids[t * 3 + 2] = (z0 + z1 + z2) / 3;
    }

    const buildNode = (start, end) => {
        let minX = Infinity, minY = Infinity, minZ = Infinity;
        let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
        for (let k = start; k < end; k++) {
            const b = order[k] * 6;
            if (triBoxes[b] < minX) minX = triBoxes[b];
            if (triBoxes[b + 1] < minY) minY = triBoxes[b + 1];
            if (triBoxes[b + 2] < minZ) minZ = triBoxes[b + 2];
            if (triBoxes[b + 3] > maxX) maxX = triBoxes[b + 3];
            if (triBoxes[b + 4] > maxY) maxY = triBoxes[b + 4];
            if (triBoxes[b + 5] > maxZ) maxZ = triBoxes[b + 5];
        }
        const count = end - start;
        if (count <= 8) {
            return { min: [minX, minY, minZ], max: [maxX, maxY, maxZ], start, end, left: null, right: null };
        }
        const dx = maxX - minX, dy = maxY - minY, dz = maxZ - minZ;
        const axis = dx >= dy && dx >= dz ? 0 : dy >= dz ? 1 : 2;
        const slice = Array.from(order.subarray(start, end));
        slice.sort((a, b) => centroids[a * 3 + axis] - centroids[b * 3 + axis]);
        order.set(slice, start);
        const mid = start + (count >> 1);
        return {
            min: [minX, minY, minZ],
            max: [maxX, maxY, maxZ],
            start,
            end,
            left: buildNode(start, mid),
            right: buildNode(mid, end),
        };
    };

    return { root: buildNode(0, triCount), order, triangleIndices };
}

function rayIntersectsAabb(origin, invDir, min, max, maxT) {
    let tmin = -Infinity;
    let tmax = maxT;
    for (let a = 0; a < 3; a++) {
        const inv = invDir[a];
        if (!Number.isFinite(inv)) {
            if (origin[a] < min[a] - 1e-7 || origin[a] > max[a] + 1e-7) return false;
            continue;
        }
        let t1 = (min[a] - origin[a]) * inv;
        let t2 = (max[a] - origin[a]) * inv;
        if (t1 > t2) {
            const tmp = t1; t1 = t2; t2 = tmp;
        }
        if (t1 > tmin) tmin = t1;
        if (t2 < tmax) tmax = t2;
        if (tmax < Math.max(0, tmin) - 1e-7) return false;
    }
    return true;
}

function intersectRayTriangle(origin, dir, p0, p1, p2, doubleSided) {
    const e1x = p1[0] - p0[0], e1y = p1[1] - p0[1], e1z = p1[2] - p0[2];
    const e2x = p2[0] - p0[0], e2y = p2[1] - p0[1], e2z = p2[2] - p0[2];
    const hx = dir[1] * e2z - dir[2] * e2y;
    const hy = dir[2] * e2x - dir[0] * e2z;
    const hz = dir[0] * e2y - dir[1] * e2x;
    const det = e1x * hx + e1y * hy + e1z * hz;

    if (doubleSided ? Math.abs(det) < EPS : det < EPS) return null;
    const invDet = 1.0 / det;
    const sx = origin[0] - p0[0], sy = origin[1] - p0[1], sz = origin[2] - p0[2];
    const u = (sx * hx + sy * hy + sz * hz) * invDet;
    if (u < -1e-7 || u > 1 + 1e-7) return null;

    const qx = sy * e1z - sz * e1y;
    const qy = sz * e1x - sx * e1z;
    const qz = sx * e1y - sy * e1x;
    const v = (dir[0] * qx + dir[1] * qy + dir[2] * qz) * invDet;
    if (v < -1e-7 || u + v > 1 + 1e-7) return null;

    const t = (e2x * qx + e2y * qy + e2z * qz) * invDet;
    if (t <= 1e-7) return null;

    // Match THREE.Triangle.getNormal(p0, p1, p2) = normalize((p2 - p1) x (p0 - p1)) == normalize(e1 x e2)
    let fn = normalizeVec3(crossVec3([e1x, e1y, e1z], [e2x, e2y, e2z]));
    if (det < 0 && doubleSided) fn = [fn[0], fn[1], fn[2]];
    const w = 1 - u - v;
    return { t, barycentric: [w, u, v], faceNormal: fn };
}

export function raycastBvhSurface({ bvh, positions, uvs, hasTexcoord0, geometryType, origin, direction, doubleSided = true, maxT = Infinity }) {
    if (!bvh || !bvh.root) return null;
    const invDir = [
        Math.abs(direction[0]) > 1e-15 ? 1 / direction[0] : Infinity,
        Math.abs(direction[1]) > 1e-15 ? 1 / direction[1] : Infinity,
        Math.abs(direction[2]) > 1e-15 ? 1 / direction[2] : Infinity,
    ];
    let bestT = maxT;
    let bestHit = null;
    const stack = [bvh.root];

    while (stack.length > 0) {
        const node = stack.pop();
        if (!rayIntersectsAabb(origin, invDir, node.min, node.max, bestT)) continue;
        if (!node.left && !node.right) {
            for (let k = node.start; k < node.end; k++) {
                const tri = bvh.order[k];
                const i0 = bvh.triangleIndices[tri * 3];
                const i1 = bvh.triangleIndices[tri * 3 + 1];
                const i2 = bvh.triangleIndices[tri * 3 + 2];
                const p0 = [positions[i0 * 3], positions[i0 * 3 + 1], positions[i0 * 3 + 2]];
                const p1 = [positions[i1 * 3], positions[i1 * 3 + 1], positions[i1 * 3 + 2]];
                const p2 = [positions[i2 * 3], positions[i2 * 3 + 1], positions[i2 * 3 + 2]];
                const hit = intersectRayTriangle(origin, direction, p0, p1, p2, doubleSided);
                if (hit && hit.t < bestT) {
                    bestT = hit.t;
                    bestHit = { tri, i0, i1, i2, ...hit };
                }
            }
        } else {
            if (node.right) stack.push(node.right);
            if (node.left) stack.push(node.left);
        }
    }

    if (!bestHit) return null;
    const point = [
        origin[0] + direction[0] * bestHit.t,
        origin[1] + direction[1] * bestHit.t,
        origin[2] + direction[2] * bestHit.t,
    ];
    let uv;
    if (geometryType === "mesh" && hasTexcoord0 && uvs && uvs.length >= Math.max(bestHit.i0, bestHit.i1, bestHit.i2) * 2 + 2) {
        const [b0, b1, b2] = bestHit.barycentric;
        uv = [
            b0 * uvs[bestHit.i0 * 2] + b1 * uvs[bestHit.i1 * 2] + b2 * uvs[bestHit.i2 * 2],
            b0 * uvs[bestHit.i0 * 2 + 1] + b1 * uvs[bestHit.i1 * 2 + 1] + b2 * uvs[bestHit.i2 * 2 + 1],
        ];
    }
    return {
        distance: bestHit.t,
        point,
        normal: bestHit.faceNormal,
        uv,
    };
}

/**
 * Synchronous world-ray `pick(ray)` (`cpu-bvh-surface`) over realized pickables from `FilamentSceneView`.
 */
export function pickSceneRay({ origin, direction, allowed = [] }, pickables) {
    validateField("vec3", origin, "ray.origin");
    validateField("direction", direction, "ray.direction");
    if (!Array.isArray(allowed)) throw new TypeError("ray.allowed: expected refs");

    const normDir = normalizeVec3(direction);
    const cleanAllowed = allowed.map((ref) => ({ layer: String(ref?.layer ?? ""), id: String(ref?.id ?? "") }));

    // Empty allowed list returns null in O(1)
    if (cleanAllowed.length === 0) {
        return {
            hit: null,
            queryRecord: {
                ray: { origin: [...origin], direction: [...normDir], allowed: [] },
                strategy: "cpu-bvh-surface",
                uvOrigin: "top-left",
                result: null,
            },
        };
    }

    const allowSet = new Set(cleanAllowed.map((r) => `${r.layer}\u0000${r.id}`));
    let closest = null;
    let closestMeta = null;

    for (const candidate of pickables) {
        const refKey = `${candidate.ref.layer}\u0000${candidate.ref.id}`;
        if (!allowSet.has(refKey)) continue;
        if (!candidate.isVisible() || candidate.isNotDrawn()) continue;

        const state = candidate.prepareSurface();
        if (!state || !state.bvh) continue;

        if (state.space === "world") {
            const res = raycastBvhSurface({
                bvh: state.bvh,
                positions: state.positions,
                uvs: state.uvs,
                hasTexcoord0: state.hasTexcoord0,
                geometryType: state.geometryType,
                origin,
                direction: normDir,
                doubleSided: state.doubleSided,
                maxT: closest ? closest.distance : Infinity,
            });
            if (res && (!closest || res.distance < closest.distance)) {
                const answer = {
                    ref: { layer: candidate.ref.layer, id: candidate.ref.id },
                    distance: res.distance,
                    point: res.point,
                    normal: res.normal,
                    primitive: candidate.primitive,
                };
                if (res.uv !== undefined) answer.uv = res.uv;
                closest = answer;
                closestMeta = state;
            }
        } else {
            const worldMat = state.worldMatrix;
            const invWorld = invertMat4(worldMat);
            if (!invWorld) continue;
            const localOrigin = transformPoint(invWorld, origin);
            const localEnd = transformPoint(invWorld, [
                origin[0] + normDir[0],
                origin[1] + normDir[1],
                origin[2] + normDir[2],
            ]);
            const localVec = [
                localEnd[0] - localOrigin[0],
                localEnd[1] - localOrigin[1],
                localEnd[2] - localOrigin[2],
            ];
            const localScale = Math.hypot(localVec[0], localVec[1], localVec[2]);
            if (localScale < 1e-12) continue;
            const localDir = [localVec[0] / localScale, localVec[1] / localScale, localVec[2] / localScale];
            const maxLocalT = closest ? closest.distance * localScale : Infinity;

            const localRes = raycastBvhSurface({
                bvh: state.bvh,
                positions: state.positions,
                uvs: state.uvs,
                hasTexcoord0: state.hasTexcoord0,
                geometryType: state.geometryType,
                origin: localOrigin,
                direction: localDir,
                doubleSided: state.doubleSided,
                maxT: maxLocalT,
            });
            if (!localRes) continue;

            const worldPoint = transformPoint(worldMat, localRes.point);
            const worldDist = Math.hypot(
                worldPoint[0] - origin[0],
                worldPoint[1] - origin[1],
                worldPoint[2] - origin[2],
            );
            if (worldDist <= 1e-7 || (closest && worldDist >= closest.distance)) continue;

            const worldNormal = transformNormalWorld(worldMat, localRes.normal);
            const answer = {
                ref: { layer: candidate.ref.layer, id: candidate.ref.id },
                distance: worldDist,
                point: worldPoint,
                normal: worldNormal,
                primitive: candidate.primitive,
            };
            if (localRes.uv !== undefined) answer.uv = localRes.uv;
            closest = answer;
            closestMeta = state;
        }
    }

    const queryRecord = {
        ray: { origin: [...origin], direction: [...normDir], allowed: cleanAllowed },
        strategy: "cpu-bvh-surface",
        uvOrigin: "top-left",
        ...(closestMeta
            ? {
                surfaceHasTexcoord0: Boolean(closestMeta.hasTexcoord0),
                surfaceGeometryType: closestMeta.geometryType,
            }
            : {}),
        result: closest,
    };

    return { hit: closest, queryRecord };
}
