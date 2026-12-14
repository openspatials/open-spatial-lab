// Node worker_threads adapter for compressed-glTF WASM decoding.
// Mirrors runtime/extension-host/sandbox-node.mjs: runs inside an isolated worker_threads Worker with a main-thread
// watchdog timer that calls `worker.terminate()` on runaway WASM loops.
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { performance } from "node:perf_hooks";
import { runDecoderGuest } from "./decoder-worker-guest.mjs";

const oneLine = (err) => String((err && err.message) || err).replace(/\s+/g, " ").trim();

export function startDecoderWorker({ startMs = 5000 } = {}) {
    return new Promise((resolveStart) => {
        const worker = new Worker(new URL(import.meta.url), {
            workerData: { gltfDecoderWorker: true },
            resourceLimits: { maxOldGenerationSizeMb: 256 },
        });
        let started = false;
        let ended = false;
        let nextId = 0;
        const pending = new Map();

        const killAll = (reason, budgetExceeded = false) => {
            if (!ended) {
                ended = true;
                worker.terminate().catch(() => {});
            }
            for (const [, task] of [...pending]) {
                pending.delete(task.id);
                clearTimeout(task.watchdog);
                task.resolve({ ok: false, error: reason, budgetExceeded, callMs: Math.round(performance.now() - task.began) });
            }
        };

        const startTimer = setTimeout(() => {
            if (started) return;
            started = true;
            killAll(`decoder worker did not start within ${startMs} ms`);
            resolveStart({ ok: false, error: `decoder worker did not start within ${startMs} ms` });
        }, startMs);
        startTimer.unref?.();

        const handle = Object.freeze({
            get ended() { return ended; },
            call(op, args, timeoutMs = 5000, transfer = []) {
                if (ended) return Promise.resolve({ ok: false, error: `${op}: decoder worker has ended`, budgetExceeded: false });
                return new Promise((resolveCall) => {
                    const id = ++nextId;
                    const submitStart = performance.now();
                    const task = { id, op, resolve: resolveCall, timeoutMs, began: submitStart, submitMs: 0, watchdog: null };
                    task.watchdog = setTimeout(() => {
                        pending.delete(id);
                        const elapsed = Math.round(performance.now() - task.began);
                        killAll(`decompression-tier-cap-exceeded: ${op} exceeded decodeTimeout_ms (${timeoutMs} ms) and worker was terminated`, true);
                        resolveCall({
                            ok: false,
                            budgetExceeded: true,
                            callMs: elapsed,
                            error: `decompression-tier-cap-exceeded: ${op} exceeded decodeTimeout_ms (${timeoutMs} ms); worker terminated after ${elapsed} ms`,
                        });
                    }, timeoutMs);
                    pending.set(id, task);
                    worker.ref();
                    worker.postMessage({ id, op, args }, transfer);
                    task.submitMs = Number((performance.now() - submitStart).toFixed(4));
                });
            },
            terminate() {
                killAll("decoder worker terminated");
            },
        });

        worker.on("message", (msg) => {
            if (ended || !msg) return;
            if (msg.type === "ready") {
                if (!started) {
                    started = true;
                    clearTimeout(startTimer);
                    worker.unref();
                    resolveStart({ ok: true, worker: handle });
                }
                return;
            }
            if (msg.type === "begin") {
                const task = pending.get(msg.id);
                if (task) task.began = performance.now();
                return;
            }
            if (msg.type === "end") {
                const task = pending.get(msg.id);
                if (!task) return;
                pending.delete(msg.id);
                clearTimeout(task.watchdog);
                if (pending.size === 0) worker.unref();
                task.resolve({
                    ok: Boolean(msg.ok),
                    error: msg.error ?? null,
                    budgetExceeded: false,
                    callMs: Number((performance.now() - task.began).toFixed(3)),
                    submitMs: task.submitMs,
                    payload: msg.payload ?? null,
                });
            }
        });

        worker.on("error", (err) => {
            const msg = oneLine(err);
            if (!started) {
                started = true;
                clearTimeout(startTimer);
                killAll(msg);
                resolveStart({ ok: false, error: msg });
                return;
            }
            killAll(`decoder worker failed: ${msg}`);
        });

        worker.on("exit", () => {
            if (!started) {
                started = true;
                clearTimeout(startTimer);
                resolveStart({ ok: false, error: "decoder worker exited before startup" });
                return;
            }
            if (!ended) killAll("decoder worker exited unexpectedly");
        });
    });
}

if (!isMainThread && workerData && workerData.gltfDecoderWorker) {
    runDecoderGuest({
        post: (msg, transfer = []) => parentPort.postMessage(msg, transfer),
        onMessage: (fn) => parentPort.on("message", fn),
    });
}
