// Content-addressed SHA-256 asset store (docs/engine/importers-and-assets/OUTSIDE-WORLDS-AND-COMPRESSED-GLTF-V0.md,
// section 3.3). Promotes and generalizes the hash-addressed store pattern of web/wow-extension-place-store.mjs to
// world containers, KTX2 textures, binary buffers and decoder modules. Pure JavaScript: zero DOM, zero renderer
// imports, and zero fallback to an external or maker origin when an integrity check fails.
import { freezeDeep } from "../scene/check.mjs";

/** Default advance-prefetch byte budget (8 MiB). */
export const ADVANCE_FETCH_CAP_BYTES = 8 * 1024 * 1024;

/** File extensions admitted into the content-addressed store. */
export const CAS_EXTENSIONS = Object.freeze(["wasm", "glb", "gltf", "x3d", "json", "ktx2", "bin"]);

const SRI_GENERAL_RE = /^sha(256|384|512)-([A-Za-z0-9+/]+=*)$/;
const SRI_SHA256_STRICT_RE = /^sha256-([A-Za-z0-9+/]{43})=$/;
const CAS_KEY_RE = /^sha(256|384|512)-([A-Za-z0-9_-]{43,86})\.(wasm|glb|gltf|x3d|json|ktx2|bin)$/;

const ALGORITHMS = Object.freeze({
    "256": "SHA-256",
    "384": "SHA-384",
    "512": "SHA-512",
});

const EXPECTED_B64_CHARS = Object.freeze({
    "256": 44,
    "384": 64,
    "512": 88,
});

function toBytes(input, what = "CAS payload") {
    if (input instanceof Uint8Array) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    if (input instanceof ArrayBuffer) return new Uint8Array(input);
    if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    if (typeof input === "string") return new TextEncoder().encode(input);
    throw new TypeError(`${what}: expected Uint8Array, ArrayBuffer or string`);
}

function bytesToBase64(bytes) {
    let binary = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.byteLength; i += chunk) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
}

/** Parses a W3C SRI digest token (`sha256-...=`, `sha384-...`, `sha512-...`). */
export function parseSriDigest(sri) {
    const match = SRI_GENERAL_RE.exec(String(sri ?? "").trim());
    if (!match) return null;
    const [, bits, b64] = match;
    if (b64.length !== EXPECTED_B64_CHARS[bits]) return null;
    if (bits === "256" && !SRI_SHA256_STRICT_RE.test(`sha256-${b64}`)) return null;
    return {
        bits,
        algorithm: ALGORITHMS[bits],
        base64: b64,
        base64url: b64.replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_"),
        canonical: `sha${bits}-${b64}`,
    };
}

/** Converts an SRI digest into its unpadded `sha<bits>-<base64url>` prefix, or null if malformed. */
export function sriToBase64UrlPrefix(sri) {
    const parsed = parseSriDigest(sri);
    return parsed ? `sha${parsed.bits}-${parsed.base64url}` : null;
}

/** Bijective content-addressed filename `sha256-<43-char-base64url>.<ext>`, or null when invalid. */
export function sriToCasKey(sri, ext = "wasm") {
    const cleanExt = String(ext ?? "").replace(/^\./, "").toLowerCase();
    if (!CAS_EXTENSIONS.includes(cleanExt)) return null;
    const prefix = sriToBase64UrlPrefix(sri);
    return prefix ? `${prefix}.${cleanExt}` : null;
}

/** Extension-module helper compatible with `web/wow-extension-place-store.mjs`. */
export function storeCopyName(integrity) {
    return sriToCasKey(integrity, "wasm");
}

/** Infers the canonical CAS extension from a mediaType or URI path. */
export function inferCasExtension({ mediaType = null, uri = "" } = {}) {
    const cleanType = String(mediaType ?? "").split(";")[0].trim().toLowerCase();
    switch (cleanType) {
        case "application/wasm": return "wasm";
        case "model/gltf-binary": return "glb";
        case "model/gltf+json": return "gltf";
        case "model/x3d+xml": return "x3d";
        case "model/x3d+json":
        case "application/json": return "json";
        case "image/ktx2": return "ktx2";
        case "application/octet-stream": return "bin";
        default: break;
    }
    const path = String(uri ?? "").split(/[?#]/)[0].toLowerCase();
    for (const ext of CAS_EXTENSIONS) {
        if (path.endsWith(`.${ext}`)) return ext;
    }
    if (path.endsWith(".x3dv") || path.endsWith(".wrl")) return "x3d";
    return "bin";
}

/** Computes a W3C SRI digest (`sha256-<base64>=`) over `input` using Web Crypto. */
export async function computeDigestSRI(input, algorithm = "SHA-256") {
    const normalized = String(algorithm).toUpperCase();
    const bits = normalized === "SHA-384" ? "384" : normalized === "SHA-512" ? "512" : "256";
    const bytes = toBytes(input);
    const digest = new Uint8Array(await globalThis.crypto.subtle.digest(`SHA-${bits}`, bytes));
    return `sha${bits}-${bytesToBase64(digest)}`;
}

/**
 * Verifies observed bytes against an optional `expectedDigestSRI` and `casStoreKey`.
 * Never falls back on mismatch: returns `refusalCode: "sri-digest-mismatch"`.
 */
export async function verifyDigestSRI(input, expectedDigestSRI = null, casStoreKey = null) {
    const bytes = toBytes(input);
    const parsedExpected = expectedDigestSRI != null ? parseSriDigest(expectedDigestSRI) : null;
    if (expectedDigestSRI != null && !parsedExpected) {
        return freezeDeep({
            ok: false,
            observedDigestSRI: await computeDigestSRI(bytes, "SHA-256"),
            refusalCode: "sri-digest-mismatch",
            reason: `sri-digest-mismatch: malformed expectedDigestSRI ${JSON.stringify(expectedDigestSRI)}`,
        });
    }
    const algorithm = parsedExpected?.algorithm ?? "SHA-256";
    const observedDigestSRI = await computeDigestSRI(bytes, algorithm);
    if (expectedDigestSRI != null && observedDigestSRI !== parsedExpected.canonical) {
        return freezeDeep({
            ok: false,
            observedDigestSRI,
            refusalCode: "sri-digest-mismatch",
            reason: `sri-digest-mismatch: expectedDigestSRI ${JSON.stringify(expectedDigestSRI)} != observedDigestSRI ${JSON.stringify(observedDigestSRI)} (fallback to maker is forbidden)`,
        });
    }
    if (casStoreKey != null) {
        if (!CAS_KEY_RE.test(String(casStoreKey))) {
            return freezeDeep({
                ok: false,
                observedDigestSRI,
                refusalCode: "sri-digest-mismatch",
                reason: `sri-digest-mismatch: casStoreKey ${JSON.stringify(casStoreKey)} does not match canonical sha<bits>-<base64url>.<ext>`,
            });
        }
        const expectedPrefix = sriToBase64UrlPrefix(observedDigestSRI);
        if (!expectedPrefix || !String(casStoreKey).startsWith(`${expectedPrefix}.`)) {
            return freezeDeep({
                ok: false,
                observedDigestSRI,
                refusalCode: "sri-digest-mismatch",
                reason: `sri-digest-mismatch: casStoreKey ${JSON.stringify(casStoreKey)} does not match base64url digest of observedDigestSRI ${JSON.stringify(observedDigestSRI)}`,
            });
        }
    }
    return freezeDeep({
        ok: true,
        observedDigestSRI,
        refusalCode: null,
        reason: null,
    });
}

function refusalError(refusalCode, reason) {
    const error = new TypeError(reason);
    error.refusalCode = refusalCode;
    return error;
}

/**
 * Content-addressed in-memory and place-store cache with in-flight request coalescing,
 * `redirect: "error"` enforcement, and mandatory SHA-256 SRI verification.
 */
export function createCasStore({
    storeUrl = null,
    fetch: fetchOpt = undefined,
    fetchImpl: fetchImplOpt = undefined,
    capBytes = ADVANCE_FETCH_CAP_BYTES,
    entries = null,
} = {}) {
    const fetchImpl = fetchOpt ?? fetchImplOpt ?? globalThis.fetch;
    const cap = Number.isFinite(capBytes) && capBytes >= 0 ? capBytes : ADVANCE_FETCH_CAP_BYTES;
    const byKey = new Map();
    const keyByDigest = new Map();
    const inflight = new Map();
    let storedBytes = 0;

    async function put(input, { expectedDigestSRI = null, ext = "bin", casStoreKey = null, mediaType = null } = {}) {
        const bytes = toBytes(input).slice();
        const check = await verifyDigestSRI(bytes, expectedDigestSRI, casStoreKey);
        if (!check.ok) throw refusalError(check.refusalCode, check.reason);
        const resolvedExt = casStoreKey ? casStoreKey.split(".").pop() : inferCasExtension({ mediaType, uri: `.${ext}` });
        const key = casStoreKey ?? sriToCasKey(check.observedDigestSRI, resolvedExt);
        if (!key) throw refusalError("sri-digest-mismatch", `sri-digest-mismatch: could not derive casStoreKey for extension ${JSON.stringify(resolvedExt)}`);
        const prev = byKey.get(key);
        if (prev) storedBytes -= prev.bytes.byteLength;
        const record = { casStoreKey: key, digestSRI: check.observedDigestSRI, mediaType, bytes };
        byKey.set(key, record);
        keyByDigest.set(check.observedDigestSRI, key);
        storedBytes += bytes.byteLength;
        return freezeDeep({ casStoreKey: key, digestSRI: check.observedDigestSRI, byteLength: bytes.byteLength });
    }

    if (entries && typeof entries[Symbol.iterator] === "function") {
        for (const [key, value] of entries) {
            const bytes = toBytes(value).slice();
            byKey.set(key, { casStoreKey: key, digestSRI: null, mediaType: null, bytes });
            storedBytes += bytes.byteLength;
        }
    }

    function has(keyOrSri, ext = null) {
        if (byKey.has(keyOrSri)) return true;
        if (keyByDigest.has(keyOrSri)) return true;
        if (ext) {
            const derived = sriToCasKey(keyOrSri, ext);
            if (derived && byKey.has(derived)) return true;
        }
        const prefix = sriToBase64UrlPrefix(keyOrSri);
        if (prefix) {
            for (const existing of byKey.keys()) if (existing.startsWith(`${prefix}.`)) return true;
        }
        return false;
    }

    async function get(keyOrSri, { expectedDigestSRI = null, ext = null } = {}) {
        let key = byKey.has(keyOrSri) ? keyOrSri : keyByDigest.get(keyOrSri) ?? null;
        if (!key && ext) {
            const candidate = sriToCasKey(keyOrSri, ext);
            if (candidate && byKey.has(candidate)) key = candidate;
        }
        if (!key) {
            const prefix = sriToBase64UrlPrefix(keyOrSri);
            if (prefix) {
                for (const existing of byKey.keys()) {
                    if (existing.startsWith(`${prefix}.`)) { key = existing; break; }
                }
            }
        }
        if (!key || !byKey.has(key)) return null;
        const entry = byKey.get(key);
        const targetSri = expectedDigestSRI ?? (parseSriDigest(keyOrSri) ? keyOrSri : entry.digestSRI);
        const check = await verifyDigestSRI(entry.bytes, targetSri, key);
        if (!check.ok) {
            byKey.delete(key);
            if (entry.digestSRI) keyByDigest.delete(entry.digestSRI);
            storedBytes = Math.max(0, storedBytes - entry.bytes.byteLength);
            throw refusalError(check.refusalCode, check.reason);
        }
        entry.digestSRI = check.observedDigestSRI;
        keyByDigest.set(check.observedDigestSRI, key);
        return {
            hit: true,
            cacheMode: "offline-cas-hit",
            casStoreKey: key,
            observedDigestSRI: check.observedDigestSRI,
            mediaType: entry.mediaType,
            bytes: entry.bytes.slice(),
        };
    }

    async function fetchFromPlaceStore(expectedDigestSRI, { ext = "wasm", mediaType = null, signal } = {}) {
        const casKey = sriToCasKey(expectedDigestSRI, ext);
        if (!casKey) {
            throw refusalError("sri-digest-mismatch", `sri-digest-mismatch: invalid expectedDigestSRI ${JSON.stringify(expectedDigestSRI)} or extension ${JSON.stringify(ext)}`);
        }
        const cached = await get(casKey, { expectedDigestSRI, ext });
        if (cached) return cached;
        if (!storeUrl) {
            throw refusalError("sri-digest-mismatch", `sri-digest-mismatch: ${casKey} is absent from offline CAS and no storeUrl is configured`);
        }
        if (typeof fetchImpl !== "function") {
            throw refusalError("scheme-not-allowed", "scheme-not-allowed: no fetch implementation configured for CAS store");
        }
        const url = new URL(casKey, storeUrl.endsWith("/") ? storeUrl : `${storeUrl}/`).href;
        if (!inflight.has(url)) {
            inflight.set(url, (async () => {
                const response = await fetchImpl(url, {
                    signal,
                    redirect: "error",
                    credentials: "omit",
                    referrerPolicy: "no-referrer",
                });
                if (response?.redirected || (response && response.status >= 300 && response.status < 400)) {
                    throw refusalError("ssrf-private-ip-or-redirect", `ssrf-private-ip-or-redirect: place-store fetch ${url} attempted an HTTP redirect`);
                }
                if (!response || !response.ok) {
                    const err = new Error(`CAS store ${url} answered HTTP ${response?.status ?? "error"}`);
                    err.status = response?.status ?? 0;
                    throw err;
                }
                const bytes = new Uint8Array(await response.arrayBuffer());
                const check = await verifyDigestSRI(bytes, expectedDigestSRI, casKey);
                if (!check.ok) {
                    // Never fall back to maker/external origin when store bytes are tampered.
                    throw refusalError(check.refusalCode, check.reason);
                }
                if (storedBytes + bytes.byteLength <= cap) {
                    await put(bytes, { expectedDigestSRI, ext, casStoreKey: casKey, mediaType });
                }
                return {
                    hit: false,
                    cacheMode: "place-store-prefetch",
                    casStoreKey: casKey,
                    observedDigestSRI: check.observedDigestSRI,
                    mediaType,
                    url,
                    bytes,
                };
            })().finally(() => inflight.delete(url)));
        }
        const resolved = await inflight.get(url);
        signal?.throwIfAborted();
        return { ...resolved, bytes: resolved.bytes.slice() };
    }

    async function prefetch(items = [], { signal } = {}) {
        let kept = 0, stopped = false;
        for (const item of items) {
            signal?.throwIfAborted();
            const descriptor = typeof item === "string" ? { expectedDigestSRI: item, ext: "wasm" } : item;
            const ext = descriptor.ext ?? inferCasExtension(descriptor);
            const casKey = sriToCasKey(descriptor.expectedDigestSRI, ext);
            if (!casKey) continue;
            if (byKey.has(casKey)) continue;
            if (storedBytes >= cap) { stopped = true; break; }
            const fetched = await fetchFromPlaceStore(descriptor.expectedDigestSRI, { ext, mediaType: descriptor.mediaType ?? null, signal });
            if (storedBytes > cap) { stopped = true; break; }
            if (!fetched.hit) kept += 1;
        }
        return freezeDeep({ kept, bytes: storedBytes, stopped });
    }

    async function getOrFetch({ url = null, expectedDigestSRI, ext = "wasm", mediaType = null, signal } = {}) {
        const casKey = sriToCasKey(expectedDigestSRI, ext);
        if (!casKey) {
            throw refusalError("sri-digest-mismatch", `sri-digest-mismatch: invalid expectedDigestSRI ${JSON.stringify(expectedDigestSRI)} or extension ${JSON.stringify(ext)}`);
        }
        const cached = await get(casKey, { expectedDigestSRI, ext });
        if (cached) {
            return { ...cached, digestSRI: cached.observedDigestSRI, source: "offline-cas-hit" };
        }
        if (storeUrl) {
            const res = await fetchFromPlaceStore(expectedDigestSRI, { ext, mediaType, signal });
            return { ...res, digestSRI: res.observedDigestSRI, source: res.cacheMode };
        }
        if (!url) {
            throw refusalError("sri-digest-mismatch", `sri-digest-mismatch: ${casKey} is absent from offline CAS and no url or storeUrl was given`);
        }
        if (!inflight.has(casKey)) {
            inflight.set(casKey, (async () => {
                const response = await fetchImpl(url, {
                    signal,
                    redirect: "error",
                    credentials: "omit",
                    referrerPolicy: "no-referrer",
                });
                if (response?.redirected || (response && response.status >= 300 && response.status < 400)) {
                    throw refusalError("ssrf-private-ip-or-redirect", `ssrf-private-ip-or-redirect: CAS fetch ${url} attempted an HTTP redirect`);
                }
                if (!response || !response.ok) {
                    throw new Error(`CAS fetch ${url} answered HTTP ${response?.status ?? "error"}`);
                }
                const bytes = new Uint8Array(await response.arrayBuffer());
                const check = await verifyDigestSRI(bytes, expectedDigestSRI, casKey);
                if (!check.ok) {
                    throw refusalError(check.refusalCode, check.reason);
                }
                if (storedBytes + bytes.byteLength <= cap) {
                    await put(bytes, { expectedDigestSRI, ext, casStoreKey: casKey, mediaType });
                }
                return {
                    hit: false,
                    cacheMode: "network-admitted",
                    source: "network-admitted",
                    casStoreKey: casKey,
                    observedDigestSRI: check.observedDigestSRI,
                    digestSRI: check.observedDigestSRI,
                    mediaType,
                    url,
                    bytes,
                };
            })().finally(() => inflight.delete(casKey)));
        }
        const resolved = await inflight.get(casKey);
        signal?.throwIfAborted();
        return { ...resolved, bytes: resolved.bytes.slice() };
    }

    return Object.freeze({
        get byteLength() { return storedBytes; },
        get size() { return byKey.size; },
        get inflightCount() { return inflight.size; },
        keys() { return [...byKey.keys()]; },
        has,
        get,
        put,
        getOrFetch,
        fetchFromPlaceStore,
        prefetch,
    });
}
