import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as THREE from "three";
import { nodeChecks } from "../tools/behavior/node-checks.mjs";
import { createScene, setSceneRtcFrame } from "../runtime/scene-core/public/scene/scene.mjs";
import { createAssetAdmissionGatekeeper } from "../runtime/scene-core/public/assets/admission-gatekeeper.mjs";
import { computeDigestSRI } from "../runtime/scene-core/public/assets/cas-store.mjs";
import {
    ASSET_ADMISSION_HANDOFF,
    buildFailurePlaceholder,
    createUriResolver,
    evaluateUriResolverRecord,
    MEDIA_TYPE_DISPATCH,
    parseDidUri,
    parseSpatialddsUri,
    resolveMediaTypeDispatch,
} from "../runtime/scene-core/public/assets/uri-resolver.mjs";
import {
    createEarthCrsOriginManager,
    ecefToEus,
    ecefToGeodetic,
    enuToEusVec3,
    eusToEnuVec3,
    eusToEcef,
    evaluateEarthCrsOrigin,
    frameFromGeoPose,
    geodeticToEcef,
    geodeticToEus,
    measureGpuFloat32ErrorM,
    readGeoPose,
    ROTATION_CONVENTION,
    vec3Norm,
    vec3Sub,
    WGS84,
} from "../runtime/scene-core/public/scene/earth-crs.mjs";
import {
    createWorldModelLayerRuntime,
    evaluateWorldModelLayer,
    IDENTITY_PLACEMENT,
} from "../runtime/scene-core/public/scene/world-model-layer.mjs";
import * as wowGeoPose from "../web/wow-geopose.mjs";
import { createRenderAdapterRegistry } from "../runtime/scene-core/public/render-adapter/registry.mjs";
import { createSceneView } from "../runtime/scene-core/public/render/three/scene-view.mjs";

const fixtureUrl = (name) => new URL(`./fixtures/geospatial-wml-kit/${name}`, import.meta.url);
const loadFixture = (name) => JSON.parse(readFileSync(fixtureUrl(name), "utf8"));

const { check, finish } = nodeChecks("geospatial-wml-kit");

const IDENTITY = { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] };

const makeHeadlessCanvas = () => ({
    width: 64,
    height: 64,
    getContext: (kind) => (kind === "2d" ? {
        font: "",
        textBaseline: "",
        fillStyle: "",
        measureText: (s) => ({ width: Math.max(8, String(s).length * 24) }),
        clearRect() {},
        fillText() {},
        getImageData: (_x, _y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    } : null),
    addEventListener() {},
    removeEventListener() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 640, height: 480 }),
});

const makeContainer = (width = 640, height = 480) => {
    const children = [];
    return {
        clientWidth: width,
        clientHeight: height,
        children,
        appendChild(node) {
            children.push(node);
            node.parentNode = this;
        },
        removeChild(node) {
            const idx = children.indexOf(node);
            if (idx >= 0) children.splice(idx, 1);
            node.parentNode = null;
        },
    };
};

const makeBoxLayer = (entityId = "landmark-0") => ({
    kind: "content",
    role: "overlay",
    source: { uri: `https://worlds.example.org/${entityId}.glb`, format: "gltf" },
    environment: null,
    navigation: null,
    placement: { ...IDENTITY },
    entities: [
        {
            id: entityId,
            name: entityId,
            parent: null,
            transform: { ...IDENTITY },
            components: { mesh: { primitives: [{ geometry: "box-0", material: "mat-0" }] } },
            source: null,
            extras: {},
        },
    ],
    assets: {
        geometries: { "box-0": { type: "box", size: [1, 1, 1] } },
        materials: {
            "mat-0": {
                model: "pbr",
                colorSpace: "linear",
                baseColorFactor: [0.8, 0.7, 0.5, 1],
                metallicFactor: 0.1,
                roughnessFactor: 0.6,
                emissiveFactor: [0, 0, 0],
                doubleSided: true,
                alphaMode: "OPAQUE",
            },
        },
        textures: {},
        images: {},
    },
});

const SEATTLE = { lat: 47.6062, lon: -122.3321, h: 10.0 };
const NYC = { lat: 40.7128, lon: -74.006, h: 10.0 };
const MINIMAL_GLTF = JSON.stringify({
    asset: { version: "2.0" },
    scenes: [{ nodes: [0] }],
    nodes: [{ name: "Landmark" }],
});

await check(
    "uri-resolver-positive-conformance",
    "Offline uri-resolver/1 validates DID and SpatialDDS positive fixtures, chained <=2 hops, and deterministic mediaType dispatch with zero raw fetch",
    async () => {
        for (const name of ["fixture-uri-resolver-did-service.json", "fixture-uri-resolver-spatialdds.json"]) {
            const doc = loadFixture(name);
            const evalRes = evaluateUriResolverRecord(doc);
            assert.equal(evalRes.ok, true, `${name} failed: ${JSON.stringify(evalRes.violations)}`);
            assert.equal(evalRes.decision, "resolved-for-admission");
        }

        assert.equal(resolveMediaTypeDispatch("model/gltf+json"), "gltf-importer");
        assert.equal(resolveMediaTypeDispatch("model/gltf-binary"), "gltf-importer");
        assert.equal(resolveMediaTypeDispatch("model/x3d+xml"), "x3d-importer");
        assert.equal(resolveMediaTypeDispatch("model/x3d+json"), "x3d-importer");
        assert.equal(resolveMediaTypeDispatch("application/wow+json"), "wow-importer");
        assert.equal(resolveMediaTypeDispatch("application/vnd.omg.wml+json"), "wml-importer");
        assert.equal(resolveMediaTypeDispatch("application/wasm"), "extension-wasm");
        assert.equal(resolveMediaTypeDispatch("application/octet-stream"), "refuse-unregistered");
        assert.equal(Object.keys(MEDIA_TYPE_DISPATCH).length, 7);

        const sri = await computeDigestSRI(new TextEncoder().encode(MINIMAL_GLTF));
        const didParsed = parseDidUri("did:web:place.example.org?service=world-manifest&relativeRef=room%2Fscene.gltf");
        assert.equal(didParsed.ok, true);
        assert.equal(didParsed.serviceId, "world-manifest");
        assert.equal(didParsed.relativeRef, "room/scene.gltf");

        const ddsParsed = parseSpatialddsUri("spatialdds://broker.example.net/ar-landmarks/pier66-sign");
        assert.equal(ddsParsed.ok, true);
        assert.equal(ddsParsed.authority, "broker.example.net");

        const resolver = createUriResolver({
            environment: "production",
            didDocuments: {
                "did:web:place.example.org": {
                    didDocumentOrigin: "https://place.example.org",
                    service: [
                        {
                            id: "world-manifest",
                            serviceEndpoint: "https://place.example.org/assets/",
                            mediaType: "model/gltf+json",
                            expectedDigestSRI: sri,
                            resolvedEndpointIp: "93.184.215.14",
                        },
                        {
                            id: "chained-service",
                            serviceEndpoint: "spatialdds://broker.example.net/ar-landmarks/pier66-sign",
                        },
                        {
                            id: "too-many-hops",
                            serviceEndpoint: "did:web:hop2.example.org?service=step2",
                        },
                    ],
                },
                "did:web:hop2.example.org": {
                    didDocumentOrigin: "https://hop2.example.org",
                    service: [
                        {
                            id: "step2",
                            serviceEndpoint: "spatialdds://broker.example.net/ar-landmarks/hop3",
                        },
                    ],
                },
            },
            spatialddsDirectory: {
                "spatialdds://broker.example.net/ar-landmarks/pier66-sign": {
                    serviceEndpointRaw: "https://assets.broker.example.net/landmarks/pier66-sign.gltf",
                    mediaType: "model/gltf+json",
                    expectedDigestSRI: sri,
                    resolvedEndpointIp: "93.184.215.15",
                },
                "spatialdds://broker.example.net/ar-landmarks/hop3": {
                    serviceEndpointRaw: "spatialdds://broker.example.net/ar-landmarks/pier66-sign",
                },
            },
        });

        const didRes = await resolver.resolve("did:web:place.example.org?service=world-manifest&relativeRef=room%2Fscene.gltf", {
            quietDiscovery: { engaged: false, stage: "card", contentRole: "discovery-manifest", declaredOrigin: "https://place.example.org" },
        });
        assert.equal(didRes.decision.status, "resolved-for-admission");
        assert.equal(didRes.resolutionTrace.resolvedUrl, "https://place.example.org/assets/room/scene.gltf");
        assert.equal(didRes.assetAdmissionHandoff.mediaTypeDispatch, "gltf-importer");
        assert.equal(didRes.resolutionTrace.resolverFetchedRawContent, false);
        assert.equal(didRes.assetAdmissionHandoff.targetSchemaRef, ASSET_ADMISSION_HANDOFF.targetSchemaRef);

        const chainedRes = await resolver.resolve("did:web:place.example.org?service=chained-service", {
            quietDiscovery: { engaged: true, contentRole: "asset-payload" },
        });
        assert.equal(chainedRes.decision.status, "resolved-for-admission");
        assert.equal(chainedRes.resolutionTrace.resolutionHops, 2);
        assert.equal(chainedRes.resolutionTrace.resolvedUrl, "https://assets.broker.example.net/landmarks/pier66-sign.gltf");

        const hopLimitDenied = await resolver.resolve("did:web:place.example.org?service=too-many-hops", {
            quietDiscovery: { engaged: true, contentRole: "asset-payload" },
        });
        assert.equal(hopLimitDenied.decision.status, "refused");
        assert.equal(hopLimitDenied.failurePlaceholder.code, "hop-limit-exceeded");
    },
);

await check(
    "uri-resolver-gatekeeper-handoff",
    "Resolved did:/spatialdds:// descriptors flow seamlessly into asset-admission/1 while direct non-HTTPS URLs stay refused",
    async () => {
        const gltfBytes = new TextEncoder().encode(MINIMAL_GLTF);
        const sri = await computeDigestSRI(gltfBytes);

        const resolver = createUriResolver({
            environment: "production",
            spatialddsDirectory: {
                "spatialdds://broker.example.net/worlds/welcome-manifest": {
                    serviceEndpointRaw: "https://worlds.openspatiallab.org/assets/welcome.gltf",
                    mediaType: "model/gltf+json",
                    expectedDigestSRI: sri,
                    resolvedEndpointIp: "93.184.215.16",
                },
            },
        });

        const gatekeeper = createAssetAdmissionGatekeeper({
            environment: "production",
            deviceTier: "desktop",
            uriResolver: resolver,
        });

        const admitted = await gatekeeper.resolve("spatialdds://broker.example.net/worlds/welcome-manifest", {
            bytes: gltfBytes,
            expectedDigestSRI: sri,
        });
        assert.equal(admitted.mediaType, "model/gltf+json");
        assert.equal(admitted.record.decision.status, "admitted");
        assert.equal(admitted.uriResolution.resolutionTrace.resolverFetchedRawContent, false);
        assert.equal(admitted.uriResolution.assetAdmissionHandoff.targetSchemaRef, "asset-admission/1");

        await assert.rejects(
            () => gatekeeper.resolve("file:///etc/passwd", { bytes: gltfBytes }),
            (err) => err.refusalCode === "scheme-not-allowed",
        );

        const standaloneGate = createAssetAdmissionGatekeeper({ environment: "production" });
        await assert.rejects(
            () => standaloneGate.resolve("did:web:missing-resolver.example?service=x", { bytes: gltfBytes }),
            (err) => err.refusalCode === "scheme-not-allowed",
        );
    },
);

await check(
    "uri-resolver-negative-refusals",
    "Refuses dangerous schemes, traversal, redirects, SSRF IPs (169.254.169.254 even under localTestOverride), raw payload leaks, and pre-engage leaks",
    async () => {
        for (const [name, expectedCode] of [
            ["bad-uri-resolver-ssrf-endpoint.json", "ssrf-resolved-endpoint"],
            ["bad-uri-resolver-scheme-bypass.json", "scheme-bypass-or-direct-fetch"],
        ]) {
            const doc = loadFixture(name);
            const res = evaluateUriResolverRecord(doc);
            assert.equal(res.ok, false, `${name} must fail evaluation`);
            assert.equal(res.failureCode, expectedCode);
        }

        const localResolver = createUriResolver({
            environment: "local-dev",
            localTestOverride: true,
            resolveDidDocument: async (did) => {
                if (did === "did:web:metadata.example") {
                    return {
                        didDocumentOrigin: "https://metadata.example",
                        service: [{ id: "m", serviceEndpoint: "http://169.254.169.254/latest/meta-data", mediaType: "application/wow+json" }],
                    };
                }
                if (did === "did:web:rfc1918.example") {
                    return {
                        didDocumentOrigin: "https://rfc1918.example",
                        service: [{ id: "m", serviceEndpoint: "https://internal.example/a.glb", resolvedEndpointIp: "10.0.4.12", mediaType: "model/gltf-binary" }],
                    };
                }
                if (did === "did:web:redirect.example") {
                    return {
                        didDocumentOrigin: "https://redirect.example",
                        redirectCount: 1,
                        service: [{ id: "m", serviceEndpoint: "https://redirect.example/a.glb", mediaType: "model/gltf-binary" }],
                    };
                }
                if (did === "did:web:rawleak.example") {
                    return {
                        didDocumentOrigin: "https://rawleak.example",
                        bytes: new Uint8Array([1, 2, 3]),
                        service: [{ id: "m", serviceEndpoint: "https://rawleak.example/a.glb", mediaType: "model/gltf-binary" }],
                    };
                }
                if (did === "did:web:ok.example") {
                    return {
                        didDocumentOrigin: "https://ok.example",
                        service: [{ id: "m", serviceEndpoint: "https://cdn.other.example/a.glb", mediaType: "model/gltf-binary", resolvedEndpointIp: "93.184.215.20" }],
                    };
                }
                return null;
            },
        });

        for (const badScheme of ["file:///etc/passwd", "ftp://files.example/a.glb", "ws://sock.example/a", "javascript:alert(1)", "http://public.example/a.glb"]) {
            const denied = await localResolver.resolve(badScheme);
            assert.equal(denied.decision.status, "refused", `expected refusal for ${badScheme}`);
            assert.equal(denied.failurePlaceholder.enabled, true);
            assert.equal(denied.failurePlaceholder.code, "scheme-bypass-or-direct-fetch");
        }

        for (const trav of [
            "did:web:ok.example?service=m&relativeRef=..%2f..%2fetc%2fpasswd",
            "did:web:ok.example?service=m&relativeRef=//evil.example/a.glb",
            "spatialdds://broker.example/topic/a\\b",
        ]) {
            const denied = await localResolver.resolve(trav);
            assert.equal(denied.decision.status, "refused");
            assert.equal(denied.failurePlaceholder.code, "path-traversal-banned");
        }

        const metaDenied = await localResolver.resolve("did:web:metadata.example?service=m", { quietDiscovery: { engaged: true } });
        assert.equal(metaDenied.decision.status, "refused");
        assert.equal(metaDenied.failurePlaceholder.code, "ssrf-resolved-endpoint");

        const rfcDenied = await localResolver.resolve("did:web:rfc1918.example?service=m", { quietDiscovery: { engaged: true } });
        assert.equal(rfcDenied.decision.status, "refused");
        assert.equal(rfcDenied.failurePlaceholder.code, "ssrf-resolved-endpoint");

        const redirDenied = await localResolver.resolve("did:web:redirect.example?service=m", { quietDiscovery: { engaged: true } });
        assert.equal(redirDenied.decision.status, "refused", "redirect response was not refused");
        assert.equal(redirDenied.failurePlaceholder.code, "ssrf-resolved-endpoint");

        const rawDenied = await localResolver.resolve("did:web:rawleak.example?service=m");
        assert.equal(rawDenied.decision.status, "refused");
        assert.equal(rawDenied.failurePlaceholder.code, "scheme-bypass-or-direct-fetch");

        const preEngageDenied = await localResolver.resolve("did:web:ok.example?service=m", {
            quietDiscovery: { engaged: false, stage: "card", contentRole: "asset-payload", declaredOrigin: "https://ok.example" },
        });
        assert.equal(preEngageDenied.decision.status, "refused");
        assert.equal(preEngageDenied.failurePlaceholder.code, "quiet-discovery-violation");

        const ph = buildFailurePlaceholder({ code: "test-code", message: "test msg", targetLayer: "world" });
        assert.equal(ph.enabled, true);
    },
);

await check(
    "earth-crs-wgs84-geopose-and-3dtiles",
    "IEEE-754 float64 WGS-84 geodesy, ECEF<->EUS, GeoPose YPR erratum, ENU alignment, and schema fixture validation",
    () => {
        for (const name of ["fixture-earth-crs-origin-reroot-3000km.json", "fixture-earth-crs-origin-3dtiles-enu.json"]) {
            const doc = loadFixture(name);
            const evalRes = evaluateEarthCrsOrigin(doc);
            assert.equal(evalRes.ok, true, `${name} failed: ${JSON.stringify(evalRes.violations)}`);
        }
        for (const [name, expectedCode] of [
            ["bad-earth-crs-precision-loss-and-nonfinite.json", "precision-loss-or-nonfinite-transform"],
            ["bad-earth-crs-unrerooted-jitter.json", "unrerooted-origin-jitter"],
        ]) {
            const doc = loadFixture(name);
            const evalRes = evaluateEarthCrsOrigin(doc);
            assert.equal(evalRes.ok, false, `${name} must fail`);
            assert.equal(evalRes.code, expectedCode);
        }

        assert.equal(WGS84.a, 6378137.0);
        assert.equal(WGS84.invF, 298.257223563);
        assert.equal(ROTATION_CONVENTION.status, "assumption-pending-geopose-wg-confirmation");

        const seattleEcef = geodeticToEcef(SEATTLE);
        const backGeo = ecefToGeodetic(seattleEcef);
        assert.ok(Math.abs(backGeo.lat - SEATTLE.lat) < 1e-10);
        assert.ok(Math.abs(backGeo.lon - SEATTLE.lon) < 1e-10);
        assert.ok(Math.abs(backGeo.h - SEATTLE.h) < 1e-7);

        const nycEcef = geodeticToEcef(NYC);
        const chordM = vec3Norm(vec3Sub(nycEcef, seattleEcef));
        assert.ok(chordM > 3_800_000 && chordM < 3_950_000, `expected ~3813 km Seattle-NYC chord, got ${chordM}`);

        const nycEus = ecefToEus(SEATTLE, nycEcef);
        const roundtripNycEcef = eusToEcef(SEATTLE, nycEus);
        assert.ok(vec3Norm(vec3Sub(roundtripNycEcef, nycEcef)) < 1e-8);
        assert.deepEqual(geodeticToEus(SEATTLE, NYC), nycEus);

        // ENU [E, N, U] -> EUS [E, U, -N]
        assert.deepEqual(enuToEusVec3([10, 25, 3]), [10, 3, -25]);

        const frame = frameFromGeoPose(NYC, {
            position: { lat: NYC.lat, lon: NYC.lon, h: 15 },
            angles: { yaw: 90, pitch: 0, roll: 0 },
        });
        assert.ok(Math.abs(frame.translation[1] - 5) < 1e-4);
        assert.equal(frame.rotationConvention.status, "assumption-pending-geopose-wg-confirmation");

        assert.throws(() => geodeticToEcef({ lat: Number.NaN, lon: 0, h: 0 }), /precision-loss-or-nonfinite-transform/);
        assert.throws(() => geodeticToEcef({ lat: 95, lon: 0, h: 0 }), /precision-loss-or-nonfinite-transform/);
        assert.throws(() => geodeticToEcef({ lat: 0, lon: -190, h: 0 }), /precision-loss-or-nonfinite-transform/);
        assert.throws(() => createEarthCrsOriginManager({ originShiftDistanceM: 9000 }), /precision-loss-or-nonfinite-transform/);
    },
);

const GEOPOSE_ANGLES = [
    { yaw: 90, pitch: 0, roll: 0 },
    { yaw: 0, pitch: 10, roll: 0 },
    { yaw: 0, pitch: 0, roll: 10 },
    { yaw: 30, pitch: 20, roll: 10 },
    { yaw: -135, pitch: -40, roll: 170 },
];

function assertSameRotation(geoPose, angles, label) {
    const frame = frameFromGeoPose(SEATTLE, geoPose);
    const expected = wowGeoPose.rotationFromAngles(angles);
    for (const axis of [[1, 0, 0], [0, 1, 0], [0, 0, 1]]) {
        const enu = eusToEnuVec3(axis);
        const want = enuToEusVec3(expected.map((row) => row[0] * enu[0] + row[1] * enu[1] + row[2] * enu[2]));
        const got = [0, 1, 2].map((r) => frame.matrix[r] * axis[0] + frame.matrix[4 + r] * axis[1] + frame.matrix[8 + r] * axis[2]);
        assert.ok(vec3Norm(vec3Sub(got, want)) < 1e-12, `${label} ${JSON.stringify(angles)}: local axis [${axis}] points to [${got}], web/wow-geopose.js says [${want}]`);
    }
}

await check(
    "geopose-readers-agree-on-angles",
    "earth-crs.mjs and web/wow-geopose.js turn a frame the same way for the same GeoPose yaw, pitch and roll",
    () => {
        for (const angles of GEOPOSE_ANGLES) assertSameRotation({ position: SEATTLE, angles }, angles, "GeoPose angles");
    },
);

/** The GeoPose Basic-Quaternion form of yaw about z, then pitch about y, then roll about x (Requirements 13 and 15). */
function geoPoseQuaternion({ yaw, pitch, roll }) {
    const [cy, cp, cr] = [yaw, pitch, roll].map((deg) => Math.cos((deg * Math.PI) / 360));
    const [sy, sp, sr] = [yaw, pitch, roll].map((deg) => Math.sin((deg * Math.PI) / 360));
    return {
        x: cy * cp * sr - sy * sp * cr,
        y: cy * sp * cr + sy * cp * sr,
        z: sy * cp * cr - cy * sp * sr,
        w: cy * cp * cr + sy * sp * sr,
    };
}

await check(
    "geopose-quaternion-turns-east-north-up",
    "A GeoPose Basic-Quaternion turns the east-north-up frame, so it gives the same rotation as the same turn in angles",
    () => {
        for (const angles of GEOPOSE_ANGLES) {
            assertSameRotation({ position: SEATTLE, quaternion: geoPoseQuaternion(angles) }, angles, "GeoPose quaternion for");
        }
        assert.throws(() => readGeoPose({ position: SEATTLE, quaternion: [0, 0, 0, 1] }), /must be an object \{ x, y, z, w \}/);
    },
);

await check(
    "earth-crs-atomic-rtc-three-and-filament-3813km",
    "Camera move from Seattle to NYC (>3,813 km) atomically re-roots Three.js and Filament RTC layer uniforms with 0 buffer rebuilds and <1mm GPU jitter",
    async () => {
        const scene = createScene();
        scene.addLayer(makeBoxLayer("space-needle"), { name: "seattle", role: "world" });
        scene.addLayer(makeBoxLayer("statue-liberty"), { name: "nyc", role: "overlay", order: 20 });

        const crsManager = createEarthCrsOriginManager({
            initialOriginGeo: SEATTLE,
            originShiftDistanceM: 1000.0,
            hysteresisMarginM: 100.0,
        });
        crsManager.registerLayerAnchor("seattle", SEATTLE);
        crsManager.registerLayerAnchor("nyc", NYC);

        const initialEvent = crsManager.updateCamera({ lat: SEATTLE.lat, lon: SEATTLE.lon + 0.0001, h: SEATTLE.h });
        assert.equal(initialEvent.rerootTriggered, false);
        assert.ok(initialEvent.gpuFloat32MaxErrorM < 0.001);
        setSceneRtcFrame(scene, initialEvent);

        const reg = createRenderAdapterRegistry(THREE, { filament: { createCanvas: makeHeadlessCanvas } });
        const threeAdapter = reg.three.adapter;
        const threeView = createSceneView(threeAdapter, scene, { createCanvas: makeHeadlessCanvas });

        const container = makeContainer();
        const filamentAdapter = reg.filament.adapter;
        filamentAdapter.mount(container, { frameLoop: false });
        await filamentAdapter.ready();
        filamentAdapter.attachScene(scene);
        filamentAdapter.syncScene();

        const initialSeattleMesh = threeView.root.userData.layerGroups.get("seattle").children[0];
        const initialThreeGeo = initialSeattleMesh.geometry;
        const vbBefore = filamentAdapter.resourceLedger.snapshot().vertexBuffersCreated ?? 0;

        // Move camera > 3,813 km to New York City (12 m from NYC landmark center)
        const nycCamGeo = { lat: NYC.lat, lon: NYC.lon + 0.00012, h: NYC.h + 2.0 };
        const reroot = crsManager.updateCamera(nycCamGeo, { sampleLocalVertexM: [1.5, 2.0, -0.5] });

        assert.equal(reroot.rerootTriggered, true);
        assert.ok(reroot.triggerDistanceM > 3_800_000);
        assert.equal(reroot.frameCommitMode, "atomic-single-frame");
        assert.equal(reroot.vertexBuffersRebuilt, 0);
        assert.equal(reroot.preserveSiblingLayerInPlace, true);
        assert.ok(reroot.gpuFloat32MaxErrorM <= 0.001, `expected <=1mm error at NYC after reroot, got ${reroot.gpuFloat32MaxErrorM}`);
        assert.ok(vec3Norm(reroot.layerRtcOffsetsEusM.nyc) < 20);
        assert.ok(measureGpuFloat32ErrorM(reroot.layerRtcOffsetsEusM.nyc) < 0.001);
        assert.ok(vec3Norm(reroot.layerRtcOffsetsEusM.seattle) > 3_800_000);

        setSceneRtcFrame(scene, reroot);
        const threeCommit = threeView.applyRtcFrame();
        filamentAdapter.syncScene();
        const filamentCommit = filamentAdapter._view.applyRtcFrame();

        assert.equal(threeCommit.vertexBuffersRebuilt, 0);
        assert.equal(filamentCommit.vertexBuffersRebuilt, 0);
        assert.equal(threeView.root.userData.layerGroups.get("seattle").children[0].geometry, initialThreeGeo, "Three BufferGeometry was rebuilt!");
        const vbAfter = filamentAdapter.resourceLedger.snapshot().vertexBuffersCreated ?? 0;
        assert.equal(vbAfter, vbBefore, "Filament VertexBuffer count changed on RTC reroot!");

        const nycGroupPos = threeView.root.userData.layerGroups.get("nyc").position;
        assert.ok(Math.hypot(nycGroupPos.x, nycGroupPos.y, nycGroupPos.z) < 25);

        // Clearing the RTC frame resets both Three.js and Filament layer transforms cleanly back to base placement.
        setSceneRtcFrame(scene, null);
        const threeReset = threeView.applyRtcFrame(null);
        const filamentReset = filamentAdapter._view.applyRtcFrame(null);
        assert.equal(threeReset.vertexBuffersRebuilt, 0);
        assert.equal(filamentReset.vertexBuffersRebuilt, 0);
        const seattlePosReset = threeView.root.userData.layerGroups.get("seattle").position;
        assert.ok(Math.hypot(seattlePosReset.x, seattlePosReset.y, seattlePosReset.z) < 1e-6, "Three RTC null reset did not zero seattle offset");

        filamentAdapter.detachScene();
        filamentAdapter.dispose();
        threeView.dispose();
        threeAdapter.dispose();
    },
);

await check(
    "world-model-layer-readonly-and-orphan-lifecycle",
    "Enforces world-model-layer/1 read-only targets, preserved importer metadata, confidence bounds, and retain-inactive-orphan reactivation",
    () => {
        const posWml = loadFixture("fixture-wml-semantic-meaning-layer.json");
        const posEval = evaluateWorldModelLayer(posWml);
        assert.equal(posEval.ok, true, `fixture failed: ${JSON.stringify(posEval.violations)}`);
        assert.equal(posEval.activeEntries.length, 2);
        assert.equal(posEval.orphanedTargets.length, 1);

        for (const [name, expectedCode] of [
            ["bad-wml-foreign-geometry-mutation.json", "foreign-geometry-mutation"],
            ["bad-wml-dropped-metadata-and-dangling-crash.json", "dropped-metadata-or-dangling-crash"],
        ]) {
            const badEval = evaluateWorldModelLayer(loadFixture(name));
            assert.equal(badEval.ok, false, `${name} must fail`);
            assert.equal(badEval.refusalCode, expectedCode);
        }

        const scene = createScene();
        scene.addLayer(makeBoxLayer("TerminalFloor"), { name: "world", role: "world" });
        scene.addLayer(makeBoxLayer("PopupKiosk"), { name: "popup-booth", role: "overlay", order: 20 });

        const beforeFloorJson = JSON.stringify(scene.get({ layer: "world", id: "TerminalFloor" }));
        const beforeRev = scene.revision;

        const wml = createWorldModelLayerRuntime({
            layerName: "airport-semantics",
            order: 300,
            preservedImporterMetadata: {
                KHR_xmp_json_ld: { creator: "OSL-Survey" },
                "x3d:MetadataSet": { classificationSource: "lidar-v2" },
            },
            expectedMetadataKeys: ["KHR_xmp_json_ld", "x3d:MetadataSet"],
            entries: [
                {
                    entryId: "wml:terminal-floor",
                    target: { layer: "world", id: "TerminalFloor" },
                    meaning: { is: "walkable-surface", classification: "walkable-surface", confidence: 0.96 },
                },
                {
                    entryId: "wml:popup-kiosk",
                    target: { layer: "popup-booth", id: "PopupKiosk" },
                    meaning: { is: "kiosk", classification: "kiosk", confidence: 0.91 },
                },
            ],
        });

        const mounted = wml.mount(scene);
        assert.equal(scene.layer("airport-semantics").kind, "meaning");
        assert.equal(scene.layer("airport-semantics").role, "overlay");
        assert.deepEqual(scene.layer("airport-semantics").placement, IDENTITY_PLACEMENT);
        assert.deepEqual(scene.find({ layer: "airport-semantics" }), []);
        assert.equal(JSON.stringify(scene.get({ layer: "world", id: "TerminalFloor" })), beforeFloorJson);
        assert.equal(scene.revision, beforeRev + 1);
        assert.equal(mounted.orphanedTargets.length, 0);
        assert.deepEqual(wml.targetLayerMutations(), []);

        // Remove foreign target layer: WML does NOT crash, retains inactive orphan cleanly!
        scene.removeLayer("popup-booth");
        const duringOrphan = wml.reconcile(scene);
        assert.equal(evaluateWorldModelLayer(duringOrphan).ok, true);
        assert.equal(duringOrphan.orphanedTargets.length, 1);
        assert.equal(duringOrphan.orphanedTargets[0].entryId, "wml:popup-kiosk");
        assert.equal(duringOrphan.orphanedTargets[0].retainedInactive, true);
        assert.equal(duringOrphan.immutabilityPolicy.droppedMetadataKeys.length, 0);
        assert.equal(duringOrphan.entries[1].meaning.provenance.preservedImporterMetadata.KHR_xmp_json_ld.creator, "OSL-Survey");

        // Re-add target layer: WML seamlessly reactivates orphan in place!
        scene.addLayer(makeBoxLayer("PopupKiosk"), { name: "popup-booth", role: "overlay", order: 20 });
        const reactivated = wml.reconcile(scene);
        assert.equal(evaluateWorldModelLayer(reactivated).ok, true);
        assert.equal(reactivated.orphanedTargets.length, 0);
        assert.equal(reactivated.entries[1].state, "active");

        assert.throws(() => createWorldModelLayerRuntime({
            expectedMetadataKeys: ["KHR_xmp_json_ld"],
            preservedImporterMetadata: {},
        }), /dropped-metadata-or-dangling-crash/);

        assert.throws(() => createWorldModelLayerRuntime({
            entries: [{ entryId: "bad-conf", target: { layer: "world", id: "TerminalFloor" }, meaning: { is: "a", classification: "a", confidence: 1.5 } }],
        }), /invalid-confidence/);
    },
);

await finish({
    checkFile: "src/geospatial-wml-kit-check.mjs",
    faults: [
        {
            statement: "uri-resolver-positive-conformance",
            name: "uri-resolver-hop-limit-bypass",
            expect: /resolved-for-admission|refused|Expected values/,
            edits: [{
                file: "runtime/scene-core/public/assets/uri-resolver.mjs",
                find: "export const MAX_RESOLUTION_HOPS = 2;",
                replace: "export const MAX_RESOLUTION_HOPS = 10;",
            }],
        },
        {
            statement: "uri-resolver-gatekeeper-handoff",
            name: "uri-resolver-gatekeeper-spatialdds-bypass",
            expect: /scheme-not-allowed/,
            edits: [{
                file: "runtime/scene-core/public/assets/admission-gatekeeper.mjs",
                find: 'else if (initialScheme === "did:" || initialScheme === "spatialdds:") {',
                replace: "else if (false) {",
            }],
        },
        {
            statement: "uri-resolver-negative-refusals",
            name: "uri-resolver-redirect-bypass",
            expect: /redirect response was not refused/,
            edits: [{
                file: "runtime/scene-core/public/assets/uri-resolver.mjs",
                find: "if ((docLookup.redirectCount ?? 0) > 0 || docLookup.redirected === true || (docLookup.status >= 300 && docLookup.status < 400)) {",
                replace: "if (false) {",
            }],
        },
        {
            statement: "earth-crs-wgs84-geopose-and-3dtiles",
            name: "earth-crs-wgs84-precision-corruption",
            expect: /298\.257223563|Expected values/,
            edits: [{
                file: "runtime/scene-core/public/scene/earth-crs.mjs",
                find: "const WGS84_INV_F = 298.257223563;",
                replace: "const WGS84_INV_F = 300.0;",
            }],
        },
        {
            statement: "geopose-readers-agree-on-angles",
            name: "earth-crs-pitch-about-east",
            expect: /GeoPose angles .*local axis/,
            edits: [{
                file: "runtime/scene-core/public/scene/earth-crs.mjs",
                find: "const qPitch = axisAngleQuat([0, 0, -1], pitch);",
                replace: "const qPitch = axisAngleQuat([1, 0, 0], pitch);",
            }],
        },
        {
            statement: "geopose-quaternion-turns-east-north-up",
            name: "earth-crs-quaternion-read-as-eus",
            expect: /GeoPose quaternion for .*local axis/,
            edits: [{
                file: "runtime/scene-core/public/scene/earth-crs.mjs",
                find: "rotationQuaternion = enuQuaternionToEus(vals.map((v) => v / norm));",
                replace: "rotationQuaternion = vals.map((v) => v / norm);",
            }],
        },
        {
            statement: "earth-crs-atomic-rtc-three-and-filament-3813km",
            name: "earth-crs-reroot-disabled",
            expect: /false == true|Expected values/,
            edits: [{
                file: "runtime/scene-core/public/scene/earth-crs.mjs",
                find: "const shouldReroot = forceReroot || displacementFromOriginM > thresholdWithHysteresisM;",
                replace: "const shouldReroot = false;",
            }],
        },
        {
            statement: "world-model-layer-readonly-and-orphan-lifecycle",
            name: "wml-metadata-drop",
            expect: /Cannot read properties|KHR_xmp_json_ld|undefined/,
            edits: [{
                file: "runtime/scene-core/public/scene/world-model-layer.mjs",
                find: "preservedImporterMetadata: cloneJsonSafe(entryProvMeta),",
                replace: "preservedImporterMetadata: {},",
            }],
        },
        {
            statement: "world-model-layer-readonly-and-orphan-lifecycle",
            name: "wml-orphan-omission",
            expect: /0 == 1|Expected values/,
            edits: [{
                file: "runtime/scene-core/public/scene/world-model-layer.mjs",
                find: "nextOrphans.push(freezeDeep({",
                replace: "if (false) nextOrphans.push(freezeDeep({",
            }],
        },
    ],
});
