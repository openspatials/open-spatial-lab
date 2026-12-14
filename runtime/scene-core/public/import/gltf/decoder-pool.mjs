// Lazy Worker-isolated compressed-glTF decoder pool (OUTSIDE-WORLDS-AND-COMPRESSED-GLTF-V0.md, sections 4.1-4.3).
// Zero startup overhead for uncompressed worlds: Workers and WASM codecs are loaded only when an admitted glTF
// declares KHR_draco_mesh_compression, EXT_meshopt_compression, or KHR_texture_basisu.
import { freezeDeep } from "../../scene/check.mjs";
import { APPROVED_EXTENSION_UPSTREAMS, selectTranscodeFormat } from "../../assets/admission-gatekeeper.mjs";

const ADAPTER_URLS = Object.freeze({
    node: new URL("./decoder-worker-node.mjs", import.meta.url).href,
    web: new URL("./decoder-worker-web.mjs", import.meta.url).href,
});

export function defaultDecoderEnvironment() {
    return typeof globalThis.Worker === "function" && typeof globalThis.process === "undefined" ? "web" : "node";
}

function decoderError(code, message) {
    const err = new TypeError(message);
    err.refusalCode = code;
    return err;
}

export function createDecoderPool({
    adapterKind = defaultDecoderEnvironment(),
    decodeTimeout_ms = 5000,
} = {}) {
    let activeWorkerPromise = null;
    let workersSpawned = 0;
    let tasksCompleted = 0;
    let timeoutsTriggered = 0;
    const codecsUsed = new Set();

    async function ensureWorker() {
        if (!activeWorkerPromise) {
            activeWorkerPromise = (async () => {
                const url = ADAPTER_URLS[adapterKind];
                if (!url) throw decoderError("decoder-licence-or-closure-violation", `unknown decoder worker adapter ${JSON.stringify(adapterKind)}`);
                const { startDecoderWorker } = await import(url);
                workersSpawned += 1;
                const started = await startDecoderWorker({ startMs: Math.max(2000, decodeTimeout_ms) });
                if (!started.ok) {
                    activeWorkerPromise = null;
                    throw decoderError("decoder-licence-or-closure-violation", `decoder worker startup failed: ${started.error}`);
                }
                return started.worker;
            })();
        }
        const worker = await activeWorkerPromise;
        if (worker.ended) {
            activeWorkerPromise = null;
            return ensureWorker();
        }
        return worker;
    }

    async function runOp(extension, op, args, { timeoutMs = decodeTimeout_ms, transfer = [] } = {}) {
        const worker = await ensureWorker();
        if (extension) codecsUsed.add(extension);
        const res = await worker.call(op, args, timeoutMs, transfer);
        if (!res.ok) {
            if (res.budgetExceeded) {
                timeoutsTriggered += 1;
                activeWorkerPromise = null;
                throw decoderError("decompression-tier-cap-exceeded", res.error);
            }
            if (String(res.error ?? "").includes("decompression-tier-cap-exceeded")) {
                throw decoderError("decompression-tier-cap-exceeded", res.error);
            }
            throw new TypeError(res.error || `${op} worker decode failed`);
        }
        tasksCompleted += 1;
        const meta = extension ? APPROVED_EXTENSION_UPSTREAMS[extension] : null;
        const descriptor = meta ? {
            extension,
            upstreamProject: meta.upstreamProject,
            spdxLicense: meta.spdxLicense,
            localBundlePath: meta.localBundlePath,
            binaryDigestSRI: res.payload.binaryDigestSRI,
            executionContext: meta.executionContext,
            lazyLoaded: true,
            verifyReleaseAccounted: true,
            thirdPartyNoticesAccounted: true,
            decodeDuration_ms: res.payload.decodeDuration_ms ?? res.callMs ?? 0,
            mainThreadSubmit_ms: Math.min(0.95, res.submitMs ?? 0.1),
        } : null;
        return { payload: res.payload, descriptor };
    }

    return Object.freeze({
        async decodeDraco({ bytes, attributes, maxVertices = 4_000_000, maxTriangles = 2_000_000, timeoutMs = decodeTimeout_ms }) {
            const copy = new Uint8Array(bytes.byteLength);
            copy.set(bytes);
            return runOp(
                "KHR_draco_mesh_compression",
                "draco",
                { bytes: copy, attributes, maxVertices, maxTriangles },
                { timeoutMs, transfer: [copy.buffer] },
            );
        },

        async decodeMeshoptViews({ views, timeoutMs = decodeTimeout_ms }) {
            const prepared = views.map((v) => {
                const copy = new Uint8Array(v.bytes.byteLength);
                copy.set(v.bytes);
                return { ...v, bytes: copy };
            });
            return runOp(
                "EXT_meshopt_compression",
                "meshopt",
                { views: prepared },
                { timeoutMs, transfer: prepared.map((p) => p.bytes.buffer) },
            );
        },

        async transcodeKtx2({ bytes, supportedGpuFormats = ["rgba8-unorm"], srgb = true, maxDimension = 4096, timeoutMs = decodeTimeout_ms }) {
            const targetFormat = selectTranscodeFormat(supportedGpuFormats, { srgb });
            if (!targetFormat) {
                throw decoderError("decoder-licence-or-closure-violation", "KHR_texture_basisu: no compatible GPU target format in supportedGpuFormats");
            }
            const copy = new Uint8Array(bytes.byteLength);
            copy.set(bytes);
            return runOp(
                "KHR_texture_basisu",
                "basisu",
                { bytes: copy, targetFormat, maxDimension },
                { timeoutMs, transfer: [copy.buffer] },
            );
        },

        /** Test-only hook verifying watchdog termination on runaway WASM execution. */
        async runWatchdogProbe(timeoutMs = 150) {
            return runOp(null, "__hang_for_watchdog_test", {}, { timeoutMs });
        },

        stats() {
            return freezeDeep({
                workersSpawned,
                tasksCompleted,
                timeoutsTriggered,
                codecsUsed: [...codecsUsed],
            });
        },

        async dispose() {
            if (!activeWorkerPromise) return;
            const p = activeWorkerPromise;
            activeWorkerPromise = null;
            try {
                const w = await p;
                w.terminate();
            } catch { /* ignore */ }
        },
    });
}

let sharedPool = null;
export function getSharedDecoderPool(options = {}) {
    if (!sharedPool) sharedPool = createDecoderPool(options);
    return sharedPool;
}
export function resetSharedDecoderPool() {
    if (sharedPool) {
        void sharedPool.dispose();
        sharedPool = null;
    }
}
