// zeux/meshoptimizer WebAssembly codec (MIT License, Copyright 2016-2026 Arseny Kapoulkine).
const SIMD_DETECTOR = new Uint8Array([
    0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 3, 2, 0, 0, 5, 3, 1, 0, 1, 12, 1, 0, 10, 22, 2, 12, 0,
    65, 0, 65, 0, 65, 0, 252, 10, 0, 0, 11, 7, 0, 65, 0, 253, 15, 26, 11,
]);

const FILTERS = Object.freeze({
    NONE: "",
    OCTAHEDRAL: "meshopt_decodeFilterOct",
    QUATERNION: "meshopt_decodeFilterQuat",
    EXPONENTIAL: "meshopt_decodeFilterExp",
    COLOR: "meshopt_decodeFilterColor",
});

const DECODERS = Object.freeze({
    ATTRIBUTES: "meshopt_decodeVertexBuffer",
    TRIANGLES: "meshopt_decodeIndexBuffer",
    INDICES: "meshopt_decodeIndexSequence",
});

export async function createMeshoptCodec({ simdBytes, baseBytes }) {
    const chosen = WebAssembly.validate(SIMD_DETECTOR) ? simdBytes : (baseBytes ?? simdBytes);
    const { instance } = await WebAssembly.instantiate(chosen, {});
    instance.exports.__wasm_call_ctors();
    return Object.freeze({
        decodeBuffer({ count, byteStride, mode, filter = "NONE", sourceBytes }) {
            const decName = DECODERS[mode];
            if (!decName || typeof instance.exports[decName] !== "function") {
                throw new TypeError(`EXT_meshopt_compression: unsupported mode ${JSON.stringify(mode)}`);
            }
            const filterName = FILTERS[filter];
            if (filterName === undefined) {
                throw new TypeError(`EXT_meshopt_compression: unsupported filter ${JSON.stringify(filter)}`);
            }
            const sbrk = instance.exports.sbrk;
            const count4 = (count + 3) & ~3;
            const tp = sbrk(count4 * byteStride);
            const sp = sbrk(sourceBytes.byteLength);
            const heap = new Uint8Array(instance.exports.memory.buffer);
            heap.set(sourceBytes, sp);
            let res;
            try {
                res = instance.exports[decName](tp, count, byteStride, sp, sourceBytes.byteLength);
                if (res === 0 && filterName) {
                    instance.exports[filterName](tp, count4, byteStride);
                }
                if (res !== 0) {
                    throw new Error(`EXT_meshopt_compression: malformed compressed stream (code ${res})`);
                }
                const out = new Uint8Array(count * byteStride);
                out.set(new Uint8Array(instance.exports.memory.buffer, tp, count * byteStride));
                return out;
            } finally {
                sbrk(tp - sbrk(0));
            }
        },
    });
}
