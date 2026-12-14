// Outside-world X3D AST (`schema: "x3d-outside/1"`) to Scene layer (`schema: "scene-layer/0"`) translator
// (docs/engine/importers-and-assets/OUTSIDE-WORLDS-AND-COMPRESSED-GLTF-V0.md; docs/engine/X3D-REQUIREMENTS.md).
// Translates X3D XML (.x3d), ClassicVRML (.x3dv/.wrl), and report-mode X3D JSON into canonical Scene entities and
// plain-data mesh/material/texture/image assets with zero per-world code edits and zero renderer dependencies.
// Security-critical items (Script nodes, ExternProtoDeclare, un-admitted external URIs) are strictly blocked and
// recorded in `report.refused`.
import { decomposeMatrix } from "../../core/matrix.mjs";
import { freezeDeep } from "../../scene/check.mjs";
import { sealX3dValue } from "./profile.mjs";
import { lowerX3dEventGraphToSceneLogic } from "./lower-logic.mjs";
import { decodeXmlEntities, parseBoolean, parseIntegers, parseMfString, parseNumbers } from "./xml-document.mjs";

function composeTRS([tx, ty, tz], [qx, qy, qz, qw], [sx, sy, sz]) {
    const x2 = qx + qx, y2 = qy + qy, z2 = qz + qz;
    const xx = qx * x2, xy = qx * y2, xz = qx * z2;
    const yy = qy * y2, yz = qy * z2, zz = qz * z2;
    const wx = qw * x2, wy = qw * y2, wz = qw * z2;
    return [
        (1 - (yy + zz)) * sx, (xy + wz) * sx, (xz - wy) * sx, 0,
        (xy - wz) * sy, (1 - (xx + zz)) * sy, (yz + wx) * sy, 0,
        (xz + wy) * sz, (yz - wx) * sz, (1 - (xx + yy)) * sz, 0,
        tx, ty, tz, 1,
    ];
}

function multiplyMat4(a, b) {
    const out = new Array(16);
    for (let col = 0; col < 4; col++) {
        const b0 = b[col * 4], b1 = b[col * 4 + 1], b2 = b[col * 4 + 2], b3 = b[col * 4 + 3];
        for (let row = 0; row < 4; row++) {
            out[col * 4 + row] = a[row] * b0 + a[4 + row] * b1 + a[8 + row] * b2 + a[12 + row] * b3;
        }
    }
    return out;
}

const PLACEMENT_LIMIT = 20000;
const IDENTITY = () => ({ translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] });
const ALLOWED_NAV_MODES = new Set(["WALK", "EXAMINE", "ANY", "NONE"]);
const M5_INERT_EVENT_NODES = new Set([
    "TimeSensor",
    "PositionInterpolator",
    "OrientationInterpolator",
    "CoordinateInterpolator",
    "ColorInterpolator",
    "ScalarInterpolator",
    "NormalInterpolator",
    "TouchSensor",
    "CylinderSensor",
    "PlaneSensor",
    "SphereSensor",
    "VisibilitySensor",
    "BooleanFilter",
    "BooleanToggle",
    "BooleanSequencer",
    "BooleanTrigger",
    "IntegerSequencer",
    "IntegerTrigger",
    "TimeTrigger",
]);

function axisAngleToQuat([x = 0, y = 0, z = 1, angle = 0]) {
    const len = Math.hypot(x, y, z);
    if (len < 1e-12 || angle === 0) return [0, 0, 0, 1];
    const s = Math.sin(angle / 2) / len;
    return [x * s, y * s, z * s, Math.cos(angle / 2)];
}

function invertQuat([x, y, z, w]) {
    return [-x, -y, -z, w];
}

function parseVec3Attr(raw, fallback) {
    if (raw === undefined) return [...fallback];
    const n = parseNumbers(raw);
    if (n.length < 3) throw new TypeError(`X3D field: expected 3 numbers, got ${JSON.stringify(raw)}`);
    return [n[0], n[1], n[2]];
}

function parseRotAttr(raw, fallback = [0, 0, 1, 0]) {
    if (raw === undefined) return [...fallback];
    const n = parseNumbers(raw);
    if (n.length < 4) throw new TypeError(`X3D field: expected 4 rotation numbers, got ${JSON.stringify(raw)}`);
    return [n[0], n[1], n[2], n[3]];
}

function clamp01(v) {
    return Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0));
}

function parseColorAttr(raw, fallback) {
    const v = parseVec3Attr(raw, fallback);
    return [clamp01(v[0]), clamp01(v[1]), clamp01(v[2])];
}

/** Composes X3D Transform M = T * C * R * SR * S * (-SR) * (-C) and decomposes into TRS. */
function computeX3dTransform(attrs) {
    const t = parseVec3Attr(attrs.translation, [0, 0, 0]);
    const r = axisAngleToQuat(parseRotAttr(attrs.rotation, [0, 0, 1, 0]));
    const s = parseVec3Attr(attrs.scale, [1, 1, 1]);
    const c = parseVec3Attr(attrs.center, [0, 0, 0]);
    const srRot = parseRotAttr(attrs.scaleOrientation, [0, 0, 1, 0]);
    const hasCenter = c[0] !== 0 || c[1] !== 0 || c[2] !== 0;
    const hasScaleOrient = srRot[3] !== 0 && (s[0] !== s[1] || s[1] !== s[2]);
    if (!hasCenter && !hasScaleOrient) {
        return { translation: t, rotation: r, scale: s };
    }
    const sr = axisAngleToQuat(srRot);
    const mT = composeTRS(t, [0, 0, 0, 1], [1, 1, 1]);
    const mC = composeTRS(c, [0, 0, 0, 1], [1, 1, 1]);
    const mR = composeTRS([0, 0, 0], r, [1, 1, 1]);
    const mSR = composeTRS([0, 0, 0], sr, [1, 1, 1]);
    const mS = composeTRS([0, 0, 0], [0, 0, 0, 1], s);
    const mNegSR = composeTRS([0, 0, 0], invertQuat(sr), [1, 1, 1]);
    const mNegC = composeTRS([-c[0], -c[1], -c[2]], [0, 0, 0, 1], [1, 1, 1]);
    const mat = [mT, mC, mR, mSR, mS, mNegSR, mNegC].reduce((acc, m) => multiplyMat4(acc, m));
    return decomposeMatrix(mat);
}

// Minimal pure-JS lossless PNG encoder (uncompressed deflate blocks + CRC32 + Adler32) for X3D PixelTexture.
const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        table[n] = c >>> 0;
    }
    return table;
})();

function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.byteLength; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}

function adler32(bytes) {
    let a = 1, b = 0;
    for (let i = 0; i < bytes.byteLength; i++) {
        a = (a + bytes[i]) % 65521;
        b = (b + a) % 65521;
    }
    return ((b << 16) | a) >>> 0;
}

function encodeUncompressedPng(width, height, rgba) {
    const scanlines = new Uint8Array(height * (1 + width * 4));
    for (let y = 0; y < height; y++) {
        const rowStart = y * (1 + width * 4);
        scanlines[rowStart] = 0; // filter: None
        scanlines.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), rowStart + 1);
    }
    // Wrap scanlines into zlib stream with stored (BTYPE=00) deflate blocks of up to 65535 bytes.
    const blockCount = Math.max(1, Math.ceil(scanlines.byteLength / 65535));
    const idatData = new Uint8Array(2 + scanlines.byteLength + blockCount * 5 + 4);
    idatData[0] = 0x78; idatData[1] = 0x01;
    let srcOff = 0, dstOff = 2;
    for (let b = 0; b < blockCount; b++) {
        const len = Math.min(65535, scanlines.byteLength - srcOff);
        const nlen = (~len) & 0xffff;
        const isLast = b === blockCount - 1 ? 1 : 0;
        idatData[dstOff++] = isLast;
        idatData[dstOff++] = len & 0xff;
        idatData[dstOff++] = (len >>> 8) & 0xff;
        idatData[dstOff++] = nlen & 0xff;
        idatData[dstOff++] = (nlen >>> 8) & 0xff;
        idatData.set(scanlines.subarray(srcOff, srcOff + len), dstOff);
        srcOff += len;
        dstOff += len;
    }
    const adler = adler32(scanlines);
    new DataView(idatData.buffer).setUint32(dstOff, adler, false);

    const makeChunk = (tag, payload) => {
        const out = new Uint8Array(12 + payload.byteLength);
        const view = new DataView(out.buffer);
        view.setUint32(0, payload.byteLength, false);
        for (let i = 0; i < 4; i++) out[4 + i] = tag.charCodeAt(i);
        out.set(payload, 8);
        view.setUint32(8 + payload.byteLength, crc32(out.subarray(4, 8 + payload.byteLength)), false);
        return out;
    };

    const ihdr = new Uint8Array(13);
    const ihdrView = new DataView(ihdr.buffer);
    ihdrView.setUint32(0, width, false);
    ihdrView.setUint32(4, height, false);
    ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;

    const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const cIhdr = makeChunk("IHDR", ihdr);
    const cIdat = makeChunk("IDAT", idatData);
    const cIend = makeChunk("IEND", new Uint8Array(0));
    const total = new Uint8Array(sig.byteLength + cIhdr.byteLength + cIdat.byteLength + cIend.byteLength);
    let p = 0;
    for (const part of [sig, cIhdr, cIdat, cIend]) {
        total.set(part, p);
        p += part.byteLength;
    }
    return total;
}

function parsePixelTextureImage(rawImage) {
    const tokens = decodeXmlEntities(rawImage ?? "0 0 0").trim().split(/[\s,]+/).filter(Boolean);
    if (tokens.length < 3) return null;
    const parseToken = (tok) => (/^0x/i.test(tok) ? Number.parseInt(tok, 16) : Number.parseInt(tok, 10)) >>> 0;
    const width = parseToken(tokens[0]);
    const height = parseToken(tokens[1]);
    const components = parseToken(tokens[2]);
    if (width < 1 || height < 1 || components < 1 || components > 4) return null;
    if (width > 4096 || height > 4096) throw new TypeError(`PixelTexture: dimensions ${width}x${height} exceed 4096 cap`);
    const rgba = new Uint8Array(width * height * 4);
    for (let row = 0; row < height; row++) {
        // X3D SFImage stores rows bottom-to-top; flip vertically to top-left origin.
        const dstRow = height - 1 - row;
        for (let col = 0; col < width; col++) {
            const val = parseToken(tokens[3 + row * width + col] ?? "0");
            const dstIdx = (dstRow * width + col) * 4;
            if (components === 1) {
                const l = val & 0xff;
                rgba[dstIdx] = l; rgba[dstIdx + 1] = l; rgba[dstIdx + 2] = l; rgba[dstIdx + 3] = 255;
            } else if (components === 2) {
                const l = (val >>> 8) & 0xff, a = val & 0xff;
                rgba[dstIdx] = l; rgba[dstIdx + 1] = l; rgba[dstIdx + 2] = l; rgba[dstIdx + 3] = a;
            } else if (components === 3) {
                rgba[dstIdx] = (val >>> 16) & 0xff;
                rgba[dstIdx + 1] = (val >>> 8) & 0xff;
                rgba[dstIdx + 2] = val & 0xff;
                rgba[dstIdx + 3] = 255;
            } else {
                rgba[dstIdx] = (val >>> 24) & 0xff;
                rgba[dstIdx + 1] = (val >>> 16) & 0xff;
                rgba[dstIdx + 2] = (val >>> 8) & 0xff;
                rgba[dstIdx + 3] = val & 0xff;
            }
        }
    }
    return { width, height, hasAlpha: components === 2 || components === 4, pngBytes: encodeUncompressedPng(width, height, rgba) };
}

function buildConeMesh({ bottomRadius = 1, height = 2, bottom = true, side = true, radialSegments = 32 }) {
    const pos = [], norm = [], uv = [], indices = [];
    const halfH = height / 2;
    const slope = bottomRadius / Math.max(1e-6, height);
    const invLen = 1 / Math.hypot(1, slope);

    if (side) {
        const baseStart = pos.length / 3;
        for (let i = 0; i <= radialSegments; i++) {
            const u = i / radialSegments;
            const theta = u * Math.PI * 2;
            const sinT = Math.sin(theta), cosT = Math.cos(theta);
            // Bottom ring vertex
            pos.push(bottomRadius * sinT, -halfH, bottomRadius * cosT);
            norm.push(sinT * invLen, slope * invLen, cosT * invLen);
            uv.push(u, 1);
            // Apex vertex per segment for clean seam UVs & normals
            const midTheta = (i + 0.5) / radialSegments * Math.PI * 2;
            pos.push(0, halfH, 0);
            norm.push(Math.sin(midTheta) * invLen, slope * invLen, Math.cos(midTheta) * invLen);
            uv.push((i + 0.5) / radialSegments, 0);
        }
        for (let i = 0; i < radialSegments; i++) {
            const b0 = baseStart + i * 2;
            const apex = b0 + 1;
            const b1 = baseStart + (i + 1) * 2;
            indices.push(b0, b1, apex);
        }
    }
    if (bottom) {
        const centerIdx = pos.length / 3;
        pos.push(0, -halfH, 0);
        norm.push(0, -1, 0);
        uv.push(0.5, 0.5);
        for (let i = 0; i <= radialSegments; i++) {
            const theta = (i / radialSegments) * Math.PI * 2;
            const sinT = Math.sin(theta), cosT = Math.cos(theta);
            pos.push(bottomRadius * sinT, -halfH, bottomRadius * cosT);
            norm.push(0, -1, 0);
            uv.push(0.5 + 0.5 * sinT, 0.5 + 0.5 * cosT);
        }
        for (let i = 0; i < radialSegments; i++) {
            indices.push(centerIdx, centerIdx + 1 + i + 1, centerIdx + 1 + i);
        }
    }
    return {
        type: "mesh",
        attributes: {
            POSITION: new Float32Array(pos),
            NORMAL: new Float32Array(norm),
            TEXCOORD_0: new Float32Array(uv),
        },
        indices: new Uint16Array(indices),
        mode: 4,
        dynamic: false,
    };
}

function buildOpenOrCustomCylinderMesh({ radius = 1, height = 2, bottom = true, top = true, side = true, radialSegments = 32 }) {
    const pos = [], norm = [], uv = [], indices = [];
    const halfH = height / 2;
    if (side) {
        const start = pos.length / 3;
        for (let i = 0; i <= radialSegments; i++) {
            const u = i / radialSegments;
            const theta = u * Math.PI * 2;
            const sinT = Math.sin(theta), cosT = Math.cos(theta);
            pos.push(radius * sinT, halfH, radius * cosT);
            norm.push(sinT, 0, cosT);
            uv.push(u, 0);
            pos.push(radius * sinT, -halfH, radius * cosT);
            norm.push(sinT, 0, cosT);
            uv.push(u, 1);
        }
        for (let i = 0; i < radialSegments; i++) {
            const t0 = start + i * 2, b0 = t0 + 1, t1 = t0 + 2, b1 = t0 + 3;
            indices.push(t0, b0, b1, t0, b1, t1);
        }
    }
    if (top) {
        const c = pos.length / 3;
        pos.push(0, halfH, 0); norm.push(0, 1, 0); uv.push(0.5, 0.5);
        for (let i = 0; i <= radialSegments; i++) {
            const theta = (i / radialSegments) * Math.PI * 2;
            const sinT = Math.sin(theta), cosT = Math.cos(theta);
            pos.push(radius * sinT, halfH, radius * cosT);
            norm.push(0, 1, 0);
            uv.push(0.5 + 0.5 * sinT, 0.5 - 0.5 * cosT);
        }
        for (let i = 0; i < radialSegments; i++) indices.push(c, c + 1 + i, c + 1 + i + 1);
    }
    if (bottom) {
        const c = pos.length / 3;
        pos.push(0, -halfH, 0); norm.push(0, -1, 0); uv.push(0.5, 0.5);
        for (let i = 0; i <= radialSegments; i++) {
            const theta = (i / radialSegments) * Math.PI * 2;
            const sinT = Math.sin(theta), cosT = Math.cos(theta);
            pos.push(radius * sinT, -halfH, radius * cosT);
            norm.push(0, -1, 0);
            uv.push(0.5 + 0.5 * sinT, 0.5 + 0.5 * cosT);
        }
        for (let i = 0; i < radialSegments; i++) indices.push(c, c + 1 + i + 1, c + 1 + i);
    }
    return {
        type: "mesh",
        attributes: {
            POSITION: new Float32Array(pos),
            NORMAL: new Float32Array(norm),
            TEXCOORD_0: new Float32Array(uv),
        },
        indices: new Uint16Array(indices),
        mode: 4,
        dynamic: false,
    };
}

function buildElevationGridMesh(attrs) {
    const heights = attrs.height !== undefined ? parseNumbers(attrs.height) : [];
    const xDim = attrs.xDimension !== undefined ? Number.parseInt(attrs.xDimension, 10) : 2;
    const zDim = attrs.zDimension !== undefined ? Number.parseInt(attrs.zDimension, 10) : 2;
    const xSpacing = attrs.xSpacing !== undefined ? Number(attrs.xSpacing) : 1;
    const zSpacing = attrs.zSpacing !== undefined ? Number(attrs.zSpacing) : 1;
    const ccw = parseBoolean(attrs.ccw, true);
    if (xDim < 2 || zDim < 2 || xSpacing <= 0 || zSpacing <= 0) {
        return null;
    }
    const grid = new Float32Array(xDim * zDim);
    for (let i = 0; i < Math.min(grid.length, heights.length); i++) grid[i] = heights[i];

    // Non-indexed per-triangle vertices so faceted / nonplanar quadrilateral tessellation is razor-sharp!
    const pos = [], norm = [], uv = [];
    const pt = (ix, iz) => [ix * xSpacing, grid[iz * xDim + ix], iz * zSpacing];
    const tc = (ix, iz) => [ix / (xDim - 1), 1 - iz / (zDim - 1)];

    const emitTri = (a, ta, b, tb, c, tc2) => {
        const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
        const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
        let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
        const nl = Math.hypot(nx, ny, nz) || 1;
        nx /= nl; ny /= nl; nz /= nl;
        for (const [p, t] of [[a, ta], [b, tb], [c, tc2]]) {
            pos.push(...p);
            norm.push(nx, ny, nz);
            uv.push(...t);
        }
    };

    for (let iz = 0; iz < zDim - 1; iz++) {
        for (let ix = 0; ix < xDim - 1; ix++) {
            const p00 = pt(ix, iz), p10 = pt(ix + 1, iz), p01 = pt(ix, iz + 1), p11 = pt(ix + 1, iz + 1);
            const t00 = tc(ix, iz), t10 = tc(ix + 1, iz), t01 = tc(ix, iz + 1), t11 = tc(ix + 1, iz + 1);
            if (ccw) {
                emitTri(p00, t00, p01, t01, p11, t11);
                emitTri(p00, t00, p11, t11, p10, t10);
            } else {
                emitTri(p00, t00, p11, t11, p01, t01);
                emitTri(p00, t00, p10, t10, p11, t11);
            }
        }
    }
    return {
        type: "mesh",
        attributes: {
            POSITION: new Float32Array(pos),
            NORMAL: new Float32Array(norm),
            TEXCOORD_0: new Float32Array(uv),
        },
        mode: 4,
        dynamic: false,
    };
}

function buildIndexedFaceSetMesh(node) {
    const coordNode = node.children.find((c) => c.type === "Coordinate");
    if (!coordNode) return null;
    const pts = parseNumbers(coordNode.attrs.point ?? "");
    if (pts.length < 9) return null;
    const coordIndex = parseIntegers(node.attrs.coordIndex ?? "");
    if (!coordIndex.length) return null;
    const colorNode = node.children.find((c) => c.type === "Color" || c.type === "ColorRGBA");
    const colorStride = colorNode?.type === "ColorRGBA" ? 4 : 3;
    const colors = colorNode ? parseNumbers(colorNode.attrs.color ?? "") : null;
    const colorIndex = node.attrs.colorIndex !== undefined ? parseIntegers(node.attrs.colorIndex) : null;
    const colorPerVertex = parseBoolean(node.attrs.colorPerVertex, true);
    const texCoordNode = node.children.find((c) => c.type === "TextureCoordinate");
    const texCoords = texCoordNode ? parseNumbers(texCoordNode.attrs.point ?? "") : null;
    const texCoordIndex = node.attrs.texCoordIndex !== undefined ? parseIntegers(node.attrs.texCoordIndex) : null;
    const ccw = parseBoolean(node.attrs.ccw, true);

    // Compute bounding box for X3D default planar UV mapping when TextureCoordinate is omitted.
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (let i = 0; i + 2 < pts.length; i += 3) {
        minX = Math.min(minX, pts[i]); maxX = Math.max(maxX, pts[i]);
        minY = Math.min(minY, pts[i + 1]); maxY = Math.max(maxY, pts[i + 1]);
        minZ = Math.min(minZ, pts[i + 2]); maxZ = Math.max(maxZ, pts[i + 2]);
    }
    const extents = [
        { axis: 0, size: maxX - minX, min: minX },
        { axis: 1, size: maxY - minY, min: minY },
        { axis: 2, size: maxZ - minZ, min: minZ },
    ].sort((a, b) => b.size - a.size);
    const sAxis = extents[0], tAxis = extents[1];
    const sDenom = Math.max(1e-6, sAxis.size);

    // Split coordIndex (and optional colorIndex / texCoordIndex) into polygons across -1 delimiters.
    const pos = [], norm = [], uv = [], col = [];
    let polyVerts = [], polyColorIndices = [], polyTexIndices = [], polyNumber = 0;

    const flushPolygon = () => {
        if (polyVerts.length >= 3) {
            // Drop duplicate closing vertex if polygon repeats v0 at end (e.g., '0 1 2 3 0 -1' in ColorPerVertexExamples.x3d!)
            let n = polyVerts.length;
            if (n > 3 && polyVerts[n - 1] === polyVerts[0]) n -= 1;
            for (let k = 1; k < n - 1; k++) {
                const triCorners = ccw ? [0, k, k + 1] : [0, k + 1, k];
                const pCorners = triCorners.map((ci) => {
                    const vi = polyVerts[ci];
                    return [pts[vi * 3], pts[vi * 3 + 1], pts[vi * 3 + 2]];
                });
                const ux = pCorners[1][0] - pCorners[0][0], uy = pCorners[1][1] - pCorners[0][1], uz = pCorners[1][2] - pCorners[0][2];
                const vx = pCorners[2][0] - pCorners[0][0], vy = pCorners[2][1] - pCorners[0][1], vz = pCorners[2][2] - pCorners[0][2];
                let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
                const nl = Math.hypot(nx, ny, nz) || 1;
                nx /= nl; ny /= nl; nz /= nl;

                for (let cPos = 0; cPos < 3; cPos++) {
                    const ci = triCorners[cPos];
                    const vi = polyVerts[ci];
                    const p = pCorners[cPos];
                    pos.push(p[0], p[1], p[2]);
                    norm.push(nx, ny, nz);

                    if (texCoords && texCoords.length >= 2) {
                        const ti = polyTexIndices[ci] ?? vi;
                        uv.push(texCoords[ti * 2] ?? 0, 1 - (texCoords[ti * 2 + 1] ?? 0));
                    } else {
                        const s = (p[sAxis.axis] - sAxis.min) / sDenom;
                        const t = 1 - (p[tAxis.axis] - tAxis.min) / sDenom;
                        uv.push(s, t);
                    }

                    if (colors && colors.length >= colorStride) {
                        let colorIdx;
                        if (colorPerVertex) {
                            colorIdx = polyColorIndices[ci] !== undefined ? polyColorIndices[ci] : vi;
                        } else {
                            colorIdx = colorIndex && colorIndex[polyNumber] !== undefined ? colorIndex[polyNumber] : polyNumber;
                        }
                        for (let s = 0; s < colorStride; s++) {
                            col.push(colors[colorIdx * colorStride + s] ?? (s === 3 ? 1 : 0));
                        }
                    }
                }
            }
        }
        polyVerts = [];
        polyColorIndices = [];
        polyTexIndices = [];
        polyNumber += 1;
    };

    for (let idx = 0; idx < coordIndex.length; idx++) {
        const vi = coordIndex[idx];
        if (vi === -1) {
            flushPolygon();
        } else {
            polyVerts.push(vi);
            if (colorPerVertex && colorIndex && colorIndex[idx] !== undefined && colorIndex[idx] >= 0) {
                polyColorIndices.push(colorIndex[idx]);
            } else {
                polyColorIndices.push(vi);
            }
            if (texCoordIndex && texCoordIndex[idx] !== undefined && texCoordIndex[idx] >= 0) {
                polyTexIndices.push(texCoordIndex[idx]);
            } else {
                polyTexIndices.push(vi);
            }
        }
    }
    if (polyVerts.length > 0) flushPolygon();
    if (pos.length < 9) return null;

    const attributes = {
        POSITION: new Float32Array(pos),
        NORMAL: new Float32Array(norm),
        TEXCOORD_0: new Float32Array(uv),
    };
    if (col.length > 0) attributes.COLOR_0 = new Float32Array(col);
    return { type: "mesh", attributes, mode: 4, dynamic: false, hasVertexColors: col.length > 0 };
}

function buildIndexedLineSetMesh(node) {
    const coordNode = node.children.find((c) => c.type === "Coordinate");
    if (!coordNode) return null;
    const pts = parseNumbers(coordNode.attrs.point ?? "");
    const coordIndex = parseIntegers(node.attrs.coordIndex ?? "");
    if (pts.length < 6 || !coordIndex.length) return null;
    const colorNode = node.children.find((c) => c.type === "Color" || c.type === "ColorRGBA");
    const colorStride = colorNode?.type === "ColorRGBA" ? 4 : 3;
    const colors = colorNode ? parseNumbers(colorNode.attrs.color ?? "") : null;
    const colorIndex = node.attrs.colorIndex !== undefined ? parseIntegers(node.attrs.colorIndex) : null;
    const colorPerVertex = parseBoolean(node.attrs.colorPerVertex, true);

    const pos = [], col = [];
    let polyVerts = [], polyColors = [], polyNumber = 0;

    const flushPolyline = () => {
        for (let k = 0; k + 1 < polyVerts.length; k++) {
            for (const endIdx of [k, k + 1]) {
                const vi = polyVerts[endIdx];
                pos.push(pts[vi * 3] ?? 0, pts[vi * 3 + 1] ?? 0, pts[vi * 3 + 2] ?? 0);
                if (colors && colors.length >= colorStride) {
                    const ci = colorPerVertex
                        ? (polyColors[endIdx] ?? vi)
                        : (colorIndex && colorIndex[polyNumber] !== undefined ? colorIndex[polyNumber] : polyNumber);
                    for (let s = 0; s < colorStride; s++) {
                        col.push(colors[ci * colorStride + s] ?? (s === 3 ? 1 : 1));
                    }
                }
            }
        }
        polyVerts = [];
        polyColors = [];
        polyNumber += 1;
    };

    for (let idx = 0; idx < coordIndex.length; idx++) {
        const vi = coordIndex[idx];
        if (vi === -1) flushPolyline();
        else {
            polyVerts.push(vi);
            polyColors.push(colorPerVertex && colorIndex && colorIndex[idx] !== undefined && colorIndex[idx] >= 0 ? colorIndex[idx] : vi);
        }
    }
    if (polyVerts.length > 0) flushPolyline();
    if (pos.length < 6) return null;

    const attributes = { POSITION: new Float32Array(pos) };
    if (col.length > 0) attributes.COLOR_0 = new Float32Array(col);
    return { type: "mesh", attributes, mode: 1, dynamic: false, hasVertexColors: col.length > 0 };
}

function buildTriangleSetMesh(node) {
    const coordNode = node.children.find((c) => c.type === "Coordinate");
    if (!coordNode) return null;
    const pts = parseNumbers(coordNode.attrs.point ?? "");
    const triVertCount = Math.floor(pts.length / 9) * 3;
    if (triVertCount < 3) return null;
    const ccw = parseBoolean(node.attrs.ccw, true);
    const colorNode = node.children.find((c) => c.type === "Color" || c.type === "ColorRGBA");
    const colorStride = colorNode?.type === "ColorRGBA" ? 4 : 3;
    const colors = colorNode ? parseNumbers(colorNode.attrs.color ?? "") : null;

    const pos = [], norm = [], col = [];
    for (let t = 0; t < triVertCount; t += 3) {
        const order = ccw ? [t, t + 1, t + 2] : [t, t + 2, t + 1];
        const p = order.map((vi) => [pts[vi * 3], pts[vi * 3 + 1], pts[vi * 3 + 2]]);
        const ux = p[1][0] - p[0][0], uy = p[1][1] - p[0][1], uz = p[1][2] - p[0][2];
        const vx = p[2][0] - p[0][0], vy = p[2][1] - p[0][1], vz = p[2][2] - p[0][2];
        let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
        const nl = Math.hypot(nx, ny, nz) || 1;
        nx /= nl; ny /= nl; nz /= nl;
        for (let k = 0; k < 3; k++) {
            const vi = order[k];
            pos.push(...p[k]);
            norm.push(nx, ny, nz);
            if (colors && colors.length >= (vi + 1) * colorStride) {
                for (let s = 0; s < colorStride; s++) col.push(colors[vi * colorStride + s]);
            }
        }
    }
    const attributes = { POSITION: new Float32Array(pos), NORMAL: new Float32Array(norm) };
    if (col.length > 0) attributes.COLOR_0 = new Float32Array(col);
    return { type: "mesh", attributes, mode: 4, dynamic: false, hasVertexColors: col.length > 0 };
}

function buildPointSetMesh(node) {
    const coordNode = node.children.find((c) => c.type === "Coordinate");
    if (!coordNode) return null;
    const pts = parseNumbers(coordNode.attrs.point ?? "");
    const count = Math.floor(pts.length / 3);
    if (count < 1) return null;
    const colorNode = node.children.find((c) => c.type === "Color" || c.type === "ColorRGBA");
    const colorStride = colorNode?.type === "ColorRGBA" ? 4 : 3;
    const colors = colorNode ? parseNumbers(colorNode.attrs.color ?? "") : null;
    const attributes = { POSITION: new Float32Array(pts.slice(0, count * 3)) };
    if (colors && colors.length >= count * colorStride) {
        attributes.COLOR_0 = new Float32Array(colors.slice(0, count * colorStride));
    }
    return { type: "mesh", attributes, mode: 0, dynamic: false, hasVertexColors: Boolean(attributes.COLOR_0) };
}

/** Converts an outside X3D JSON object (`mode: "report"`) into the shared `x3d-outside/1` AST. */
export function parseOutsideX3dJsonDocument(text) {
    let source;
    try { source = JSON.parse(text); } catch (err) { throw new TypeError(`$: invalid X3D JSON: ${err.message}`); }
    const x3d = source?.X3D;
    if (!x3d || typeof x3d !== "object") throw new TypeError("$: missing X3D root object");
    const version = String(x3d["@version"] ?? "4.0");
    const profile = String(x3d["@profile"] ?? "Interactive");
    const head = { meta: x3d.head?.meta ?? [], component: x3d.head?.component ?? [], unit: x3d.head?.unit ?? [] };
    const definitions = Object.create(null);
    const elements = [];
    const routes = [];

    function visitWrapper(wrapper, parentPath, idx) {
        if (!wrapper || typeof wrapper !== "object") return null;
        const type = Object.keys(wrapper)[0];
        const body = wrapper[type] ?? {};
        const path = `${parentPath}[${idx}].${type}`;
        if (type === "ROUTE") {
            const r = { type: "ROUTE", path, fromNode: body["@fromNode"] ?? "", fromField: body["@fromField"] ?? "", toNode: body["@toNode"] ?? "", toField: body["@toField"] ?? "" };
            routes.push(r);
            elements.push({ path, type: "ROUTE", isUse: false });
            return r;
        }
        if (body["@USE"]) {
            const useName = String(body["@USE"]);
            const target = definitions[useName];
            if (!target) throw new TypeError(`${path}.@USE: unknown DEF ${JSON.stringify(useName)}`);
            elements.push({ path, type, isUse: true, use: useName, targetPath: target.path });
            return { ...target, use: useName, path };
        }
        const def = body["@DEF"] ? String(body["@DEF"]) : null;
        const attrs = Object.create(null);
        const children = [];
        for (const [k, v] of Object.entries(body)) {
            if (k === "@DEF") continue;
            if (k.startsWith("@")) {
                attrs[k.slice(1)] = Array.isArray(v)
                    ? (v.every((item) => typeof item === "string") ? v.map((s) => `"${s}"`).join(" ") : v.join(" "))
                    : String(v);
            } else if (k.startsWith("-")) {
                if (Array.isArray(v)) {
                    v.forEach((childWrap, ci) => {
                        const built = visitWrapper(childWrap, `${path}.${k}`, ci);
                        if (built) children.push(built);
                    });
                } else if (v && typeof v === "object") {
                    const built = visitWrapper(v, `${path}.${k}`, 0);
                    if (built) children.push(built);
                }
            }
        }
        const node = { type, id: def ? `DEF:${def}` : path, def, use: null, containerField: null, path, attrs, inlineText: "", children };
        if (def) definitions[def] = node;
        elements.push({ path, type, isUse: false, def });
        return node;
    }

    const rawChildren = x3d.Scene?.["-children"] ?? [];
    const roots = rawChildren.map((w, i) => visitWrapper(w, "$.X3D.Scene.-children", i)).filter(Boolean);
    return sealX3dValue({
        schema: "x3d-outside/1",
        encoding: "x3d-json",
        header: { version, profile, head },
        roots,
        elements,
        routes,
        definitions,
    });
}

function refusalError(path, type, reason) {
    const error = new TypeError(`X3D importer: refused: ${path}: ${reason}`);
    error.report = freezeDeep({ translated: {}, kept: [], skipped: [], refused: [{ path, type, reason }], diagnostics: [] });
    return error;
}

/**
 * Translates an `x3d-outside/1` AST into a canonical `scene-layer/0` layer and complete load report.
 */
export async function outsideDocumentToLayer(document, {
    name = "world",
    sourceUri = null,
    resolve = null,
    signal = null,
    mode = "report",
} = {}) {
    if (!document || document.schema !== "x3d-outside/1") {
        throw new TypeError("X3D importer: expected an x3d-outside/1 document");
    }
    signal?.throwIfAborted();
    const entities = [];
    const geometries = {};
    const materials = {};
    const textures = {};
    const images = {};
    const report = { translated: {}, kept: [], skipped: [], refused: [], claimed: [], diagnostics: [] };
    const eventGraph = { nodes: [], routes: [] };
    const audioClips = [];

    const counted = (type, n = 1) => { if (n > 0) report.translated[type] = (report.translated[type] ?? 0) + n; };
    const keep = (path, type, reason) => {
        if (mode === "strict") throw new TypeError(`${path}: ${reason} (mode "report" keeps it)`);
        report.kept.push({ path, type, reason });
    };
    const refuseNode = (path, type, reason) => {
        if (mode === "strict") throw refusalError(path, type, reason);
        report.refused.push({ path, type, reason });
    };

    const layer = {
        schema: "scene-layer/0",
        name,
        kind: "content",
        visible: true,
        placement: IDENTITY(),
        source: { uri: sourceUri, format: document.encoding, header: document.header },
        info: null,
        navigation: null,
        environment: { background: null, color: null, intensity: null, image: null },
    };

    // Count multi-instance placements so DEF/USE shared subtrees get unique entity IDs (`DEF:Name#instance`).
    const placedCounts = new Map();
    let totalPlacements = 0;
    const countPlacements = (node) => {
        if (!node || node.type === "ROUTE") return;
        if (++totalPlacements > PLACEMENT_LIMIT) throw new TypeError("X3D importer: placement instance limit exceeded");
        const canonical = node.target ?? node;
        placedCounts.set(canonical, (placedCounts.get(canonical) ?? 0) + 1);
        for (const child of node.children ?? []) countPlacements(child);
    };
    for (const r of document.roots) countPlacements(r);

    const idOf = (node, instance) => {
        const canonical = node.target ?? node;
        return (placedCounts.get(canonical) ?? 0) > 1 ? `${canonical.id}#${instance}` : canonical.id;
    };

    const makeEntity = (node, instance, parent, { transform = IDENTITY(), components = {}, extras = {}, id = idOf(node, instance) } = {}) => {
        const made = {
            id,
            name: node.def ?? null,
            parent,
            transform,
            components,
            source: { path: node.path, type: node.type, def: node.def ?? null, use: node.use ?? null, instance },
            extras,
        };
        entities.push(made);
        counted(node.type);
        return made;
    };

    const addGeometry = (desc) => {
        const key = `g${Object.keys(geometries).length}`;
        geometries[key] = desc;
        return key;
    };

    const pixelTextureCache = new Map();
    const imageTextureCache = new Map();

    async function resolveAppearanceTexture(appearanceNode) {
        if (!appearanceNode) return null;
        for (const child of appearanceNode.children ?? []) {
            if (child.type === "PixelTexture") {
                counted("PixelTexture");
                const canonical = child.target ?? child;
                if (pixelTextureCache.has(canonical)) return pixelTextureCache.get(canonical);
                const parsed = parsePixelTextureImage(child.attrs.image);
                if (!parsed) {
                    report.skipped.push({ path: child.path, type: "PixelTexture", reason: "empty 0x0 PixelTexture" });
                    pixelTextureCache.set(canonical, null);
                    return null;
                }
                const imgKey = `img${Object.keys(images).length}`;
                images[imgKey] = { mimeType: "image/png", bytes: parsed.pngBytes, source: { path: child.path, type: "PixelTexture" } };
                const repeatS = parseBoolean(child.attrs.repeatS, true);
                const repeatT = parseBoolean(child.attrs.repeatT, true);
                const texKey = `tex${Object.keys(textures).length}`;
                textures[texKey] = {
                    image: imgKey,
                    sampler: {
                        magFilter: 9728, // NearestFilter for crisp X3D PixelTexture texels
                        minFilter: 9728,
                        wrapS: repeatS ? 10497 : 33071,
                        wrapT: repeatT ? 10497 : 33071,
                    },
                    source: { path: child.path, type: "PixelTexture" },
                };
                const ref = { texture: texKey, texCoord: 0, hasAlpha: parsed.hasAlpha };
                pixelTextureCache.set(canonical, ref);
                return ref;
            }
            if (child.type === "ImageTexture") {
                const urls = parseMfString(child.attrs.url ?? "");
                const candidate = urls[0] ?? "";
                if (!candidate) {
                    report.skipped.push({ path: child.path, type: "ImageTexture", reason: "empty ImageTexture url" });
                    return null;
                }
                if (typeof resolve !== "function") {
                    refuseNode(child.path, "ImageTexture", `external ImageTexture ${JSON.stringify(candidate)} requires an admitted resolve gatekeeper`);
                    return null;
                }
                let targetUri = candidate;
                if (sourceUri) {
                    try { targetUri = new URL(candidate, sourceUri).href; } catch { /* keep relative */ }
                }
                if (imageTextureCache.has(targetUri)) {
                    counted("ImageTexture");
                    return imageTextureCache.get(targetUri);
                }
                try {
                    const ans = await resolve(targetUri, { signal });
                    const bytes = ans instanceof Uint8Array ? ans : ans?.bytes ? new Uint8Array(ans.bytes) : null;
                    if (!bytes) throw new Error("resolver returned no image bytes");
                    const mimeType = ans?.mediaType ?? (bytes[0] === 0x89 ? "image/png" : bytes[0] === 0xff ? "image/jpeg" : "image/webp");
                    const imgKey = `img${Object.keys(images).length}`;
                    images[imgKey] = { mimeType, bytes, source: { path: child.path, from: targetUri } };
                    const repeatS = parseBoolean(child.attrs.repeatS, true);
                    const repeatT = parseBoolean(child.attrs.repeatT, true);
                    const texKey = `tex${Object.keys(textures).length}`;
                    textures[texKey] = {
                        image: imgKey,
                        sampler: { magFilter: 9729, minFilter: 9987, wrapS: repeatS ? 10497 : 33071, wrapT: repeatT ? 10497 : 33071 },
                        source: { path: child.path, from: targetUri },
                    };
                    const ref = { texture: texKey, texCoord: 0, hasAlpha: false };
                    imageTextureCache.set(targetUri, ref);
                    counted("ImageTexture");
                    return ref;
                } catch (err) {
                    if (err?.name === "AbortError") throw err;
                    refuseNode(child.path, "ImageTexture", `ImageTexture ${JSON.stringify(candidate)} refused: ${err?.message ?? err}`);
                    return null;
                }
            }
            if (child.type !== "Material" && child.type !== "PhysicalMaterial" && child.type !== "TwoSidedMaterial") {
                keep(child.path, child.type, `${child.type} inside Appearance kept in extras.x3d`);
            }
        }
        return null;
    }

    async function makeMaterial(appearanceNode, { doubleSided = false, isLineOrPoint = false } = {}) {
        if (appearanceNode) counted("Appearance");
        const matNode = appearanceNode?.children?.find((c) => c.type === "Material" || c.type === "TwoSidedMaterial" || c.type === "PhysicalMaterial") ?? null;
        const texInfo = await resolveAppearanceTexture(appearanceNode);
        const texRef = texInfo ? { texture: texInfo.texture, texCoord: 0 } : null;
        const key = `m${Object.keys(materials).length}`;

        if (!matNode) {
            // X3D 3.3 section 12.2.2: Shape with no Material renders unlit (white base modulated by texture or vertex colour).
            materials[key] = {
                model: "unlit",
                baseColorFactor: [1, 1, 1, 1],
                baseColorTexture: texRef,
                alphaMode: texInfo?.hasAlpha ? "BLEND" : "OPAQUE",
                alphaCutoff: 0.5,
                doubleSided: Boolean(doubleSided),
            };
            return key;
        }

        counted(matNode.type);
        const ma = matNode.attrs ?? {};
        if (matNode.type === "PhysicalMaterial") {
            const baseColor = parseColorAttr(ma.baseColor, [1, 1, 1]);
            const transparency = clamp01(ma.transparency !== undefined ? Number(ma.transparency) : 0);
            materials[key] = {
                model: "pbr",
                colorSpace: "linear",
                baseColorFactor: [baseColor[0], baseColor[1], baseColor[2], 1 - transparency],
                metallicFactor: clamp01(ma.metallic !== undefined ? Number(ma.metallic) : 0),
                roughnessFactor: clamp01(ma.roughness !== undefined ? Number(ma.roughness) : 1),
                emissiveFactor: parseColorAttr(ma.emissiveColor, [0, 0, 0]),
                baseColorTexture: texRef,
                metallicRoughnessTexture: null,
                normalTexture: null,
                occlusionTexture: null,
                emissiveTexture: null,
                doubleSided: Boolean(doubleSided),
                alphaMode: transparency > 0 || texInfo?.hasAlpha ? "BLEND" : "OPAQUE",
                alphaCutoff: 0.5,
                source: { path: matNode.path },
            };
            return key;
        }

        const diffuseColor = isLineOrPoint && ma.diffuseColor === undefined && ma.emissiveColor !== undefined
            ? parseColorAttr(ma.emissiveColor, [1, 1, 1])
            : parseColorAttr(ma.diffuseColor, [0.8, 0.8, 0.8]);
        const emissiveColor = parseColorAttr(ma.emissiveColor, [0, 0, 0]);
        const specularColor = parseColorAttr(ma.specularColor, [0, 0, 0]);
        const ambientIntensity = clamp01(ma.ambientIntensity !== undefined ? Number(ma.ambientIntensity) : 0.2);
        const shininess = clamp01(ma.shininess !== undefined ? Number(ma.shininess) : 0.2);
        const transparency = clamp01(ma.transparency !== undefined ? Number(ma.transparency) : 0);

        materials[key] = {
            model: "classic",
            colorSpace: "linear",
            diffuseColor,
            emissiveColor,
            ambientIntensity,
            specularColor,
            shininess,
            transparency,
            baseColorTexture: texRef,
            doubleSided: Boolean(doubleSided),
        };
        return key;
    }

    const GEOM_TYPES = new Set([
        "Box", "Cylinder", "Sphere", "Cone", "Text", "ElevationGrid",
        "IndexedFaceSet", "IndexedLineSet", "TriangleSet", "IndexedTriangleSet", "PointSet",
    ]);

    async function buildShapeComponents(shapeNode) {
        const appearanceNode = shapeNode.children.find((c) => c.type === "Appearance") ?? null;
        const geomNode = shapeNode.children.find((c) => c.type !== "Appearance" && !c.type.startsWith("Metadata")) ?? null;
        for (const metaChild of shapeNode.children.filter((c) => c.type.startsWith("Metadata"))) {
            keep(metaChild.path, metaChild.type, "Metadata child on Shape preserved in extras.x3d");
        }
        if (!geomNode) {
            report.skipped.push({ path: shapeNode.path, type: "Shape", reason: "empty Shape: no geometry child" });
            return {};
        }
        if (geomNode.type === "Script") {
            refuseNode(geomNode.path, "Script", "X3D Script nodes are forbidden by security policy");
            return {};
        }
        if (!GEOM_TYPES.has(geomNode.type)) {
            keep(geomNode.path, geomNode.type, `${geomNode.type} geometry is outside M4 shape vocabulary; preserved in extras.x3d`);
            return {};
        }

        const ga = geomNode.attrs ?? {};
        for (const sub of geomNode.children ?? []) {
            if (["Coordinate", "Color", "ColorRGBA", "Normal", "TextureCoordinate", "FontStyle"].includes(sub.type)) {
                counted(sub.type);
            } else {
                keep(sub.path, sub.type, `${sub.type} inside ${geomNode.type} preserved in extras.x3d`);
            }
        }
        counted(geomNode.type);

        switch (geomNode.type) {
            case "Box": {
                const size = parseVec3Attr(ga.size, [2, 2, 2]);
                const solid = parseBoolean(ga.solid, true);
                const matKey = await makeMaterial(appearanceNode, { doubleSided: !solid });
                return { mesh: { primitives: [{ geometry: addGeometry({ type: "box", size }), material: matKey }] } };
            }
            case "Sphere": {
                const radius = ga.radius !== undefined ? Number(ga.radius) : 1;
                const solid = parseBoolean(ga.solid, true);
                const matKey = await makeMaterial(appearanceNode, { doubleSided: !solid });
                return { mesh: { primitives: [{ geometry: addGeometry({ type: "sphere", radius }), material: matKey }] } };
            }
            case "Cylinder": {
                const radius = ga.radius !== undefined ? Number(ga.radius) : 1;
                const height = ga.height !== undefined ? Number(ga.height) : 2;
                const bottom = parseBoolean(ga.bottom, true);
                const top = parseBoolean(ga.top, true);
                const side = parseBoolean(ga.side, true);
                const solid = parseBoolean(ga.solid, true);
                const matKey = await makeMaterial(appearanceNode, { doubleSided: !solid });
                const geomDesc = (bottom && top && side && solid)
                    ? { type: "cylinder", radius, height }
                    : buildOpenOrCustomCylinderMesh({ radius, height, bottom, top, side });
                return { mesh: { primitives: [{ geometry: addGeometry(geomDesc), material: matKey }] } };
            }
            case "Cone": {
                const bottomRadius = ga.bottomRadius !== undefined ? Number(ga.bottomRadius) : 1;
                const height = ga.height !== undefined ? Number(ga.height) : 2;
                const bottom = parseBoolean(ga.bottom, true);
                const side = parseBoolean(ga.side, true);
                const solid = parseBoolean(ga.solid, true);
                const matKey = await makeMaterial(appearanceNode, { doubleSided: !solid });
                const geomDesc = buildConeMesh({ bottomRadius, height, bottom, side });
                return { mesh: { primitives: [{ geometry: addGeometry(geomDesc), material: matKey }] } };
            }
            case "Text": {
                const fsNode = geomNode.children.find((c) => c.type === "FontStyle") ?? null;
                const fa = fsNode?.attrs ?? {};
                const rawStrings = ga.string !== undefined ? parseMfString(ga.string) : [];
                const size = fa.size !== undefined ? Number(fa.size) : 1;
                const rawJustify = fa.justify !== undefined ? parseMfString(fa.justify) : ["BEGIN", "FIRST"];
                const horiz = ["BEGIN", "MIDDLE", "END"].includes(rawJustify[0]) ? rawJustify[0] : "BEGIN";
                const vert = ["FIRST", "BEGIN", "MIDDLE", "END"].includes(rawJustify[1]) ? rawJustify[1] : "FIRST";
                const family = fa.family !== undefined ? parseMfString(fa.family) : ["SERIF"];
                const spacing = fa.spacing !== undefined ? Number(fa.spacing) : 1;
                // Text in scene-view.mjs uses materialFor (classic model); ensure classic material for Text.
                let matKey;
                const hasMat = appearanceNode?.children?.some((c) => c.type === "Material");
                if (hasMat) {
                    matKey = await makeMaterial(appearanceNode, { doubleSided: true });
                } else {
                    matKey = `m${Object.keys(materials).length}`;
                    materials[matKey] = {
                        model: "classic", colorSpace: "linear", diffuseColor: [0.9, 0.9, 0.9], emissiveColor: [0, 0, 0],
                        ambientIntensity: 0.2, specularColor: [0, 0, 0], shininess: 0.2, transparency: 0, baseColorTexture: null, doubleSided: true,
                    };
                    if (appearanceNode) counted("Appearance");
                }
                return { text: { string: rawStrings.length ? rawStrings : [""], size, justify: [horiz, vert], family: family.length ? family : ["SERIF"], spacing, material: matKey } };
            }
            case "ElevationGrid": {
                const solid = parseBoolean(ga.solid, true);
                const built = buildElevationGridMesh(ga);
                if (!built) {
                    report.skipped.push({ path: geomNode.path, type: "ElevationGrid", reason: "degenerate ElevationGrid dimensions" });
                    return {};
                }
                const matKey = await makeMaterial(appearanceNode, { doubleSided: !solid });
                return { mesh: { primitives: [{ geometry: addGeometry(built), material: matKey }] } };
            }
            case "IndexedFaceSet": {
                const solid = parseBoolean(ga.solid, true);
                const built = buildIndexedFaceSetMesh(geomNode);
                if (!built) {
                    report.skipped.push({ path: geomNode.path, type: "IndexedFaceSet", reason: "empty IndexedFaceSet coordinates or indices" });
                    return {};
                }
                const { hasVertexColors: _vc, ...geomDesc } = built;
                const matKey = await makeMaterial(appearanceNode, { doubleSided: !solid });
                return { mesh: { primitives: [{ geometry: addGeometry(geomDesc), material: matKey }] } };
            }
            case "IndexedLineSet": {
                const built = buildIndexedLineSetMesh(geomNode);
                if (!built) {
                    report.skipped.push({ path: geomNode.path, type: "IndexedLineSet", reason: "empty IndexedLineSet segments" });
                    return {};
                }
                const { hasVertexColors: _vc, ...geomDesc } = built;
                const matKey = await makeMaterial(appearanceNode, { doubleSided: true, isLineOrPoint: true });
                return { mesh: { primitives: [{ geometry: addGeometry(geomDesc), material: matKey }] } };
            }
            case "TriangleSet":
            case "IndexedTriangleSet": {
                const solid = parseBoolean(ga.solid, true);
                const built = buildTriangleSetMesh(geomNode);
                if (!built) {
                    report.skipped.push({ path: geomNode.path, type: geomNode.type, reason: `empty ${geomNode.type}` });
                    return {};
                }
                const { hasVertexColors: _vc, ...geomDesc } = built;
                const matKey = await makeMaterial(appearanceNode, { doubleSided: !solid });
                return { mesh: { primitives: [{ geometry: addGeometry(geomDesc), material: matKey }] } };
            }
            case "PointSet": {
                const built = buildPointSetMesh(geomNode);
                if (!built) {
                    report.skipped.push({ path: geomNode.path, type: "PointSet", reason: "empty PointSet" });
                    return {};
                }
                const { hasVertexColors: _vc, ...geomDesc } = built;
                const matKey = await makeMaterial(appearanceNode, { doubleSided: true, isLineOrPoint: true });
                return { mesh: { primitives: [{ geometry: addGeometry(geomDesc), material: matKey }] } };
            }
            default:
                return {};
        }
    }

    async function visit(node, parent, instance) {
        signal?.throwIfAborted();
        if (!node) return;
        if (node.type === "ROUTE") {
            const routeEntry = {
                path: node.path,
                fromNode: node.fromNode,
                fromField: node.fromField,
                toNode: node.toNode,
                toField: node.toField,
            };
            eventGraph.routes.push(routeEntry);
            keep(node.path, "ROUTE", `M5 event ROUTE (${node.fromNode}.${node.fromField} -> ${node.toNode}.${node.toField}) preserved in layer.extras.x3d`);
            return;
        }
        if (node.type === "Script") {
            refuseNode(node.path, "Script", "X3D Script execution is forbidden by engine security policy");
            return;
        }
        if (node.type === "ExternProtoDeclare") {
            refuseNode(node.path, "ExternProtoDeclare", "X3D ExternProtoDeclare external prototype loading is refused by admission policy");
            return;
        }
        if (node.type === "ProtoDeclare" || node.type === "ProtoInstance") {
            keep(node.path, node.type, `${node.type} prototype expansion is outside M4 vocabulary; preserved in extras.x3d`);
            return;
        }
        if (node.type === "AudioClip" || node.type === "Sound") {
            if (node.type === "AudioClip") {
                const urls = parseMfString(node.attrs?.url ?? "");
                const firstUrl = urls[0] ?? null;
                if (firstUrl && typeof resolve !== "function") {
                    refuseNode(node.path, "AudioClip", `external audio URI ${JSON.stringify(firstUrl)} requires caller resolve admission`);
                } else if (firstUrl) {
                    try {
                        const resolved = await resolve({ uri: firstUrl, type: "audio", path: node.path });
                        if (resolved && resolved.admitted !== false) {
                            const emitterId = `emit-${node.def ?? `clip-${audioClips.length}`}`.replace(/[^A-Za-z0-9._:#/-]/g, "-");
                            audioClips.push({
                                def: node.def ?? null,
                                emitterId,
                                uri: firstUrl,
                                loop: parseBoolean(node.attrs?.loop, false),
                                pitch: Number(node.attrs?.pitch ?? 1.0) || 1.0,
                                admitted: resolved,
                            });
                            counted("AudioClip");
                        } else {
                            refuseNode(node.path, "AudioClip", resolved?.reason ?? "unadmitted audio URI");
                        }
                    } catch (err) {
                        refuseNode(node.path, "AudioClip", err?.message ?? "audio URI admission refused");
                    }
                } else {
                    keep(node.path, "AudioClip", "AudioClip without url preserved in report");
                }
                return;
            }
            for (let i = 0; i < (node.children?.length ?? 0); i++) await visit(node.children[i], parent, `${instance}/${i}`);
            keep(node.path, "Sound", "X3D Sound node inspected for AudioClip lowering");
            return;
        }
        if (M5_INERT_EVENT_NODES.has(node.type)) {
            const sensorAttrs = node.attrs ?? {};
            let targetEntityId = null;
            if (node.type === "TouchSensor" || node.type === "CylinderSensor" || node.type === "PlaneSensor" || node.type === "SphereSensor" || node.type === "VisibilitySensor") {
                const sensorMap = {
                    TouchSensor: { type: "touch", enabled: parseBoolean(sensorAttrs.enabled, true) },
                    VisibilitySensor: {
                        type: "visibility",
                        center: parseVec3Attr(sensorAttrs.center, [0, 0, 0]),
                        size: parseVec3Attr(sensorAttrs.size, [0, 0, 0]).map((v) => Math.max(0, v)),
                        enabled: parseBoolean(sensorAttrs.enabled, true),
                    },
                    CylinderSensor: {
                        type: "cylinder-drag",
                        enabled: parseBoolean(sensorAttrs.enabled, true),
                        minAngle: sensorAttrs.minAngle !== undefined ? Number(sensorAttrs.minAngle) : -Math.PI,
                        maxAngle: sensorAttrs.maxAngle !== undefined ? Number(sensorAttrs.maxAngle) : Math.PI,
                    },
                    PlaneSensor: {
                        type: "plane-drag",
                        enabled: parseBoolean(sensorAttrs.enabled, true),
                    },
                    SphereSensor: {
                        type: "sphere-drag",
                        enabled: parseBoolean(sensorAttrs.enabled, true),
                    },
                };
                const madeSensor = makeEntity(node, instance, parent, { components: { sensor: sensorMap[node.type] } });
                targetEntityId = madeSensor.id;
            }
            eventGraph.nodes.push({ path: node.path, type: node.type, def: node.def ?? null, attrs: { ...sensorAttrs }, targetEntityId });
            keep(node.path, node.type, `M5 interactive/animation node ${node.type} lowered to layer.logic and preserved in layer.extras.x3d`);
            return;
        }

        const a = node.attrs ?? {};
        switch (node.type) {
            case "Transform": {
                const made = makeEntity(node, instance, parent, { transform: computeX3dTransform(a) });
                for (let i = 0; i < node.children.length; i++) await visit(node.children[i], made.id, `${instance}/${i}`);
                break;
            }
            case "Group":
            case "StaticGroup":
            case "Collision": {
                const made = makeEntity(node, instance, parent);
                for (let i = 0; i < node.children.length; i++) await visit(node.children[i], made.id, `${instance}/${i}`);
                break;
            }
            case "Switch": {
                const whichChoice = a.whichChoice !== undefined ? Number.parseInt(a.whichChoice, 10) : -1;
                const made = makeEntity(node, instance, parent, { extras: { x3d: { whichChoice } } });
                for (let i = 0; i < node.children.length; i++) {
                    if (i === whichChoice) await visit(node.children[i], made.id, `${instance}/${i}`);
                    else report.skipped.push({ path: node.children[i].path, type: node.children[i].type, reason: `inactive Switch choice ${i} (whichChoice=${whichChoice})` });
                }
                break;
            }
            case "LOD": {
                const made = makeEntity(node, instance, parent);
                for (let i = 0; i < node.children.length; i++) {
                    if (i === 0) await visit(node.children[i], made.id, `${instance}/${i}`);
                    else keep(node.children[i].path, node.children[i].type, `LOD level ${i} kept in extras`);
                }
                break;
            }
            case "Billboard": {
                const rawAxis = parseVec3Attr(a.axisOfRotation, [0, 1, 0]);
                const len = Math.hypot(rawAxis[0], rawAxis[1], rawAxis[2]);
                const axis = len < 1e-9 ? null : [rawAxis[0] / len, rawAxis[1] / len, rawAxis[2] / len];
                const made = makeEntity(node, instance, parent, { components: { billboard: { axis } } });
                for (let i = 0; i < node.children.length; i++) await visit(node.children[i], made.id, `${instance}/${i}`);
                break;
            }
            case "Anchor": {
                const urls = parseMfString(a.url ?? "");
                const params = parseMfString(a.parameter ?? "");
                const description = decodeXmlEntities(a.description ?? "");
                const made = makeEntity(node, instance, parent, { components: { link: { url: urls, parameter: params, description, metadata: null } } });
                for (let i = 0; i < node.children.length; i++) {
                    if (node.children[i].type.startsWith("Metadata")) {
                        counted(node.children[i].type);
                    } else {
                        await visit(node.children[i], made.id, `${instance}/${i}`);
                    }
                }
                break;
            }
            case "Inline": {
                const loadFlag = parseBoolean(a.load, true);
                const urls = parseMfString(a.url ?? "");
                const uri = urls[0] ?? "";
                if (!loadFlag || !uri) {
                    report.skipped.push({ path: node.path, type: "Inline", reason: !loadFlag ? "Inline load=false" : "empty Inline url" });
                    break;
                }
                const lower = uri.split(/[?#]/)[0].toLowerCase();
                const mediaType = lower.endsWith(".glb") ? "model/gltf-binary"
                    : lower.endsWith(".gltf") ? "model/gltf+json"
                    : (lower.endsWith(".x3d") || lower.endsWith(".x3dv") || lower.endsWith(".wrl")) ? "model/x3d+xml"
                    : lower.endsWith(".json") ? "model/x3d+json" : null;
                makeEntity(node, instance, parent, { components: { include: { uri, mediaType } } });
                break;
            }
            case "Shape": {
                const components = await buildShapeComponents(node);
                makeEntity(node, instance, parent, { components });
                break;
            }
            case "Viewpoint": {
                const arrival = !entities.some((e) => e.components.camera);
                const position = parseVec3Attr(a.position, [0, 0, 10]);
                const orientation = parseRotAttr(a.orientation, [0, 0, 1, 0]);
                const rawFov = a.fieldOfView !== undefined ? Number(a.fieldOfView) : Math.PI / 4;
                const yfov = rawFov > 0 && rawFov < Math.PI ? rawFov : Math.PI / 4;
                const centerOfRotation = parseVec3Attr(a.centerOfRotation, [0, 0, 0]);
                const description = decodeXmlEntities(a.description ?? "");
                makeEntity(node, instance, parent, {
                    transform: { translation: position, rotation: axisAngleToQuat(orientation), scale: [1, 1, 1] },
                    components: { camera: { type: "perspective", yfov, znear: 0.1, zfar: 1000, description, ...(arrival ? { arrival: true } : {}) } },
                    extras: { x3d: { centerOfRotation } },
                });
                break;
            }
            case "ProximitySensor": {
                const center = parseVec3Attr(a.center, [0, 0, 0]);
                const size = parseVec3Attr(a.size, [0, 0, 0]).map((v) => Math.max(0, v));
                const enabled = parseBoolean(a.enabled, true);
                makeEntity(node, instance, parent, { components: { sensor: { type: "proximity", center, size, enabled } } });
                break;
            }
            case "DirectionalLight": {
                const on = parseBoolean(a.on, true);
                const color = parseColorAttr(a.color, [1, 1, 1]);
                const intensity = on ? clamp01(a.intensity !== undefined ? Number(a.intensity) : 1) : 0;
                const ambientIntensity = on ? clamp01(a.ambientIntensity !== undefined ? Number(a.ambientIntensity) : 0) : 0;
                const rawDir = parseVec3Attr(a.direction, [0, 0, -1]);
                const dLen = Math.hypot(...rawDir) || 1;
                const direction = [rawDir[0] / dLen, rawDir[1] / dLen, rawDir[2] / dLen];
                const isGlobal = parseBoolean(a.global, parent === null);
                makeEntity(node, instance, parent, {
                    components: {
                        light: {
                            type: "directional",
                            color,
                            intensity,
                            direction,
                            ambientIntensity,
                            scope: isGlobal || parent !== null ? "global" : "subtree",
                        },
                    },
                });
                break;
            }
            case "PointLight": {
                const on = parseBoolean(a.on, true);
                const color = parseColorAttr(a.color, [1, 1, 1]);
                const intensity = on ? Math.max(0, a.intensity !== undefined ? Number(a.intensity) : 1) : 0;
                const ambientIntensity = on ? clamp01(a.ambientIntensity !== undefined ? Number(a.ambientIntensity) : 0) : 0;
                const location = parseVec3Attr(a.location, [0, 0, 0]);
                const radius = a.radius !== undefined ? Math.max(0, Number(a.radius)) : 100;
                makeEntity(node, instance, parent, {
                    transform: { translation: location, rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
                    components: {
                        light: {
                            type: "point",
                            color,
                            intensity,
                            direction: [0, 0, -1],
                            range: radius,
                            spot: null,
                            ambientIntensity,
                            scope: "global",
                        },
                    },
                });
                break;
            }
            case "SpotLight": {
                const on = parseBoolean(a.on, true);
                const color = parseColorAttr(a.color, [1, 1, 1]);
                const intensity = on ? Math.max(0, a.intensity !== undefined ? Number(a.intensity) : 1) : 0;
                const ambientIntensity = on ? clamp01(a.ambientIntensity !== undefined ? Number(a.ambientIntensity) : 0) : 0;
                const location = parseVec3Attr(a.location, [0, 0, 0]);
                const rawDir = parseVec3Attr(a.direction, [0, 0, -1]);
                const dLen = Math.hypot(...rawDir) || 1;
                const direction = [rawDir[0] / dLen, rawDir[1] / dLen, rawDir[2] / dLen];
                const radius = a.radius !== undefined ? Math.max(0, Number(a.radius)) : 100;
                const outerConeAngle = a.cutOffAngle !== undefined ? Number(a.cutOffAngle) : Math.PI / 4;
                const innerConeAngle = Math.min(outerConeAngle, a.beamWidth !== undefined ? Number(a.beamWidth) : outerConeAngle * 0.75);
                makeEntity(node, instance, parent, {
                    transform: { translation: location, rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
                    components: {
                        light: {
                            type: "spot",
                            color,
                            intensity,
                            direction,
                            range: radius,
                            spot: { innerConeAngle, outerConeAngle },
                            ambientIntensity,
                            scope: "global",
                        },
                    },
                });
                break;
            }
            case "Background": {
                if (layer.environment.background) {
                    keep(node.path, "Background", "additional Background node kept; first Background owns layer skyColor");
                } else {
                    const nums = a.skyColor !== undefined ? parseNumbers(a.skyColor) : [0, 0, 0];
                    layer.environment.background = { skyColor: [clamp01(nums[0] ?? 0), clamp01(nums[1] ?? 0), clamp01(nums[2] ?? 0)] };
                    counted("Background");
                }
                break;
            }
            case "EnvironmentLight": {
                if (layer.environment.color) {
                    keep(node.path, "EnvironmentLight", "additional EnvironmentLight kept in report");
                } else {
                    layer.environment.color = parseColorAttr(a.color, [1, 1, 1]);
                    layer.environment.intensity = clamp01(a.ambientIntensity !== undefined ? Number(a.ambientIntensity) : 0);
                    counted("EnvironmentLight");
                }
                break;
            }
            case "NavigationInfo": {
                if (layer.navigation) {
                    keep(node.path, "NavigationInfo", "only the first NavigationInfo sets layer.navigation; secondary NavigationInfo kept");
                } else {
                    const rawModes = a.type !== undefined ? parseMfString(a.type).map((s) => s.toUpperCase()) : ["EXAMINE", "ANY"];
                    const filteredModes = rawModes.filter((m) => ALLOWED_NAV_MODES.has(m));
                    const modes = filteredModes.length > 0 ? filteredModes : ["ANY"];
                    if (rawModes.some((m) => !ALLOWED_NAV_MODES.has(m))) {
                        keep(`${node.path}.type`, "field", `NavigationInfo modes ${JSON.stringify(rawModes)} mapped to Scene modes ${JSON.stringify(modes)}`);
                    }
                    const avatarRaw = a.avatarSize !== undefined ? parseNumbers(a.avatarSize) : [0.25, 1.6, 0.75];
                    const avatarSize = [Math.max(0, avatarRaw[0] ?? 0.25), Math.max(0, avatarRaw[1] ?? 1.6), Math.max(0, avatarRaw[2] ?? 0.75)];
                    const speed = a.speed !== undefined ? Math.max(0, Number(a.speed)) : 1;
                    const headlight = parseBoolean(a.headlight, true);
                    layer.navigation = { modes, speed, avatarSize, headlight };
                    counted("NavigationInfo");
                }
                break;
            }
            case "WorldInfo": {
                if (layer.info) {
                    keep(node.path, "WorldInfo", "secondary WorldInfo kept in report");
                } else {
                    const title = decodeXmlEntities(a.title ?? "");
                    const notes = a.info !== undefined ? parseMfString(a.info) : [];
                    layer.info = { title, notes };
                    counted("WorldInfo");
                }
                break;
            }
            default: {
                keep(node.path, node.type, `unsupported X3D node ${node.type} preserved in extras.x3d`);
                break;
            }
        }
    }

    for (let i = 0; i < document.roots.length; i++) {
        await visit(document.roots[i], null, `${i}`);
    }

    // X3D 3.3 section 23.3: when a world omits NavigationInfo, X3D's default navigation turns headlight ON.
    if (!layer.navigation) {
        layer.navigation = { modes: ["EXAMINE", "ANY"], speed: 1, avatarSize: [0.25, 1.6, 0.75], headlight: true };
    }

    const x3dExtras = {};
    if (eventGraph.nodes.length > 0 || eventGraph.routes.length > 0) {
        x3dExtras.eventGraph = eventGraph;
    }
    const loweredLogic = lowerX3dEventGraphToSceneLogic({
        layerName: name,
        layerRole: "world",
        eventGraph,
        entities,
        audioClips,
    });
    const loweredAudio = audioClips.length > 0
        ? {
            schema: "scene-audio/1",
            layerName: name,
            sources: audioClips.map((c) => ({ emitterId: c.emitterId, uri: c.uri, loop: c.loop, pitchRate: c.pitch, digestSRI: c.admitted?.digestSRI ?? null })),
        }
        : null;

    return freezeDeep({
        layer: {
            ...layer,
            entities,
            assets: { geometries, materials, textures, images },
            report,
            ...(loweredLogic ? { logic: loweredLogic } : {}),
            ...(loweredAudio ? { audio: loweredAudio } : {}),
            ...(Object.keys(x3dExtras).length ? { extras: { x3d: x3dExtras } } : {}),
        },
        report,
    });
}
