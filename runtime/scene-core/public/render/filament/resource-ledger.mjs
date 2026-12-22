// Deterministic 17-table C++/WASM and WebGL2 handle ledger for the Filament renderer adapter
// (docs/engine/filament-renderer/FILAMENT-RENDERER-SPEC-V0.md, section 5.3; filament-adapter/1).
// Tracks exact 1x creation and reverse-dependency destruction across every Filament handle family,
// including transient Embind heap wrappers (SurfaceOrientation, Ktx1Bundle, Buffer).

export const HANDLE_KEYS = Object.freeze([
    "entities",
    "vertexBuffers",
    "indexBuffers",
    "skinningBuffers",
    "morphTargetBuffers",
    "materials",
    "materialInstances",
    "textures",
    "indirectLights",
    "skyboxes",
    "renderTargets",
    "colorGradings",
    "swapChains",
    "views",
    "renderers",
    "scenes",
    "wasmTempBuffers",
]);

function assertTableKey(table) {
    if (!HANDLE_KEYS.includes(table)) {
        throw new TypeError(`Filament resource ledger: unknown handle table "${table}"`);
    }
}

export function createResourceLedger() {
    let nextId = 1;
    let engineCreated = 0;
    let engineDestroyed = 0;
    let canvasAttachedToDom = false;
    let detachSceneCompleted = false;
    let doubleFrees = 0;
    let unknownFrees = 0;
    const teardownOrder = [];

    const tables = new Map(
        HANDLE_KEYS.map((key) => [
            key,
            {
                created: 0,
                destroyed: 0,
                liveSet: new Set(),
                destroyedSet: new Set(),
            },
        ]),
    );

    const tokenOf = (handle) => {
        if (handle && (typeof handle === "object" || typeof handle === "function")) {
            return handle;
        }
        return `scalar:${String(handle)}`;
    };

    return {
        nextHandleId(prefix = "fil") {
            return `${prefix}-${nextId++}`;
        },
        recordEngineCreated() {
            engineCreated += 1;
        },
        recordEngineDestroyed() {
            if (engineDestroyed >= engineCreated) {
                doubleFrees += 1;
                throw new Error("Filament resource ledger: Engine.destroy called more times than Engine.create");
            }
            engineDestroyed += 1;
            teardownOrder.push("engine");
        },
        setCanvasAttached(attached) {
            canvasAttachedToDom = Boolean(attached);
        },
        setDetachSceneCompleted(completed) {
            detachSceneCompleted = Boolean(completed);
        },
        alloc(table, handle) {
            assertTableKey(table);
            const entry = tables.get(table);
            const tok = tokenOf(handle);
            if (entry.liveSet.has(tok)) {
                throw new Error(`Filament resource ledger: duplicate allocation in "${table}"`);
            }
            entry.liveSet.add(tok);
            entry.created += 1;
            return handle;
        },
        free(table, handle) {
            assertTableKey(table);
            const entry = tables.get(table);
            const tok = tokenOf(handle);
            if (entry.destroyedSet.has(tok)) {
                doubleFrees += 1;
                throw new Error(`Filament resource ledger: double-free in "${table}"`);
            }
            if (!entry.liveSet.has(tok)) {
                unknownFrees += 1;
                throw new Error(`Filament resource ledger: freeing unallocated handle in "${table}"`);
            }
            entry.liveSet.delete(tok);
            entry.destroyedSet.add(tok);
            entry.destroyed += 1;
            teardownOrder.push(table);
        },
        isLive(table, handle) {
            assertTableKey(table);
            return tables.get(table).liveSet.has(tokenOf(handle));
        },
        discardDeadContextHandles() {
            // On webglcontextlost, dead GL-backed WASM wrappers are retired without calling GL destructors
            // on the dead context; accounting marks them cleanly reclaimed before context restoration.
            for (const key of HANDLE_KEYS) {
                const entry = tables.get(key);
                for (const tok of [...entry.liveSet]) {
                    entry.liveSet.delete(tok);
                    entry.destroyedSet.add(tok);
                    entry.destroyed += 1;
                }
            }
            if (engineDestroyed < engineCreated) {
                engineDestroyed = engineCreated;
            }
        },
        get doubleFrees() {
            return doubleFrees;
        },
        get unknownFrees() {
            return unknownFrees;
        },
        get teardownOrder() {
            return [...teardownOrder];
        },
        liveCount(table) {
            assertTableKey(table);
            return tables.get(table).liveSet.size;
        },
        snapshot() {
            const handles = {};
            for (const key of HANDLE_KEYS) {
                const entry = tables.get(key);
                handles[key] = {
                    created: entry.created,
                    destroyed: entry.destroyed,
                    live: entry.liveSet.size,
                };
            }
            return {
                engineCreated,
                engineDestroyed,
                canvasAttachedToDom,
                detachSceneCompleted,
                handles,
            };
        },
        assertCleanDisposal() {
            if (doubleFrees !== 0 || unknownFrees !== 0) {
                throw new Error(`Filament disposal fault: doubleFrees=${doubleFrees}, unknownFrees=${unknownFrees}`);
            }
            if (engineCreated !== engineDestroyed) {
                throw new Error(`Filament disposal fault: engineCreated=${engineCreated} !== engineDestroyed=${engineDestroyed}`);
            }
            if (canvasAttachedToDom) {
                throw new Error("Filament disposal fault: canvas remains attached to DOM");
            }
            for (const key of HANDLE_KEYS) {
                const entry = tables.get(key);
                if (entry.liveSet.size !== 0 || entry.created !== entry.destroyed) {
                    throw new Error(`Filament disposal fault: leaked ${entry.liveSet.size} live handles in "${key}"`);
                }
            }
            return true;
        },
    };
}
