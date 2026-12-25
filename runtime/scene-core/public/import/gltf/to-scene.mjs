// The glTF importer (docs/engine/SCENE-CONTRACT-V0.md, section 4; OUTSIDE-WORLDS-AND-COMPRESSED-GLTF-V0.md, section 4):
// a .glb or .gltf source becomes one Scene layer and a load report. Nodes become entities with id nodes/<index>, and
// primitives, materials, textures and images become assets under their own paths. It fetches nothing, draws nothing
// and imports no drawing code.
// Compressed geometry and supercompressed KTX2 textures (KHR_draco_mesh_compression, EXT_meshopt_compression,
// KHR_texture_basisu) decode lazily inside isolated Workers after pre-allocation tier budget checks; KHR_mesh_quantization
// widens quantized integer attributes inline to Float32Array.
// A node's glTF 2.1 external asset (draft of 2026-12-08) becomes an `include`, which the Scene Manager resolves; the
// report names each one whether or not it is resolved. An asset embedded in the file, or a file with aliases, is kept.
import { freezeDeep } from "../../scene/check.mjs";
import { decomposeMatrix } from "../../core/math.mjs";
import {
    APPROVED_EXTENSION_UPSTREAMS,
    TIER_CEILINGS,
    inspectImageHeaderMetrics,
    selectTranscodeFormat,
} from "../../assets/admission-gatekeeper.mjs";
import {
    READ_WIDEN_DIGEST_SRI,
    accessorArray,
    accessorFloats,
    accessorIndices,
    bufferViewBytes,
    linkedBytes,
    readContainer,
} from "./read.mjs";
import { getSharedDecoderPool } from "./decoder-pool.mjs";
import { computeDigestSRI } from "../../assets/cas-store.mjs";
import { SPLAT_EXTENSION, splatAsset, unreadSplat } from "./splats.mjs";
import { lowerGltfAudioEmitters, lowerGltfInteractivity } from "./lower-extensions.mjs";

export const GLTF_FORMAT = "gltf";

/** Extensions this importer reads natively or through its lazy Worker decoder pool. */
export const READ_EXTENSIONS = Object.freeze([
    "KHR_lights_punctual",
    "EXT_texture_webp",
    "KHR_mesh_quantization",
    "KHR_draco_mesh_compression",
    "EXT_meshopt_compression",
    "KHR_texture_basisu",
    "KHR_interactivity",
    "KHR_audio_emitter",
    SPLAT_EXTENSION,
]);

const WORKER_DECODERS = Object.freeze({
    KHR_draco_mesh_compression: "a compressed-mesh decoder (Draco)",
    EXT_meshopt_compression: "a compressed-mesh decoder (meshopt)",
    KHR_texture_basisu: "a compressed-texture decoder (KTX2 with Basis Universal)",
});

const SCENE_ATTRIBUTES = Object.freeze({ POSITION: 3, NORMAL: 3, TEXCOORD_0: 2, COLOR_0: [3, 4] });
const IDENTITY = () => ({ translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] });
const TEXTURE_SLOTS = ["baseColorTexture", "metallicRoughnessTexture", "normalTexture", "occlusionTexture", "emissiveTexture"];
const SRGB_SLOTS = new Set(["baseColorTexture", "emissiveTexture"]);
const REPEAT = 10497;
const GLTF_MEDIA_TYPES = new Set(["model/gltf+json", "model/gltf-binary"]);
const KTX2_MAGIC = [0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a];

const sniff = (bytes) => {
    if (bytes.length >= 12 && KTX2_MAGIC.every((b, idx) => bytes[idx] === b)) return "image/ktx2";
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
    if (bytes.length >= 12 && String.fromCharCode(...bytes.subarray(0, 4)) === "RIFF" && String.fromCharCode(...bytes.subarray(8, 12)) === "WEBP") return "image/webp";
    return null;
};

/** The error of a refused file: the reason, and a report whose `refused` list names it. */
function refusal(path, reason, refusalCode = null) {
    const error = new TypeError(`glTF importer: refused: ${path}: ${reason}`);
    if (refusalCode) error.refusalCode = refusalCode;
    error.report = freezeDeep({ translated: {}, kept: [], skipped: [], refused: [{ path, type: "file", reason }], diagnostics: [] });
    return error;
}

/**
 * One layer from a glTF source.
 * @param {{uri?: string, text?: string, bytes?: Uint8Array|ArrayBuffer, mediaType?: string}} source
 * @param {{resolve?: Function, signal?: AbortSignal, mode?: "strict"|"report", name?: string,
 *   deviceTier?: "desktop"|"mobile", tierLimits?: object, supportedGpuFormats?: string[],
 *   decoders?: boolean|object}} options
 * @returns {Promise<{layer: object, report: object}>}
 */
export async function gltfToLayer(source, {
    resolve,
    signal,
    mode = "strict",
    name = "world",
    deviceTier = "desktop",
    tierLimits = null,
    supportedGpuFormats = ["rgba8-unorm"],
    decoders = true,
} = {}) {
    if (mode !== "strict" && mode !== "report") throw new TypeError(`glTF importer: unknown mode ${JSON.stringify(mode)}`);
    const tierBase = TIER_CEILINGS[deviceTier] ?? TIER_CEILINGS.desktop;
    const activeLimits = { ...tierBase, ...(tierLimits ?? {}) };
    for (const [k, ceiling] of Object.entries(tierBase)) {
        if (Number(activeLimits[k] ?? 0) > ceiling) {
            throw refusal(`tierLimits/${k}`, `decompression-tier-cap-exceeded: ${activeLimits[k]} exceeds ${deviceTier} ceiling ${ceiling}`, "decompression-tier-cap-exceeded");
        }
    }
    if (source?.bytes && source.bytes.byteLength > activeLimits.maxCompressedBytes) {
        throw refusal("source", `decompression-tier-cap-exceeded: compressed payload ${source.bytes.byteLength} bytes exceeds maxCompressedBytes ${activeLimits.maxCompressedBytes}`, "decompression-tier-cap-exceeded");
    }

    signal?.throwIfAborted();
    const { json, buffers, container } = await readContainer(source, { resolve, signal });
    signal?.throwIfAborted();

    const used = [...(json.extensionsUsed ?? [])], required = [...(json.extensionsRequired ?? [])];
    const decodersEnabled = decoders !== false && decoders !== null;
    for (const extension of required) {
        if (WORKER_DECODERS[extension] && !decodersEnabled) {
            throw refusal(`extensionsRequired/${extension}`, `the file needs ${WORKER_DECODERS[extension]}, which is disabled on this call`);
        }
        if (!READ_EXTENSIONS.includes(extension)) {
            throw refusal(`extensionsRequired/${extension}`, `the file requires ${extension}, which this importer does not read`);
        }
    }

    // Gate 2 pre-allocation check: verify declared buffer sizes, Meshopt expansion, vertex counts, and triangle counts
    // against activeLimits BEFORE spawning workers or allocating typed arrays.
    let declaredBufferBytes = 0;
    for (const [i, buf] of (json.buffers ?? []).entries()) {
        const bLen = Number(buf?.byteLength ?? 0);
        if (bLen > activeLimits.maxDecompressedBytes) {
            throw refusal(`buffers/${i}`, `decompression-tier-cap-exceeded: buffer declares ${bLen} bytes (> maxDecompressedBytes ${activeLimits.maxDecompressedBytes})`, "decompression-tier-cap-exceeded");
        }
        declaredBufferBytes += Math.max(0, bLen);
    }
    let meshoptDeclaredBytes = 0;
    const meshoptTasks = [];
    for (const [i, view] of (json.bufferViews ?? []).entries()) {
        const mo = view?.extensions?.EXT_meshopt_compression;
        if (!mo) continue;
        if (!decodersEnabled) {
            throw refusal(`bufferViews/${i}/extensions/EXT_meshopt_compression`, `the file needs ${WORKER_DECODERS.EXT_meshopt_compression}, which is disabled on this call`);
        }
        const count = Number(mo.count ?? 0), byteStride = Number(mo.byteStride ?? 0);
        if (!Number.isInteger(count) || count <= 0 || !Number.isInteger(byteStride) || byteStride <= 0) {
            throw refusal(`bufferViews/${i}/extensions/EXT_meshopt_compression`, "invalid Meshopt count or byteStride");
        }
        const outBytes = count * byteStride;
        meshoptDeclaredBytes += outBytes;
        if (declaredBufferBytes + meshoptDeclaredBytes > activeLimits.maxDecompressedBytes) {
            throw refusal(`bufferViews/${i}/extensions/EXT_meshopt_compression`, `decompression-tier-cap-exceeded: Meshopt output exceeds maxDecompressedBytes ${activeLimits.maxDecompressedBytes}`, "decompression-tier-cap-exceeded");
        }
        const srcBuf = buffers[mo.buffer];
        const start = mo.byteOffset ?? 0, end = start + (mo.byteLength ?? 0);
        if (!srcBuf || end > srcBuf.byteLength) {
            throw new TypeError(`bufferViews/${i}/extensions/EXT_meshopt_compression: outside compressed buffer ${mo.buffer}`);
        }
        meshoptTasks.push({
            index: i,
            count,
            byteStride,
            mode: mo.mode,
            filter: mo.filter ?? "NONE",
            bytes: srcBuf.subarray(start, end),
        });
    }

    // Every number list is made at its declared length, whether the file has bytes for it or not.
    const LANES = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };
    let emptyBytes = 0;
    for (const [i, accessor] of (json.accessors ?? []).entries()) {
        for (const [where, count] of [["count", accessor?.count], ["sparse/count", accessor?.sparse?.count ?? 0]]) {
            if (!Number.isInteger(count) || count < 0) throw new TypeError(`accessors/${i}/${where}: ${JSON.stringify(count)} is not a whole number`);
        }
        const bytes = Math.max(accessor.count, accessor.sparse?.count ?? 0) * (LANES[accessor.type] ?? 1) * 4;
        if (accessor.bufferView === undefined) emptyBytes += bytes;
        if (Math.max(bytes, emptyBytes) > activeLimits.maxDecompressedBytes) {
            throw refusal(`accessors/${i}`, `decompression-tier-cap-exceeded: ${accessor.count} entries need ${bytes} bytes (> maxDecompressedBytes ${activeLimits.maxDecompressedBytes})`, "decompression-tier-cap-exceeded");
        }
    }

    let declaredVertices = 0, declaredTriangles = 0, estimatedVramBytes = 0;
    for (const [mi, mesh] of (json.meshes ?? []).entries()) {
        for (const [pi, prim] of (mesh?.primitives ?? []).entries()) {
            const pPath = `meshes/${mi}/primitives/${pi}`;
            const posIdx = prim?.attributes?.POSITION;
            const vCount = posIdx !== undefined ? Number(json.accessors?.[posIdx]?.count ?? 0) : 0;
            declaredVertices += vCount;
            // A splat field is held as sixteen floats a splat, and its color bands stay in the Scene as they came.
            const isSplat = prim?.extensions?.[SPLAT_EXTENSION] !== undefined;
            estimatedVramBytes += vCount * (isSplat ? 64 : 32);
            const pMode = prim?.mode ?? 4;
            let triCount = 0;
            if (prim?.indices !== undefined) {
                const idxCount = Number(json.accessors?.[prim.indices]?.count ?? 0);
                estimatedVramBytes += idxCount * 4;
                triCount = pMode === 4 ? Math.floor(idxCount / 3) : (pMode === 5 || pMode === 6) ? Math.max(0, idxCount - 2) : 0;
            } else if (pMode === 4) {
                triCount = Math.floor(vCount / 3);
            }
            declaredTriangles += triCount;
            if (declaredVertices > activeLimits.maxVertices) {
                throw refusal(pPath, `decompression-tier-cap-exceeded: declared vertices ${declaredVertices} exceed maxVertices ${activeLimits.maxVertices}`, "decompression-tier-cap-exceeded");
            }
            if (declaredTriangles > activeLimits.maxTriangles) {
                throw refusal(pPath, `decompression-tier-cap-exceeded: declared triangles ${declaredTriangles} exceed maxTriangles ${activeLimits.maxTriangles}`, "decompression-tier-cap-exceeded");
            }
        }
    }

    const getPool = () => (typeof decoders === "object" && decoders !== null && typeof decoders.decodeDraco === "function"
        ? decoders
        : getSharedDecoderPool({ decodeTimeout_ms: activeLimits.decodeTimeout_ms }));

    const decoderDescriptorsByExt = new Map();
    const recordDescriptor = (desc) => {
        if (!desc) return;
        const prev = decoderDescriptorsByExt.get(desc.extension);
        if (!prev) decoderDescriptorsByExt.set(desc.extension, { ...desc });
        else {
            prev.decodeDuration_ms = Number((prev.decodeDuration_ms + desc.decodeDuration_ms).toFixed(3));
            prev.mainThreadSubmit_ms = Math.max(prev.mainThreadSubmit_ms, desc.mainThreadSubmit_ms);
        }
    };

    // Decode all EXT_meshopt_compression bufferViews in a single Worker batch before reading images or accessors.
    const decodedViews = new Map();
    if (meshoptTasks.length > 0) {
        signal?.throwIfAborted();
        let meshoptRes;
        try {
            meshoptRes = await getPool().decodeMeshoptViews({
                views: meshoptTasks,
                timeoutMs: activeLimits.decodeTimeout_ms,
            });
        } catch (err) {
            throw refusal("extensions/EXT_meshopt_compression", err.message, err.refusalCode ?? "decompression-tier-cap-exceeded");
        }
        signal?.throwIfAborted();
        for (const item of meshoptRes.payload.views) decodedViews.set(item.index, item.bytes);
        recordDescriptor(meshoptRes.descriptor);
    }

    const report = { translated: {}, kept: [], skipped: [], refused: [], diagnostics: [] };
    const counted = (type, n = 1) => { if (n) report.translated[type] = (report.translated[type] ?? 0) + n; };
    const keep = (path, type, reason) => {
        if (mode === "strict") throw new TypeError(`${path}: ${reason} (mode "report" keeps it)`);
        report.kept.push({ path, type, reason });
    };
    const reported = new Set();
    /** Unread extensions of one object: kept whole and reported, one line each. */
    const otherExtensions = (object, path, read = []) => {
        const kept = {};
        for (const [extension, value] of Object.entries(object?.extensions ?? {})) {
            if (read.includes(extension)) continue;
            if (WORKER_DECODERS[extension] && !decodersEnabled) {
                throw refusal(`${path}/extensions/${extension}`, `the file needs ${WORKER_DECODERS[extension]}, which is disabled on this call`);
            }
            keep(`${path}/extensions/${extension}`, "extension", `${extension} is not read by this importer`);
            reported.add(extension);
            kept[extension] = structuredClone(value);
        }
        return Object.keys(kept).length ? kept : null;
    };
    const leftovers = (values) => {
        const kept = Object.fromEntries(Object.entries(values).filter(([, v]) => v !== undefined && v !== null));
        return Object.keys(kept).length ? { gltf: kept } : {};
    };
    const clone = (value) => (value === undefined ? undefined : structuredClone(value));
    const usedAccessors = new Set(), fallbackAccessors = new Set();
    let quantizationReadMs = 0, usedQuantization = false;
    const floats = (index) => {
        usedAccessors.add(index);
        const acc = json.accessors?.[index];
        const isQuant = acc && acc.componentType !== 5126;
        const t0 = isQuant ? globalThis.performance.now() : 0;
        const res = accessorFloats(json, buffers, index, decodedViews);
        if (isQuant) {
            usedQuantization = true;
            quantizationReadMs += globalThis.performance.now() - t0;
        }
        return res;
    };
    const raw = (index) => { usedAccessors.add(index); return accessorArray(json, buffers, index, decodedViews).array; };

    // Determine which texture indices are referenced by sRGB material slots vs linear material slots.
    const srgbTextureIndices = new Set(), linearTextureIndices = new Set();
    for (const mat of json.materials ?? []) {
        const pbr = mat?.pbrMetallicRoughness ?? {};
        for (const slotName of TEXTURE_SLOTS) {
            const info = slotName === "baseColorTexture" || slotName === "metallicRoughnessTexture" ? pbr[slotName] : mat?.[slotName];
            if (info && Number.isInteger(info.index)) {
                if (SRGB_SLOTS.has(slotName)) srgbTextureIndices.add(info.index);
                else linearTextureIndices.add(info.index);
            }
        }
    }
    const basisuImageSrgb = new Map();
    for (const [ti, tex] of (json.textures ?? []).entries()) {
        const basisu = tex?.extensions?.KHR_texture_basisu;
        if (basisu !== undefined) {
            if (!decodersEnabled) {
                throw refusal(`textures/${ti}/extensions/KHR_texture_basisu`, `the file needs ${WORKER_DECODERS.KHR_texture_basisu}, which is disabled on this call`);
            }
            if (!Number.isInteger(basisu.source)) {
                throw new TypeError(`textures/${ti}/extensions/KHR_texture_basisu: no source image`);
            }
            const wantSrgb = srgbTextureIndices.has(ti) || !linearTextureIndices.has(ti);
            basisuImageSrgb.set(basisu.source, wantSrgb);
        }
    }

    // Images: PNG/JPEG/WebP stay bytes for the renderer; KTX2 (KHR_texture_basisu) transcodes in the BasisU Worker
    // into plain mipLevels after pre-allocation dimension & VRAM checks.
    const images = {};
    let selectedBasisuFormat = null;
    for (const [i, image] of (json.images ?? []).entries()) {
        signal?.throwIfAborted();
        const path = `images/${i}`;
        let bytes, mimeType = image.mimeType ?? null, from;
        if (image.bufferView !== undefined) {
            bytes = bufferViewBytes(json, buffers, image.bufferView, decodedViews).slice();
            from = `bufferViews/${image.bufferView}`;
        } else if (typeof image.uri === "string") {
            const linked = await linkedBytes(image.uri, { resolve, signal, base: source?.uri, what: path });
            bytes = linked.bytes; mimeType ??= linked.mimeType; from = image.uri.startsWith("data:") ? "data:" : image.uri;
        } else throw new TypeError(`${path}: no bufferView and no uri`);
        mimeType ??= sniff(bytes);

        const wantSrgb = basisuImageSrgb.get(i) ?? true;
        const targetKtx2Fmt = selectTranscodeFormat(supportedGpuFormats, { srgb: wantSrgb }) ?? "rgba8-unorm";
        const imgMetrics = inspectImageHeaderMetrics(bytes, { selectedFormat: targetKtx2Fmt });
        if (imgMetrics.width > activeLimits.maxTextureDimension_px || imgMetrics.height > activeLimits.maxTextureDimension_px) {
            throw refusal(path, `decompression-tier-cap-exceeded: image ${imgMetrics.width}x${imgMetrics.height} exceeds maxTextureDimension_px ${activeLimits.maxTextureDimension_px}`, "decompression-tier-cap-exceeded");
        }
        estimatedVramBytes += imgMetrics.vramBytes;
        if (estimatedVramBytes > activeLimits.maxEstimatedVramBytes) {
            throw refusal(path, `decompression-tier-cap-exceeded: estimatedVramBytes ${estimatedVramBytes} exceeds maxEstimatedVramBytes ${activeLimits.maxEstimatedVramBytes}`, "decompression-tier-cap-exceeded");
        }

        if (mimeType === "image/ktx2" || basisuImageSrgb.has(i)) {
            if (!decodersEnabled) {
                throw refusal(path, `the file needs ${WORKER_DECODERS.KHR_texture_basisu}, which is disabled on this call`);
            }
            let transcodedRes;
            try {
                transcodedRes = await getPool().transcodeKtx2({
                    bytes,
                    supportedGpuFormats,
                    srgb: wantSrgb || imgMetrics.transferSrgb === true,
                    maxDimension: activeLimits.maxTextureDimension_px,
                    timeoutMs: activeLimits.decodeTimeout_ms,
                });
            } catch (err) {
                throw refusal(path, err.message, err.refusalCode ?? "decompression-tier-cap-exceeded");
            }
            signal?.throwIfAborted();
            recordDescriptor(transcodedRes.descriptor);
            const p = transcodedRes.payload;
            selectedBasisuFormat ??= p.transcodedFormat;
            images[path] = {
                mimeType: "image/ktx2",
                transcodedFormat: p.transcodedFormat,
                width: p.width,
                height: p.height,
                colorSpace: wantSrgb || imgMetrics.transferSrgb === true ? "srgb" : "linear",
                mipLevels: p.mipLevels,
                source: { path, from, extension: "KHR_texture_basisu" },
                extras: leftovers({ name: image.name, extras: clone(image.extras), extensions: otherExtensions(image, path) }),
            };
        } else {
            images[path] = {
                mimeType,
                bytes,
                source: { path, from },
                extras: leftovers({ name: image.name, extras: clone(image.extras), extensions: otherExtensions(image, path) }),
            };
        }
        counted("image");
    }
    signal?.throwIfAborted();

    // Textures: EXT_texture_webp and KHR_texture_basisu select their extension source image and keep fallback in extras.
    const textures = {};
    for (const [i, texture] of (json.textures ?? []).entries()) {
        const path = `textures/${i}`, sampler = texture.sampler === undefined ? {} : json.samplers?.[texture.sampler];
        if (!sampler) throw new TypeError(`${path}: missing sampler ${texture.sampler}`);
        const webp = texture.extensions?.EXT_texture_webp;
        const basisu = texture.extensions?.KHR_texture_basisu;
        if (webp !== undefined && !Number.isInteger(webp.source)) throw new TypeError(`${path}/extensions/EXT_texture_webp: no source image`);
        if (basisu !== undefined && !Number.isInteger(basisu.source)) throw new TypeError(`${path}/extensions/KHR_texture_basisu: no source image`);
        const chosenSource = basisu?.source ?? webp?.source ?? texture.source;
        if (chosenSource === undefined) keep(path, "texture", "its image comes from an extension this importer does not read");
        else if (!images[`images/${chosenSource}`]) throw new TypeError(`${path}: missing image ${chosenSource}`);
        textures[path] = {
            image: chosenSource === undefined ? null : `images/${chosenSource}`,
            sampler: { magFilter: sampler.magFilter ?? null, minFilter: sampler.minFilter ?? null, wrapS: sampler.wrapS ?? REPEAT, wrapT: sampler.wrapT ?? REPEAT },
            source: { path, sampler: texture.sampler === undefined ? null : `samplers/${texture.sampler}` },
            extras: leftovers({
                name: texture.name,
                extras: clone(texture.extras),
                extensions: otherExtensions(texture, path, ["EXT_texture_webp", "KHR_texture_basisu"]),
                fallbackImage: (basisu || webp) && texture.source !== undefined && texture.source !== chosenSource ? `images/${texture.source}` : undefined,
                webp: webp ? leftovers({ extras: clone(webp.extras), extensions: clone(webp.extensions) }).gltf : undefined,
                basisu: basisu ? leftovers({ extras: clone(basisu.extras), extensions: clone(basisu.extensions) }).gltf : undefined,
                sampler: texture.sampler === undefined ? undefined : leftovers({ name: sampler.name, extras: clone(sampler.extras), extensions: otherExtensions(sampler, `samplers/${texture.sampler}`) }).gltf,
            }),
        };
        counted("texture");
    }
    counted("sampler", (json.samplers ?? []).length);

    // Materials: metallic-roughness model with five texture slots.
    const materials = {};
    const slot = (info, path, slotName) => {
        if (info === undefined) return { ref: null, extensions: null };
        if (!textures[`textures/${info.index}`]) throw new TypeError(`${path}: missing texture ${info.index}`);
        const ref = { texture: `textures/${info.index}`, texCoord: info.texCoord ?? 0 };
        if (slotName === "normalTexture") ref.scale = info.scale ?? 1;
        if (slotName === "occlusionTexture") ref.strength = info.strength ?? 1;
        if (ref.texCoord !== 0) keep(path, "texture slot", `uses TEXCOORD_${ref.texCoord}; the Scene has TEXCOORD_0 only`);
        return { ref, extensions: otherExtensions(info, path), extras: clone(info.extras) };
    };
    const pbrMaterial = (material, path) => {
        const pbr = material.pbrMetallicRoughness ?? {}, slots = {}, slotExtras = {};
        for (const slotName of TEXTURE_SLOTS) {
            const where = slotName === "baseColorTexture" || slotName === "metallicRoughnessTexture" ? `${path}/pbrMetallicRoughness/${slotName}` : `${path}/${slotName}`;
            const made = slot(slotName === "baseColorTexture" || slotName === "metallicRoughnessTexture" ? pbr[slotName] : material[slotName], where, slotName);
            slots[slotName] = made.ref;
            if (made.extensions || made.extras !== undefined) slotExtras[slotName] = leftovers({ extensions: made.extensions, extras: made.extras }).gltf;
        }
        return {
            model: "pbr", colorSpace: "linear",
            baseColorFactor: [...(pbr.baseColorFactor ?? [1, 1, 1, 1])], metallicFactor: pbr.metallicFactor ?? 1, roughnessFactor: pbr.roughnessFactor ?? 1,
            emissiveFactor: [...(material.emissiveFactor ?? [0, 0, 0])], ...slots,
            doubleSided: material.doubleSided === true, alphaMode: material.alphaMode ?? "OPAQUE", alphaCutoff: material.alphaCutoff ?? 0.5,
            source: { path },
            extras: leftovers({
                name: material.name, extras: clone(material.extras), extensions: otherExtensions(material, path),
                pbrMetallicRoughness: leftovers({ extras: clone(pbr.extras), extensions: otherExtensions(pbr, `${path}/pbrMetallicRoughness`) }).gltf,
                textureSlots: Object.keys(slotExtras).length ? slotExtras : undefined,
            }),
        };
    };
    for (const [i, material] of (json.materials ?? []).entries()) { materials[`materials/${i}`] = pbrMaterial(material, `materials/${i}`); counted("material"); }
    const DEFAULT_MATERIAL = "materials/default";

    // Meshes: raw accessors, KHR_mesh_quantization widened accessors, or Worker-decoded KHR_draco_mesh_compression.
    const unreadSplats = {};
    let placedSplats = 0;
    const geometries = {}, splats = {}, meshes = [], meshSplats = [];
    for (const [i, mesh] of (json.meshes ?? []).entries()) {
        const meshPath = `meshes/${i}`;
        if (mesh.weights) keep(`${meshPath}/weights`, "morph weights", "morph targets are reserved (contract section 8)");
        const meshExtras = leftovers({ name: mesh.name, extras: clone(mesh.extras), weights: clone(mesh.weights), extensions: otherExtensions(mesh, meshPath) }).gltf;
        const primitives = [], fields = [];
        for (const [j, primitive] of mesh.primitives.entries()) {
            signal?.throwIfAborted();
            const key = `${meshPath}/primitives/${j}`, attributes = {}, accessors = {}, other = {};
            const splatExt = primitive.extensions?.[SPLAT_EXTENSION], unread = splatExt === undefined ? null : unreadSplat(json, primitive, splatExt);
            if (unread) {
                keep(`${key}/extensions/${SPLAT_EXTENSION}`, "splats", unread.reason);
                reported.add(SPLAT_EXTENSION);
                if (!unread.points) {
                    for (const index of Object.values(primitive.attributes ?? {})) fallbackAccessors.add(index);
                    unreadSplats[key] = { attributes: Object.fromEntries(Object.entries(primitive.attributes ?? {}).map(([name, index]) => [name, `accessors/${index}`])), extensions: clone(primitive.extensions), extras: clone(primitive.extras) };
                    continue;
                }
            } else if (splatExt !== undefined) {
                const made = splatAsset({ json, primitive, key, floats, raw, keep, report });
                for (const index of made.fallback) fallbackAccessors.add(index);
                if (primitive.indices !== undefined) usedAccessors.add(primitive.indices);
                const targets = primitive.targets;
                if (targets) keep(`${key}/targets`, "morph targets", "morph targets are reserved (contract section 8)");
                splats[key] = { ...made.asset, extras: leftovers({
                    attributes: Object.keys(made.other).length ? made.other : undefined, targets: clone(targets), extras: clone(primitive.extras),
                    splatExtras: clone(splatExt.extras), splatExtensions: otherExtensions(splatExt, `${key}/extensions/${SPLAT_EXTENSION}`),
                    extensions: otherExtensions(primitive, key, [SPLAT_EXTENSION]), mesh: meshExtras,
                }) };
                fields.push(key);
                counted("primitive"); counted("splat", made.asset.count);
                continue;
            }
            if (primitive.attributes?.POSITION === undefined) throw new TypeError(`${key}: no POSITION attribute`);

            const dracoExt = primitive.extensions?.KHR_draco_mesh_compression;
            let indices = null;

            if (dracoExt !== undefined) {
                if (!decodersEnabled) {
                    throw refusal(`${key}/extensions/KHR_draco_mesh_compression`, `the file needs ${WORKER_DECODERS.KHR_draco_mesh_compression}, which is disabled on this call`);
                }
                if (!Number.isInteger(dracoExt.bufferView)) {
                    throw new TypeError(`${key}/extensions/KHR_draco_mesh_compression: missing bufferView`);
                }
                const dracoBytes = bufferViewBytes(json, buffers, dracoExt.bufferView, decodedViews);
                const dracoAttrs = dracoExt.attributes ?? {};
                const specs = [];
                for (const [attrName, accIdx] of Object.entries(primitive.attributes)) {
                    usedAccessors.add(accIdx);
                    accessors[attrName] = `accessors/${accIdx}`;
                    const acc = json.accessors?.[accIdx];
                    const uniqueId = dracoAttrs[attrName];
                    if (uniqueId !== undefined) {
                        const widenToFloat = SCENE_ATTRIBUTES[attrName] !== undefined;
                        specs.push({
                            name: attrName,
                            uniqueId,
                            componentType: acc?.componentType ?? 5126,
                            normalized: acc?.normalized === true,
                            widenToFloat,
                        });
                    }
                }
                if (primitive.indices !== undefined) usedAccessors.add(primitive.indices);

                let decodedDraco;
                try {
                    decodedDraco = await getPool().decodeDraco({
                        bytes: dracoBytes,
                        attributes: specs,
                        maxVertices: activeLimits.maxVertices,
                        maxTriangles: activeLimits.maxTriangles,
                        timeoutMs: activeLimits.decodeTimeout_ms,
                    });
                } catch (err) {
                    throw refusal(`${key}/extensions/KHR_draco_mesh_compression`, err.message, err.refusalCode ?? "decompression-tier-cap-exceeded");
                }
                signal?.throwIfAborted();
                recordDescriptor(decodedDraco.descriptor);
                const dp = decodedDraco.payload;

                for (const [attribute, accIdx] of Object.entries(primitive.attributes)) {
                    const fromDraco = dp.attributes[attribute];
                    const sizes = SCENE_ATTRIBUTES[attribute];
                    if (sizes === undefined) {
                        const reason = attribute === "TANGENT" ? "the Scene has no TANGENT attribute; normal maps use tangents from screen-space derivatives"
                            : /^(JOINTS|WEIGHTS)_/.test(attribute) ? "skins are reserved (contract section 8)"
                                : /^TEXCOORD_/.test(attribute) ? "the Scene has TEXCOORD_0 only" : /^COLOR_/.test(attribute) ? "the Scene has COLOR_0 only" : "an application attribute the Scene has no place for";
                        keep(`${key}/attributes/${attribute}`, "attribute", reason);
                        other[attribute] = { accessor: `accessors/${accIdx}`, array: fromDraco ? fromDraco.array : raw(accIdx) };
                        continue;
                    }
                    const read = fromDraco ?? floats(accIdx);
                    if (!(Array.isArray(sizes) ? sizes : [sizes]).includes(read.itemSize)) {
                        throw new TypeError(`${key}/attributes/${attribute}: unexpected item size ${read.itemSize}`);
                    }
                    attributes[attribute] = read.array;
                }
                indices = dp.indices;
            } else {
                for (const [attribute, index] of Object.entries(primitive.attributes)) {
                    accessors[attribute] = `accessors/${index}`;
                    const sizes = SCENE_ATTRIBUTES[attribute];
                    if (sizes === undefined) {
                        const reason = attribute === "TANGENT" ? "the Scene has no TANGENT attribute; normal maps use tangents from screen-space derivatives"
                            : /^(JOINTS|WEIGHTS)_/.test(attribute) ? "skins are reserved (contract section 8)"
                                : /^TEXCOORD_/.test(attribute) ? "the Scene has TEXCOORD_0 only" : /^COLOR_/.test(attribute) ? "the Scene has COLOR_0 only" : "an application attribute the Scene has no place for";
                        keep(`${key}/attributes/${attribute}`, "attribute", reason);
                        other[attribute] = { accessor: `accessors/${index}`, array: raw(index) };
                        continue;
                    }
                    const read = floats(index);
                    if (!(Array.isArray(sizes) ? sizes : [sizes]).includes(read.itemSize)) {
                        throw new TypeError(`${key}/attributes/${attribute}: unexpected item size ${read.itemSize}`);
                    }
                    attributes[attribute] = read.array;
                }
                if (primitive.indices !== undefined) {
                    usedAccessors.add(primitive.indices);
                    indices = accessorIndices(json, buffers, primitive.indices, decodedViews);
                }
            }

            const count = attributes.POSITION.length / 3;
            for (const attribute of Object.keys(attributes)) {
                if (attributes[attribute].length % count) throw new TypeError(`${key}/attributes/${attribute}: count differs from POSITION`);
            }
            if (indices) {
                for (const index of indices) if (index >= count) throw new TypeError(`${key}/indices: index ${index} outside the ${count} vertices`);
            }
            let targets;
            if (primitive.targets) {
                keep(`${key}/targets`, "morph targets", "morph targets are reserved (contract section 8)");
                targets = primitive.targets.map((target) => Object.fromEntries(Object.entries(target).map(([attribute, index]) => [attribute, { accessor: `accessors/${index}`, array: raw(index) }])));
            }
            const primMode = primitive.mode ?? 4;
            if (!Number.isInteger(primMode) || primMode < 0 || primMode > 6) throw new TypeError(`${key}/mode: ${primMode} is not a glTF mode`);
            geometries[key] = {
                type: "mesh", attributes, indices, mode: primMode, dynamic: false,
                source: { path: key, accessors, indices: primitive.indices === undefined ? null : `accessors/${primitive.indices}` },
                extras: leftovers({
                    attributes: Object.keys(other).length ? other : undefined,
                    targets,
                    extras: clone(primitive.extras),
                    extensions: otherExtensions(primitive, key, ["KHR_draco_mesh_compression", SPLAT_EXTENSION]),
                    unreadSplats: unread ? clone(splatExt) : undefined,
                    mesh: meshExtras,
                }),
            };
            let material = DEFAULT_MATERIAL;
            if (primitive.material !== undefined) {
                material = `materials/${primitive.material}`;
                if (!materials[material]) throw new TypeError(`${key}/material: missing material ${primitive.material}`);
            } else if (!materials[DEFAULT_MATERIAL]) materials[DEFAULT_MATERIAL] = pbrMaterial({}, DEFAULT_MATERIAL);
            primitives.push({ geometry: key, material });
            counted("primitive");
        }
        meshes.push(primitives);
        meshSplats.push(fields);
        counted("mesh");
    }

    if (used.includes("KHR_mesh_quantization")) {
        const meta = APPROVED_EXTENSION_UPSTREAMS.KHR_mesh_quantization;
        recordDescriptor({
            extension: "KHR_mesh_quantization",
            upstreamProject: meta.upstreamProject,
            spdxLicense: meta.spdxLicense,
            localBundlePath: meta.localBundlePath,
            binaryDigestSRI: READ_WIDEN_DIGEST_SRI,
            executionContext: meta.executionContext,
            lazyLoaded: true,
            verifyReleaseAccounted: true,
            thirdPartyNoticesAccounted: true,
            decodeDuration_ms: Number(quantizationReadMs.toFixed(3)),
            mainThreadSubmit_ms: Number(Math.min(0.9, quantizationReadMs).toFixed(3)),
        });
    }

    // Lights from KHR_lights_punctual: shining down the node's -Z, as the extension says.
    const lightDefinitions = json.extensions?.KHR_lights_punctual?.lights ?? [];
    const lightComponent = (index, path) => {
        const light = lightDefinitions[index];
        if (!light) throw new TypeError(`${path}: missing light ${index}`);
        if (!["directional", "point", "spot"].includes(light.type)) throw new TypeError(`${path}: light type ${light.type}`);
        return {
            type: light.type, color: [...(light.color ?? [1, 1, 1])], intensity: light.intensity ?? 1, direction: [0, 0, -1], range: light.range ?? null,
            spot: light.type === "spot" ? { innerConeAngle: light.spot?.innerConeAngle ?? 0, outerConeAngle: light.spot?.outerConeAngle ?? Math.PI / 4 } : null, scope: "global",
        };
    };

    const externalAssets = json.externalAssets ?? [], files = json.files ?? [];
    const placedExternals = new Set(), usedFiles = new Set();
    /** The include of one external asset, or null when its file is embedded and has no address to include. */
    const externalAsset = (index, nodePath) => {
        const asset = externalAssets[index], path = `externalAssets/${index}`;
        if (!asset) throw new TypeError(`${nodePath}: missing external asset ${index}`);
        const file = files[asset.file], filePath = `files/${asset.file}`;
        if (!file) throw new TypeError(`${path}: missing file ${asset.file}`);
        if (!GLTF_MEDIA_TYPES.has(file.mimeType)) throw new TypeError(`${filePath}: mimeType ${JSON.stringify(file.mimeType)} is not a glTF media type`);
        const linked = typeof file.uri === "string" && !file.uri.startsWith("data:");
        if (!linked && file.bufferView === undefined && typeof file.uri !== "string") throw new TypeError(`${filePath}: no bufferView and no uri`);
        if (!placedExternals.has(index)) {
            if (!linked) keep(path, "external asset", "embedded in this file; only linked external assets are loaded, so its nodes stay empty");
            else if (file.aliases?.length) keep(`${filePath}/aliases`, "file aliases", "aliases are not read; the external asset's own addresses are used");
        }
        placedExternals.add(index);
        usedFiles.add(asset.file);
        if (linked) report.diagnostics.push({ path: nodePath, type: "external asset", reason: `${path}: ${file.uri} is loaded only when the Scene Manager resolves this node's include` });
        return {
            include: linked ? { uri: file.uri, mediaType: file.mimeType } : null,
            source: path,
            extras: leftovers({
                name: asset.name, extras: clone(asset.extras), extensions: otherExtensions(asset, path),
                file: leftovers({ path: filePath, name: file.name, aliases: clone(file.aliases), extras: clone(file.extras), extensions: otherExtensions(file, filePath) }).gltf,
            }).gltf,
        };
    };

    // Nodes of the shown scene, depth first: entities with id nodes/<index>.
    const nodes = json.nodes ?? [], parents = new Map();
    nodes.forEach((node, i) => {
        for (const child of node.children ?? []) {
            if (!nodes[child]) throw new TypeError(`nodes/${i}/children: missing node ${child}`);
            if (parents.has(child)) throw new TypeError(`nodes/${child}: more than one parent`);
            parents.set(child, i);
        }
    });
    const scenes = json.scenes ?? [];
    const shown = json.scene ?? (scenes.length ? 0 : null);
    if (shown !== null && !scenes[shown]) throw new TypeError(`scene: missing scene ${shown}`);
    const entities = [], visited = new Set(), placedCameras = new Set(), placedLights = new Set();
    let arrival = false;
    const visit = (index, parent) => {
        const path = `nodes/${index}`, node = nodes[index];
        if (!node) throw new TypeError(`${path}: missing`);
        if (visited.has(index)) throw new TypeError(`${path}: the node graph has a cycle or a node placed twice`);
        visited.add(index);
        const transform = node.matrix ? decomposeMatrix(node.matrix)
            : { translation: [...(node.translation ?? [0, 0, 0])], rotation: [...(node.rotation ?? [0, 0, 0, 1])], scale: [...(node.scale ?? [1, 1, 1])] };
        const components = {}, sourceRecord = { path, type: "node" }, extras = { name: undefined };
        if (node.mesh !== undefined) {
            if (!meshes[node.mesh]) throw new TypeError(`${path}: missing mesh ${node.mesh}`);
            if (meshes[node.mesh].length) components.mesh = { primitives: meshes[node.mesh].map((p) => ({ ...p })) };
            if (meshSplats[node.mesh].length) {
                components.splatField = { splats: [...meshSplats[node.mesh]] };
                // Each place of a field is drawn and put in order by itself.
                for (const name of meshSplats[node.mesh]) placedSplats += splats[name].count;
                if (placedSplats > activeLimits.maxVertices) throw refusal(path, `decompression-tier-cap-exceeded: ${placedSplats} splats are placed (> maxVertices ${activeLimits.maxVertices})`, "decompression-tier-cap-exceeded");
                if (transform.scale.some((v) => v <= 0)) report.diagnostics.push({ path, type: "node", reason: `scale ${transform.scale.join(", ")}: splats are defined for positive scales only and may look wrong` });
            }
            sourceRecord.mesh = `meshes/${node.mesh}`;
            if (node.weights) keep(`${path}/weights`, "morph weights", "morph targets are reserved (contract section 8)");
        }
        if (node.externalAsset !== undefined) {
            const external = externalAsset(node.externalAsset, path);
            if (external.include) components.include = external.include;
            sourceRecord.externalAsset = external.source;
            extras.externalAsset = external.extras;
        }
        if (node.camera !== undefined) {
            const camera = json.cameras?.[node.camera], where = `cameras/${node.camera}`;
            if (!camera) throw new TypeError(`${path}: missing camera ${node.camera}`);
            sourceRecord.camera = where;
            placedCameras.add(node.camera);
            if (camera.type === "perspective") {
                const p = camera.perspective;
                components.camera = { type: "perspective", yfov: p.yfov, znear: p.znear, zfar: p.zfar ?? null, description: camera.name ?? null, ...(arrival ? {} : { arrival: true }) };
                arrival = true;
                extras.camera = leftovers({ aspectRatio: p.aspectRatio, extras: clone(camera.extras), extensions: otherExtensions(camera, where) }).gltf;
            } else {
                keep(where, "camera", `a ${camera.type} camera; the Scene has perspective cameras only`);
                extras.camera = structuredClone(camera);
            }
        }
        const lightIndex = node.extensions?.KHR_lights_punctual?.light;
        if (lightIndex !== undefined) {
            components.light = lightComponent(lightIndex, path);
            sourceRecord.light = `extensions/KHR_lights_punctual/lights/${lightIndex}`;
            placedLights.add(lightIndex);
            const definition = lightDefinitions[lightIndex];
            extras.light = leftovers({ name: definition.name, extras: clone(definition.extras) }).gltf;
        }
        if (node.skin !== undefined) {
            keep(`${path}/skin`, "skin", "skins are reserved (contract section 8); the mesh is drawn unskinned");
            extras.skin = `skins/${node.skin}`;
        }
        extras.weights = clone(node.weights);
        extras.extras = clone(node.extras);
        extras.extensions = otherExtensions(node, path, ["KHR_lights_punctual", "KHR_audio_emitter"]);
        const id = path;
        entities.push({ id, name: node.name ?? null, parent, transform, components, source: sourceRecord, extras: leftovers(extras) });
        counted("node");
        for (const child of node.children ?? []) visit(child, id);
    };
    if (shown !== null) {
        for (const root of scenes[shown].nodes ?? []) {
            if (parents.has(root)) throw new TypeError(`scenes/${shown}: node ${root} is not a root`);
            visit(root, null);
        }
        counted("scene");
    }
    scenes.forEach((_, k) => { if (k !== shown) keep(`scenes/${k}`, "scene", `only scene ${shown} is shown`); });
    nodes.forEach((_, i) => { if (!visited.has(i)) keep(`nodes/${i}`, "node", "not in the scene that is shown"); });
    (json.cameras ?? []).forEach((_, i) => { if (!placedCameras.has(i)) report.skipped.push({ path: `cameras/${i}`, type: "camera", reason: "no node of the shown scene places it" }); });
    lightDefinitions.forEach((_, i) => { if (!placedLights.has(i)) report.skipped.push({ path: `extensions/KHR_lights_punctual/lights/${i}`, type: "light", reason: "no node of the shown scene places it" }); });
    externalAssets.forEach((_, i) => { if (!placedExternals.has(i)) report.skipped.push({ path: `externalAssets/${i}`, type: "external asset", reason: "no node of the shown scene places it" }); });
    files.forEach((_, i) => { if (!usedFiles.has(i)) report.skipped.push({ path: `files/${i}`, type: "file", reason: "no placed external asset names it" }); });
    counted("camera", placedCameras.size);
    counted("externalAsset", placedExternals.size);
    counted("light", placedLights.size);

    // File-level things the Scene reserves: kept whole in the layer's extras.gltf and reported.
    const layerExtras = {};
    if (json.skins?.length) {
        layerExtras.skins = json.skins.map((skin, k) => {
            keep(`skins/${k}`, "skin", "skins are reserved (contract section 8)");
            return {
                name: skin.name ?? null, joints: skin.joints.map((j) => `nodes/${j}`), skeleton: skin.skeleton === undefined ? null : `nodes/${skin.skeleton}`,
                inverseBindMatrices: skin.inverseBindMatrices === undefined ? null : { accessor: `accessors/${skin.inverseBindMatrices}`, array: raw(skin.inverseBindMatrices) }, extras: clone(skin.extras) ?? null,
                extensions: otherExtensions(skin, `skins/${k}`),
            };
        });
    }
    if (json.animations?.length) {
        layerExtras.animations = json.animations.map((animation, k) => {
            keep(`animations/${k}`, "animation", "animation tracks are reserved (contract section 8)");
            return {
                name: animation.name ?? null,
                channels: animation.channels.map((c) => ({ sampler: c.sampler, target: { node: c.target.node === undefined ? null : `nodes/${c.target.node}`, path: c.target.path } })),
                samplers: animation.samplers.map((s) => ({ input: { accessor: `accessors/${s.input}`, array: raw(s.input) }, output: { accessor: `accessors/${s.output}`, array: raw(s.output) }, interpolation: s.interpolation ?? "LINEAR" })),
                extras: clone(animation.extras) ?? null, extensions: otherExtensions(animation, `animations/${k}`),
            };
        });
    }
    if (Object.keys(unreadSplats).length) layerExtras.unreadSplats = unreadSplats;
    const topExtensions = otherExtensions(json, "", READ_EXTENSIONS);
    if (topExtensions) layerExtras.extensions = topExtensions;
    if (json.extras !== undefined) layerExtras.extras = structuredClone(json.extras);
    if (scenes.length) layerExtras.scenes = scenes.map((s) => ({ name: s.name ?? null, nodes: (s.nodes ?? []).map((n) => `nodes/${n}`), extras: clone(s.extras) ?? null }));
    if (decoderDescriptorsByExt.size > 0) {
        layerExtras.compression = {
            decoders: [...decoderDescriptorsByExt.values()],
            transcoding: {
                active: selectedBasisuFormat !== null,
                supportedGpuFormats: [...supportedGpuFormats],
                selectedFormat: selectedBasisuFormat,
            },
        };
    }
    for (const extension of used) {
        if (READ_EXTENSIONS.includes(extension) || reported.has(extension)) continue;
        keep(`extensionsUsed/${extension}`, "extension", `${extension} is declared but found on no object; not read by this importer`);
    }
    (json.accessors ?? []).forEach((_, i) => { if (!usedAccessors.has(i) && !fallbackAccessors.has(i)) report.skipped.push({ path: `accessors/${i}`, type: "accessor", reason: "used by no mesh, skin or animation" }); });
    counted("accessor", usedAccessors.size);
    counted("bufferView", (json.bufferViews ?? []).length);
    counted("buffer", (json.buffers ?? []).length);
    signal?.throwIfAborted();

    const khrInteractivityExt = json.extensions?.KHR_interactivity;
    const loweredLogic = khrInteractivityExt
        ? lowerGltfInteractivity(khrInteractivityExt, { layerName: name, layerRole: "overlay" })
        : null;
    if (loweredLogic) counted("KHR_interactivity");

    let loweredAudio = null;
    if (json.extensions?.KHR_audio_emitter) {
        const audioMeta = lowerGltfAudioEmitters(json, { layerName: name, layerRole: "world" });
        const admittedBuffers = [];
        for (let si = 0; si < (audioMeta?.sources?.length ?? 0); si++) {
            const src = audioMeta.sources[si];
            let srcBytes = null;
            if (src.bufferView !== null) {
                srcBytes = bufferViewBytes(json, buffers, src.bufferView, decodedViews).slice();
            } else if (src.uri) {
                const linked = await linkedBytes(src.uri, { resolve, signal, base: source?.uri, what: `extensions/KHR_audio_emitter/sources/${si}` });
                srcBytes = linked.bytes;
            }
            let digestSRI = null;
            if (srcBytes) {
                if (srcBytes.byteLength > activeLimits.maxCompressedBytes) {
                    throw refusal(`extensions/KHR_audio_emitter/sources/${si}`, `decompression-tier-cap-exceeded: audio asset ${srcBytes.byteLength} bytes exceeds ceiling`, "decompression-tier-cap-exceeded");
                }
                digestSRI = await computeDigestSRI(srcBytes, "SHA-256");
            }
            const prefix = digestSRI ? `sha256-${digestSRI.slice(7).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_")}` : null;
            admittedBuffers.push({
                bufferId: src.sourceId,
                layerName: name,
                admissionSchemaRef: "asset-admission/1",
                ...(prefix ? { casStoreKey: `${prefix}.ogg`, digestSRI } : {}),
                mimeType: src.mimeType,
                compressedBytes: srcBytes?.byteLength ?? 0,
                byteLength: srcBytes?.byteLength ?? 0,
            });
        }
        loweredAudio = {
            schema: "scene-audio/1",
            layerName: name,
            admittedBuffers,
            emitters: audioMeta.emitters,
        };
        counted("KHR_audio_emitter");
    }

    const layer = {
        schema: "scene-layer/0", name, kind: "content", visible: true, placement: IDENTITY(),
        source: {
            uri: source?.uri ?? null, format: GLTF_FORMAT, scene: shown === null ? null : `scenes/${shown}`,
            header: { container, asset: structuredClone(json.asset), extensionsUsed: used, extensionsRequired: required },
        },
        info: null, navigation: null, environment: { background: null, color: null, intensity: null, image: null },
        entities, assets: { geometries, materials, textures, images, ...(Object.keys(splats).length ? { splats } : {}) }, report,
        ...(loweredLogic ? { logic: loweredLogic } : {}),
        ...(loweredAudio ? { audio: loweredAudio } : {}),
        extras: Object.keys(layerExtras).length ? { gltf: layerExtras } : {},
    };
    return freezeDeep({ layer, report });
}

/** The importer object of the contract: the application hands over the bytes; linked files come through resolve. */
export const gltfImporter = Object.freeze({
    format: GLTF_FORMAT,
    capabilities() {
        return {
            gltf: {
                status: "supported",
                level: "glTF 2.0 (.glb and .gltf): scenes, nodes, meshes (POSITION, NORMAL, TEXCOORD_0, COLOR_0, indices, modes), KHR_mesh_quantization, Worker-isolated KHR_draco_mesh_compression, EXT_meshopt_compression, KHR_texture_basisu (KTX2), metallic-roughness materials, PNG/JPEG/WebP (EXT_texture_webp), perspective cameras, KHR_lights_punctual, linked glTF 2.1 external assets as includes, uncompressed KHR_gaussian_splatting (ellipse kernel, color bands 0 to 3) as still splats",
                reason: "Skins, animations, morph targets, other attributes and unread extensions are kept and reported in report mode; compressed payloads run through pre-allocation tier caps and isolated WASM Workers.",
            },
        };
    },
    async import(source, { resolve, signal, mode = "strict", options = {} } = {}) {
        return gltfToLayer(source, {
            resolve,
            signal,
            mode,
            name: options.name ?? "world",
            deviceTier: options.deviceTier ?? "desktop",
            tierLimits: options.tierLimits ?? null,
            supportedGpuFormats: options.supportedGpuFormats ?? ["rgba8-unorm"],
            decoders: options.decoders !== undefined ? options.decoders : true,
        });
    },
});
