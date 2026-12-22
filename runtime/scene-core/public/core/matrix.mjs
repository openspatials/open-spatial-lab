// Matrix maths shared by the importers. Plain numbers only: it imports nothing, so an importer that uses it reaches no
// renderer file (core/math.mjs re-exports the renderer folder's spatial maths and is not for importers).

/** A column-major 4x4 matrix as translation, rotation [x, y, z, w] and scale (the decomposition glTF 2.0 section 3.5.3 allows). */
export function decomposeMatrix(m) {
    if (!Array.isArray(m) || m.length !== 16 || !m.every(Number.isFinite)) throw new TypeError("node.matrix: expected 16 numbers");
    let sx = Math.hypot(m[0], m[1], m[2]);
    const sy = Math.hypot(m[4], m[5], m[6]), sz = Math.hypot(m[8], m[9], m[10]);
    const det = m[0] * (m[5] * m[10] - m[9] * m[6]) - m[4] * (m[1] * m[10] - m[9] * m[2]) + m[8] * (m[1] * m[6] - m[5] * m[2]);
    if (det < 0) sx = -sx;
    const ix = sx ? 1 / sx : 0, iy = sy ? 1 / sy : 0, iz = sz ? 1 / sz : 0;
    const m11 = m[0] * ix, m12 = m[4] * iy, m13 = m[8] * iz, m21 = m[1] * ix, m22 = m[5] * iy, m23 = m[9] * iz, m31 = m[2] * ix, m32 = m[6] * iy, m33 = m[10] * iz;
    const trace = m11 + m22 + m33;
    let x, y, z, w;
    if (trace > 0) { const s = 0.5 / Math.sqrt(trace + 1); w = 0.25 / s; x = (m32 - m23) * s; y = (m13 - m31) * s; z = (m21 - m12) * s; }
    else if (m11 > m22 && m11 > m33) { const s = 2 * Math.sqrt(1 + m11 - m22 - m33); w = (m32 - m23) / s; x = 0.25 * s; y = (m12 + m21) / s; z = (m13 + m31) / s; }
    else if (m22 > m33) { const s = 2 * Math.sqrt(1 + m22 - m11 - m33); w = (m13 - m31) / s; x = (m12 + m21) / s; y = 0.25 * s; z = (m23 + m32) / s; }
    else { const s = 2 * Math.sqrt(1 + m33 - m11 - m22); w = (m21 - m12) / s; x = (m13 + m31) / s; y = (m23 + m32) / s; z = 0.25 * s; }
    return { translation: [m[12], m[13], m[14]], rotation: [x, y, z, w], scale: [sx, sy, sz] };
}
