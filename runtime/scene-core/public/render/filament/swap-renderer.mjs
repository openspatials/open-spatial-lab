// Live mid-session renderer swap coordinator (`ENGINE-TOPOLOGY.md` section 8;
// `FILAMENT-RENDERER-SPEC-V0.md` section 5.1).
//
// Swaps the active renderer (`Three.js <-> Filament`) against a live `Scene` at any `scene.revision = R`
// with zero world reload, preserving the live multi-layer stack, camera rig, lighting/environment state,
// posed avatars, triangleVisibilityMasks, and dynamic images while disposing the outgoing adapter 1x.

function canonicalAdapterName(adapter) {
    const k = String(adapter?.kind || "");
    if (k === "filament" || k.startsWith("filament")) return "filament";
    return "three";
}

function captureCameraFromAdapter(adapter) {
    if (typeof adapter?.getCameraTransform === "function") {
        return adapter.getCameraTransform();
    }
    const cam = adapter?.camera || adapter?._camera;
    if (cam?.position && cam?.quaternion) {
        return {
            position: typeof cam.position.toArray === "function" ? cam.position.toArray() : [...cam.position],
            quaternion: typeof cam.quaternion.toArray === "function" ? cam.quaternion.toArray() : [...cam.quaternion],
            fovDeg: cam.fov ?? 50,
            near: cam.near ?? 0.1,
            far: cam.far ?? 1000,
        };
    }
    return null;
}

function applyCameraToAdapter(adapter, camState) {
    if (!camState) return;
    if (typeof adapter?.setCameraRig === "function") {
        adapter.setCameraRig(camState);
        return;
    }
    const cam = adapter?.camera || adapter?._camera;
    if (cam?.position?.fromArray && cam?.quaternion?.fromArray) {
        cam.position.fromArray(camState.position);
        cam.quaternion.fromArray(camState.quaternion);
        if (camState.fovDeg !== undefined) cam.fov = camState.fovDeg;
        if (camState.near !== undefined) cam.near = camState.near;
        if (camState.far !== undefined) cam.far = camState.far;
        cam.updateProjectionMatrix?.();
        cam.updateMatrixWorld?.(true);
    }
}

export async function swapRenderer({
    scene,
    fromAdapter,
    toAdapter,
    container = null,
    mountOptions = {},
    step = 1,
    preserveCamera = true,
    lightingPreset = null,
    environmentResolver = undefined,
    environmentSpec = undefined,
} = {}) {
    if (!scene || scene.schema !== "scene/0") {
        throw new TypeError("swapRenderer requires a live Scene (schema: 'scene/0')");
    }
    if (!fromAdapter || !toAdapter) {
        throw new TypeError("swapRenderer requires both fromAdapter and toAdapter");
    }

    const revisionBefore = scene.revision;
    const capturedCamera = preserveCamera ? captureCameraFromAdapter(fromAdapter) : null;
    const savedResolver = environmentResolver !== undefined ? environmentResolver : fromAdapter._environmentResolver ?? null;
    const fromName = canonicalAdapterName(fromAdapter);
    const toName = canonicalAdapterName(toAdapter);

    // 1. Detach Scene and dispose outgoing adapter 1x
    if (typeof fromAdapter.detachScene === "function") {
        fromAdapter.detachScene();
    }
    fromAdapter.dispose();

    let previousDisposedExactlyOnce = Boolean(fromAdapter._disposed);
    if (fromAdapter.resourceLedger?.assertCleanDisposal) {
        fromAdapter.resourceLedger.assertCleanDisposal();
        previousDisposedExactlyOnce = true;
    }

    // 2. Mount incoming adapter if container supplied and not yet mounted, then await ready()
    if (container && !toAdapter._mounted && !toAdapter._renderer) {
        toAdapter.mount(container, { frameLoop: false, ...mountOptions });
    }
    await toAdapter.ready();

    // 3. Restore host environment resolver, lighting, and environment
    if (savedResolver !== null && typeof toAdapter.setEnvironmentResolver === "function") {
        toAdapter.setEnvironmentResolver(savedResolver);
    }
    if (lightingPreset && typeof toAdapter.setLighting === "function") {
        toAdapter.setLighting(lightingPreset);
    }
    if (environmentSpec !== undefined && typeof toAdapter.setEnvironment === "function") {
        await toAdapter.setEnvironment(environmentSpec);
    }

    // 4. Attach the live Scene at revision R (rebuilding from _seen === 0 with zero world reload)
    const rebuiltFromZero = (toAdapter._seen ?? 0) === 0;
    toAdapter.attachScene(scene);
    const syncedRevision = toAdapter.syncScene();

    if (capturedCamera) {
        applyCameraToAdapter(toAdapter, capturedCamera);
    }

    if (scene.revision !== revisionBefore || syncedRevision !== revisionBefore) {
        throw new Error(
            `swapRenderer mutated or desynchronized Scene revision (${revisionBefore} -> ${scene.revision})`,
        );
    }

    const traceEntry = {
        step,
        fromAdapter: fromName,
        toAdapter: toName,
        sceneRevision: syncedRevision,
        rebuiltFromZero,
        previousDisposedExactlyOnce,
    };

    if (Array.isArray(toAdapter._swapTrace)) {
        toAdapter._swapTrace.push(traceEntry);
    }
    if (Array.isArray(fromAdapter._swapTrace)) {
        fromAdapter._swapTrace.push(traceEntry);
    }

    return {
        adapter: toAdapter,
        sceneRevision: syncedRevision,
        camera: capturedCamera,
        traceEntry,
    };
}
