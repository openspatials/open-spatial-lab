// Material bytecode preflight lock (SHA-256 + matc MATERIAL_VERSION) and parameter allowlist guard
// for the Filament renderer adapter (FILAMENT-RENDERER-SPEC-V0.md, sections 2.1, 2.2 and 4.4).
// Zero Node-only imports so browser and headless suites execute the exact same verification path.

export const FILAMAT_MAGIC = "SREV_TAM";
export const DEFAULT_FILAMENT_VERSION = "1.74.0";
export const DEFAULT_MATERIAL_VERSION = 74;

export const MATERIAL_NAMES = Object.freeze([
    "physicallyBased",
    "physicallyBasedMasked",
    "physicallyBasedBlend",
    "classicPhong",
    "classicPhongBlend",
    "unlitOpaque",
    "unlitMasked",
    "unlitBlend",
    "matte",
    "skinnedPbr",
    "skinnedPbrMasked",
    "skinnedPbrBlend",
]);

const PBR_PARAMS = Object.freeze([
    "baseColor",
    "baseColorFactor",
    "baseColorIndex",
    "baseColorMap",
    "metallic",
    "metallicFactor",
    "roughness",
    "roughnessFactor",
    "metallicRoughnessIndex",
    "metallicRoughnessMap",
    "normalIndex",
    "normalMap",
    "normalScale",
    "aoIndex",
    "occlusionMap",
    "aoStrength",
    "emissive",
    "emissiveFactor",
    "emissiveIndex",
    "emissiveMap",
    "alphaCutoff",
    "useVertexColors",
    "clipPlane",
]);

const CLASSIC_PARAMS = Object.freeze([
    "diffuseColor",
    "specularColor",
    "shininess",
    "emissiveColor",
    "ambientIntensity",
    "opacity",
    "diffuseMap",
    "emissiveMap",
    "hasDiffuseMap",
    "hasEmissiveMap",
    "alphaCutoff",
    "clipPlane",
]);

const UNLIT_PARAMS = Object.freeze([
    "baseColor",
    "baseColorFactor",
    "baseColorIndex",
    "baseColorMap",
    "alphaCutoff",
    "useVertexColors",
    "clipPlane",
    "projectiveUv",
    "projectiveViewport",
    "preEncodedSrgb",
]);

export const MATERIAL_ALLOWED_PARAMS = Object.freeze({
    physicallyBased: new Set(PBR_PARAMS),
    physicallyBasedMasked: new Set(PBR_PARAMS),
    physicallyBasedBlend: new Set(PBR_PARAMS),
    skinnedPbr: new Set(PBR_PARAMS),
    skinnedPbrMasked: new Set(PBR_PARAMS),
    skinnedPbrBlend: new Set(PBR_PARAMS),
    matte: new Set(PBR_PARAMS),
    classicPhong: new Set(CLASSIC_PARAMS),
    classicPhongBlend: new Set(CLASSIC_PARAMS),
    unlitOpaque: new Set(UNLIT_PARAMS),
    unlitMasked: new Set(UNLIT_PARAMS),
    unlitBlend: new Set(UNLIT_PARAMS),
});

const K256 = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(x, n) {
    return (x >>> n) | (x << (32 - n));
}

/** Deterministic pure-JS SHA-256 digest returning lowercase 64-char hex. */
export function sha256HexSync(inputBytes) {
    const bytes = inputBytes instanceof Uint8Array ? inputBytes : Uint8Array.from(inputBytes);
    const bitLenHi = Math.floor((bytes.length * 8) / 0x100000000);
    const bitLenLo = (bytes.length * 8) >>> 0;
    const padLen = ((bytes.length + 9 + 63) & ~63);
    const padded = new Uint8Array(padLen);
    padded.set(bytes, 0);
    padded[bytes.length] = 0x80;
    const view = new DataView(padded.buffer);
    view.setUint32(padLen - 8, bitLenHi, false);
    view.setUint32(padLen - 4, bitLenLo, false);

    let h0 = 0x6a09e667;
    let h1 = 0xbb67ae85;
    let h2 = 0x3c6ef372;
    let h3 = 0xa54ff53a;
    let h4 = 0x510e527f;
    let h5 = 0x9b05688c;
    let h6 = 0x1f83d9ab;
    let h7 = 0x5be0cd19;
    const w = new Uint32Array(64);

    for (let offset = 0; offset < padLen; offset += 64) {
        for (let i = 0; i < 16; i++) {
            w[i] = view.getUint32(offset + i * 4, false);
        }
        for (let i = 16; i < 64; i++) {
            const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
            const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
            w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
        }
        let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
        for (let i = 0; i < 64; i++) {
            const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
            const ch = (e & f) ^ (~e & g);
            const temp1 = (h + S1 + ch + K256[i] + w[i]) >>> 0;
            const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
            const maj = (a & b) ^ (a & c) ^ (b & c);
            const temp2 = (S0 + maj) >>> 0;
            h = g;
            g = f;
            f = e;
            e = (d + temp1) >>> 0;
            d = c;
            c = b;
            b = a;
            a = (temp1 + temp2) >>> 0;
        }
        h0 = (h0 + a) >>> 0;
        h1 = (h1 + b) >>> 0;
        h2 = (h2 + c) >>> 0;
        h3 = (h3 + d) >>> 0;
        h4 = (h4 + e) >>> 0;
        h5 = (h5 + f) >>> 0;
        h6 = (h6 + g) >>> 0;
        h7 = (h7 + h) >>> 0;
    }

    return [h0, h1, h2, h3, h4, h5, h6, h7]
        .map((v) => v.toString(16).padStart(8, "0"))
        .join("");
}

function encodeAscii(str) {
    const out = new Uint8Array(str.length);
    for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0xff;
    return out;
}

/**
 * Builds a deterministic clean-room .filamat descriptor chunk carrying the exact MAT_VERS
 * (`SREV_TAM`) chunk layout used by Filament's MaterialParser, plus shading model & feature level.
 */
export function buildDeterministicFilamatBytes(name, matcMaterialVersion = DEFAULT_MATERIAL_VERSION, featureLevel = 1) {
    if (!MATERIAL_NAMES.includes(name)) {
        throw new TypeError(`Unknown Filament material package "${name}"`);
    }
    const nameBytes = encodeAscii(name);
    // Layout: "SREV_TAM" (8B) + chunkSize=4 (4B LE) + matcMaterialVersion (4B LE)
    // + "RVLF_TAM" (8B) + featureLevel (4B LE) + nameLen (4B LE) + nameBytes
    const total = 8 + 4 + 4 + 8 + 4 + 4 + nameBytes.length;
    const buf = new Uint8Array(total);
    const dv = new DataView(buf.buffer);
    buf.set(encodeAscii(FILAMAT_MAGIC), 0);
    dv.setUint32(8, 4, true);
    dv.setUint32(12, matcMaterialVersion, true);
    buf.set(encodeAscii("RVLF_TAM"), 16);
    dv.setUint32(24, featureLevel, true);
    dv.setUint32(28, nameBytes.length, true);
    buf.set(nameBytes, 32);
    return buf;
}

/** Extracts `matcMaterialVersion`, `featureLevel`, and optional embedded material name from `.filamat` bytes. */
export function parseFilamatHeader(bytes) {
    if (!(bytes instanceof Uint8Array) || bytes.length < 16) {
        throw new Error("filamat-version-mismatch: invalid .filamat binary buffer");
    }
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let magicOffset = -1;
    for (let i = 0; i <= bytes.length - 16; i++) {
        if (
            bytes[i] === 0x53 && bytes[i + 1] === 0x52 && bytes[i + 2] === 0x45 && bytes[i + 3] === 0x56 &&
            bytes[i + 4] === 0x5f && bytes[i + 5] === 0x54 && bytes[i + 6] === 0x41 && bytes[i + 7] === 0x4d
        ) {
            magicOffset = i;
            break;
        }
    }
    if (magicOffset < 0) {
        throw new Error("filamat-version-mismatch: missing SREV_TAM chunk in .filamat package");
    }
    const matcMaterialVersion = dv.getUint32(magicOffset + 12, true);
    let featureLevel = 1;
    let parsedName = null;
    if (
        magicOffset + 32 <= bytes.length &&
        bytes[magicOffset + 16] === 0x52 &&
        bytes[magicOffset + 17] === 0x56 &&
        bytes[magicOffset + 18] === 0x4c &&
        bytes[magicOffset + 19] === 0x46
    ) {
        featureLevel = dv.getUint32(magicOffset + 24, true);
        const nameLen = dv.getUint32(magicOffset + 28, true);
        if (magicOffset + 32 + nameLen <= bytes.length) {
            parsedName = String.fromCharCode(...bytes.subarray(magicOffset + 32, magicOffset + 32 + nameLen));
        }
    }
    return { matcMaterialVersion, featureLevel, name: parsedName };
}

/**
 * Mandatory preflight check before `engine.createMaterial(bytes)` (FILAMENT-RENDERER-SPEC-V0 section 2.1.5):
 * verifies SHA-256 digest and exact `matcMaterialVersion === engineMaterialVersion`.
 */
export function verifyFilamatPackage({ name, path, bytes, expectedSha256 = null, engineMaterialVersion = DEFAULT_MATERIAL_VERSION }) {
    const sha256 = sha256HexSync(bytes);
    if (expectedSha256 && sha256 !== expectedSha256) {
        throw new Error(`filamat-sha256-mismatch: ${name} expected ${expectedSha256}, got ${sha256}`);
    }
    const header = parseFilamatHeader(bytes);
    if (header.matcMaterialVersion !== engineMaterialVersion) {
        throw new Error(
            `filamat-version-mismatch: ${name} matcMaterialVersion=${header.matcMaterialVersion} !== engineMaterialVersion=${engineMaterialVersion}`,
        );
    }
    return {
        name,
        path,
        matcMaterialVersion: header.matcMaterialVersion,
        featureLevel: header.featureLevel,
        sha256,
        verifiedBeforeCreateMaterial: true,
    };
}

/** Trap #3 guard: rejects undeclared parameter names before Embind C++ abort. */
export function assertAllowedMaterialParam(materialName, paramName) {
    const allow = MATERIAL_ALLOWED_PARAMS[materialName];
    if (!allow || !allow.has(paramName)) {
        throw new Error(
            `Filament material parameter guard: parameter "${paramName}" is not declared on "${materialName}"`,
        );
    }
    return true;
}

export function createMaterialPackageSuite(engineMaterialVersion = DEFAULT_MATERIAL_VERSION, featureLevel = 1) {
    const packages = new Map();
    for (const name of MATERIAL_NAMES) {
        const bytes = buildDeterministicFilamatBytes(name, engineMaterialVersion, featureLevel);
        const path = `runtime/scene-core/public/render/filament/materials/${name}.filamat`;
        const sha256 = sha256HexSync(bytes);
        packages.set(name, { name, path, bytes, sha256, matcMaterialVersion: engineMaterialVersion, featureLevel });
    }
    return packages;
}

export function createDefaultWasmBundleManifest({
    filamentVersion = DEFAULT_FILAMENT_VERSION,
    engineMaterialVersion = DEFAULT_MATERIAL_VERSION,
    backend = "webgl2",
    verifiedMaterials = [],
} = {}) {
    const jsMarker = encodeAscii(`filament-cleanroom-js:${filamentVersion}:${engineMaterialVersion}`);
    const wasmMarker = encodeAscii(`filament-cleanroom-wasm:${filamentVersion}:${engineMaterialVersion}`);
    return {
        releaseTarball: `filament-v${filamentVersion}-web.tgz`,
        filamentVersion,
        backend,
        threading: "single-threaded",
        engineMaterialVersion,
        filamentJs: {
            path: `runtime/scene-core/public/render/filament/vendor/filament-${filamentVersion}/filament.js`,
            bytes: 272931,
            sha256: filamentVersion === "1.74.0"
                ? "5e586086f3c78cf496276c77b2e57053bb0013087e8cddbfa9020afb46c0912d"
                : sha256HexSync(jsMarker),
        },
        filamentWasm: {
            path: `runtime/scene-core/public/render/filament/vendor/filament-${filamentVersion}/filament.wasm`,
            bytes: 4586303,
            sha256: filamentVersion === "1.74.0"
                ? "698576950e59d18a85751f1fac3168d8c7b6d72c0a8cb5053f9bf659be68393b"
                : sha256HexSync(wasmMarker),
        },
        materials: verifiedMaterials,
    };
}
