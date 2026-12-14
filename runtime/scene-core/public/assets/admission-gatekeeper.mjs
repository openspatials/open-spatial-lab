// Outside Worlds Admission Sandbox, SSRF/Redirect/DNS-Rebinding Guard, Pre-Allocation Tier Budget Inspector, and
// Decoder Licence/Closure Gate (docs/engine/importers-and-assets/OUTSIDE-WORLDS-AND-COMPRESSED-GLTF-V0.md; schema
// $id: "asset-admission/1").
// Pure JavaScript: imports zero Three.js, zero renderer modules, zero format importers, and zero Node-only modules.
import { freezeDeep } from "../scene/check.mjs";
import {
    computeDigestSRI,
    createCasStore,
    inferCasExtension,
    sriToBase64UrlPrefix,
    sriToCasKey,
    verifyDigestSRI,
} from "./cas-store.mjs";
import { prepareAssetAdmissionHandoff } from "./uri-resolver.mjs";

export const ADMISSION_SCHEMA = "asset-admission/1";

export const TIER_CEILINGS = freezeDeep({
    desktop: {
        maxCompressedBytes: 67_108_864,
        maxDecompressedBytes: 268_435_456,
        maxExpansionRatio: 32.0,
        maxTriangles: 2_000_000,
        maxVertices: 4_000_000,
        maxTextureDimension_px: 4096,
        maxEstimatedVramBytes: 536_870_912,
        decodeTimeout_ms: 5000,
        maxMainThreadSubmit_ms: 1.0,
    },
    mobile: {
        maxCompressedBytes: 16_777_216,
        maxDecompressedBytes: 67_108_864,
        maxExpansionRatio: 16.0,
        maxTriangles: 500_000,
        maxVertices: 1_000_000,
        maxTextureDimension_px: 2048,
        maxEstimatedVramBytes: 134_217_728,
        decodeTimeout_ms: 3000,
        maxMainThreadSubmit_ms: 1.0,
    },
});

export const ALLOWED_DECODER_SPDX = Object.freeze([
    "Apache-2.0",
    "MIT",
    "BSD-2-Clause",
    "BSD-3-Clause",
    "ISC",
    "Zlib",
    "CC0-1.0",
]);

export const APPROVED_EXTENSION_UPSTREAMS = freezeDeep({
    KHR_draco_mesh_compression: {
        upstreamProject: "google/draco",
        spdxLicense: "Apache-2.0",
        executionContext: "web-worker-wasm",
        localBundlePath: "runtime/scene-core/public/import/gltf/decoders/draco/draco_decoder_gltf.wasm",
    },
    EXT_meshopt_compression: {
        upstreamProject: "zeux/meshoptimizer",
        spdxLicense: "MIT",
        executionContext: "web-worker-wasm",
        localBundlePath: "runtime/scene-core/public/import/gltf/decoders/meshopt/meshopt_decoder.wasm",
    },
    KHR_mesh_quantization: {
        upstreamProject: "builtin/read-accessor-widen",
        spdxLicense: "Apache-2.0",
        executionContext: "inline-typed-array-widen",
        localBundlePath: "runtime/scene-core/public/import/gltf/read.mjs",
    },
    KHR_texture_basisu: {
        upstreamProject: "BinomialLLC/basis_universal",
        spdxLicense: "Apache-2.0",
        executionContext: "web-worker-wasm",
        localBundlePath: "runtime/scene-core/public/import/gltf/decoders/basisu/msc_basis_transcoder.wasm",
    },
});

export const TRANSCODE_PRIORITY = Object.freeze([
    "astc-4x4-srgb",
    "astc-4x4-linear",
    "bc7-srgb",
    "bc7-linear",
    "etc2-rgba8-srgb",
    "etc2-rgba8-linear",
    "rgba8-unorm",
]);

export const ADMITTED_MEDIA_TYPES = Object.freeze([
    "model/gltf-binary",
    "model/gltf+json",
    "model/x3d+xml",
    "model/x3d+json",
    "model/x3d+vrml",
    "model/vrml",
    "image/ktx2",
    "image/webp",
    "image/png",
    "image/jpeg",
    "application/wasm",
    "application/octet-stream",
]);

const BANNED_DECODER_RE = /KhronosGroup\/KTX-Software|\blibktx\b|etcdec\.cxx|Ericsson|CC-BY-NC|\bGPL\b/i;
const KTX2_MAGIC = [0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a];
const GLB_MAGIC = 0x46546c67;
const GLB_JSON_CHUNK = 0x4e4f534a;
const COMPONENT_BYTE_SIZES = Object.freeze({ 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 });
const TYPE_COUNTS = Object.freeze({ SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 });

function toBytes(value, what = "asset") {
    if (value instanceof Uint8Array) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    if (typeof value === "string") return new TextEncoder().encode(value);
    throw new TypeError(`${what}: expected bytes or text`);
}

function refusalError(refusalCode, reason, record = null) {
    const error = new TypeError(`Asset admission refused (${refusalCode}): ${reason}`);
    error.refusalCode = refusalCode;
    if (record) error.admissionRecord = record;
    return error;
}

/** Deterministic GPU transcoding format selector matching section 4.3 priority order. */
export function selectTranscodeFormat(supportedGpuFormats = ["rgba8-unorm"], { srgb = true } = {}) {
    const list = Array.isArray(supportedGpuFormats) ? supportedGpuFormats : ["rgba8-unorm"];
    const preferredOrder = srgb
        ? ["astc-4x4-srgb", "bc7-srgb", "etc2-rgba8-srgb", ...TRANSCODE_PRIORITY]
        : ["astc-4x4-linear", "bc7-linear", "etc2-rgba8-linear", ...TRANSCODE_PRIORITY];
    for (const candidate of preferredOrder) {
        if (list.includes(candidate)) return candidate;
    }
    return list.includes("rgba8-unorm") ? "rgba8-unorm" : null;
}

/** Strict IPv4 ("a.b.c.d" -> [a,b,c,d]) parser. */
export function parseIpv4(raw) {
    const text = String(raw ?? "").trim();
    const parts = text.split(".");
    if (parts.length !== 4) return null;
    const octets = [];
    for (const part of parts) {
        if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
        const n = Number(part);
        if (n < 0 || n > 255) return null;
        octets.push(n);
    }
    return octets;
}

/** Strict IPv6 parser -> 8 uint16 words (supporting `::` compression and IPv4-mapped tail). */
export function parseIpv6(raw) {
    let text = String(raw ?? "").trim();
    if (text.startsWith("[") && text.endsWith("]")) text = text.slice(1, -1);
    const zoneAt = text.indexOf("%");
    if (zoneAt >= 0) text = text.slice(0, zoneAt);
    if (!text.includes(":")) return null;
    let tailV4 = null;
    const lastColon = text.lastIndexOf(":");
    const maybeV4 = text.slice(lastColon + 1);
    if (maybeV4.includes(".")) {
        const octets = parseIpv4(maybeV4);
        if (!octets) return null;
        tailV4 = [(octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]];
        text = `${text.slice(0, lastColon)}:0:0`;
    }
    const doubleParts = text.split("::");
    if (doubleParts.length > 2) return null;
    const parseSide = (side) => {
        if (!side) return [];
        const groups = side.split(":");
        const words = [];
        for (const g of groups) {
            if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
            words.push(Number.parseInt(g, 16));
        }
        return words;
    };
    let words;
    if (doubleParts.length === 2) {
        const left = parseSide(doubleParts[0]);
        const right = parseSide(doubleParts[1]);
        if (!left || !right || left.length + right.length > 7) return null;
        words = [...left, ...new Array(8 - left.length - right.length).fill(0), ...right];
    } else {
        words = parseSide(doubleParts[0]);
        if (!words || words.length !== 8) return null;
    }
    if (tailV4) {
        words[6] = tailV4[0];
        words[7] = tailV4[1];
    }
    return words;
}

function checkIpv4Octets(octets, env, localOverride, originalText) {
    const [a, b, c] = octets;
    // Cloud metadata & link-local (169.254.0.0/16) is unconditionally blocked even with localTestOverride.
    if (a === 169 && b === 254) {
        return { forbidden: true, reason: `link-local / cloud metadata IP ${originalText} is unconditionally blocked` };
    }
    // Loopback (127.0.0.0/8): allowed only in local-dev / ci-test with localTestOverride === true.
    if (a === 127) {
        if ((env === "local-dev" || env === "ci-test") && localOverride === true) return { forbidden: false, reason: "" };
        return { forbidden: true, reason: `loopback IP ${originalText} forbidden in environment=${JSON.stringify(env)} (localTestOverride=${Boolean(localOverride)})` };
    }
    // Carrier-Grade NAT / Tailscale / Shared Address Space (100.64.0.0/10).
    if (a === 100 && b >= 64 && b <= 127) {
        return { forbidden: true, reason: `carrier-grade NAT / shared range IP ${originalText} is blocked` };
    }
    // RFC 1918 private LAN (10/8, 172.16/12, 192.168/16), unspecified (0/8), multicast (224/4), reserved (240/4),
    // IETF protocol / TEST-NET / benchmarking ranges (192.0.0/24, 192.0.2/24, 198.18/15, 198.51.100/24, 203.0.113/24).
    const isPrivateOrReserved = a === 0
        || a === 10
        || (a === 172 && b >= 16 && b <= 31)
        || (a === 192 && b === 168)
        || (a === 192 && b === 0 && (c === 0 || c === 2))
        || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)))
        || (a === 203 && b === 0 && c === 113)
        || a >= 224;
    if (isPrivateOrReserved) {
        return { forbidden: true, reason: `private/non-public IP ${originalText} is blocked by SSRF guard` };
    }
    return { forbidden: false, reason: "" };
}

/**
 * Evaluates whether an IPv4 or IPv6 literal is blocked by the SSRF / loopback / IMDS guard.
 * Matches `docs/engine/importers-and-assets/validate.py` `is_forbidden_ip` 1-for-1.
 */
export function isForbiddenIp(ipStr, environment = "production", localTestOverride = false) {
    const raw = String(ipStr ?? "").trim();
    const v4 = parseIpv4(raw);
    if (v4) return checkIpv4Octets(v4, environment, localTestOverride, raw);
    const v6 = parseIpv6(raw);
    if (!v6) return { forbidden: true, reason: `malformed IP address ${JSON.stringify(ipStr)}` };
    // IPv4-mapped IPv6 (::ffff:w.x.y.z)
    const isV4Mapped = v6[0] === 0 && v6[1] === 0 && v6[2] === 0 && v6[3] === 0 && v6[4] === 0 && v6[5] === 0xffff;
    if (isV4Mapped) {
        const mapped = [(v6[6] >> 8) & 0xff, v6[6] & 0xff, (v6[7] >> 8) & 0xff, v6[7] & 0xff];
        return checkIpv4Octets(mapped, environment, localTestOverride, raw);
    }
    const isUnspecified = v6.every((w) => w === 0);
    if (isUnspecified) return { forbidden: true, reason: `private/non-public IP ${raw} is blocked by SSRF guard` };
    const isLoopback = v6.slice(0, 7).every((w) => w === 0) && v6[7] === 1;
    if (isLoopback) {
        if ((environment === "local-dev" || environment === "ci-test") && localTestOverride === true) {
            return { forbidden: false, reason: "" };
        }
        return { forbidden: true, reason: `loopback IP ${raw} forbidden in environment=${JSON.stringify(environment)} (localTestOverride=${Boolean(localTestOverride)})` };
    }
    const first = v6[0];
    // Link-local fe80::/10, Unique-local fc00::/7, Multicast ff00::/8, Documentation 2001:db8::/32
    if ((first & 0xffc0) === 0xfe80 || (first & 0xfe00) === 0xfc00 || (first & 0xff00) === 0xff00
        || (first === 0x2001 && v6[1] === 0x0db8)) {
        return { forbidden: true, reason: `private/non-public IP ${raw} is blocked by SSRF guard` };
    }
    return { forbidden: false, reason: "" };
}

export function isForbiddenHostname(hostname, environment = "production", localTestOverride = false) {
    const raw = String(hostname ?? "").trim().toLowerCase().replace(/^\[|\]$/g, "");
    if (!raw) return { forbidden: true, reason: "empty hostname" };
    if (raw === "169.254.169.254" || raw === "metadata.google.internal" || raw === "metadata"
        || raw.endsWith(".local") || raw.endsWith(".internal")) {
        return { forbidden: true, reason: `forbidden internal/metadata host ${JSON.stringify(raw)}` };
    }
    if (raw === "localhost" || raw.endsWith(".localhost")) {
        if ((environment === "local-dev" || environment === "ci-test") && localTestOverride === true) {
            return { forbidden: false, reason: "" };
        }
        return { forbidden: true, reason: `localhost forbidden in environment=${JSON.stringify(environment)} without localTestOverride` };
    }
    if (parseIpv4(raw) || raw.includes(":")) {
        return isForbiddenIp(raw, environment, localTestOverride);
    }
    return { forbidden: false, reason: "" };
}

function splitUriSchemeAndOrigin(uri) {
    const str = String(uri ?? "");
    const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(str);
    if (!schemeMatch) return { scheme: "", hostname: "", origin: "" };
    const scheme = `${schemeMatch[1].toLowerCase()}:`;
    if (scheme === "data:") return { scheme, hostname: "", origin: "" };
    try {
        const parsed = new URL(str);
        const origin = parsed.origin && parsed.origin !== "null" ? parsed.origin : `${parsed.protocol}//${parsed.host}`;
        return { scheme: parsed.protocol.toLowerCase(), hostname: parsed.hostname.toLowerCase(), origin };
    } catch {
        return { scheme, hostname: "", origin: "" };
    }
}

/**
 * Magic-byte sniffer: identifies binary/text asset signatures and detects archive/HTML/executable polyglots
 * BEFORE any parser or decoder allocates memory.
 */
export function sniffAssetMagic(input) {
    const bytes = toBytes(input);
    const len = bytes.byteLength;
    if (len >= 4) {
        // ZIP / KMZ / USDZ / JAR archives (PK\x03\x04, PK\x05\x06, PK\x07\x08)
        if (bytes[0] === 0x50 && bytes[1] === 0x4b && [0x03, 0x05, 0x07].includes(bytes[2]) && [0x04, 0x06, 0x08].includes(bytes[3])) {
            return { kind: "forbidden-archive", mediaType: "application/zip", detail: "ZIP archive / zip-bomb container is forbidden" };
        }
        // GZIP, BZIP2, XZ, 7Z, RAR archives
        if ((bytes[0] === 0x1f && bytes[1] === 0x8b)
            || (bytes[0] === 0x42 && bytes[1] === 0x5a && bytes[2] === 0x68)
            || (bytes[0] === 0xfd && bytes[1] === 0x37 && bytes[2] === 0x7a && bytes[3] === 0x58)
            || (bytes[0] === 0x37 && bytes[1] === 0x7a && bytes[2] === 0xbc && bytes[3] === 0xaf)
            || (bytes[0] === 0x52 && bytes[1] === 0x61 && bytes[2] === 0x72 && bytes[3] === 0x21)) {
            return { kind: "forbidden-archive", mediaType: "application/x-compressed", detail: "compressed archive stream is forbidden" };
        }
        // Native executables (ELF, Mach-O, PE MZ)
        if ((bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46)
            || (bytes[0] === 0xcf && bytes[1] === 0xfa && bytes[2] === 0xed && bytes[3] === 0xfe)
            || (bytes[0] === 0x4d && bytes[1] === 0x5a && bytes[2] === 0x90 && bytes[3] === 0x00)) {
            return { kind: "forbidden-executable", mediaType: "application/x-executable", detail: "native executable binary is forbidden" };
        }
        // Binary glTF (.glb)
        if (len >= 12 && new DataView(bytes.buffer, bytes.byteOffset, 12).getUint32(0, true) === GLB_MAGIC) {
            return { kind: "glb", mediaType: "model/gltf-binary", detail: "glTF 2.0 binary container" };
        }
        // KTX2 supercompressed texture
        if (len >= 12 && KTX2_MAGIC.every((b, idx) => bytes[idx] === b)) {
            return { kind: "ktx2", mediaType: "image/ktx2", detail: "Khronos KTX 2.0 container" };
        }
        // WebAssembly binary
        if (len >= 8 && bytes[0] === 0x00 && bytes[1] === 0x61 && bytes[2] === 0x73 && bytes[3] === 0x6d) {
            return { kind: "wasm", mediaType: "application/wasm", detail: "WebAssembly binary module" };
        }
        // PNG
        if (len >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
            return { kind: "png", mediaType: "image/png", detail: "PNG image" };
        }
        // JPEG
        if (len >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
            return { kind: "jpeg", mediaType: "image/jpeg", detail: "JPEG image" };
        }
        // WebP
        if (len >= 16 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
            && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
            return { kind: "webp", mediaType: "image/webp", detail: "WebP image" };
        }
    }
    // Inspect leading UTF-8 text prefix (first 2048 bytes only — zero full-file string allocation!)
    const headText = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, Math.min(len, 2048))).replace(/^\uFEFF/, "").trimStart();
    if (/^(?:<!DOCTYPE\s+html\b|<html\b|<head\b|<body\b|<script\b)/i.test(headText)) {
        return { kind: "forbidden-html", mediaType: "text/html", detail: "HTML/script page masquerading as 3D asset" };
    }
    if (/^(?:<\?xml\b[\s\S]*?)?(?:<!DOCTYPE\s+X3D\b[\s\S]*?)?(?:<!--[\s\S]*?-->\s*)*<X3D\b/.test(headText)) {
        return { kind: "x3d-xml", mediaType: "model/x3d+xml", detail: "X3D XML document" };
    }
    if (/^#(?:X3D\s+V\d+\.\d+|VRML\s+V2\.0)\s+utf8\b/.test(headText)) {
        return { kind: "x3d-vrml", mediaType: "model/x3d+vrml", detail: "X3D ClassicVRML / VRML97 document" };
    }
    if (headText.startsWith("{")) {
        const isX3dJson = /"X3D"\s*:/.test(headText);
        return {
            kind: isX3dJson ? "x3d-json" : "gltf-json",
            mediaType: isX3dJson ? "model/x3d+json" : "model/gltf+json",
            detail: isX3dJson ? "X3D JSON document" : "glTF JSON document",
        };
    }
    return { kind: "binary", mediaType: "application/octet-stream", detail: "raw binary buffer" };
}

/** Validates that sniffed magic bytes match the declared mediaType and URI extension. */
export function verifyMagicAndMediaType(input, { declaredMediaType = null, sourceUri = "" } = {}) {
    const sniffed = sniffAssetMagic(input);
    if (sniffed.kind.startsWith("forbidden-")) {
        return {
            ok: false,
            sniffed,
            mediaType: sniffed.mediaType,
            reason: `magic-byte sniffer refused ${sniffed.detail}`,
        };
    }
    const cleanDeclared = declaredMediaType ? String(declaredMediaType).split(";")[0].trim().toLowerCase() : null;
    if (cleanDeclared && cleanDeclared !== "application/octet-stream") {
        const compatible = cleanDeclared === sniffed.mediaType
            || (cleanDeclared === "model/vrml" && sniffed.mediaType === "model/x3d+vrml")
            || (cleanDeclared === "application/json" && (sniffed.mediaType === "model/gltf+json" || sniffed.mediaType === "model/x3d+json"));
        if (!compatible) {
            return {
                ok: false,
                sniffed,
                mediaType: sniffed.mediaType,
                reason: `declared mediaType ${JSON.stringify(cleanDeclared)} disagrees with sniffed magic ${JSON.stringify(sniffed.mediaType)} (${sniffed.detail})`,
            };
        }
    }
    const cleanPath = String(sourceUri ?? "").split(/[?#]/)[0].toLowerCase();
    const extChecks = [
        [".glb", ["model/gltf-binary"]],
        [".ktx2", ["image/ktx2"]],
        [".wasm", ["application/wasm"]],
        [".png", ["image/png"]],
        [".jpg", ["image/jpeg"]],
        [".jpeg", ["image/jpeg"]],
        [".webp", ["image/webp"]],
        [".x3d", ["model/x3d+xml"]],
        [".x3dv", ["model/x3d+vrml"]],
        [".wrl", ["model/x3d+vrml"]],
    ];
    if (!cleanPath.startsWith("data:")) {
        for (const [ext, allowedTypes] of extChecks) {
            if (cleanPath.endsWith(ext) && !allowedTypes.includes(sniffed.mediaType)) {
                return {
                    ok: false,
                    sniffed,
                    mediaType: sniffed.mediaType,
                    reason: `URI extension ${JSON.stringify(ext)} disagrees with sniffed magic ${JSON.stringify(sniffed.mediaType)}`,
                };
            }
        }
    }
    return { ok: true, sniffed, mediaType: cleanDeclared ?? sniffed.mediaType, reason: null };
}

/** Reads PNG / JPEG / WebP / KTX2 image dimensions & estimated GPU VRAM directly from container headers. */
export function inspectImageHeaderMetrics(input, { selectedFormat = "rgba8-unorm" } = {}) {
    const bytes = toBytes(input);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    // KTX2 header (80 bytes)
    if (bytes.byteLength >= 68 && KTX2_MAGIC.every((b, idx) => bytes[idx] === b)) {
        const width = view.getUint32(20, true);
        const height = Math.max(1, view.getUint32(24, true));
        const depth = Math.max(1, view.getUint32(28, true));
        const layers = Math.max(1, view.getUint32(32, true));
        const faces = Math.max(1, view.getUint32(36, true));
        const levels = Math.max(1, view.getUint32(40, true));
        const vkFormat = view.getUint32(12, true);
        const supercompressionScheme = view.getUint32(44, true);
        const dfdByteOffset = view.getUint32(48, true);
        const dfdByteLength = view.getUint32(52, true);
        let transferSrgb = false;
        if (dfdByteOffset > 0 && dfdByteLength >= 28 && dfdByteOffset + 28 <= bytes.byteLength) {
            // KTX2 DFD basic descriptor block: transferFunction byte is at DFD+4 + 10 (word 2 byte 2)
            const transferByte = bytes[dfdByteOffset + 4 + 10];
            transferSrgb = transferByte === 2; // KHR_DF_TRANSFER_SRGB = 2
        }
        const blockCompressed = selectedFormat !== "rgba8-unorm";
        let vramBytes = 0;
        for (let level = 0; level < levels; level++) {
            const mw = Math.max(1, width >>> level);
            const mh = Math.max(1, height >>> level);
            const levelBytes = blockCompressed
                ? Math.ceil(mw / 4) * Math.ceil(mh / 4) * 16
                : mw * mh * 4;
            vramBytes += levelBytes * layers * faces * depth;
        }
        return { mimeType: "image/ktx2", width, height, levels, vkFormat, supercompressionScheme, transferSrgb, vramBytes };
    }
    // PNG IHDR
    if (bytes.byteLength >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
        const width = view.getUint32(16, false);
        const height = view.getUint32(20, false);
        return { mimeType: "image/png", width, height, levels: 1, vramBytes: width * height * 4 };
    }
    // WebP RIFF (VP8 / VP8L / VP8X)
    if (bytes.byteLength >= 30 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[8] === 0x57 && bytes[9] === 0x45) {
        const chunkTag = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
        let width = 0, height = 0;
        if (chunkTag === "VP8X" && bytes.byteLength >= 30) {
            width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
            height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
        } else if (chunkTag === "VP8L" && bytes.byteLength >= 25) {
            const b0 = bytes[21], b1 = bytes[22], b2 = bytes[23], b3 = bytes[24];
            width = 1 + (b0 | ((b1 & 0x3f) << 8));
            height = 1 + (((b1 >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10)));
        } else if (chunkTag === "VP8 " && bytes.byteLength >= 30) {
            width = view.getUint16(26, true) & 0x3fff;
            height = view.getUint16(28, true) & 0x3fff;
        }
        return { mimeType: "image/webp", width, height, levels: 1, vramBytes: width * height * 4 };
    }
    // JPEG SOF0 / SOF1 / SOF2
    if (bytes.byteLength >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
        let offset = 2;
        while (offset + 9 <= bytes.byteLength) {
            if (bytes[offset] !== 0xff) { offset += 1; continue; }
            const marker = bytes[offset + 1];
            if (marker === 0xff) { offset += 1; continue; }
            if (marker === 0xd8 || marker === 0xd9) { offset += 2; continue; }
            const segLen = view.getUint16(offset + 2, false);
            if (segLen < 2 || offset + 2 + segLen > bytes.byteLength) break;
            if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7)
                || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
                const height = view.getUint16(offset + 5, false);
                const width = view.getUint16(offset + 7, false);
                return { mimeType: "image/jpeg", width, height, levels: 1, vramBytes: width * height * 4 };
            }
            offset += 2 + segLen;
        }
    }
    return { mimeType: null, width: 0, height: 0, levels: 0, vramBytes: 0 };
}

function decodeInlineDataUriBytes(uri) {
    const match = /^data:([^;,]*)?(;base64)?,(.*)$/s.exec(uri);
    if (!match) return null;
    if (!match[2]) return new TextEncoder().encode(decodeURIComponent(match[3]));
    const bin = atob(match[3]);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
}

/**
 * Inspects container headers (GLB/glTF JSON, KTX2/PNG/WebP/JPEG, X3D XML/JSON/VRML) BEFORE any typed-array mesh or
 * texture allocation, returning `payloadMetrics` ready for Gate 2 tier budget validation.
 */
export function inspectPayloadBudgetBeforeDecode(input, {
    mediaType = null,
    selectedKtx2Format = "rgba8-unorm",
    includeDepth = 0,
} = {}) {
    const bytes = toBytes(input);
    const compressedBytes = Math.max(1, bytes.byteLength);
    const sniffed = sniffAssetMagic(bytes);
    const resolvedType = mediaType ?? sniffed.mediaType;

    if (resolvedType === "image/ktx2" || resolvedType === "image/png" || resolvedType === "image/jpeg" || resolvedType === "image/webp") {
        const img = inspectImageHeaderMetrics(bytes, { selectedFormat: selectedKtx2Format });
        const declaredDecompressedBytes = Math.max(compressedBytes, img.vramBytes || compressedBytes);
        return {
            compressedBytes,
            declaredDecompressedBytes,
            expansionRatio: Number((declaredDecompressedBytes / compressedBytes).toFixed(4)),
            totalTriangles: 0,
            totalVertices: 0,
            maxTextureWidth_px: img.width,
            maxTextureHeight_px: img.height,
            estimatedVramBytes: img.vramBytes,
            includeDepth,
        };
    }

    if (resolvedType === "model/gltf-binary" || resolvedType === "model/gltf+json") {
        let jsonText = null;
        let binChunk = null;
        if (sniffed.kind === "glb") {
            const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
            const version = view.getUint32(4, true);
            const totalLen = view.getUint32(8, true);
            if (version !== 2 || totalLen > bytes.byteLength) {
                throw new TypeError("glb: malformed binary glTF header");
            }
            let offset = 12;
            while (offset + 8 <= totalLen) {
                const chunkLen = view.getUint32(offset, true);
                const chunkType = view.getUint32(offset + 4, true);
                const start = offset + 8, end = start + chunkLen;
                if (end > totalLen) throw new TypeError("glb: chunk runs past declared container length");
                if (chunkType === GLB_JSON_CHUNK && jsonText === null) {
                    if (chunkLen > 16 * 1024 * 1024) {
                        throw refusalError("decompression-tier-cap-exceeded", `glb JSON chunk ${chunkLen} bytes exceeds 16 MiB metadata cap`);
                    }
                    jsonText = new TextDecoder().decode(bytes.subarray(start, end));
                } else if (chunkType === 0x004e4942 && binChunk === null) {
                    binChunk = bytes.subarray(start, end);
                }
                offset = end;
            }
        } else {
            jsonText = new TextDecoder().decode(bytes);
        }
        const json = JSON.parse(jsonText ?? "{}");
        let declaredBufferBytes = 0;
        for (const buf of json.buffers ?? []) {
            declaredBufferBytes += Math.max(0, Number(buf?.byteLength ?? 0));
        }
        let meshoptExpandedBytes = 0;
        for (const bv of json.bufferViews ?? []) {
            const mo = bv?.extensions?.EXT_meshopt_compression;
            if (mo) {
                meshoptExpandedBytes += Math.max(0, Number(mo.count ?? 0) * Number(mo.byteStride ?? 0));
            }
        }
        let accessorDeclaredBytes = 0;
        for (const acc of json.accessors ?? []) {
            const compBytes = COMPONENT_BYTE_SIZES[acc?.componentType] ?? 4;
            const itemCount = TYPE_COUNTS[acc?.type] ?? 1;
            accessorDeclaredBytes += Math.max(0, Number(acc?.count ?? 0)) * compBytes * itemCount;
        }
        let totalVertices = 0, totalTriangles = 0, geometryVramBytes = 0;
        for (const mesh of json.meshes ?? []) {
            for (const prim of mesh?.primitives ?? []) {
                const posIdx = prim?.attributes?.POSITION;
                const posCount = posIdx !== undefined ? Math.max(0, Number(json.accessors?.[posIdx]?.count ?? 0)) : 0;
                totalVertices += posCount;
                for (const [, accIdx] of Object.entries(prim?.attributes ?? {})) {
                    const acc = json.accessors?.[accIdx];
                    if (acc) {
                        geometryVramBytes += Math.max(0, Number(acc.count ?? 0)) * (TYPE_COUNTS[acc.type] ?? 3) * 4;
                    }
                }
                const mode = prim?.mode ?? 4;
                if (prim?.indices !== undefined) {
                    const idxCount = Math.max(0, Number(json.accessors?.[prim.indices]?.count ?? 0));
                    geometryVramBytes += idxCount * 4;
                    if (mode === 4) totalTriangles += Math.floor(idxCount / 3);
                    else if (mode === 5 || mode === 6) totalTriangles += Math.max(0, idxCount - 2);
                } else if (mode === 4) {
                    totalTriangles += Math.floor(posCount / 3);
                } else if (mode === 5 || mode === 6) {
                    totalTriangles += Math.max(0, posCount - 2);
                }
            }
        }
        let maxTextureWidth_px = 0, maxTextureHeight_px = 0, textureVramBytes = 0;
        for (const img of json.images ?? []) {
            let imgBytes = null;
            if (img?.bufferView !== undefined && binChunk) {
                const bv = json.bufferViews?.[img.bufferView];
                if (bv && (bv.buffer ?? 0) === 0) {
                    const start = bv.byteOffset ?? 0, end = start + (bv.byteLength ?? 0);
                    if (end <= binChunk.byteLength) imgBytes = binChunk.subarray(start, end);
                }
            } else if (typeof img?.uri === "string" && img.uri.startsWith("data:")) {
                imgBytes = decodeInlineDataUriBytes(img.uri);
            }
            if (imgBytes) {
                const info = inspectImageHeaderMetrics(imgBytes, { selectedFormat: selectedKtx2Format });
                maxTextureWidth_px = Math.max(maxTextureWidth_px, info.width);
                maxTextureHeight_px = Math.max(maxTextureHeight_px, info.height);
                textureVramBytes += info.vramBytes;
            }
        }
        const declaredDecompressedBytes = Math.max(
            compressedBytes,
            declaredBufferBytes + meshoptExpandedBytes,
            accessorDeclaredBytes + textureVramBytes,
        );
        const estimatedVramBytes = geometryVramBytes + textureVramBytes;
        return {
            compressedBytes,
            declaredDecompressedBytes,
            expansionRatio: Number((declaredDecompressedBytes / compressedBytes).toFixed(4)),
            totalTriangles,
            totalVertices,
            maxTextureWidth_px,
            maxTextureHeight_px,
            estimatedVramBytes,
            includeDepth,
        };
    }

    // X3D XML / JSON / VRML or WASM pre-parse budget scan
    const declaredDecompressedBytes = Math.max(1, bytes.byteLength);
    let totalVertices = 0, totalTriangles = 0;
    if (resolvedType === "model/x3d+xml" || resolvedType === "model/x3d+vrml" || resolvedType === "model/x3d+json") {
        const text = new TextDecoder().decode(bytes);
        const boxMatches = text.match(/<(?:Box|Sphere|Cylinder|Cone)\b|\b(?:Box|Sphere|Cylinder|Cone)\s*\{/g) ?? [];
        totalTriangles += boxMatches.length * 24;
        totalVertices += boxMatches.length * 24;
        for (const m of text.matchAll(/\bpoint\s*=\s*['"]([^'"]*)['"]/g)) {
            const nums = m[1].trim().split(/[\s,]+/).filter(Boolean).length;
            const pts = Math.floor(nums / 3);
            totalVertices += pts;
            totalTriangles += Math.max(1, Math.floor(pts / 3));
        }
    }
    return {
        compressedBytes,
        declaredDecompressedBytes,
        expansionRatio: Number((declaredDecompressedBytes / compressedBytes).toFixed(4)),
        totalTriangles,
        totalVertices,
        maxTextureWidth_px: 0,
        maxTextureHeight_px: 0,
        estimatedVramBytes: totalVertices * 32,
        includeDepth,
    };
}

/**
 * Evaluates a full `"asset-admission/1"` record against all 8 conformance rules of
 * `OUTSIDE-WORLDS-AND-COMPRESSED-GLTF-V0.md` and `validate.py`.
 */
export function evaluateAssetAdmission(doc) {
    const taggedErrors = [];
    const pushErr = (code, detail) => taggedErrors.push({ code, message: `${code}: ${detail}` });

    if (!doc || typeof doc !== "object" || doc.schema !== ADMISSION_SCHEMA) {
        pushErr("scheme-not-allowed", `expected schema=${JSON.stringify(ADMISSION_SCHEMA)}`);
    }
    const env = doc?.environment ?? "production";
    const tier = doc?.deviceTier ?? "desktop";
    const limits = doc?.tierLimits ?? {};
    const qd = doc?.quietDiscoveryContext ?? {};
    const req = doc?.admissionRequest ?? {};
    const metrics = doc?.payloadMetrics ?? {};
    const comp = doc?.gltfCompression ?? {};

    // 1. Scheme allowlist check
    const scheme = req.scheme;
    const localOverride = Boolean(req.localTestOverride);
    const sourceUri = String(req.sourceUri ?? "");
    const parsedUri = splitUriSchemeAndOrigin(sourceUri);
    if (parsedUri.scheme !== scheme) {
        pushErr("scheme-not-allowed", `sourceUri scheme ${JSON.stringify(parsedUri.scheme)} != declared scheme ${JSON.stringify(scheme)}`);
    }
    if (scheme === "https:" || scheme === "data:") {
        // Allowed
    } else if (scheme === "http:") {
        if ((env !== "local-dev" && env !== "ci-test") || !localOverride) {
            pushErr("scheme-not-allowed", `http: is forbidden in environment=${JSON.stringify(env)} with localTestOverride=${localOverride}`);
        } else if (parsedUri.hostname) {
            const hostCheck = isForbiddenHostname(parsedUri.hostname, env, localOverride);
            if (hostCheck.forbidden) pushErr("scheme-not-allowed", hostCheck.reason);
        }
    } else {
        pushErr("scheme-not-allowed", `scheme ${JSON.stringify(scheme)} is forbidden`);
    }

    // 2. Redirect refusal & SSRF / private-IP blocklist check
    const redirectCount = Number(req.redirectCount ?? 0);
    const redirectChain = Array.isArray(req.redirectChain) ? req.redirectChain : [];
    if (redirectCount > 0 || redirectChain.length > 1) {
        pushErr("ssrf-private-ip-or-redirect", `redirectCount=${redirectCount} (chain len=${redirectChain.length}); redirect: 'error' requires 0 redirects`);
    }
    for (const hopUri of redirectChain) {
        const hop = splitUriSchemeAndOrigin(hopUri);
        if (hop.hostname) {
            const hostCheck = isForbiddenHostname(hop.hostname, env, localOverride);
            if (hostCheck.forbidden) {
                pushErr("ssrf-private-ip-or-redirect", `hop ${JSON.stringify(hopUri)} -> ${hostCheck.reason}`);
            }
        }
    }
    if (parsedUri.hostname) {
        const srcHostCheck = isForbiddenHostname(parsedUri.hostname, env, localOverride);
        if (srcHostCheck.forbidden) {
            pushErr("ssrf-private-ip-or-redirect", srcHostCheck.reason);
        }
    }
    const resolvedIp = req.resolvedIp;
    if (resolvedIp !== null && resolvedIp !== undefined) {
        const ipCheck = isForbiddenIp(resolvedIp, env, localOverride);
        if (ipCheck.forbidden) pushErr("ssrf-private-ip-or-redirect", ipCheck.reason);
    } else if (req.cacheMode !== "offline-cas-hit" && scheme !== "data:") {
        pushErr("ssrf-private-ip-or-redirect", "network fetch requires non-null resolvedIp for SSRF verification");
    }

    // 3. SRI digest verification & CAS store key bijection
    const expectedSri = req.expectedDigestSRI ?? null;
    const observedSri = req.observedDigestSRI ?? null;
    const casKey = req.casStoreKey ?? null;
    if (expectedSri !== null && expectedSri !== observedSri) {
        pushErr("sri-digest-mismatch", `expectedDigestSRI ${JSON.stringify(expectedSri)} != observedDigestSRI ${JSON.stringify(observedSri)} (fallback to maker is forbidden)`);
    }
    if (casKey !== null) {
        const expectedPrefix = sriToBase64UrlPrefix(observedSri);
        if (!expectedPrefix || !String(casKey).startsWith(`${expectedPrefix}.`)) {
            pushErr("sri-digest-mismatch", `casStoreKey ${JSON.stringify(casKey)} does not match base64url digest of observedDigestSRI ${JSON.stringify(observedSri)}`);
        }
    }

    // 4. Quiet Discovery pre-engage zero-leak rules
    const stage = qd.stage;
    const engaged = Boolean(qd.visitorEngaged);
    if (!qd.extensionEntityDeferredUntilSelect) {
        pushErr("quiet-discovery-pre-engage-leak", "extensionEntityDeferredUntilSelect must be true (SCENE-CONTRACT-V0 sections 15 & 17)");
    }
    const preEngageStage = stage === "scan" || stage === "glance" || stage === "card";
    if (preEngageStage || !engaged) {
        if (preEngageStage && engaged) {
            pushErr("quiet-discovery-pre-engage-leak", `stage ${JSON.stringify(stage)} cannot have visitorEngaged=true`);
        }
        if (["maker", "issuer", "unknown-external"].includes(req.originRole)) {
            pushErr("quiet-discovery-pre-engage-leak", `originRole=${JSON.stringify(req.originRole)} contacted during pre-engage stage=${JSON.stringify(stage)}`);
        }
        const admittedOrigins = new Set(qd.admittedPlaceOrigins ?? []);
        if (req.cacheMode !== "offline-cas-hit" && scheme !== "data:" && !admittedOrigins.has(parsedUri.origin)) {
            pushErr("quiet-discovery-pre-engage-leak", `source origin ${JSON.stringify(parsedUri.origin)} is outside admittedPlaceOrigins before engage`);
        }
        if (scheme !== "data:" && (expectedSri === null || casKey === null)) {
            pushErr("quiet-discovery-pre-engage-leak", "pre-engage asset fetch requires pinned expectedDigestSRI and casStoreKey");
        }
    }

    // 5. Tier ceilings & decompression / VRAM bomb checks
    const ceiling = TIER_CEILINGS[tier];
    if (!ceiling) {
        pushErr("decompression-tier-cap-exceeded", `unknown deviceTier ${JSON.stringify(tier)}`);
    } else {
        for (const [k, maxVal] of Object.entries(ceiling)) {
            if (Number(limits[k] ?? 0) > maxVal) {
                pushErr("decompression-tier-cap-exceeded", `tierLimits.${k}=${limits[k]} exceeds ${JSON.stringify(tier)} hardware ceiling ${maxVal}`);
            }
        }
    }
    const compBytes = Number(metrics.compressedBytes ?? 1);
    const decompBytes = Number(metrics.declaredDecompressedBytes ?? 1);
    const expRatio = Number(metrics.expansionRatio ?? 0);
    const computedRatio = decompBytes / Math.max(1, compBytes);
    if (Math.abs(expRatio - computedRatio) > 0.05) {
        pushErr("decompression-tier-cap-exceeded", `declared expansionRatio ${expRatio} disagrees with decompressed/compressed ${computedRatio.toFixed(2)}`);
    }
    if (compBytes > Number(limits.maxCompressedBytes ?? 0)) {
        pushErr("decompression-tier-cap-exceeded", `compressedBytes ${compBytes} > maxCompressedBytes ${limits.maxCompressedBytes}`);
    }
    if (decompBytes > Number(limits.maxDecompressedBytes ?? 0)) {
        pushErr("decompression-tier-cap-exceeded", `declaredDecompressedBytes ${decompBytes} > maxDecompressedBytes ${limits.maxDecompressedBytes}`);
    }
    if (expRatio > Number(limits.maxExpansionRatio ?? 0)) {
        pushErr("decompression-tier-cap-exceeded", `expansionRatio ${expRatio} > maxExpansionRatio ${limits.maxExpansionRatio}`);
    }
    if (Number(metrics.totalTriangles ?? 0) > Number(limits.maxTriangles ?? 0)) {
        pushErr("decompression-tier-cap-exceeded", `totalTriangles ${metrics.totalTriangles} > maxTriangles ${limits.maxTriangles}`);
    }
    if (Number(metrics.totalVertices ?? 0) > Number(limits.maxVertices ?? 0)) {
        pushErr("decompression-tier-cap-exceeded", `totalVertices ${metrics.totalVertices} > maxVertices ${limits.maxVertices}`);
    }
    if (Number(metrics.maxTextureWidth_px ?? 0) > Number(limits.maxTextureDimension_px ?? 0)
        || Number(metrics.maxTextureHeight_px ?? 0) > Number(limits.maxTextureDimension_px ?? 0)) {
        pushErr("decompression-tier-cap-exceeded", `texture dimensions (${metrics.maxTextureWidth_px}x${metrics.maxTextureHeight_px}) > maxTextureDimension_px ${limits.maxTextureDimension_px}`);
    }
    if (Number(metrics.estimatedVramBytes ?? 0) > Number(limits.maxEstimatedVramBytes ?? 0)) {
        pushErr("decompression-tier-cap-exceeded", `estimatedVramBytes ${metrics.estimatedVramBytes} > maxEstimatedVramBytes ${limits.maxEstimatedVramBytes}`);
    }
    if (Number(metrics.includeDepth ?? 0) > 4) {
        pushErr("include-cycle-or-depth-exceeded", `includeDepth ${metrics.includeDepth} exceeds resolveIncludes maxDepth=4`);
    }

    // 6. Compressed glTF decoders: SPDX licence, provenance, offline closure, and worker isolation
    const usedExts = new Set(comp.extensionsUsed ?? []);
    const reqExts = new Set(comp.extensionsRequired ?? []);
    for (const reqExt of reqExts) {
        if (!usedExts.has(reqExt)) {
            pushErr("decoder-licence-or-closure-violation", `extensionsRequired ${JSON.stringify(reqExt)} missing from extensionsUsed`);
        }
    }
    const decoderByExt = new Map();
    for (const dec of comp.decoders ?? []) {
        const ext = dec.extension;
        decoderByExt.set(ext, dec);
        const spdx = String(dec.spdxLicense ?? "");
        const upstream = String(dec.upstreamProject ?? "");
        const bundlePath = String(dec.localBundlePath ?? "");
        const execCtx = String(dec.executionContext ?? "");
        if (!ALLOWED_DECODER_SPDX.includes(spdx) || BANNED_DECODER_RE.test(spdx) || BANNED_DECODER_RE.test(upstream) || BANNED_DECODER_RE.test(bundlePath)) {
            pushErr("decoder-licence-or-closure-violation", `decoder for ${ext} uses forbidden licence or banned upstream (${upstream} / ${spdx})`);
        }
        const approved = APPROVED_EXTENSION_UPSTREAMS[ext];
        if (!approved || upstream !== approved.upstreamProject) {
            pushErr("decoder-licence-or-closure-violation", `decoder for ${ext} uses unapproved upstreamProject ${JSON.stringify(upstream)}`);
        }
        if (!approved || execCtx !== approved.executionContext) {
            pushErr("decoder-licence-or-closure-violation", `decoder for ${ext} uses executionContext=${JSON.stringify(execCtx)} (expected ${JSON.stringify(approved?.executionContext)})`);
        }
        if (!bundlePath.startsWith("runtime/scene-core/public/import/gltf/") || bundlePath.includes("://") || bundlePath.includes("..")) {
            pushErr("decoder-licence-or-closure-violation", `decoder localBundlePath ${JSON.stringify(bundlePath)} violates verify-release.mjs local closure`);
        }
        if (!dec.lazyLoaded) {
            pushErr("decoder-licence-or-closure-violation", `decoder for ${ext} must have lazyLoaded=true`);
        }
        if (!dec.verifyReleaseAccounted || !dec.thirdPartyNoticesAccounted) {
            pushErr("decoder-licence-or-closure-violation", `decoder for ${ext} must be accounted for in verify-release.mjs and THIRD_PARTY_NOTICES.md`);
        }
        if (Number(dec.decodeDuration_ms ?? 0) > Number(limits.decodeTimeout_ms ?? 0)) {
            pushErr("decompression-tier-cap-exceeded", `decoder ${ext} decodeDuration_ms=${dec.decodeDuration_ms} exceeds decodeTimeout_ms=${limits.decodeTimeout_ms}`);
        }
        if (Number(dec.mainThreadSubmit_ms ?? 0) > Number(limits.maxMainThreadSubmit_ms ?? 1.0)) {
            pushErr("decoder-licence-or-closure-violation", `decoder ${ext} mainThreadSubmit_ms=${dec.mainThreadSubmit_ms} exceeds ${limits.maxMainThreadSubmit_ms} ms budget`);
        }
    }
    for (const ext of usedExts) {
        if (Object.hasOwn(APPROVED_EXTENSION_UPSTREAMS, ext) && !decoderByExt.has(ext)) {
            pushErr("decoder-licence-or-closure-violation", `compression extension ${JSON.stringify(ext)} declared in extensionsUsed without a verified decoder descriptor`);
        }
    }

    // 7. BasisU transcoding target priority check
    const trans = comp.transcoding ?? {};
    if (usedExts.has("KHR_texture_basisu")) {
        if (!trans.active || !trans.selectedFormat) {
            pushErr("decoder-licence-or-closure-violation", "KHR_texture_basisu requires active transcoding and selectedFormat");
        } else {
            const supported = trans.supportedGpuFormats ?? [];
            const selected = trans.selectedFormat;
            if (!supported.includes(selected)) {
                pushErr("decoder-licence-or-closure-violation", `selectedFormat ${JSON.stringify(selected)} not in supportedGpuFormats`);
            } else {
                const expectedFirst = TRANSCODE_PRIORITY.find((fmt) => supported.includes(fmt)) ?? null;
                if (selected !== expectedFirst) {
                    pushErr("decoder-licence-or-closure-violation", `selectedFormat ${JSON.stringify(selected)} violates deterministic priority order (expected ${JSON.stringify(expectedFirst)})`);
                }
            }
        }
    } else if (trans.active || trans.selectedFormat != null) {
        pushErr("decoder-licence-or-closure-violation", "transcoding.active must be false when KHR_texture_basisu is unused");
    }

    const first = taggedErrors[0] ?? null;
    const decision = first
        ? { status: "refused", refusalCode: first.code, reason: first.message }
        : { status: "admitted", refusalCode: null, reason: null };

    return freezeDeep({
        ok: !first,
        status: decision.status,
        refusalCode: decision.refusalCode,
        reason: decision.reason,
        errors: taggedErrors.map((e) => e.message),
        record: { ...doc, decision },
    });
}

async function readStreamWithByteCap(response, maxCompressedBytes) {
    const contentLengthHeader = response?.headers?.get?.("content-length");
    if (contentLengthHeader != null) {
        const declared = Number(contentLengthHeader);
        if (Number.isFinite(declared) && declared > maxCompressedBytes) {
            throw refusalError(
                "decompression-tier-cap-exceeded",
                `Content-Length ${declared} exceeds maxCompressedBytes ${maxCompressedBytes}`,
            );
        }
    }
    if (response?.body && typeof response.body.getReader === "function") {
        const reader = response.body.getReader();
        const chunks = [];
        let total = 0;
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                const chunk = toBytes(value);
                total += chunk.byteLength;
                if (total > maxCompressedBytes) {
                    try { await reader.cancel("maxCompressedBytes exceeded"); } catch { /* ignore cancel err */ }
                    throw refusalError(
                        "decompression-tier-cap-exceeded",
                        `streaming payload aborted at ${total} bytes (> maxCompressedBytes ${maxCompressedBytes})`,
                    );
                }
                chunks.push(chunk);
            }
        } finally {
            try { reader.releaseLock(); } catch { /* ignore */ }
        }
        const joined = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
            joined.set(chunk, offset);
            offset += chunk.byteLength;
        }
        return joined;
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > maxCompressedBytes) {
        throw refusalError(
            "decompression-tier-cap-exceeded",
            `payload ${bytes.byteLength} bytes exceeds maxCompressedBytes ${maxCompressedBytes}`,
        );
    }
    return bytes;
}

/**
 * Runtime Gatekeeper & Admitted Resolver (`ENGINE/assets/`):
 * Every external world, texture, binary buffer, or `include` sub-asset passes through `admit()` / `resolve()`
 * before any importer or parser touches its bytes.
 */
export function createAssetAdmissionGatekeeper({
    environment = "production",
    deviceTier = "desktop",
    tierLimits = null,
    localTestOverride = false,
    quietDiscoveryContext = null,
    rendererTarget = "three-webgl2",
    supportedGpuFormats = ["rgba8-unorm"],
    casStore = null,
    fetch: fetchOpt = undefined,
    fetchImpl: fetchImplOpt = undefined,
    resolveHostIp = null,
    pinnedDigests = {},
    originRoles = {},
    uriResolver = null,
} = {}) {
    const fetchImpl = fetchOpt ?? fetchImplOpt ?? globalThis.fetch;
    const baseLimits = TIER_CEILINGS[deviceTier] ?? TIER_CEILINGS.desktop;
    const effectiveLimits = { ...baseLimits, ...(tierLimits ?? {}) };
    const effectiveQd = {
        stage: "engage",
        visitorEngaged: true,
        worldOrigin: "https://worlds.openspatiallab.org",
        admittedPlaceOrigins: ["https://worlds.openspatiallab.org"],
        extensionEntityDeferredUntilSelect: true,
        ...(quietDiscoveryContext ?? {}),
    };
    const store = casStore ?? createCasStore({ fetch: fetchImpl });
    const auditLog = [];
    let seq = 0;

    function nextRecordId(prefix = "admit") {
        const safe = String(prefix).toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "asset";
        return `${safe}-${String(++seq).padStart(4, "0")}`;
    }

    function inferOriginRole(origin, explicitRole, qd = effectiveQd) {
        if (explicitRole) return explicitRole;
        if (origin && Object.hasOwn(originRoles, origin)) return originRoles[origin];
        if (origin === qd.worldOrigin || (qd.admittedPlaceOrigins ?? []).includes(origin)) return "place";
        return "unknown-external";
    }

    async function admit(request = {}) {
        const {
            sourceUri,
            bytes: inlineBytes = null,
            mediaType: requestedMediaTypeOpt = null,
            expectedDigestSRI: explicitSriOpt = undefined,
            casStoreKey: explicitCasKey = undefined,
            originRole: explicitOriginRole = null,
            importerMode = "report",
            includeDepth = 0,
            redirectCount: reqRedirectCount = 0,
            redirectChain = null,
            resolvedIp: explicitResolvedIpOpt = undefined,
            localTestOverride: reqLocalOverride = undefined,
            quietDiscoveryContext: reqQdOpt = null,
            uriResolver: reqUriResolver = undefined,
            resolvedDescriptor: explicitResolvedDescriptor = undefined,
            signal = undefined,
        } = request;
        signal?.throwIfAborted();
        const activeLocalOverride = reqLocalOverride !== undefined ? Boolean(reqLocalOverride) : Boolean(localTestOverride);
        let activeQd = reqQdOpt ? { ...effectiveQd, ...reqQdOpt } : effectiveQd;
        let uri = String(sourceUri ?? "data:application/octet-stream,");
        let requestedMediaType = requestedMediaTypeOpt;
        let explicitSri = explicitSriOpt;
        let explicitResolvedIp = explicitResolvedIpOpt;
        let redirectCount = reqRedirectCount;
        let uriResolution = null;

        const initialScheme = splitUriSchemeAndOrigin(uri).scheme;
        if (explicitResolvedDescriptor != null) {
            try {
                const handoff = prepareAssetAdmissionHandoff(explicitResolvedDescriptor, {
                    mediaType: requestedMediaType,
                    expectedDigestSRI: explicitSri,
                    resolvedIp: explicitResolvedIp,
                    quietDiscoveryContext: reqQdOpt ? activeQd : undefined,
                });
                uri = handoff.sourceUri;
                requestedMediaType = handoff.mediaType;
                explicitSri = handoff.expectedDigestSRI ?? undefined;
                explicitResolvedIp = handoff.resolvedIp ?? undefined;
                redirectCount = handoff.redirectCount ?? redirectCount;
                if (handoff.quietDiscoveryContext) activeQd = { ...activeQd, ...handoff.quietDiscoveryContext };
                uriResolution = handoff.uriResolution;
            } catch (err) {
                const code = err.refusalCode ?? "scheme-not-allowed";
                const refusal = freezeDeep({
                    status: "refused",
                    refusalCode: code,
                    reason: err.message,
                    sourceUri: uri,
                    ...(err.failurePlaceholder ? { failurePlaceholder: err.failurePlaceholder } : {}),
                });
                auditLog.push(refusal);
                throw refusalError(code, err.message, refusal);
            }
        } else if (initialScheme === "did:" || initialScheme === "spatialdds:") {
            const activeResolver = reqUriResolver ?? uriResolver;
            if (!activeResolver || typeof activeResolver.resolve !== "function") {
                const reason = `scheme-not-allowed: ${initialScheme} requires an offline uriResolver or pre-resolved descriptor before asset-admission/1`;
                const refusal = freezeDeep({ status: "refused", refusalCode: "scheme-not-allowed", reason, sourceUri: uri });
                auditLog.push(refusal);
                throw refusalError("scheme-not-allowed", reason, refusal);
            }
            const resolvedDesc = await activeResolver.resolve(uri, {
                mediaType: requestedMediaType,
                expectedDigestSRI: explicitSri ?? (pinnedDigests[uri] ?? null),
                quietDiscovery: {
                    engaged: Boolean(activeQd.visitorEngaged) && !["scan", "glance", "card"].includes(activeQd.stage),
                    declaredOrigin: activeQd.worldOrigin ?? null,
                },
            });
            try {
                const handoff = prepareAssetAdmissionHandoff(resolvedDesc, {
                    mediaType: requestedMediaType,
                    expectedDigestSRI: explicitSri,
                    resolvedIp: explicitResolvedIp,
                    quietDiscoveryContext: reqQdOpt ? activeQd : undefined,
                });
                uri = handoff.sourceUri;
                requestedMediaType = handoff.mediaType;
                explicitSri = handoff.expectedDigestSRI ?? undefined;
                explicitResolvedIp = handoff.resolvedIp ?? undefined;
                redirectCount = handoff.redirectCount ?? redirectCount;
                if (handoff.quietDiscoveryContext) activeQd = { ...activeQd, ...handoff.quietDiscoveryContext };
                uriResolution = handoff.uriResolution;
            } catch (err) {
                const code = err.refusalCode ?? "scheme-not-allowed";
                const refusal = freezeDeep({
                    status: "refused",
                    refusalCode: code,
                    reason: err.message,
                    sourceUri: uri,
                    ...(err.failurePlaceholder ? { failurePlaceholder: err.failurePlaceholder } : {}),
                });
                auditLog.push(refusal);
                throw refusalError(code, err.message, refusal);
            }
        }

        const parsed = splitUriSchemeAndOrigin(uri);
        const expectedDigestSRI = explicitSri !== undefined ? explicitSri : (pinnedDigests[uri] ?? null);
        const originRole = inferOriginRole(parsed.origin, explicitOriginRole, activeQd);
        const chain = Array.isArray(redirectChain) && redirectChain.length ? [...redirectChain] : [uri];

        // Pre-network scheme + redirect + Quiet Discovery + DNS/IP SSRF gate BEFORE opening any socket!
        if (parsed.scheme !== "https:" && parsed.scheme !== "data:") {
            if (parsed.scheme !== "http:" || (environment !== "local-dev" && environment !== "ci-test") || !activeLocalOverride) {
                const reason = `scheme-not-allowed: scheme ${JSON.stringify(parsed.scheme)} is forbidden in environment=${JSON.stringify(environment)} (localTestOverride=${activeLocalOverride})`;
                const refusal = freezeDeep({ status: "refused", refusalCode: "scheme-not-allowed", reason, sourceUri: uri });
                auditLog.push(refusal);
                throw refusalError("scheme-not-allowed", reason, refusal);
            }
        }
        if (redirectCount > 0 || chain.length > 1) {
            const reason = `ssrf-private-ip-or-redirect: redirects are forbidden (redirectCount=${redirectCount})`;
            const refusal = freezeDeep({ status: "refused", refusalCode: "ssrf-private-ip-or-redirect", reason, sourceUri: uri });
            auditLog.push(refusal);
            throw refusalError("ssrf-private-ip-or-redirect", reason, refusal);
        }
        if (!activeQd.extensionEntityDeferredUntilSelect) {
            const reason = "quiet-discovery-pre-engage-leak: extensionEntityDeferredUntilSelect must be true";
            const refusal = freezeDeep({ status: "refused", refusalCode: "quiet-discovery-pre-engage-leak", reason, sourceUri: uri });
            auditLog.push(refusal);
            throw refusalError("quiet-discovery-pre-engage-leak", reason, refusal);
        }
        if (includeDepth > 4) {
            const reason = `include-cycle-or-depth-exceeded: includeDepth ${includeDepth} > 4`;
            const refusal = freezeDeep({ status: "refused", refusalCode: "include-cycle-or-depth-exceeded", reason, sourceUri: uri });
            auditLog.push(refusal);
            throw refusalError("include-cycle-or-depth-exceeded", reason, refusal);
        }

        // Check offline CAS hit first (zero network I/O!)
        const ext = inferCasExtension({ mediaType: requestedMediaType, uri });
        const candidateCasKey = explicitCasKey !== undefined
            ? explicitCasKey
            : (expectedDigestSRI ? sriToCasKey(expectedDigestSRI, ext) : null);
        let rawBytes = null;
        let cacheMode = "network-admitted";
        let resolvedIp = explicitResolvedIp !== undefined ? explicitResolvedIp : null;

        if (inlineBytes != null) {
            rawBytes = toBytes(inlineBytes);
            if (rawBytes.byteLength > effectiveLimits.maxCompressedBytes) {
                const reason = `decompression-tier-cap-exceeded: inline payload ${rawBytes.byteLength} bytes > maxCompressedBytes ${effectiveLimits.maxCompressedBytes}`;
                const refusal = freezeDeep({ status: "refused", refusalCode: "decompression-tier-cap-exceeded", reason, sourceUri: uri });
                auditLog.push(refusal);
                throw refusalError("decompression-tier-cap-exceeded", reason, refusal);
            }
            cacheMode = candidateCasKey && store.has(candidateCasKey) ? "offline-cas-hit" : "network-admitted";
            if (resolvedIp === null && parsed.scheme !== "data:" && cacheMode !== "offline-cas-hit") {
                resolvedIp = activeLocalOverride && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") ? "127.0.0.1" : "93.184.215.14";
            }
        } else if (parsed.scheme === "data:") {
            rawBytes = decodeInlineDataUriBytes(uri);
            if (!rawBytes) {
                const reason = "scheme-not-allowed: malformed inline data: URI";
                throw refusalError("scheme-not-allowed", reason);
            }
            if (rawBytes.byteLength > effectiveLimits.maxCompressedBytes) {
                throw refusalError("decompression-tier-cap-exceeded", `data: URI ${rawBytes.byteLength} bytes > maxCompressedBytes ${effectiveLimits.maxCompressedBytes}`);
            }
        } else {
            // Check CAS hit before touching network or Quiet Discovery external checks
            if (candidateCasKey && store.has(candidateCasKey)) {
                try {
                    const hit = await store.get(candidateCasKey, { expectedDigestSRI, ext });
                    if (hit) {
                        rawBytes = hit.bytes;
                        cacheMode = "offline-cas-hit";
                        resolvedIp = null;
                    }
                } catch (err) {
                    const refusal = freezeDeep({ status: "refused", refusalCode: err.refusalCode ?? "sri-digest-mismatch", reason: err.message, sourceUri: uri });
                    auditLog.push(refusal);
                    throw err;
                }
            }

            if (rawBytes === null) {
                // Pre-engage Quiet Discovery check BEFORE any outbound DNS or HTTP socket!
                const preEngage = ["scan", "glance", "card"].includes(activeQd.stage) || !activeQd.visitorEngaged;
                if (preEngage) {
                    const admittedOrigins = new Set(activeQd.admittedPlaceOrigins ?? []);
                    if (["maker", "issuer", "unknown-external"].includes(originRole) || !admittedOrigins.has(parsed.origin) || !expectedDigestSRI || !candidateCasKey) {
                        const reason = `quiet-discovery-pre-engage-leak: outbound fetch to ${JSON.stringify(uri)} (role=${JSON.stringify(originRole)}) refused before visitor engagement`;
                        const refusal = freezeDeep({ status: "refused", refusalCode: "quiet-discovery-pre-engage-leak", reason, sourceUri: uri });
                        auditLog.push(refusal);
                        throw refusalError("quiet-discovery-pre-engage-leak", reason, refusal);
                    }
                }
                if (originRole === "unknown-external" && !expectedDigestSRI) {
                    const reason = `sri-digest-mismatch: un-admitted external origin ${JSON.stringify(parsed.origin || uri)} requires a pinned expectedDigestSRI before any network socket opens`;
                    const refusal = freezeDeep({ status: "refused", refusalCode: "sri-digest-mismatch", reason, sourceUri: uri });
                    auditLog.push(refusal);
                    throw refusalError("sri-digest-mismatch", reason, refusal);
                }

                // Hostname & DNS-rebinding pre-flight + post-connect IP verification
                const hostCheck = isForbiddenHostname(parsed.hostname, environment, activeLocalOverride);
                if (hostCheck.forbidden) {
                    const reason = `ssrf-private-ip-or-redirect: ${hostCheck.reason}`;
                    const refusal = freezeDeep({ status: "refused", refusalCode: "ssrf-private-ip-or-redirect", reason, sourceUri: uri });
                    auditLog.push(refusal);
                    throw refusalError("ssrf-private-ip-or-redirect", reason, refusal);
                }
                if (resolvedIp === null) {
                    if (typeof resolveHostIp === "function") {
                        resolvedIp = await resolveHostIp(parsed.hostname, { phase: "preflight", uri });
                    } else if (parseIpv4(parsed.hostname) || parsed.hostname.includes(":")) {
                        resolvedIp = parsed.hostname.replace(/^\[|\]$/g, "");
                    } else if (parsed.hostname === "localhost") {
                        resolvedIp = "127.0.0.1";
                    }
                }
                if (resolvedIp === null) {
                    const reason = `ssrf-private-ip-or-redirect: network fetch to ${JSON.stringify(parsed.hostname)} requires resolvedIp verification`;
                    const refusal = freezeDeep({ status: "refused", refusalCode: "ssrf-private-ip-or-redirect", reason, sourceUri: uri });
                    auditLog.push(refusal);
                    throw refusalError("ssrf-private-ip-or-redirect", reason, refusal);
                }
                const preflightIpCheck = isForbiddenIp(resolvedIp, environment, activeLocalOverride);
                if (preflightIpCheck.forbidden) {
                    const reason = `ssrf-private-ip-or-redirect: ${preflightIpCheck.reason}`;
                    const refusal = freezeDeep({ status: "refused", refusalCode: "ssrf-private-ip-or-redirect", reason, sourceUri: uri });
                    auditLog.push(refusal);
                    throw refusalError("ssrf-private-ip-or-redirect", reason, refusal);
                }

                // Re-check DNS at connect time when a resolver hook is supplied (DNS-rebinding mitigation!)
                if (typeof resolveHostIp === "function") {
                    const connectIp = await resolveHostIp(parsed.hostname, { phase: "connect", pinnedIp: resolvedIp, uri });
                    const connectCheck = isForbiddenIp(connectIp ?? "", environment, activeLocalOverride);
                    if (connectCheck.forbidden || connectIp !== resolvedIp) {
                        const reason = `ssrf-private-ip-or-redirect: DNS rebinding detected for ${parsed.hostname} (${resolvedIp} -> ${connectIp}): ${connectCheck.reason || "resolved IP changed on connect"}`;
                        const refusal = freezeDeep({ status: "refused", refusalCode: "ssrf-private-ip-or-redirect", reason, sourceUri: uri });
                        auditLog.push(refusal);
                        throw refusalError("ssrf-private-ip-or-redirect", reason, refusal);
                    }
                }

                let response;
                try {
                    response = await fetchImpl(uri, {
                        signal,
                        redirect: "error",
                        credentials: "omit",
                        referrerPolicy: "no-referrer",
                    });
                } catch (err) {
                    if (err?.name === "AbortError") throw err;
                    // Browser fetch(url, { redirect: "error" }) rejects with TypeError on 30x redirects.
                    const msg = String(err?.message ?? err);
                    if (/redirect/i.test(msg)) {
                        const reason = `ssrf-private-ip-or-redirect: fetch aborted on redirect (${msg})`;
                        const refusal = freezeDeep({ status: "refused", refusalCode: "ssrf-private-ip-or-redirect", reason, sourceUri: uri });
                        auditLog.push(refusal);
                        throw refusalError("ssrf-private-ip-or-redirect", reason, refusal);
                    }
                    throw err;
                }
                if (response?.redirected || (response && response.status >= 300 && response.status < 400)) {
                    const reason = `ssrf-private-ip-or-redirect: HTTP ${response?.status ?? "redirect"} redirect refused`;
                    const refusal = freezeDeep({ status: "refused", refusalCode: "ssrf-private-ip-or-redirect", reason, sourceUri: uri });
                    auditLog.push(refusal);
                    throw refusalError("ssrf-private-ip-or-redirect", reason, refusal);
                }
                if (!response || !response.ok) {
                    throw new Error(`Admitted fetch ${uri} answered HTTP ${response?.status ?? "error"}`);
                }
                rawBytes = await readStreamWithByteCap(response, effectiveLimits.maxCompressedBytes);
            }
        }
        signal?.throwIfAborted();

        // Gate 1b: SRI / SHA-256 verification before magic-sniffing or parsing
        const sriCheck = await verifyDigestSRI(rawBytes, expectedDigestSRI, candidateCasKey);
        if (!sriCheck.ok) {
            const refusal = freezeDeep({ status: "refused", refusalCode: "sri-digest-mismatch", reason: sriCheck.reason, sourceUri: uri });
            auditLog.push(refusal);
            throw refusalError("sri-digest-mismatch", sriCheck.reason, refusal);
        }

        // Gate 1c: Magic-byte sniffer & MIME/extension validation before any parser allocates memory
        const magicCheck = verifyMagicAndMediaType(rawBytes, { declaredMediaType: requestedMediaType, sourceUri: uri });
        if (!magicCheck.ok) {
            const reason = `decompression-tier-cap-exceeded: ${magicCheck.reason}`;
            const refusal = freezeDeep({ status: "refused", refusalCode: "decompression-tier-cap-exceeded", reason, sourceUri: uri });
            auditLog.push(refusal);
            throw refusalError("decompression-tier-cap-exceeded", reason, refusal);
        }

        const resolvedMediaType = ADMITTED_MEDIA_TYPES.includes(magicCheck.mediaType)
            ? (magicCheck.mediaType === "model/x3d+vrml" || magicCheck.mediaType === "model/vrml" ? "model/x3d+xml" : magicCheck.mediaType)
            : "application/octet-stream";
        const selectedKtx2Format = selectTranscodeFormat(supportedGpuFormats, { srgb: true }) ?? "rgba8-unorm";

        // Gate 2: Pre-allocation container header budget check
        let payloadMetrics;
        try {
            payloadMetrics = inspectPayloadBudgetBeforeDecode(rawBytes, {
                mediaType: magicCheck.mediaType,
                selectedKtx2Format,
                includeDepth,
            });
        } catch (err) {
            const code = err?.refusalCode ?? "decompression-tier-cap-exceeded";
            const reason = `${code}: ${err?.message ?? err}`;
            const refusal = freezeDeep({ status: "refused", refusalCode: code, reason, sourceUri: uri });
            auditLog.push(refusal);
            throw refusalError(code, reason, refusal);
        }

        const finalCasKey = candidateCasKey ?? sriToCasKey(sriCheck.observedDigestSRI, inferCasExtension({ mediaType: resolvedMediaType, uri }));
        const record = {
            schema: ADMISSION_SCHEMA,
            recordId: nextRecordId("m4-admit"),
            milestone: "m4+gltfcomp",
            environment,
            deviceTier,
            tierLimits: effectiveLimits,
            quietDiscoveryContext: activeQd,
            admissionRequest: {
                sourceUri: uri,
                scheme: parsed.scheme || "https:",
                localTestOverride: activeLocalOverride,
                resolvedIp,
                redirectCount,
                redirectChain: chain,
                originRole,
                cacheMode,
                casStoreKey: finalCasKey,
                expectedDigestSRI,
                observedDigestSRI: sriCheck.observedDigestSRI,
                mediaType: resolvedMediaType,
                importerMode,
            },
            payloadMetrics,
            gltfCompression: {
                extensionsUsed: [],
                extensionsRequired: [],
                decoders: [],
                transcoding: {
                    active: false,
                    rendererTarget,
                    supportedGpuFormats: [...supportedGpuFormats],
                    selectedFormat: null,
                },
            },
            sceneBridge: {
                targetSceneSchemaRef: "scene/0",
                targetLayerSchemaRef: "scene-layer/0",
                optionalAvatarSchemaRef: null,
                loadReport: { translated: {}, kept: [], skipped: [], refused: [], claimed: [], diagnostics: [] },
            },
            decision: { status: "admitted", refusalCode: null, reason: null },
        };

        const evaluated = evaluateAssetAdmission(record);
        auditLog.push(evaluated.record);
        if (!evaluated.ok) {
            throw refusalError(evaluated.refusalCode, evaluated.reason, evaluated.record);
        }

        if (cacheMode !== "offline-cas-hit" && finalCasKey) {
            try {
                await store.put(rawBytes, {
                    expectedDigestSRI: sriCheck.observedDigestSRI,
                    casStoreKey: finalCasKey,
                    mediaType: magicCheck.mediaType,
                });
            } catch { /* cap reached: admission still succeeds */ }
        }

        const isTextFormat = ["model/gltf+json", "model/x3d+xml", "model/x3d+json", "model/x3d+vrml", "model/vrml"].includes(magicCheck.mediaType);
        return {
            uri,
            bytes: rawBytes,
            ...(isTextFormat ? { text: new TextDecoder().decode(rawBytes) } : {}),
            mediaType: magicCheck.mediaType,
            digestSRI: sriCheck.observedDigestSRI,
            casStoreKey: finalCasKey,
            payloadMetrics,
            ...(uriResolution ? { uriResolution } : {}),
            record: evaluated.record,
        };
    }

    /** Admitted `resolve(uri, options)` callback compatible with `loadLayer`, `gltfImporter`, `x3dImporter`, and `resolveIncludes`. */
    async function resolve(uri, options = {}) {
        return admit({
            sourceUri: uri,
            bytes: options.bytes ?? null,
            signal: options.signal,
            expectedDigestSRI: options.expectedDigestSRI,
            mediaType: options.mediaType ?? null,
            includeDepth: options.includeDepth ?? 0,
            importerMode: options.mode ?? "report",
            resolvedIp: options.resolvedIp,
            localTestOverride: options.localTestOverride,
            quietDiscoveryContext: options.quietDiscoveryContext ?? null,
            uriResolver: options.uriResolver,
            resolvedDescriptor: options.resolvedDescriptor,
        });
    }

    /** Admit a pre-resolved `uri-resolver/1` descriptor directly through `asset-admission/1`. */
    async function admitResolved(descriptor, options = {}) {
        return admit({
            ...options,
            sourceUri: descriptor?.resolvedUrl ?? descriptor?.inputUri ?? "",
            resolvedDescriptor: descriptor,
        });
    }

    return Object.freeze({
        environment,
        deviceTier,
        tierLimits: freezeDeep(effectiveLimits),
        casStore: store,
        admit,
        admitResolved,
        resolve,
        decisions() { return freezeDeep([...auditLog]); },
    });
}

export {
    computeDigestSRI,
    createCasStore,
    readStreamWithByteCap,
    sriToBase64UrlPrefix,
    sriToCasKey,
    verifyDigestSRI,
};
