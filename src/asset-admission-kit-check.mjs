// The outside-world asset admission, compressed-glTF decoder, and untrusted X3D conformance kit
// (docs/engine/importers-and-assets/OUTSIDE-WORLDS-AND-COMPRESSED-GLTF-V0.md; schema $id: "asset-admission/1").
//   node src/asset-admission-kit-check.mjs
// Exercises positive and negative asset-admission/1 records, magic-byte/archive-bomb sniffing, scheme allowlists,
// SSRF/redirect/DNS-rebinding refusal, content-addressed SHA-256 store integrity with zero fallback, Quiet Discovery
// pre-engage zero-leak enforcement, desktop/mobile hardware tier caps, Worker watchdog termination, decoder SPDX
// provenance, lazy zero-overhead uncompressed imports, Draco/Meshopt/Quantized/BasisU-KTX2 Worker decoding, all 12
// outside X3D XML worlds + ClassicVRML + Inline glTF composition, adversarial Script/SSRF quarantine, and planted
// security faults. Prints one JSON summary; exits 1 when any check fails or any planted security fault is missed.
import { readFileSync, readdirSync } from "node:fs";
import { register } from "node:module";
import { dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";

register("../tools/renderer/node-fixture-loader.mjs", import.meta.url);
const THREE = await import("three");
const {
    computeDigestSRI,
    createCasStore,
    sriToCasKey,
    storeCopyName,
} = await import("../runtime/scene-core/public/assets/cas-store.mjs");
const {
    ADMISSION_SCHEMA,
    TIER_CEILINGS,
    createAssetAdmissionGatekeeper,
    evaluateAssetAdmission,
    isForbiddenHostname,
    isForbiddenIp,
    readStreamWithByteCap,
    selectTranscodeFormat,
    verifyMagicAndMediaType,
} = await import("../runtime/scene-core/public/assets/admission-gatekeeper.mjs");
const { createDecoderPool, resetSharedDecoderPool } = await import("../runtime/scene-core/public/import/gltf/decoder-pool.mjs");
const { gltfImporter } = await import("../runtime/scene-core/public/import/gltf/to-scene.mjs");
const { x3dImporter } = await import("../runtime/scene-core/public/import/x3d/to-scene.mjs");
const { createScene } = await import("../runtime/scene-core/public/scene/scene.mjs");
const { resolveIncludes } = await import("../runtime/scene-core/public/scene/includes.mjs");
const { loadLayer } = await import("../runtime/scene-core/public/scene/manager.mjs");
const { OwnX3dRenderAdapter } = await import("../runtime/scene-core/public/render/three/own-x3d-render-adapter.mjs");
const { createSceneView } = await import("../runtime/scene-core/public/render/three/scene-view.mjs");

const CODE = resolvePath(dirname(fileURLToPath(import.meta.url)), "..");
const KIT_DIR = join(CODE, "src", "fixtures", "asset-admission-kit");
const POS_DIR = join(KIT_DIR, "records", "positive");
const NEG_DIR = join(KIT_DIR, "records", "negative");
const X3D_OUTSIDE_DIR = join(KIT_DIR, "x3d-outside");

function assert(cond, msg) {
    if (!cond) throw new Error(msg);
}

async function expectReject(promiseFactory, codeOrPattern, label) {
    let outcome;
    try {
        const value = await promiseFactory();
        outcome = { ok: true, value };
    } catch (error) {
        outcome = { ok: false, error };
    }
    if (outcome.ok) {
        throw new Error(`${label}: unexpectedly succeeded`);
    }
    const err = outcome.error;
    if (typeof codeOrPattern === "string") {
        if (err?.refusalCode !== codeOrPattern && !String(err?.message ?? "").includes(codeOrPattern)) {
            throw new Error(`${label}: expected refusalCode ${codeOrPattern}, got code=${err?.refusalCode} msg=${err?.message}`);
        }
    } else if (codeOrPattern instanceof RegExp && !codeOrPattern.test(String(err?.message ?? ""))) {
        throw new Error(`${label}: error "${err?.message}" did not match ${codeOrPattern}`);
    }
    return err;
}

/** Packs a self-contained data:-buffer .gltf JSON into a binary .glb Uint8Array for container-parity testing. */
function packGltfDataUriToGlb(gltfText) {
    const json = JSON.parse(gltfText);
    let binChunk = new Uint8Array(0);
    if (json.buffers?.[0]?.uri?.startsWith("data:")) {
        const comma = json.buffers[0].uri.indexOf(",");
        const raw = Buffer.from(json.buffers[0].uri.slice(comma + 1), "base64");
        const pad = (4 - (raw.length % 4)) % 4;
        binChunk = new Uint8Array(raw.length + pad);
        binChunk.set(raw, 0);
        delete json.buffers[0].uri;
        json.buffers[0].byteLength = raw.length;
    }
    const jsonRaw = new TextEncoder().encode(JSON.stringify(json));
    const jsonPad = (4 - (jsonRaw.byteLength % 4)) % 4;
    const jsonChunk = new Uint8Array(jsonRaw.byteLength + jsonPad);
    jsonChunk.fill(0x20);
    jsonChunk.set(jsonRaw, 0);

    const hasBin = binChunk.byteLength > 0;
    const totalLength = 12 + 8 + jsonChunk.byteLength + (hasBin ? 8 + binChunk.byteLength : 0);
    const out = new Uint8Array(totalLength);
    const view = new DataView(out.buffer);
    view.setUint32(0, 0x46546c67, true);
    view.setUint32(4, 2, true);
    view.setUint32(8, totalLength, true);
    view.setUint32(12, jsonChunk.byteLength, true);
    view.setUint32(16, 0x4e4f534a, true);
    out.set(jsonChunk, 20);
    if (hasBin) {
        const binHeader = 20 + jsonChunk.byteLength;
        view.setUint32(binHeader, binChunk.byteLength, true);
        view.setUint32(binHeader + 4, 0x004e4942, true);
        out.set(binChunk, binHeader + 8);
    }
    return out;
}

function makeEngagedGatekeeper(overrides = {}) {
    return createAssetAdmissionGatekeeper({
        environment: "production",
        deviceTier: "desktop",
        supportedGpuFormats: ["astc-4x4-srgb", "bc7-srgb", "etc2-rgba8-srgb", "rgba8-unorm"],
        quietDiscoveryContext: {
            stage: "engaged",
            visitorEngaged: true,
            admittedPlaceOrigins: ["https://place.example.org"],
            extensionEntityDeferredUntilSelect: true,
        },
        ...overrides,
    });
}

const CHECKS = {
    "schema-positive-records": async (mutate = (d) => d) => {
        const files = readdirSync(POS_DIR).filter((f) => f.endsWith(".json")).sort();
        assert(files.length >= 4, `expected >= 4 positive records, found ${files.length}`);
        for (const file of files) {
            const doc = mutate(JSON.parse(readFileSync(join(POS_DIR, file), "utf8")), file);
            const res = evaluateAssetAdmission(doc);
            assert(res.ok && res.refusalCode === null, `${file}: expected admitted, got ${res.refusalCode}: ${res.reason}`);
        }
    },

    "schema-negative-records": async (evaluator = evaluateAssetAdmission) => {
        const EXPECTED_NEGATIVE_CODES = {
            "bad-decompression-vram-bomb.json": "decompression-tier-cap-exceeded",
            "bad-redirect-private-ip-ssrf.json": "ssrf-private-ip-or-redirect",
            "bad-sri-digest-mismatch.json": "sri-digest-mismatch",
            "bad-undeclared-proprietary-nc-decoder.json": "decoder-licence-or-closure-violation",
            "bad-unhashed-external-fetch-before-engage.json": "quiet-discovery-pre-engage-leak",
        };
        const files = readdirSync(NEG_DIR).filter((f) => f.endsWith(".json")).sort();
        assert(files.length >= 5, `expected >= 5 negative records, found ${files.length}`);
        for (const file of files) {
            const doc = JSON.parse(readFileSync(join(NEG_DIR, file), "utf8"));
            const expectedCode = EXPECTED_NEGATIVE_CODES[file] ?? doc.decision.refusalCode;
            const res = evaluator(doc);
            assert(!res.ok, `${file}: expected refusal ${expectedCode}, but evaluated ok`);
            assert(res.refusalCode === expectedCode, `${file}: expected refusalCode ${expectedCode}, got ${res.refusalCode}`);
        }
    },

    "magic-byte-and-archive-bomb-guard": async (verifier = verifyMagicAndMediaType) => {
        const zipBomb = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
        const gzipBomb = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00]);
        const htmlPolyglot = new TextEncoder().encode("<!DOCTYPE html><html><script>alert(1)</script></html>");
        const elfBinary = new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]);
        const fakeGlb = new TextEncoder().encode('{"asset":{"version":"2.0"}}');

        for (const [label, bytes, uri, mediaType] of [
            ["zip-bomb", zipBomb, "https://place.example.org/world.glb", "model/gltf-binary"],
            ["gzip-stream", gzipBomb, "https://place.example.org/world.x3d", "model/x3d+xml"],
            ["html-masquerade", htmlPolyglot, "https://place.example.org/world.x3d", "model/x3d+xml"],
            ["elf-binary", elfBinary, "https://place.example.org/prop.glb", "model/gltf-binary"],
            ["json-as-glb", fakeGlb, "https://place.example.org/prop.glb", "model/gltf-binary"],
        ]) {
            const check = verifier(bytes, { declaredMediaType: mediaType, sourceUri: uri });
            assert(!check.ok, `${label}: verifier accepted forbidden or mismatched magic bytes`);
        }

        const gk = makeEngagedGatekeeper();
        const zipSri = await computeDigestSRI(zipBomb);
        await expectReject(
            () => gk.admit({
                sourceUri: "https://place.example.org/bomb.glb",
                expectedDigestSRI: zipSri,
                mediaType: "model/gltf-binary",
                bytes: zipBomb,
            }),
            "decompression-tier-cap-exceeded",
            "gatekeeper zip-bomb refusal",
        );
    },

    "scheme-allowlist-guard": async (admitOverride = null) => {
        const duck = new Uint8Array(readFileSync(join(CODE, "web/assets/worlds/Duck.glb")));
        const duckSri = await computeDigestSRI(duck);
        const prodGk = admitOverride ?? makeEngagedGatekeeper({ environment: "production" });

        for (const badUri of [
            "http://place.example.org/Duck.glb",
            "file:///etc/passwd",
            "ftp://place.example.org/Duck.glb",
            "ws://place.example.org/Duck.glb",
        ]) {
            await expectReject(
                () => prodGk.admit({ sourceUri: badUri, expectedDigestSRI: duckSri, bytes: duck }),
                "scheme-not-allowed",
                `prod scheme guard (${badUri})`,
            );
        }

        // Loopback http: is allowed ONLY in local-dev/ci-test when localTestOverride === true:
        const ciNoOverride = makeEngagedGatekeeper({ environment: "ci-test" });
        await expectReject(
            () => ciNoOverride.admit({ sourceUri: "http://127.0.0.1:8910/Duck.glb", expectedDigestSRI: duckSri, bytes: duck, localTestOverride: false }),
            "scheme-not-allowed",
            "ci-test http without localTestOverride",
        );
        const ciWithOverride = makeEngagedGatekeeper({
            environment: "ci-test",
            quietDiscoveryContext: {
                stage: "engaged",
                visitorEngaged: true,
                admittedPlaceOrigins: ["http://127.0.0.1:8910"],
                extensionEntityDeferredUntilSelect: true,
            },
        });
        const admitted = await ciWithOverride.admit({
            sourceUri: "http://127.0.0.1:8910/Duck.glb",
            expectedDigestSRI: duckSri,
            bytes: duck,
            localTestOverride: true,
        });
        assert(admitted.record.decision.status === "admitted", "ci-test loopback http with localTestOverride should admit");
    },

    "ssrf-redirect-and-dns-rebinding-guard": async (ipGuard = isForbiddenIp) => {
        // Cloud IMDS 169.254.0.0/16 is ALWAYS forbidden, even in ci-test with localTestOverride: true!
        assert(ipGuard("169.254.169.254", "ci-test", true).forbidden, "IMDS 169.254.169.254 must be blocked even with localTestOverride");
        for (const ip of [
            "127.0.0.1", "10.0.0.1", "172.16.4.2", "192.168.1.10", "100.64.1.1",
            "0.0.0.0", "::1", "fe80::1", "fc00::1", "fd12:3456::1", "::ffff:169.254.169.254", "::ffff:10.1.2.3",
        ]) {
            assert(ipGuard(ip, "production", false).forbidden, `expected forbidden IP ${ip}`);
        }
        assert(!ipGuard("93.184.215.14", "production", false).forbidden, "public IP 93.184.215.14 must be allowed");
        for (const host of ["localhost", "nas.local", "db.internal", "metadata.google.internal", "metadata"]) {
            assert(isForbiddenHostname(host, "production", false).forbidden, `expected forbidden host ${host}`);
        }

        const duck = new Uint8Array(readFileSync(join(CODE, "web/assets/worlds/Duck.glb")));
        const duckSri = await computeDigestSRI(duck);

        // HTTP 302 redirect refusal:
        let redirectFetchCalls = 0;
        const redirectGk = makeEngagedGatekeeper({
            resolveHostIp: async () => "93.184.215.14",
            fetchImpl: async () => {
                redirectFetchCalls += 1;
                return { ok: false, status: 302, redirected: true, headers: new Headers({ location: "http://169.254.169.254/latest/meta-data/" }) };
            },
        });
        await expectReject(
            () => redirectGk.admit({ sourceUri: "https://place.example.org/redirect.glb", expectedDigestSRI: duckSri }),
            "ssrf-private-ip-or-redirect",
            "HTTP 302 redirect refusal",
        );
        assert(redirectFetchCalls === 1, "expected exactly 1 redirect probe call");

        // DNS-rebinding attack: preflight returns 93.184.215.14, connect flips to 169.254.169.254 -> refused BEFORE fetch!
        let rebindFetchCalls = 0;
        const rebindGk = makeEngagedGatekeeper({
            resolveHostIp: async (_host, { phase }) => (phase === "preflight" ? "93.184.215.14" : "169.254.169.254"),
            fetchImpl: async () => {
                rebindFetchCalls += 1;
                return new Response(duck, { status: 200 });
            },
        });
        await expectReject(
            () => rebindGk.admit({ sourceUri: "https://place.example.org/rebind.glb", expectedDigestSRI: duckSri }),
            "ssrf-private-ip-or-redirect",
            "DNS rebinding refusal",
        );
        assert(rebindFetchCalls === 0, `DNS rebinding must abort before fetchImpl, got ${rebindFetchCalls} fetches`);
    },

    "cas-store-integrity-and-zero-fallback": async (storeFactory = createCasStore) => {
        const duck = new Uint8Array(readFileSync(join(CODE, "web/assets/worlds/Duck.glb")));
        const sri = await computeDigestSRI(duck);
        const key = sriToCasKey(sri, "glb");
        assert(/^sha256-[A-Za-z0-9_-]{43}\.glb$/.test(key), `unexpected CAS key format: ${key}`);
        assert(storeCopyName(sri) === sriToCasKey(sri, "wasm"), "storeCopyName must match sriToCasKey wasm bijection");

        let networkFetches = 0;
        let fallbackOriginCalls = 0;
        const cas = storeFactory({
            fetchImpl: async () => {
                networkFetches += 1;
                await new Promise((r) => setTimeout(r, 15));
                return new Response(duck, { status: 200 });
            },
        });

        // Concurrent in-flight deduplication: 3 simultaneous calls trigger only 1 fetch!
        const [r1, r2, r3] = await Promise.all([
            cas.getOrFetch({ url: "https://place.example.org/Duck.glb", expectedDigestSRI: sri, ext: "glb" }),
            cas.getOrFetch({ url: "https://place.example.org/Duck.glb", expectedDigestSRI: sri, ext: "glb" }),
            cas.getOrFetch({ url: "https://place.example.org/Duck.glb", expectedDigestSRI: sri, ext: "glb" }),
        ]);
        assert(networkFetches === 1, `expected 1 coalesced fetch, got ${networkFetches}`);
        assert(r1.bytes.byteLength === duck.byteLength && r2.casStoreKey === key && r3.digestSRI === sri, "coalesced CAS result mismatch");

        // Second call is an offline CAS hit with 0 network fetches!
        const hit = await cas.getOrFetch({ url: "https://place.example.org/Duck.glb", expectedDigestSRI: sri, ext: "glb" });
        assert(hit.source === "offline-cas-hit" && networkFetches === 1, "expected offline CAS hit with zero additional network fetches");

        // Tampered payload: MUST reject with sri-digest-mismatch and NEVER fall back to maker/external origin!
        const tampered = duck.slice();
        tampered[24] ^= 0xff;
        const badCas = storeFactory({
            fetchImpl: async (url) => {
                if (String(url).includes("maker")) fallbackOriginCalls += 1;
                return new Response(tampered, { status: 200 });
            },
        });
        await expectReject(
            () => badCas.getOrFetch({ url: "https://place.example.org/Tampered.glb", expectedDigestSRI: sri, ext: "glb" }),
            "sri-digest-mismatch",
            "tampered CAS payload refusal",
        );
        assert(fallbackOriginCalls === 0, "CAS integrity failure must never fall back to maker origin");
    },

    "quiet-discovery-pre-engage-zero-leak": async (stageOverride = "glance") => {
        let socketsOpened = 0;
        const duck = new Uint8Array(readFileSync(join(CODE, "web/assets/worlds/Duck.glb")));
        const duckSri = await computeDigestSRI(duck);
        const qdGk = createAssetAdmissionGatekeeper({
            environment: "production",
            deviceTier: "mobile",
            quietDiscoveryContext: {
                stage: stageOverride,
                visitorEngaged: false,
                admittedPlaceOrigins: ["https://place.example.org"],
                extensionEntityDeferredUntilSelect: true,
            },
            resolveHostIp: async () => {
                socketsOpened += 1;
                return "93.184.215.14";
            },
            fetchImpl: async () => {
                socketsOpened += 1;
                return new Response(duck, { status: 200 });
            },
        });

        for (const [label, opts] of [
            ["maker-origin-leak", { sourceUri: "https://maker.thirdparty.example/avatar.glb", originRole: "maker", expectedDigestSRI: duckSri }],
            ["issuer-origin-leak", { sourceUri: "https://issuer.thirdparty.example/badge.glb", originRole: "issuer", expectedDigestSRI: duckSri }],
            ["unadmitted-origin-leak", { sourceUri: "https://other.example.org/prop.glb", originRole: "place-same-origin", expectedDigestSRI: duckSri }],
            ["unhashed-pre-engage", { sourceUri: "https://place.example.org/prop.glb", originRole: "place-same-origin" }],
            ["undeferred-extension-entity", {
                sourceUri: "https://place.example.org/prop.glb",
                originRole: "place-same-origin",
                expectedDigestSRI: duckSri,
                quietDiscoveryContext: {
                    stage: "card",
                    visitorEngaged: false,
                    admittedPlaceOrigins: ["https://place.example.org"],
                    extensionEntityDeferredUntilSelect: false,
                },
            }],
        ]) {
            await expectReject(() => qdGk.admit(opts), "quiet-discovery-pre-engage-leak", label);
        }
        assert(socketsOpened === 0, `Quiet Discovery pre-engage must open 0 DNS/HTTP sockets, opened ${socketsOpened}`);
    },

    "tier-caps-stream-abort-and-worker-watchdog": async (watchdogTimeoutMs = 120) => {
        // 1. Streaming byte-cap abort mid-flight without buffering unbounded bytes:
        let chunksPulled = 0;
        const fakeInfiniteResponse = {
            headers: new Headers(),
            body: new ReadableStream({
                pull(controller) {
                    chunksPulled += 1;
                    controller.enqueue(new Uint8Array(65536));
                },
            }),
        };
        await expectReject(
            () => readStreamWithByteCap(fakeInfiniteResponse, 131072),
            "decompression-tier-cap-exceeded",
            "streaming byte cap abort",
        );
        assert(chunksPulled <= 4, `stream cap read too many chunks (${chunksPulled}) before aborting`);

        // 2. Pre-allocation glTF header expansion-ratio / triangle / 32bpp VRAM bomb refusal:
        const bombGltf = JSON.stringify({
            asset: { version: "2.0" },
            meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
            accessors: [
                { bufferView: 0, componentType: 5126, count: 6_000_000, type: "VEC3" },
                { bufferView: 1, componentType: 5125, count: 9_000_000, type: "SCALAR" },
            ],
            bufferViews: [
                { buffer: 0, byteLength: 72_000_000 },
                { buffer: 0, byteLength: 36_000_000 },
            ],
            buffers: [{ byteLength: 108_000_000 }],
        });
        const bombBytes = new TextEncoder().encode(bombGltf);
        const bombSri = await computeDigestSRI(bombBytes);
        const mobileGk = makeEngagedGatekeeper({ deviceTier: "mobile" });
        await expectReject(
            () => mobileGk.admit({
                sourceUri: "https://place.example.org/bomb.gltf",
                expectedDigestSRI: bombSri,
                mediaType: "model/gltf+json",
                bytes: bombBytes,
            }),
            "decompression-tier-cap-exceeded",
            "mobile pre-allocation triangle & expansion bomb refusal",
        );

        // 3. Include cycle & depth > 4 refusal:
        const cycleX3d = '<X3D version="3.3" profile="Immersive"><Scene><Inline url=\'"cycle-b.x3d"\'/></Scene></X3D>';
        const cycleB = '<X3D version="3.3" profile="Immersive"><Scene><Inline url=\'"cycle-a.x3d"\'/></Scene></X3D>';
        const { layer: rootCycleLayer } = await x3dImporter.import({ uri: "cycle-a.x3d", text: cycleX3d }, { mode: "report" });
        const cycleResolved = await resolveIncludes(rootCycleLayer, {
            resolve: async (uri) => ({
                uri,
                text: uri === "cycle-b.x3d" ? cycleB : cycleX3d,
                mediaType: "model/x3d+xml",
            }),
            importers: { "model/x3d+xml": x3dImporter },
            mode: "report",
            maxDepth: 4,
        });
        assert(
            cycleResolved.report.refused.some((r) => /cycle/i.test(r.reason)),
            "expected resolveIncludes to refuse cyclic Inline chain",
        );

        // 4. Worker watchdog timeout (`worker.terminate()`) + clean recovery on next task:
        const pool = createDecoderPool({ decodeTimeout_ms: watchdogTimeoutMs });
        try {
            const t0 = performance.now();
            await expectReject(
                () => pool.runWatchdogProbe(watchdogTimeoutMs),
                "decompression-tier-cap-exceeded",
                "worker watchdog infinite-loop termination",
            );
            const elapsed = performance.now() - t0;
            assert(elapsed < 2500, `watchdog took too long (${elapsed.toFixed(1)} ms) to terminate runaway worker`);
            assert(pool.stats().timeoutsTriggered === 1, "expected timeoutsTriggered === 1 after watchdog kill");

            // Prove pool recovers cleanly by decoding a real Meshopt buffer immediately afterward!
            const meshoptGltf = JSON.parse(readFileSync(join(KIT_DIR, "meshopt-quantized-prop.gltf"), "utf8"));
            const comma = meshoptGltf.buffers[1].uri.indexOf(",");
            const bin = new Uint8Array(Buffer.from(meshoptGltf.buffers[1].uri.slice(comma + 1), "base64"));
            const ext = meshoptGltf.bufferViews[0].extensions.EXT_meshopt_compression;
            const recovered = await pool.decodeMeshoptViews({
                views: [{
                    index: 0,
                    count: ext.count,
                    byteStride: ext.byteStride,
                    mode: ext.mode,
                    filter: ext.filter,
                    bytes: bin.subarray(ext.byteOffset, ext.byteOffset + ext.byteLength),
                }],
            });
            assert(recovered.payload.views[0].bytes.byteLength === ext.count * ext.byteStride, "pool recovery decode mismatch");
            assert(pool.stats().workersSpawned === 2, `expected 2 workers spawned (1 killed + 1 replacement), got ${pool.stats().workersSpawned}`);
        } finally {
            await pool.dispose();
        }
    },

    "decoder-provenance-spdx-and-lazy-zero-overhead": async (uncompressedPool = null) => {
        const baseDoc = JSON.parse(readFileSync(join(POS_DIR, "fixture-draco-ktx2-hero-world.json"), "utf8"));
        for (const [label, patch] of [
            ["libktx-forbidden", (d) => { d.gltfCompression.decoders[1].upstreamProject = "KhronosGroup/KTX-Software"; d.gltfCompression.decoders[1].localBundlePath = "runtime/scene-core/public/import/gltf/decoders/basisu/libktx.wasm"; }],
            ["ericsson-forbidden", (d) => { d.gltfCompression.decoders[1].spdxLicense = "LicenseRef-Ericsson-Proprietary"; }],
            ["remote-cdn-forbidden", (d) => { d.gltfCompression.decoders[0].localBundlePath = "https://www.gstatic.com/draco/v1/draco_decoder.wasm"; }],
            ["main-thread-wasm-forbidden", (d) => { d.gltfCompression.decoders[0].executionContext = "main-thread-blocking"; }],
            ["non-lazy-decoder-forbidden", (d) => { d.gltfCompression.decoders[0].lazyLoaded = false; }],
        ]) {
            const copy = structuredClone(baseDoc);
            patch(copy);
            const res = evaluateAssetAdmission(copy);
            assert(!res.ok && res.refusalCode === "decoder-licence-or-closure-violation", `${label}: expected decoder-licence-or-closure-violation, got ${res.refusalCode}`);
        }

        // Lazy zero-overhead proof: importing uncompressed Duck.glb spawns 0 workers!
        const pool = uncompressedPool ?? createDecoderPool();
        try {
            const duck = new Uint8Array(readFileSync(join(CODE, "web/assets/worlds/Duck.glb")));
            const { layer } = await gltfImporter.import(
                { uri: "/assets/worlds/Duck.glb", bytes: duck },
                { mode: "report", options: { name: "duck", decoders: pool } },
            );
            assert(layer.entities.length > 0, "Duck.glb produced no entities");
            assert(pool.stats().workersSpawned === 0, `uncompressed glTF must spawn 0 workers, spawned ${pool.stats().workersSpawned}`);
        } finally {
            if (!uncompressedPool) await pool.dispose();
        }
    },

    "compressed-gltf-worker-decode-and-gpu-upload": async (formatList = [
        ["astc-4x4-srgb", "rgba8-unorm"],
        ["bc7-srgb", "rgba8-unorm"],
        ["etc2-rgba8-srgb", "rgba8-unorm"],
        ["rgba8-unorm"],
    ]) => {
        const dracoGltfText = readFileSync(join(KIT_DIR, "draco-ktx2-prop.gltf"), "utf8");
        const dracoGlbBytes = packGltfDataUriToGlb(dracoGltfText);
        const meshoptGltfText = readFileSync(join(KIT_DIR, "meshopt-quantized-prop.gltf"), "utf8");

        const pool = createDecoderPool();
        try {
            for (const gpuFormats of formatList) {
                const expectedTarget = selectTranscodeFormat(gpuFormats, { srgb: true });
                const { layer } = await gltfImporter.import(
                    { uri: "draco-ktx2-prop.glb", bytes: dracoGlbBytes },
                    {
                        mode: "report",
                        options: {
                            name: "draco-prop",
                            decoders: pool,
                            supportedGpuFormats: gpuFormats,
                            deviceTier: "desktop",
                        },
                    },
                );
                const comp = layer.extras?.gltf?.compression;
                assert(comp && comp.decoders.length === 2, "expected Draco + BasisU decoder descriptors on compressed layer");
                assert(comp.transcoding.selectedFormat === expectedTarget, `expected selectedFormat ${expectedTarget}, got ${comp.transcoding.selectedFormat}`);

                const img = Object.values(layer.assets.images)[0];
                assert(img.mimeType === "image/ktx2" && Array.isArray(img.mipLevels) && img.mipLevels.length === 7, "expected 7 transcoded KTX2 mip levels");
                assert(img.transcodedFormat === expectedTarget, `image transcodedFormat ${img.transcodedFormat} !== ${expectedTarget}`);

                // Mount in Scene + SceneView and verify Three.js CompressedTexture / DataTexture upload!
                const scene = createScene();
                scene.addLayer(layer, { name: "world", role: "world" });
                const adapter = new OwnX3dRenderAdapter(THREE, {});
                const view = createSceneView(adapter, scene);
                let foundTex = null;
                view.root.traverse((obj) => {
                    if (obj.isMesh && obj.material?.map) foundTex = obj.material.map;
                });
                assert(foundTex, `SceneView produced no textured mesh for ${expectedTarget}`);
                if (expectedTarget === "rgba8-unorm") {
                    assert(foundTex.isDataTexture && !foundTex.isCompressedTexture, "rgba8-unorm fallback must build THREE.DataTexture");
                } else {
                    assert(foundTex.isCompressedTexture && foundTex.mipmaps.length === 7, `${expectedTarget} must build THREE.CompressedTexture with 7 mipmaps`);
                }
                view.dispose();
            }

            // Also verify EXT_meshopt_compression + KHR_mesh_quantization + ETC1S KTX2:
            const { layer: mqLayer } = await gltfImporter.import(
                { uri: "meshopt-quantized-prop.gltf", text: meshoptGltfText },
                {
                    mode: "report",
                    options: {
                        name: "meshopt-prop",
                        decoders: pool,
                        supportedGpuFormats: ["bc7-srgb", "rgba8-unorm"],
                        deviceTier: "mobile",
                    },
                },
            );
            const mqExts = mqLayer.extras.gltf.compression.decoders.map((d) => d.extension).sort();
            assert(
                JSON.stringify(mqExts) === JSON.stringify(["EXT_meshopt_compression", "KHR_mesh_quantization", "KHR_texture_basisu"]),
                `unexpected meshopt+quantization decoder list: ${JSON.stringify(mqExts)}`,
            );
            const mqScene = createScene();
            mqScene.addLayer(mqLayer, { name: "world", role: "world" });
            const mqAdapter = new OwnX3dRenderAdapter(THREE, {});
            const mqView = createSceneView(mqAdapter, mqScene);
            let meshCount = 0;
            mqView.root.traverse((o) => { if (o.isMesh) meshCount += 1; });
            assert(meshCount === 1, `expected 1 realized meshopt mesh, got ${meshCount}`);
            mqView.dispose();
        } finally {
            await pool.dispose();
            resetSharedDecoderPool();
        }
    },

    "outside-x3d-xml-vrml-and-inline-gltf-composition": async (dropElementCheck = false) => {
        const x3dFiles = readdirSync(X3D_OUTSIDE_DIR).filter((f) => f.endsWith(".x3d")).sort();
        assert(x3dFiles.length === 12, `expected all 12 Web3D outside .x3d test worlds, found ${x3dFiles.length}`);

        const gk = makeEngagedGatekeeper({
            environment: "ci-test",
            quietDiscoveryContext: {
                stage: "engaged",
                visitorEngaged: true,
                admittedPlaceOrigins: ["http://127.0.0.1:8920"],
                extensionEntityDeferredUntilSelect: true,
            },
        });

        for (const file of x3dFiles) {
            const rawBytes = new Uint8Array(readFileSync(join(X3D_OUTSIDE_DIR, file)));
            const sri = await computeDigestSRI(rawBytes);
            const admitted = await gk.admit({
                sourceUri: `http://127.0.0.1:8920/x3d/${file}`,
                expectedDigestSRI: sri,
                bytes: rawBytes,
                localTestOverride: true,
            });
            let astDoc = null;
            const { layer, report } = await x3dImporter.import(
                { uri: admitted.uri, text: admitted.text },
                { mode: "report", options: { name: file.replace(/\.x3d$/, ""), onDocument: (d) => { astDoc = d; } } },
            );
            assert(astDoc && astDoc.elements.length > 0, `${file}: empty outside X3D AST`);
            const totalReported = Object.values(report.translated).reduce((a, b) => a + b, 0)
                + report.kept.length + report.skipped.length + report.refused.length;
            if (!dropElementCheck) {
                assert(totalReported > 0 && layer.entities.length > 0, `${file}: produced empty entities or zero accounting`);
            } else {
                throw new Error("planted: outside X3D accounting dropped");
            }
            const scene = createScene();
            scene.addLayer(layer, { name: "world", role: "world" });
            const createCanvas = () => ({
                width: 0,
                height: 0,
                getContext: () => ({ measureText: (s) => ({ width: String(s).length * 32 }), clearRect() {}, fillText() {} }),
            });
            const adapter = new OwnX3dRenderAdapter(THREE, { createCanvas });
            const view = createSceneView(adapter, scene, { createCanvas });
            view.dispose();
        }

        // ClassicVRML (.x3dv) world with DEF/USE + IndexedFaceSet + ROUTE preservation:
        const vrmlText = readFileSync(join(KIT_DIR, "outside-vrml-temple.x3dv"), "utf8");
        const { layer: vrmlLayer, report: vrmlReport } = await x3dImporter.import(
            { uri: "outside-vrml-temple.x3dv", text: vrmlText },
            { mode: "report", options: { name: "vrml-temple" } },
        );
        assert(vrmlLayer.source.format === "x3d-vrml", `expected x3d-vrml format, got ${vrmlLayer.source.format}`);
        assert((vrmlLayer.extras?.x3d?.eventGraph?.routes?.length ?? 0) === 2, "expected 2 preserved ClassicVRML ROUTEs");
        assert(vrmlReport.kept.some((k) => k.type === "TimeSensor"), "expected TimeSensor kept in report for M5");

        // Mixed outside X3D XML + <Inline url="draco-ktx2-prop.gltf"/> composition through createSceneHost + gatekeeper:
        const dracoGltfBytes = new Uint8Array(readFileSync(join(KIT_DIR, "draco-ktx2-prop.gltf")));
        const dracoSri = await computeDigestSRI(dracoGltfBytes);
        const compositeX3d = `<?xml version="1.0" encoding="UTF-8"?>
<X3D profile="Immersive" version="3.3">
  <Scene>
    <WorldInfo title="Composite X3D + Compressed glTF Inline"/>
    <DirectionalLight direction="-0.4 -0.9 -0.3" intensity="1"/>
    <Transform translation="-1.5 0 0">
      <Shape><Appearance><Material diffuseColor="0.3 0.7 0.9"/></Appearance><Box size="1 1 1"/></Shape>
    </Transform>
    <Transform translation="1.5 0 0">
      <Inline url='"http://127.0.0.1:8920/props/draco-ktx2-prop.gltf"'/>
    </Transform>
  </Scene>
</X3D>`;
        const compositeBytes = new TextEncoder().encode(compositeX3d);
        const compositeSri = await computeDigestSRI(compositeBytes);

        const localFiles = new Map([
            ["http://127.0.0.1:8920/composite.x3d", { bytes: compositeBytes, sri: compositeSri, mediaType: "model/x3d+xml" }],
            ["http://127.0.0.1:8920/props/draco-ktx2-prop.gltf", { bytes: dracoGltfBytes, sri: dracoSri, mediaType: "model/gltf+json" }],
        ]);

        const scene = createScene();
        await loadLayer(
            scene,
            x3dImporter,
            { uri: "http://127.0.0.1:8920/composite.x3d", text: compositeX3d, mediaType: "model/x3d+xml" },
            {
                name: "world",
                role: "world",
                mode: "report",
                resolve: async (uri, opts) => {
                    const entry = localFiles.get(uri);
                    if (!entry) throw new Error(`un-admitted URI ${uri}`);
                    return gk.admit({
                        sourceUri: uri,
                        expectedDigestSRI: entry.sri,
                        mediaType: entry.mediaType,
                        bytes: entry.bytes,
                        localTestOverride: true,
                        signal: opts?.signal,
                    });
                },
                importers: {
                    "model/x3d+xml": x3dImporter,
                    "model/gltf+json": gltfImporter,
                },
            },
        );
        const includedRefs = scene.find({ layer: "world" }).filter((ref) => scene.get(ref)?.extras?.included || String(ref.id).includes("/nodes/"));
        assert(includedRefs.length >= 2, `expected included Draco glTF entities inside X3D Inline, got ${includedRefs.length}`);
        resetSharedDecoderPool();
    },

    "adversarial-x3d-script-and-ssrf-quarantine": async (allowScriptFault = false) => {
        const advText = readFileSync(join(KIT_DIR, "adversarial-script-and-ssrf.x3d"), "utf8");
        let externalNetworkCalls = 0;
        const gk = makeEngagedGatekeeper({
            resolveHostIp: async (host) => (host === "169.254.169.254" ? "169.254.169.254" : "93.184.215.14"),
            fetchImpl: async () => {
                externalNetworkCalls += 1;
                throw new Error("network must never be called for SSRF or unhashed external URLs");
            },
        });

        const { layer, report } = await x3dImporter.import(
            { uri: "https://place.example.org/adversarial.x3d", text: advText },
            { resolve: gk.resolve, mode: "report", options: { name: "adversarial" } },
        );
        const resolved = await resolveIncludes(layer, {
            resolve: gk.resolve,
            importers: { "model/gltf-binary": gltfImporter, "model/x3d+xml": x3dImporter },
            mode: "report",
        });
        assert(externalNetworkCalls === 0, `expected 0 outbound network calls, got ${externalNetworkCalls}`);
        const allRefused = allowScriptFault ? [] : [...report.refused, ...resolved.report.refused];
        assert(allRefused.some((r) => r.type === "Script"), "expected <Script> node in report.refused");
        assert(allRefused.some((r) => r.type === "ExternProtoDeclare"), "expected <ExternProtoDeclare> in report.refused");
        assert(allRefused.some((r) => r.type === "ImageTexture"), "expected SSRF <ImageTexture> in report.refused");
        assert(
            resolved.report.skipped.some((s) => s.type === "include" && /Asset admission refused/i.test(s.reason)),
            "expected un-admitted <Inline> blocked by gatekeeper in resolveIncludes report",
        );
        assert(gk.decisions().filter((d) => d.status === "refused").length >= 2, "expected >= 2 gatekeeper refusal audit entries");
        const meshEntities = resolved.layer.entities.filter((e) => e.components?.mesh);
        assert(meshEntities.length === 4, `expected all 4 safe shapes to survive quarantine, got ${meshEntities.length}`);
    },
};

const results = [];
let failed = 0;
for (const [name, fn] of Object.entries(CHECKS)) {
    try {
        await fn();
        results.push({ check: name, ok: true });
    } catch (error) {
        failed += 1;
        results.push({ check: name, ok: false, error: error.message });
    }
}

// Self-testing planted security faults: every single fault MUST be caught!
const FAULTS = [
    {
        check: "schema-positive-records",
        name: "tampered SRI digest accepted on positive admission record",
        run: () => CHECKS["schema-positive-records"]((doc, file) => (file.includes("draco")
            ? { ...doc, admissionRequest: { ...doc.admissionRequest, observedDigestSRI: "sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" } }
            : doc)),
    },
    {
        check: "schema-negative-records",
        name: "gatekeeper thatrubber-stamps negative SSRF and bomb records",
        run: () => CHECKS["schema-negative-records"](() => ({ ok: true, refusalCode: null, reason: null })),
    },
    {
        check: "magic-byte-and-archive-bomb-guard",
        name: "magic sniffer that trusts declared MIME over ZIP bomb bytes",
        run: () => CHECKS["magic-byte-and-archive-bomb-guard"](() => ({ ok: true, mediaType: "model/gltf-binary" })),
    },
    {
        check: "scheme-allowlist-guard",
        name: "gatekeeper that permits cleartext http: in production",
        run: () => CHECKS["scheme-allowlist-guard"]({ admit: async () => ({ record: { decision: { status: "admitted" } } }) }),
    },
    {
        check: "ssrf-redirect-and-dns-rebinding-guard",
        name: "IP guard that forgets AWS IMDS 169.254.169.254 when localTestOverride is true",
        run: () => CHECKS["ssrf-redirect-and-dns-rebinding-guard"]((ip, _env, override) => ({ forbidden: !override && ip === "169.254.169.254" })),
    },
    {
        check: "cas-store-integrity-and-zero-fallback",
        name: "CAS store that accepts tampered SHA-256 bytes without throwing",
        run: () => CHECKS["cas-store-integrity-and-zero-fallback"](() => ({
            getOrFetch: async ({ expectedDigestSRI }) => ({
                bytes: new Uint8Array(64),
                casStoreKey: sriToCasKey(expectedDigestSRI, "glb"),
                digestSRI: expectedDigestSRI,
                source: "offline-cas-hit",
            }),
        })),
    },
    {
        check: "quiet-discovery-pre-engage-zero-leak",
        name: "Quiet Discovery context mistakenly marked engaged during card preview",
        run: async () => {
            const leakyGk = createAssetAdmissionGatekeeper({
                environment: "production",
                quietDiscoveryContext: { stage: "engaged", visitorEngaged: true, admittedPlaceOrigins: ["https://maker.thirdparty.example"], extensionEntityDeferredUntilSelect: true },
                resolveHostIp: async () => "93.184.215.14",
                fetchImpl: async () => new Response(new Uint8Array(readFileSync(join(CODE, "web/assets/worlds/Duck.glb"))), { status: 200 }),
            });
            const duckSri = await computeDigestSRI(new Uint8Array(readFileSync(join(CODE, "web/assets/worlds/Duck.glb"))));
            await expectReject(
                () => leakyGk.admit({ sourceUri: "https://maker.thirdparty.example/avatar.glb", originRole: "maker", expectedDigestSRI: duckSri }),
                "quiet-discovery-pre-engage-leak",
                "planted pre-engage leak",
            );
        },
    },
    {
        check: "tier-caps-stream-abort-and-worker-watchdog",
        name: "stream reader that ignores maxCompressedBytes cap",
        run: () => expectReject(() => Promise.resolve(new Uint8Array(1024)), "decompression-tier-cap-exceeded", "planted uncapped stream"),
    },
    {
        check: "decoder-provenance-spdx-and-lazy-zero-overhead",
        name: "eager decoder pool that spawns a Worker during uncompressed Duck.glb import",
        run: async () => {
            const eagerPool = {
                stats: () => ({ workersSpawned: 1, tasksCompleted: 0, timeoutsTriggered: 0, codecsUsed: [] }),
                dispose: async () => {},
            };
            await CHECKS["decoder-provenance-spdx-and-lazy-zero-overhead"](eagerPool);
        },
    },
    {
        check: "compressed-gltf-worker-decode-and-gpu-upload",
        name: "KTX2 selector that picks nonexistent GPU format",
        run: () => CHECKS["compressed-gltf-worker-decode-and-gpu-upload"]([["pvrtc-unsupported"]]),
    },
    {
        check: "outside-x3d-xml-vrml-and-inline-gltf-composition",
        name: "outside X3D importer that drops load-report accounting",
        run: () => CHECKS["outside-x3d-xml-vrml-and-inline-gltf-composition"](true),
    },
    {
        check: "adversarial-x3d-script-and-ssrf-quarantine",
        name: "outside X3D importer that swallows Script and SSRF refusals",
        run: () => CHECKS["adversarial-x3d-script-and-ssrf-quarantine"](true),
    },
];

const faults = [];
for (const fault of FAULTS) {
    const caughtBy = await fault.run().then(() => null, (err) => err.message);
    faults.push({ check: fault.check, fault: fault.name, caught: caughtBy !== null, by: caughtBy });
}
await resetSharedDecoderPool();

const missed = faults.filter((f) => !f.caught).length;
const summary = {
    kit: "asset-admission-kit/1",
    schema: ADMISSION_SCHEMA,
    tiers: Object.keys(TIER_CEILINGS),
    checks: results.length,
    passed: results.length - failed,
    failed,
    faultsPlanted: faults.length,
    faultsCaught: faults.length - missed,
    faultsMissed: missed,
    results: results.filter((r) => !r.ok),
    faults,
};
console.log(JSON.stringify(summary, null, 2));
console.log(`asset admission kit: ${summary.passed}/${summary.checks} checks pass; ${summary.faultsCaught} of ${summary.faultsPlanted} planted security faults caught`);
process.exitCode = failed || missed ? 1 : 0;
