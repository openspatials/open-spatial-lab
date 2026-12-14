// Worker guest for lazy compressed-glTF WASM decoding (OUTSIDE-WORLDS-AND-COMPRESSED-GLTF-V0.md, section 4.2).
// Runs inside DedicatedWorkerGlobalScope in browsers or worker_threads in Node. Imports zero drawing code and
// instantiates each codec (Draco, Meshopt, BasisU) lazily on first demand.

const BASIS_FORMAT_CODES = Object.freeze({
    "astc-4x4-srgb": 10,
    "astc-4x4-linear": 10,
    "bc7-srgb": 7,
    "bc7-linear": 7,
    "etc2-rgba8-srgb": 1,
    "etc2-rgba8-linear": 1,
    "rgba8-unorm": 13,
});

const COMPONENT_ARRAYS = Object.freeze({
    5120: Int8Array,
    5121: Uint8Array,
    5122: Int16Array,
    5123: Uint16Array,
    5125: Uint32Array,
    5126: Float32Array,
});

const NORMALIZE_DIVISORS = Object.freeze({
    5120: 127,
    5121: 255,
    5122: 32767,
    5123: 65535,
});

const nowMs = () => globalThis.performance.now();
const oneLine = (err) => String((err && err.message) || err).replace(/\s+/g, " ").trim();

export function runDecoderGuest(channel) {
    let dracoPromise = null;
    let meshoptPromise = null;
    let basisPromise = null;

    const ensureDraco = () => {
        if (!dracoPromise) {
            dracoPromise = (async () => {
                const [{ DracoDecoderModule }, { getWasmBinary, WASM_DIGEST_SRI }] = await Promise.all([
                    import("./decoders/draco/draco-codec.mjs"),
                    import("./decoders/draco/draco-wasm-base64.mjs"),
                ]);
                const wasmBinary = getWasmBinary();
                const draco = await DracoDecoderModule({
                    wasmBinary,
                    onAbort(reason) {
                        throw new Error(`Draco WASM aborted: ${reason}`);
                    },
                });
                return { draco, digestSRI: WASM_DIGEST_SRI };
            })();
        }
        return dracoPromise;
    };

    const ensureMeshopt = () => {
        if (!meshoptPromise) {
            meshoptPromise = (async () => {
                const [{ createMeshoptCodec }, { getWasmBinary, getWasmBaseBinary, WASM_DIGEST_SRI }] = await Promise.all([
                    import("./decoders/meshopt/meshopt-codec.mjs"),
                    import("./decoders/meshopt/meshopt-wasm-base64.mjs"),
                ]);
                const codec = await createMeshoptCodec({
                    simdBytes: getWasmBinary(),
                    baseBytes: getWasmBaseBinary(),
                });
                return { codec, digestSRI: WASM_DIGEST_SRI };
            })();
        }
        return meshoptPromise;
    };

    const ensureBasis = () => {
        if (!basisPromise) {
            basisPromise = (async () => {
                const [{ BASIS }, { getWasmBinary, WASM_DIGEST_SRI }] = await Promise.all([
                    import("./decoders/basisu/basisu-codec.mjs"),
                    import("./decoders/basisu/basisu-wasm-base64.mjs"),
                ]);
                const mod = await BASIS({
                    wasmBinary: getWasmBinary(),
                    onAbort(reason) {
                        throw new Error(`BasisU WASM aborted: ${reason}`);
                    },
                });
                mod.initializeBasis();
                return { basis: mod, digestSRI: WASM_DIGEST_SRI };
            })();
        }
        return basisPromise;
    };

    async function handleDraco(args) {
        const t0 = nowMs();
        const { draco, digestSRI } = await ensureDraco();
        const decoder = new draco.Decoder();
        let geometry = null;
        try {
            const bytes = args.bytes instanceof Uint8Array ? args.bytes : new Uint8Array(args.bytes);
            const signedInput = new Int8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
            const geomType = decoder.GetEncodedGeometryType(signedInput);
            let status;
            if (geomType === draco.TRIANGULAR_MESH) {
                geometry = new draco.Mesh();
                status = decoder.DecodeArrayToMesh(signedInput, signedInput.byteLength, geometry);
            } else if (geomType === draco.POINT_CLOUD) {
                geometry = new draco.PointCloud();
                status = decoder.DecodeArrayToPointCloud(signedInput, signedInput.byteLength, geometry);
            } else {
                throw new Error("KHR_draco_mesh_compression: unsupported encoded geometry type");
            }
            if (!status.ok() || !geometry.ptr) {
                throw new Error(`KHR_draco_mesh_compression: ${status.error_msg()}`);
            }
            const numPoints = geometry.num_points();
            const numFaces = geomType === draco.TRIANGULAR_MESH ? geometry.num_faces() : 0;
            if (args.maxVertices && numPoints > args.maxVertices) {
                throw new Error(`decompression-tier-cap-exceeded: Draco mesh decoded ${numPoints} vertices (> cap ${args.maxVertices})`);
            }
            if (args.maxTriangles && numFaces > args.maxTriangles) {
                throw new Error(`decompression-tier-cap-exceeded: Draco mesh decoded ${numFaces} triangles (> cap ${args.maxTriangles})`);
            }

            const transfer = [];
            const attributes = {};
            for (const spec of args.attributes ?? []) {
                const { name, uniqueId, componentType = 5126, normalized = false, widenToFloat = true } = spec;
                const attr = decoder.GetAttributeByUniqueId(geometry, uniqueId);
                if (!attr || !attr.ptr) {
                    throw new Error(`KHR_draco_mesh_compression: missing Draco attribute ${name} (uniqueId=${uniqueId})`);
                }
                const itemSize = attr.num_components();
                const TargetArray = widenToFloat ? Float32Array : (COMPONENT_ARRAYS[componentType] ?? Float32Array);
                const dracoType = TargetArray === Float32Array ? draco.DT_FLOAT32
                    : TargetArray === Int8Array ? draco.DT_INT8
                    : TargetArray === Uint8Array ? draco.DT_UINT8
                    : TargetArray === Int16Array ? draco.DT_INT16
                    : TargetArray === Uint16Array ? draco.DT_UINT16
                    : draco.DT_UINT32;

                if (widenToFloat && componentType !== 5126 && normalized && attr.data_type() !== draco.DT_FLOAT32) {
                    const RawType = COMPONENT_ARRAYS[componentType] ?? Int16Array;
                    const rawDracoType = RawType === Int8Array ? draco.DT_INT8
                        : RawType === Uint8Array ? draco.DT_UINT8
                        : RawType === Int16Array ? draco.DT_INT16
                        : draco.DT_UINT16;
                    const rawByteLen = numPoints * itemSize * RawType.BYTES_PER_ELEMENT;
                    const ptr = draco._malloc(rawByteLen);
                    let rawCopy;
                    try {
                        if (!decoder.GetAttributeDataArrayForAllPoints(geometry, attr, rawDracoType, rawByteLen, ptr)) {
                            throw new Error(`KHR_draco_mesh_compression: failed reading quantized attribute ${name}`);
                        }
                        rawCopy = new RawType(draco.HEAPF32.buffer, ptr, numPoints * itemSize).slice();
                    } finally {
                        draco._free(ptr);
                    }
                    const divisor = NORMALIZE_DIVISORS[componentType] ?? 1;
                    const widened = new Float32Array(rawCopy.length);
                    for (let i = 0; i < rawCopy.length; i++) widened[i] = Math.max(-1, rawCopy[i] / divisor);
                    attributes[name] = { array: widened, itemSize, count: numPoints };
                    transfer.push(widened.buffer);
                } else {
                    const byteLen = numPoints * itemSize * TargetArray.BYTES_PER_ELEMENT;
                    const ptr = draco._malloc(byteLen);
                    let out;
                    try {
                        if (!decoder.GetAttributeDataArrayForAllPoints(geometry, attr, dracoType, byteLen, ptr)) {
                            throw new Error(`KHR_draco_mesh_compression: failed reading attribute ${name}`);
                        }
                        out = new TargetArray(draco.HEAPF32.buffer, ptr, numPoints * itemSize).slice();
                    } finally {
                        draco._free(ptr);
                    }
                    attributes[name] = { array: out, itemSize, count: numPoints };
                    transfer.push(out.buffer);
                }
            }

            let indices = null;
            if (geomType === draco.TRIANGULAR_MESH) {
                const numIndices = numFaces * 3;
                const byteLen = numIndices * 4;
                const ptr = draco._malloc(byteLen);
                let u32;
                try {
                    if (!decoder.GetTrianglesUInt32Array(geometry, byteLen, ptr)) {
                        throw new Error("KHR_draco_mesh_compression: failed reading triangle indices");
                    }
                    u32 = new Uint32Array(draco.HEAPF32.buffer, ptr, numIndices).slice();
                } finally {
                    draco._free(ptr);
                }
                indices = numPoints <= 65535 ? Uint16Array.from(u32) : u32;
                transfer.push(indices.buffer);
            }

            return {
                payload: {
                    numPoints,
                    numFaces,
                    attributes,
                    indices,
                    binaryDigestSRI: digestSRI,
                    decodeDuration_ms: Number((nowMs() - t0).toFixed(3)),
                },
                transfer,
            };
        } finally {
            if (geometry) draco.destroy(geometry);
            draco.destroy(decoder);
        }
    }

    async function handleMeshopt(args) {
        const t0 = nowMs();
        const { codec, digestSRI } = await ensureMeshopt();
        const views = args.views ?? [args];
        const decodedViews = [];
        const transfer = [];
        for (const item of views) {
            const sourceBytes = item.bytes instanceof Uint8Array ? item.bytes : new Uint8Array(item.bytes);
            const out = codec.decodeBuffer({
                count: item.count,
                byteStride: item.byteStride,
                mode: item.mode,
                filter: item.filter ?? "NONE",
                sourceBytes,
            });
            decodedViews.push({ index: item.index ?? 0, bytes: out });
            transfer.push(out.buffer);
        }
        return {
            payload: {
                views: decodedViews,
                binaryDigestSRI: digestSRI,
                decodeDuration_ms: Number((nowMs() - t0).toFixed(3)),
            },
            transfer,
        };
    }

    async function handleBasis(args) {
        const t0 = nowMs();
        const { basis, digestSRI } = await ensureBasis();
        const sourceBytes = args.bytes instanceof Uint8Array ? args.bytes : new Uint8Array(args.bytes);
        const targetFormat = args.targetFormat ?? "rgba8-unorm";
        const basisCode = BASIS_FORMAT_CODES[targetFormat];
        if (basisCode === undefined) {
            throw new Error(`KHR_texture_basisu: unsupported targetFormat ${JSON.stringify(targetFormat)}`);
        }
        const ktx2 = new basis.KTX2File(sourceBytes);
        const cleanup = () => {
            try { ktx2.close(); } catch { /* ignore */ }
            try { ktx2.delete(); } catch { /* ignore */ }
        };
        try {
            if (!ktx2.isValid()) throw new Error("KHR_texture_basisu: invalid KTX2 container");
            const width = ktx2.getWidth();
            const height = ktx2.getHeight();
            const levels = ktx2.getLevels();
            const hasAlpha = Boolean(ktx2.getHasAlpha());
            if (!width || !height || !levels) throw new Error("KHR_texture_basisu: zero-dimension KTX2 texture");
            if (args.maxDimension && (width > args.maxDimension || height > args.maxDimension)) {
                throw new Error(`decompression-tier-cap-exceeded: KTX2 ${width}x${height} exceeds maxTextureDimension_px ${args.maxDimension}`);
            }
            if (!ktx2.startTranscoding()) {
                throw new Error("KHR_texture_basisu: BasisU startTranscoding() failed");
            }
            const mipLevels = [];
            const transfer = [];
            for (let level = 0; level < levels; level++) {
                const info = ktx2.getImageLevelInfo(level, 0, 0);
                const mipWidth = levels > 1 ? info.origWidth : info.width;
                const mipHeight = levels > 1 ? info.origHeight : info.height;
                const byteLength = ktx2.getImageTranscodedSizeInBytes(level, 0, 0, basisCode);
                const dst = new Uint8Array(byteLength);
                const ok = ktx2.transcodeImage(dst, level, 0, 0, basisCode, 0, -1, -1);
                if (!ok) {
                    throw new Error(`KHR_texture_basisu: transcodeImage failed at mip ${level} for ${targetFormat}`);
                }
                mipLevels.push({
                    level,
                    width: mipWidth,
                    height: mipHeight,
                    byteLength: dst.byteLength,
                    bytes: dst,
                });
                transfer.push(dst.buffer);
            }
            return {
                payload: {
                    width,
                    height,
                    levels,
                    hasAlpha,
                    transcodedFormat: targetFormat,
                    mipLevels,
                    binaryDigestSRI: digestSRI,
                    decodeDuration_ms: Number((nowMs() - t0).toFixed(3)),
                },
                transfer,
            };
        } finally {
            cleanup();
        }
    }

    channel.onMessage(async (msg) => {
        if (!msg || typeof msg.id !== "number") return;
        channel.post({ type: "begin", id: msg.id });
        try {
            if (msg.op === "__hang_for_watchdog_test") {
                // Deliberate runaway CPU spin used by asset-admission-kit-check.mjs to verify worker.terminate().
                while (true) { /* spin */ }
            }
            let result;
            if (msg.op === "draco") result = await handleDraco(msg.args);
            else if (msg.op === "meshopt") result = await handleMeshopt(msg.args);
            else if (msg.op === "basisu") result = await handleBasis(msg.args);
            else throw new Error(`Unknown decoder op ${JSON.stringify(msg.op)}`);
            channel.post({ type: "end", id: msg.id, ok: true, payload: result.payload }, result.transfer);
        } catch (err) {
            channel.post({ type: "end", id: msg.id, ok: false, error: oneLine(err) });
        }
    });

    channel.post({ type: "ready" });
}
