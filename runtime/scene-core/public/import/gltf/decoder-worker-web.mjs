// Browser Web Worker adapter for compressed-glTF WASM decoding.
// Mirrors runtime/extension-host/sandbox-web.mjs: spawns a module Worker and enforces a hard watchdog timeout
// (`decodeTimeout_ms`) via `worker.terminate()` so a malformed or hostile compressed payload cannot stall the page.
import { runDecoderGuest } from "./decoder-worker-guest.mjs";

const nowMs = () => globalThis.performance.now();
const oneLine = (err) => String((err && err.message) || err).replace(/\s+/g, " ").trim();

export function startDecoderWorker({ startMs = 5000 } = {}) {
    return new Promise((resolveStart) => {
        const worker = new Worker(new URL(import.meta.url), { type: "module" });
        let started = false;
        let ended = false;
        let nextId = 0;
        const pending = new Map();

        const killAll = (reason, budgetExceeded = false) => {
            if (!ended) {
                ended = true;
                worker.terminate();
            }
            for (const [, task] of [...pending]) {
                pending.delete(task.id);
                clearTimeout(task.watchdog);
                task.resolve({ ok: false, error: reason, budgetExceeded, callMs: Math.round(nowMs() - task.began) });
            }
        };

        const startTimer = setTimeout(() => {
            if (started) return;
            started = true;
            killAll(`decoder worker did not start within ${startMs} ms`);
            resolveStart({ ok: false, error: `decoder worker did not start within ${startMs} ms` });
        }, startMs);

        const handle = Object.freeze({
            get ended() { return ended; },
            call(op, args, timeoutMs = 5000, transfer = []) {
                if (ended) return Promise.resolve({ ok: false, error: `${op}: decoder worker has ended`, budgetExceeded: false });
                return new Promise((resolveCall) => {
                    const id = ++nextId;
                    const submitStart = nowMs();
                    const task = { id, op, resolve: resolveCall, timeoutMs, began: submitStart, submitMs: 0, watchdog: null };
                    task.watchdog = setTimeout(() => {
                        pending.delete(id);
                        const elapsed = Math.round(nowMs() - task.began);
                        killAll(`decompression-tier-cap-exceeded: ${op} exceeded decodeTimeout_ms (${timeoutMs} ms) and worker was terminated`, true);
                        resolveCall({
                            ok: false,
                            budgetExceeded: true,
                            callMs: elapsed,
                            error: `decompression-tier-cap-exceeded: ${op} exceeded decodeTimeout_ms (${timeoutMs} ms); worker terminated after ${elapsed} ms`,
                        });
                    }, timeoutMs);
                    pending.set(id, task);
                    worker.postMessage({ id, op, args }, transfer);
                    task.submitMs = Number((nowMs() - submitStart).toFixed(4));
                });
            },
            terminate() {
                killAll("decoder worker terminated");
            },
        });

        worker.addEventListener("message", ({ data: msg }) => {
            if (ended || !msg) return;
            if (msg.type === "ready") {
                if (!started) {
                    started = true;
                    clearTimeout(startTimer);
                    resolveStart({ ok: true, worker: handle });
                }
                return;
            }
            if (msg.type === "begin") {
                const task = pending.get(msg.id);
                if (task) task.began = nowMs();
                return;
            }
            if (msg.type === "end") {
                const task = pending.get(msg.id);
                if (!task) return;
                pending.delete(msg.id);
                clearTimeout(task.watchdog);
                task.resolve({
                    ok: Boolean(msg.ok),
                    error: msg.error ?? null,
                    budgetExceeded: false,
                    callMs: Number((nowMs() - task.began).toFixed(3)),
                    submitMs: task.submitMs,
                    payload: msg.payload ?? null,
                });
            }
        });

        worker.addEventListener("error", (event) => {
            if (event && typeof event.preventDefault === "function") event.preventDefault();
            const message = oneLine((event && event.message) || "decoder worker error");
            if (!started) {
                started = true;
                clearTimeout(startTimer);
                killAll(message);
                resolveStart({ ok: false, error: message });
                return;
            }
            killAll(`decoder worker failed: ${message}`);
        });
    });
}

const inDedicatedWorker = typeof globalThis.DedicatedWorkerGlobalScope === "function"
    && globalThis instanceof globalThis.DedicatedWorkerGlobalScope;
if (inDedicatedWorker) {
    runDecoderGuest({
        post: (msg, transfer = []) => globalThis.postMessage(msg, transfer),
        onMessage: (fn) => globalThis.addEventListener("message", (ev) => fn(ev.data)),
    });
}
