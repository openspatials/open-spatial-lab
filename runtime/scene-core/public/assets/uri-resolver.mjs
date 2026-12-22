/**
 * Offline Pre-Fetch URI Resolver (`uri-resolver/1`).
 *
 * Resolves `did:<method>:<id>?service=...` and `spatialdds://<authority>/<topic>/<object>`
 * references using injected offline DID/directory resolvers or local manifests ONLY.
 * Never invokes network fetch or touches raw binary payloads directly; emits schema-aligned
 * `uri-resolver/1` descriptors for exclusive handoff to `asset-admission/1`.
 */

import { freezeDeep } from "../scene/check.mjs";
import { isForbiddenHostname, isForbiddenIp, parseIpv4 } from "./admission-gatekeeper.mjs";

export const URI_RESOLVER_SCHEMA = "uri-resolver/1";
export const MAX_RESOLUTION_HOPS = 2;

export const ASSET_ADMISSION_HANDOFF = freezeDeep({
    targetSchemaRef: "asset-admission/1",
    enforced: true,
});

export const MEDIA_TYPE_DISPATCH = freezeDeep({
    "model/gltf+json": "gltf-importer",
    "model/gltf-binary": "gltf-importer",
    "model/x3d+xml": "x3d-importer",
    "model/x3d+json": "x3d-importer",
    "application/wow+json": "wow-importer",
    "application/vnd.omg.wml+json": "wml-importer",
    "application/wasm": "extension-wasm",
});

const ALLOWED_ENVIRONMENTS = new Set(["production", "staging", "local-dev", "ci-test"]);
const SRI_PATTERN = /^sha(256|384|512)-[A-Za-z0-9+/=_-]+$/;
const DID_METHOD_RE = /^did:([a-z0-9]+):([^?#]+)$/;
const SPATIALDDS_RE = /^spatialdds:\/\/([^/?#]+)\/([^/?#]+)\/([^?#]+)$/;

export function resolveMediaTypeDispatch(mediaType) {
    if (typeof mediaType !== "string" || !mediaType.trim()) return "refuse-unregistered";
    const bare = mediaType.split(";")[0].trim().toLowerCase();
    return MEDIA_TYPE_DISPATCH[bare] ?? "refuse-unregistered";
}

export function buildFailurePlaceholder({
    code = "uri-resolution-denied",
    message = "URI resolution failed closed",
    label = null,
    fallbackGeometry = "wireframe-bounds",
    targetLayer = null,
} = {}) {
    return freezeDeep({
        enabled: true,
        code: String(code || "uri-resolution-denied"),
        label: String(label || code || "Blocked external endpoint"),
        message: String(message || "URI resolution failed closed"),
        fallbackGeometry,
        ...(targetLayer ? { targetLayer: String(targetLayer) } : {}),
    });
}

export function hasPathTraversal(value) {
    if (typeof value !== "string") return false;
    if (value.includes("\0") || value.includes("\\")) return true;
    const hasDotDot = (s) => /(^|\/)\.\.(\/|$)/.test(s) || /(^|\/)\.\.$/.test(s);
    if (hasDotDot(value)) return true;
    let cur = value;
    for (let pass = 0; pass < 3; pass += 1) {
        if (/%2e/i.test(cur) && /%2e%2e/i.test(cur)) return true;
        try {
            const next = decodeURIComponent(cur);
            if (next === cur) break;
            if (next.includes("\0") || next.includes("\\") || hasDotDot(next)) return true;
            cur = next;
        } catch {
            return true;
        }
    }
    return false;
}

function extractScheme(raw) {
    const str = String(raw ?? "").trim();
    const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(str);
    return m ? `${m[1].toLowerCase()}:` : "";
}

function isLinkLocalMetadataHostOrIp(value) {
    const clean = String(value ?? "").trim().toLowerCase().replace(/^\[|\]$/g, "");
    if (!clean) return false;
    if (clean === "169.254.169.254" || clean === "metadata.google.internal" || clean === "metadata") return true;
    const octets = parseIpv4(clean);
    return Boolean(octets && octets[0] === 169 && octets[1] === 254);
}

function isExplicitLoopback(hostname, ip) {
    const h = String(hostname ?? "").trim().toLowerCase().replace(/^\[|\]$/g, "");
    const addr = String(ip ?? "").trim().toLowerCase().replace(/^\[|\]$/g, "");
    const hLoop = h === "localhost" || h.endsWith(".localhost") || h === "127.0.0.1" || h === "::1";
    const ipLoop = !addr || addr === "127.0.0.1" || addr === "::1";
    return hLoop && ipLoop;
}

function validateNetworkUrl(rawUrl, { environment, localTestOverride, resolvedIp = null, field = "resolvedUrl" }) {
    if (typeof rawUrl !== "string" || !rawUrl.trim()) {
        return { ok: false, code: "ssrf-resolved-endpoint", reason: `${field} must be a non-empty URL string` };
    }
    if (hasPathTraversal(rawUrl)) {
        return { ok: false, code: "path-traversal-banned", reason: `${field} contains path traversal: ${JSON.stringify(rawUrl)}` };
    }
    let parsed;
    try {
        parsed = new URL(rawUrl);
    } catch {
        return { ok: false, code: "ssrf-resolved-endpoint", reason: `${field} is not a valid URL: ${JSON.stringify(rawUrl)}` };
    }
    const scheme = parsed.protocol.toLowerCase();
    const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (!hostname) return { ok: false, code: "ssrf-resolved-endpoint", reason: `${field} missing hostname` };
    if (parsed.username || parsed.password) {
        return { ok: false, code: "ssrf-resolved-endpoint", reason: `${field} embedded userinfo credentials are banned` };
    }
    if (isLinkLocalMetadataHostOrIp(hostname) || (resolvedIp && isLinkLocalMetadataHostOrIp(resolvedIp))) {
        return { ok: false, code: "ssrf-resolved-endpoint", reason: `${field} targets forbidden metadata/link-local endpoint (${hostname})` };
    }

    const localOverrideAllowed = Boolean(localTestOverride) && (environment === "local-dev" || environment === "ci-test");
    if (scheme !== "https:") {
        if (scheme === "http:" && localOverrideAllowed && isExplicitLoopback(hostname, resolvedIp)) {
            // Permitted explicit local loopback testing override only.
        } else {
            return {
                ok: false,
                code: scheme === "http:" ? "ssrf-resolved-endpoint" : "scheme-bypass-or-direct-fetch",
                reason: `${field} uses forbidden scheme ${JSON.stringify(scheme)} (https: required)`,
            };
        }
    }

    const hostCheck = isForbiddenHostname(hostname, environment, localTestOverride);
    if (hostCheck.forbidden) {
        return { ok: false, code: "ssrf-resolved-endpoint", reason: `${field}: ${hostCheck.reason}` };
    }
    if (resolvedIp != null) {
        const ipCheck = isForbiddenIp(resolvedIp, environment, localTestOverride);
        if (ipCheck.forbidden) {
            return { ok: false, code: "ssrf-resolved-endpoint", reason: `${field}: ${ipCheck.reason}` };
        }
    }

    const origin = parsed.origin && parsed.origin !== "null" ? parsed.origin : `${parsed.protocol}//${parsed.host}`;
    return { ok: true, url: parsed.href, scheme, parsed, hostname, origin };
}

export function parseDidUri(uri) {
    if (typeof uri !== "string" || !uri.startsWith("did:")) {
        return { ok: false, code: "scheme-bypass-or-direct-fetch", reason: "DID URI must start with did:" };
    }
    if (hasPathTraversal(uri)) {
        return { ok: false, code: "path-traversal-banned", reason: `DID URI contains traversal sequence: ${JSON.stringify(uri)}` };
    }
    const hashIdx = uri.indexOf("#");
    const noFrag = hashIdx >= 0 ? uri.slice(0, hashIdx) : uri;
    const qIdx = noFrag.indexOf("?");
    const didCore = qIdx >= 0 ? noFrag.slice(0, qIdx) : noFrag;
    const queryRaw = qIdx >= 0 ? noFrag.slice(qIdx + 1) : "";
    const coreMatch = DID_METHOD_RE.exec(didCore);
    if (!coreMatch) {
        return { ok: false, code: "scheme-bypass-or-direct-fetch", reason: `malformed DID URI syntax: ${JSON.stringify(uri)}` };
    }
    const params = new URLSearchParams(queryRaw);
    const services = params.getAll("service");
    if (services.length !== 1 || !services[0].trim()) {
        return { ok: false, code: "did-missing-service", reason: `DID URI requires single non-empty ?service= query parameter: ${JSON.stringify(uri)}` };
    }
    const relativeRefs = params.getAll("relativeRef");
    if (relativeRefs.length > 1) {
        return { ok: false, code: "path-traversal-banned", reason: `DID URI has duplicate relativeRef parameters: ${JSON.stringify(uri)}` };
    }
    const relativeRef = relativeRefs[0] ?? null;
    if (relativeRef !== null) {
        if (hasPathTraversal(relativeRef) || relativeRef.startsWith("//") || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(relativeRef)) {
            return { ok: false, code: "path-traversal-banned", reason: `DID relativeRef violates safe path policy: ${JSON.stringify(relativeRef)}` };
        }
    }
    return {
        ok: true,
        didCore,
        method: coreMatch[1],
        methodSpecificId: coreMatch[2],
        serviceId: services[0].trim(),
        relativeRef,
    };
}

export function parseSpatialddsUri(uri) {
    if (typeof uri !== "string" || !uri.startsWith("spatialdds://")) {
        return { ok: false, code: "scheme-bypass-or-direct-fetch", reason: "SpatialDDS URI must start with spatialdds://" };
    }
    if (hasPathTraversal(uri)) {
        return { ok: false, code: "path-traversal-banned", reason: `SpatialDDS URI contains traversal sequence: ${JSON.stringify(uri)}` };
    }
    const match = SPATIALDDS_RE.exec(uri);
    if (!match) {
        return { ok: false, code: "spatialdds-discovery-failed", reason: `SpatialDDS URI must match spatialdds://<authority>/<topic>/<object>: ${JSON.stringify(uri)}` };
    }
    return {
        ok: true,
        authority: match[1],
        topic: match[2],
        objectPath: match[3],
    };
}

function joinServiceEndpointAndRelativeRef(serviceEndpointRaw, relativeRef) {
    if (hasPathTraversal(serviceEndpointRaw)) {
        return { ok: false, code: "path-traversal-banned", reason: "serviceEndpointRaw contains path traversal" };
    }
    let baseUrl;
    try {
        baseUrl = new URL(serviceEndpointRaw);
    } catch {
        return { ok: false, code: "ssrf-resolved-endpoint", reason: `serviceEndpointRaw is not a valid URL: ${JSON.stringify(serviceEndpointRaw)}` };
    }
    if (!relativeRef) return { ok: true, resolvedUrl: baseUrl.href };
    const cleanRel = relativeRef.replace(/^\/+/, "");
    if (!cleanRel || cleanRel.startsWith("//") || hasPathTraversal(cleanRel) || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(cleanRel)) {
        return { ok: false, code: "path-traversal-banned", reason: `relativeRef rejected: ${JSON.stringify(relativeRef)}` };
    }
    const baseDir = baseUrl.pathname.endsWith("/") ? baseUrl.pathname : `${baseUrl.pathname}/`;
    const basePrefix = `${baseUrl.origin}${baseDir}`;
    let joined;
    try {
        joined = new URL(cleanRel, basePrefix);
    } catch {
        return { ok: false, code: "path-traversal-banned", reason: `failed to join relativeRef ${JSON.stringify(relativeRef)}` };
    }
    if (joined.origin !== baseUrl.origin || !joined.pathname.startsWith(baseDir)) {
        return { ok: false, code: "path-traversal-banned", reason: `relativeRef escaped service endpoint base path ${JSON.stringify(baseDir)}` };
    }
    return { ok: true, resolvedUrl: joined.href };
}

function checkQuietDiscoveryHandoff(handoff, { resolvedOrigin = null, didDocumentOrigin = null } = {}) {
    const stage = handoff.quietDiscoveryStage ?? (handoff.visitorEngaged ? "engage" : "card");
    const preEngage = !handoff.visitorEngaged || ["scan", "glance", "card"].includes(stage);
    if (!preEngage) return { ok: true };

    if (handoff.visitorEngaged && ["scan", "glance", "card"].includes(stage)) {
        return { ok: false, code: "quiet-discovery-violation", reason: `pre-engage stage ${stage} cannot set visitorEngaged=true` };
    }
    if (handoff.contentRole && handoff.contentRole !== "discovery-manifest") {
        return { ok: false, code: "quiet-discovery-violation", reason: `pre-engage contentRole=${JSON.stringify(handoff.contentRole)} refused before engage` };
    }
    if (["maker", "issuer", "unknown-external"].includes(handoff.originRole)) {
        return { ok: false, code: "quiet-discovery-violation", reason: `originRole=${JSON.stringify(handoff.originRole)} contacted pre-engage` };
    }
    if (!handoff.expectedDigestSRI || !SRI_PATTERN.test(String(handoff.expectedDigestSRI))) {
        return { ok: false, code: "quiet-discovery-violation", reason: "pre-engage admission handoff requires valid expectedDigestSRI" };
    }
    const admittedOrigins = new Set(handoff.admittedPlaceOrigins ?? []);
    if (resolvedOrigin && !admittedOrigins.has(resolvedOrigin)) {
        return { ok: false, code: "quiet-discovery-violation", reason: `pre-engage resolvedOrigin ${resolvedOrigin} outside admittedPlaceOrigins` };
    }
    if (resolvedOrigin && didDocumentOrigin && resolvedOrigin !== didDocumentOrigin && !admittedOrigins.has(resolvedOrigin)) {
        return { ok: false, code: "quiet-discovery-violation", reason: `pre-engage origin ${resolvedOrigin} != didDocumentOrigin ${didDocumentOrigin}` };
    }
    return { ok: true };
}

/**
 * Evaluate a `uri-resolver/1` record offline against all schema, scheme, SSRF, hop, redirect,
 * Quiet Discovery, and mediaType dispatch invariants.
 */
export function evaluateUriResolverRecord(doc) {
    const violations = [];
    const pushErr = (code, message) => violations.push({ code, message });

    if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
        pushErr("invalid-record", "uri-resolver/1 record must be a plain object");
        return freezeDeep({
            ok: false,
            decision: "refused",
            violations,
            failureCode: "invalid-record",
            failurePlaceholder: buildFailurePlaceholder({ code: "invalid-record", message: violations[0].message }),
            mediaTypeDispatch: "refuse-unregistered",
            handoff: ASSET_ADMISSION_HANDOFF,
        });
    }

    if (doc.schema !== URI_RESOLVER_SCHEMA) {
        pushErr("invalid-schema", `schema must be ${JSON.stringify(URI_RESOLVER_SCHEMA)}`);
    }
    if (typeof doc.recordId !== "string" || !doc.recordId.trim()) {
        pushErr("invalid-record", "recordId must be a non-empty string");
    }

    const env = ALLOWED_ENVIRONMENTS.has(doc.environment) ? doc.environment : "production";
    if (!ALLOWED_ENVIRONMENTS.has(doc.environment)) {
        pushErr("invalid-environment", `unsupported environment ${JSON.stringify(doc.environment)}`);
    }

    const trace = doc.resolutionTrace;
    const handoff = doc.assetAdmissionHandoff;
    if (!trace || typeof trace !== "object") {
        pushErr("invalid-record", "resolutionTrace required");
    }
    if (!handoff || handoff.targetSchemaRef !== "asset-admission/1" || handoff.enforced !== true) {
        pushErr("missing-admission-handoff", "assetAdmissionHandoff must specify targetSchemaRef='asset-admission/1' and enforced=true");
    }
    const localTestOverride = Boolean(handoff?.localTestOverride);

    const inputUri = String(doc.inputUri ?? "");
    const detectedScheme = extractScheme(inputUri);
    if (doc.inputScheme !== "did:" && doc.inputScheme !== "spatialdds:") {
        pushErr("scheme-bypass-or-direct-fetch", `inputScheme ${JSON.stringify(doc.inputScheme)} is not allowed (only did: and spatialdds:)`);
    } else if (detectedScheme && detectedScheme !== doc.inputScheme) {
        pushErr("scheme-bypass-or-direct-fetch", `inputUri scheme ${detectedScheme} disagrees with inputScheme ${doc.inputScheme}`);
    } else if (doc.inputScheme === "did:") {
        const parsedDid = parseDidUri(inputUri);
        if (!parsedDid.ok) pushErr(parsedDid.code, parsedDid.reason);
    } else if (doc.inputScheme === "spatialdds:") {
        const parsedDds = parseSpatialddsUri(inputUri);
        if (!parsedDds.ok) pushErr(parsedDds.code, parsedDds.reason);
    }

    if (hasPathTraversal(inputUri) || hasPathTraversal(trace?.relativeRef)) {
        pushErr("path-traversal-banned", "path traversal sequence forbidden in inputUri/relativeRef");
    }

    if (trace) {
        if (trace.resolverFetchedRawContent !== false) {
            pushErr("scheme-bypass-or-direct-fetch", "resolverFetchedRawContent must strictly be false");
        }
        if (!Number.isInteger(trace.resolutionHops) || trace.resolutionHops < 0 || trace.resolutionHops > MAX_RESOLUTION_HOPS) {
            pushErr("hop-limit-exceeded", `resolutionHops=${trace.resolutionHops} exceeds max=${MAX_RESOLUTION_HOPS}`);
        }
        if (!Number.isInteger(trace.redirectCount) || trace.redirectCount !== 0) {
            pushErr("ssrf-resolved-endpoint", `redirectCount=${trace.redirectCount}; redirects are banned`);
        }
    }

    let didOriginResolved = null;
    if (trace?.didDocumentOrigin != null) {
        const originCheck = validateNetworkUrl(trace.didDocumentOrigin, { environment: env, localTestOverride, field: "didDocumentOrigin" });
        if (!originCheck.ok) pushErr(originCheck.code, originCheck.reason);
        else didOriginResolved = originCheck.origin;
    }

    if (trace?.serviceEndpointRaw != null) {
        const svcScheme = extractScheme(trace.serviceEndpointRaw);
        if (svcScheme === "http:" || svcScheme === "https:") {
            const svcCheck = validateNetworkUrl(trace.serviceEndpointRaw, { environment: env, localTestOverride, field: "serviceEndpointRaw" });
            if (!svcCheck.ok) pushErr(svcCheck.code, svcCheck.reason);
        } else if (svcScheme !== "did:" && svcScheme !== "spatialdds:") {
            pushErr("scheme-bypass-or-direct-fetch", `serviceEndpointRaw scheme ${JSON.stringify(svcScheme)} forbidden`);
        }
    }

    const expectedDispatch = resolveMediaTypeDispatch(handoff?.mediaType);
    if (handoff && handoff.mediaTypeDispatch !== expectedDispatch) {
        pushErr("unregistered-media-type", `mediaTypeDispatch ${JSON.stringify(handoff.mediaTypeDispatch)} disagrees with expected ${JSON.stringify(expectedDispatch)}`);
    }

    const decisionStatus = doc.decision?.status;
    let resolvedOrigin = null;
    if (trace?.resolvedUrl != null) {
        const urlCheck = validateNetworkUrl(trace.resolvedUrl, {
            environment: env,
            localTestOverride,
            resolvedIp: trace.resolvedIp ?? null,
            field: "resolvedUrl",
        });
        if (!urlCheck.ok) pushErr(urlCheck.code, urlCheck.reason);
        else resolvedOrigin = urlCheck.origin;
    } else if (decisionStatus === "resolved-for-admission") {
        pushErr("invalid-record", "resolved-for-admission requires non-null resolutionTrace.resolvedUrl");
    }

    if (trace?.resolvedIp != null) {
        const ipCheck = isForbiddenIp(trace.resolvedIp, env, localTestOverride);
        if (ipCheck.forbidden || isLinkLocalMetadataHostOrIp(trace.resolvedIp)) {
            pushErr("ssrf-resolved-endpoint", `resolvedIp forbidden: ${trace.resolvedIp}`);
        }
    }

    if (decisionStatus === "resolved-for-admission") {
        if (expectedDispatch === "refuse-unregistered") {
            pushErr("unregistered-media-type", `cannot dispatch unregistered mediaType=${JSON.stringify(handoff?.mediaType)}`);
        }
        if (handoff) {
            const qdCheck = checkQuietDiscoveryHandoff(handoff, { resolvedOrigin, didDocumentOrigin: didOriginResolved });
            if (!qdCheck.ok) pushErr(qdCheck.code, qdCheck.reason);
        }
        if (doc.failurePlaceholder?.enabled) {
            pushErr("invalid-record", "resolved-for-admission must have failurePlaceholder.enabled=false");
        }
    } else if (decisionStatus === "refused") {
        if (!doc.failurePlaceholder?.enabled) {
            pushErr("invalid-record", "refused record requires failurePlaceholder.enabled=true");
        }
        if (!doc.decision?.refusalCode || !doc.decision?.reason) {
            pushErr("invalid-record", "refused record requires non-empty decision.refusalCode and decision.reason");
        }
    } else {
        pushErr("invalid-record", `decision.status must be 'resolved-for-admission' or 'refused' (got ${JSON.stringify(decisionStatus)})`);
    }

    // Prioritize deterministic error classes matching validate.py precedence
    const refusalCodeHint = doc.decision?.refusalCode;
    const failureCode = (refusalCodeHint && violations.some((v) => v.code === refusalCodeHint))
        ? refusalCodeHint
        : (violations[0]?.code ?? null);
    const failurePlaceholder = decisionStatus === "refused" && doc.failurePlaceholder?.enabled
        ? doc.failurePlaceholder
        : (violations.length ? buildFailurePlaceholder({ code: failureCode, message: violations.map((v) => v.message).join("; ") }) : null);

    return freezeDeep({
        ok: violations.length === 0 && decisionStatus === "resolved-for-admission",
        decision: violations.length === 0 ? decisionStatus : "refused",
        violations,
        failureCode,
        failurePlaceholder,
        mediaTypeDispatch: expectedDispatch,
        handoff: ASSET_ADMISSION_HANDOFF,
    });
}

function rejectRawPayloadLeak(payload) {
    if (!payload || typeof payload !== "object") return false;
    return "body" in payload || "bytes" in payload || "buffer" in payload || "arrayBuffer" in payload || "rawContent" in payload;
}

function deriveDefaultDidWebOrigin(didCore) {
    if (!didCore.startsWith("did:web:")) return null;
    const hostToken = didCore.slice("did:web:".length).split(":")[0];
    if (!hostToken) return null;
    try {
        const hostPort = decodeURIComponent(hostToken);
        return new URL(`https://${hostPort}`).origin;
    } catch {
        return null;
    }
}

function normalizeLookupSource(source, arg) {
    if (!source) return null;
    if (typeof source === "function") return source(arg);
    if (source instanceof Map) return source.get(arg) ?? null;
    if (typeof source === "object") return Object.prototype.hasOwnProperty.call(source, arg) ? source[arg] : null;
    return null;
}

/**
 * Create an offline pre-fetch resolver for `did:` and `spatialdds://` URIs.
 */
export function createUriResolver({
    environment = "production",
    localTestOverride = false,
    maxHops = MAX_RESOLUTION_HOPS,
    didDocuments = null,
    spatialddsDirectory = null,
    resolveDidDocument = null,
    resolveSpatialDds = null,
    resolveHostIp = null,
    quietDiscoveryContext = null,
} = {}) {
    if (!ALLOWED_ENVIRONMENTS.has(environment)) {
        throw new TypeError(`createUriResolver: unsupported environment ${JSON.stringify(environment)}`);
    }
    const cappedMaxHops = Math.min(MAX_RESOLUTION_HOPS, Math.max(0, Number.isInteger(maxHops) ? maxHops : MAX_RESOLUTION_HOPS));
    let seq = 0;

    async function resolve(inputUri, options = {}) {
        seq += 1;
        const recordId = options.recordId ?? options.resolutionId ?? `res-${seq}`;
        const rawUri = String(inputUri ?? "");
        const inputScheme = extractScheme(rawUri) || "invalid:";
        const mediaType = options.mediaType ?? null;
        const targetLayer = options.targetLayer ?? null;
        const resolverKind = inputScheme === "did:"
            ? "w3c-did-core-service"
            : inputScheme === "spatialdds:"
                ? "spatialdds-directory-lookup"
                : "unsupported-scheme";

        const rawQd = options.quietDiscovery ?? quietDiscoveryContext ?? {};
        const engaged = rawQd.engaged !== undefined ? Boolean(rawQd.engaged) : Boolean(rawQd.visitorEngaged ?? true);
        const expectedDigestSRI = options.expectedDigestSRI ?? null;

        let didMethod = null;
        let serviceParam = null;
        let relativeRef = null;
        let spatialddsAuthority = null;
        let spatialddsTopicOrService = null;
        let spatialddsObjectId = null;

        const buildDenied = ({
            code,
            message,
            hops = 0,
            redirectCount = 0,
            didDocumentOrigin = null,
            serviceEndpointRaw = null,
            resolvedIp = null,
            effectiveMediaType = mediaType ?? "application/octet-stream",
            effectiveDigestSRI = expectedDigestSRI,
            admittedPlaceOrigins = [],
        }) => freezeDeep({
            schema: URI_RESOLVER_SCHEMA,
            recordId,
            environment,
            inputUri: rawUri,
            inputScheme,
            resolverKind,
            resolutionTrace: {
                didMethod,
                serviceParam,
                relativeRef,
                spatialddsAuthority,
                spatialddsTopicOrService,
                spatialddsObjectId,
                didDocumentOrigin,
                serviceEndpointRaw,
                resolvedUrl: null,
                resolvedScheme: null,
                resolvedIp,
                redirectCount,
                resolutionHops: hops,
                resolverFetchedRawContent: false,
            },
            assetAdmissionHandoff: {
                targetSchemaRef: "asset-admission/1",
                enforced: true,
                localTestOverride: Boolean(localTestOverride),
                expectedDigestSRI: effectiveDigestSRI ?? null,
                mediaType: effectiveMediaType,
                mediaTypeDispatch: resolveMediaTypeDispatch(effectiveMediaType),
                quietDiscoveryStage: rawQd.stage ?? (engaged ? "engage" : "card"),
                visitorEngaged: engaged,
                admittedPlaceOrigins,
                originRole: rawQd.originRole ?? "place",
            },
            failurePlaceholder: buildFailurePlaceholder({ code, message, targetLayer }),
            decision: {
                status: "refused",
                refusalCode: code,
                reason: message,
            },
        });

        if (inputScheme !== "did:" && inputScheme !== "spatialdds:") {
            return buildDenied({
                code: "scheme-bypass-or-direct-fetch",
                message: `inputScheme ${JSON.stringify(inputScheme)} is forbidden in uri-resolver/1 (only did: and spatialdds: allowed)`,
            });
        }

        const seen = new Set();
        let currentUri = rawUri;
        let hops = 0;
        let didDocumentOrigin = null;
        let serviceEndpointRaw = null;
        let finalMediaType = mediaType;
        let resolvedIp = null;
        let serviceExpectedDigest = expectedDigestSRI;
        let finalRedirectCount = 0;
        let candidateQd = null;

        while (true) {
            if (seen.has(currentUri)) {
                return buildDenied({ code: "hop-limit-exceeded", message: `resolution cycle detected at ${JSON.stringify(currentUri)}`, hops, didDocumentOrigin, serviceEndpointRaw });
            }
            seen.add(currentUri);
            const curScheme = extractScheme(currentUri);

            if (curScheme === "did:") {
                const parsedDid = parseDidUri(currentUri);
                if (!parsedDid.ok) {
                    return buildDenied({ code: parsedDid.code, message: parsedDid.reason, hops, didDocumentOrigin, serviceEndpointRaw });
                }
                if (hops === 0) {
                    didMethod = parsedDid.method;
                    serviceParam = parsedDid.serviceId;
                    relativeRef = parsedDid.relativeRef;
                }
                const docLookup = resolveDidDocument
                    ? await resolveDidDocument(parsedDid.didCore, { inputUri: currentUri, serviceId: parsedDid.serviceId, environment, hops })
                    : normalizeLookupSource(didDocuments, parsedDid.didCore);
                if (!docLookup || typeof docLookup !== "object") {
                    return buildDenied({ code: "did-document-not-found", message: `no offline DID document for ${parsedDid.didCore}`, hops });
                }
                if (rejectRawPayloadLeak(docLookup)) {
                    return buildDenied({ code: "scheme-bypass-or-direct-fetch", message: "DID resolver returned forbidden raw payload bytes", hops });
                }
                if ((docLookup.redirectCount ?? 0) > 0 || docLookup.redirected === true || (docLookup.status >= 300 && docLookup.status < 400)) {
                    return buildDenied({
                        code: "ssrf-resolved-endpoint",
                        message: "DID resolution encountered HTTP redirect; redirects are banned",
                        hops,
                        redirectCount: Number(docLookup.redirectCount || 1),
                    });
                }

                didDocumentOrigin = docLookup.didDocumentOrigin ?? docLookup.origin ?? deriveDefaultDidWebOrigin(parsedDid.didCore);
                if (didDocumentOrigin != null) {
                    const originCheck = validateNetworkUrl(didDocumentOrigin, { environment, localTestOverride, field: "didDocumentOrigin" });
                    if (!originCheck.ok) {
                        return buildDenied({ code: originCheck.code, message: originCheck.reason, hops, didDocumentOrigin });
                    }
                    didDocumentOrigin = originCheck.origin;
                }

                const services = Array.isArray(docLookup.service) ? docLookup.service : [];
                const svc = services.find((item) => item && (item.id === parsedDid.serviceId
                    || item.id === `${parsedDid.didCore}#${parsedDid.serviceId}`
                    || (typeof item.id === "string" && item.id.endsWith(`#${parsedDid.serviceId}`))));
                if (!svc) {
                    return buildDenied({ code: "did-missing-service", message: `DID document ${parsedDid.didCore} missing service ${JSON.stringify(parsedDid.serviceId)}`, hops, didDocumentOrigin });
                }
                if (rejectRawPayloadLeak(svc)) {
                    return buildDenied({ code: "scheme-bypass-or-direct-fetch", message: "DID service returned forbidden raw payload bytes", hops, didDocumentOrigin });
                }
                if ((svc.redirectCount ?? 0) > 0 || svc.redirected === true) {
                    return buildDenied({ code: "ssrf-resolved-endpoint", message: "DID service redirected; redirects are banned", hops, redirectCount: Number(svc.redirectCount || 1), didDocumentOrigin });
                }

                serviceEndpointRaw = typeof svc.serviceEndpoint === "string" ? svc.serviceEndpoint : svc.serviceEndpoint?.uri ?? null;
                if (typeof serviceEndpointRaw !== "string" || !serviceEndpointRaw.trim()) {
                    return buildDenied({ code: "did-missing-service", message: "DID service missing string serviceEndpoint URI", hops, didDocumentOrigin });
                }
                finalMediaType = finalMediaType ?? svc.mediaType ?? docLookup.mediaType ?? null;
                serviceExpectedDigest = serviceExpectedDigest ?? svc.expectedDigestSRI ?? svc.digestSRI ?? null;
                resolvedIp = svc.resolvedEndpointIp ?? svc.resolvedIp ?? svc.endpointIp ?? docLookup.resolvedEndpointIp ?? null;
                candidateQd = svc.quietDiscovery ?? docLookup.quietDiscovery ?? null;
                hops += 1;
                if (hops > cappedMaxHops) {
                    return buildDenied({ code: "hop-limit-exceeded", message: `resolutionHops=${hops} exceeds max=${cappedMaxHops}`, hops, didDocumentOrigin, serviceEndpointRaw });
                }

                const nextScheme = extractScheme(serviceEndpointRaw);
                if (nextScheme === "did:" || nextScheme === "spatialdds:") {
                    currentUri = serviceEndpointRaw;
                    continue;
                }
                const joined = joinServiceEndpointAndRelativeRef(serviceEndpointRaw, parsedDid.relativeRef);
                if (!joined.ok) {
                    return buildDenied({ code: joined.code, message: joined.reason, hops, didDocumentOrigin, serviceEndpointRaw });
                }
                currentUri = joined.resolvedUrl;
                break;
            }

            if (curScheme === "spatialdds:") {
                const parsedDds = parseSpatialddsUri(currentUri);
                if (!parsedDds.ok) {
                    return buildDenied({ code: parsedDds.code, message: parsedDds.reason, hops, didDocumentOrigin, serviceEndpointRaw });
                }
                if (hops === 0) {
                    spatialddsAuthority = parsedDds.authority;
                    spatialddsTopicOrService = parsedDds.topic;
                    spatialddsObjectId = parsedDds.objectPath;
                }
                const dirEntry = resolveSpatialDds
                    ? await resolveSpatialDds({ ...parsedDds, uri: currentUri, environment, hops })
                    : (normalizeLookupSource(spatialddsDirectory, currentUri)
                        ?? normalizeLookupSource(spatialddsDirectory, `${parsedDds.authority}/${parsedDds.topic}/${parsedDds.objectPath}`));
                if (!dirEntry || typeof dirEntry !== "object") {
                    return buildDenied({ code: "spatialdds-discovery-failed", message: `no offline SpatialDDS directory entry for ${currentUri}`, hops });
                }
                if (rejectRawPayloadLeak(dirEntry)) {
                    return buildDenied({ code: "scheme-bypass-or-direct-fetch", message: "SpatialDDS directory returned forbidden raw payload bytes", hops });
                }
                finalRedirectCount = Number(dirEntry.redirectCount ?? 0);
                if (finalRedirectCount > 0 || dirEntry.redirected === true || (dirEntry.status >= 300 && dirEntry.status < 400)) {
                    return buildDenied({
                        code: "ssrf-resolved-endpoint",
                        message: `SpatialDDS directory redirect forbidden (redirectCount=${finalRedirectCount || 1})`,
                        hops,
                        redirectCount: finalRedirectCount || 1,
                    });
                }

                serviceEndpointRaw = dirEntry.serviceEndpointRaw ?? dirEntry.resolvedUrl ?? null;
                finalMediaType = finalMediaType ?? dirEntry.mediaType ?? null;
                serviceExpectedDigest = serviceExpectedDigest ?? dirEntry.expectedDigestSRI ?? dirEntry.digestSRI ?? null;
                resolvedIp = dirEntry.resolvedEndpointIp ?? dirEntry.resolvedIp ?? dirEntry.endpointIp ?? null;
                didDocumentOrigin = dirEntry.didDocumentOrigin ?? didDocumentOrigin ?? null;
                candidateQd = dirEntry.quietDiscovery ?? null;
                hops += 1;
                if (hops > cappedMaxHops) {
                    return buildDenied({ code: "hop-limit-exceeded", message: `resolutionHops=${hops} exceeds max=${cappedMaxHops}`, hops, didDocumentOrigin, serviceEndpointRaw });
                }
                if (typeof serviceEndpointRaw !== "string" || !serviceEndpointRaw.trim()) {
                    return buildDenied({ code: "spatialdds-discovery-failed", message: "SpatialDDS directory entry missing serviceEndpointRaw/resolvedUrl", hops, didDocumentOrigin });
                }
                const nextScheme = extractScheme(serviceEndpointRaw);
                if (nextScheme === "did:" || nextScheme === "spatialdds:") {
                    currentUri = serviceEndpointRaw;
                    continue;
                }
                currentUri = serviceEndpointRaw;
                break;
            }

            return buildDenied({ code: "scheme-bypass-or-direct-fetch", message: `unsupported intermediate URI scheme ${JSON.stringify(curScheme)}`, hops });
        }

        const effectiveEngaged = options.quietDiscovery?.engaged ?? candidateQd?.engaged ?? engaged;
        const effectiveStage = options.quietDiscovery?.stage ?? candidateQd?.stage ?? rawQd.stage ?? (effectiveEngaged ? "engage" : "card");
        const contentRole = options.quietDiscovery?.contentRole ?? candidateQd?.contentRole ?? rawQd.contentRole ?? "discovery-manifest";
        const declaredOrigin = options.quietDiscovery?.declaredOrigin ?? candidateQd?.declaredOrigin ?? rawQd.declaredOrigin ?? null;
        const admittedOrigins = new Set([
            ...(declaredOrigin ? [declaredOrigin] : []),
            ...(didDocumentOrigin ? [didDocumentOrigin] : []),
            ...(Array.isArray(rawQd.admittedPlaceOrigins) ? rawQd.admittedPlaceOrigins : []),
        ]);

        const urlPreviewCheck = validateNetworkUrl(currentUri, { environment, localTestOverride, resolvedIp, field: "resolvedUrl" });
        if (!urlPreviewCheck.ok) {
            return buildDenied({
                code: urlPreviewCheck.code,
                message: urlPreviewCheck.reason,
                hops,
                didDocumentOrigin,
                serviceEndpointRaw,
                resolvedIp,
                effectiveMediaType: finalMediaType,
                effectiveDigestSRI: serviceExpectedDigest,
                admittedPlaceOrigins: [...admittedOrigins],
            });
        }

        if (resolvedIp == null && typeof resolveHostIp === "function") {
            const lookedUp = await resolveHostIp(urlPreviewCheck.hostname);
            resolvedIp = Array.isArray(lookedUp) ? (lookedUp[0] ?? null) : (lookedUp ?? null);
        }
        if (resolvedIp != null) {
            const ipCheck = isForbiddenIp(resolvedIp, environment, localTestOverride);
            if (ipCheck.forbidden || isLinkLocalMetadataHostOrIp(resolvedIp)) {
                return buildDenied({
                    code: "ssrf-resolved-endpoint",
                    message: ipCheck.reason || `resolvedIp ${resolvedIp} is forbidden`,
                    hops,
                    didDocumentOrigin,
                    serviceEndpointRaw,
                    resolvedIp,
                    effectiveMediaType: finalMediaType,
                    effectiveDigestSRI: serviceExpectedDigest,
                    admittedPlaceOrigins: [...admittedOrigins],
                });
            }
        }

        const mediaTypeDispatch = resolveMediaTypeDispatch(finalMediaType);
        if (mediaTypeDispatch === "refuse-unregistered") {
            return buildDenied({
                code: "unregistered-media-type",
                message: `unregistered mediaType ${JSON.stringify(finalMediaType)} refused`,
                hops,
                didDocumentOrigin,
                serviceEndpointRaw,
                resolvedIp,
                effectiveMediaType: finalMediaType,
                effectiveDigestSRI: serviceExpectedDigest,
                admittedPlaceOrigins: [...admittedOrigins],
            });
        }

        if (inputScheme === "spatialdds:" && admittedOrigins.size === 0) {
            admittedOrigins.add(urlPreviewCheck.origin);
        }

        const handoffRecord = {
            targetSchemaRef: "asset-admission/1",
            enforced: true,
            localTestOverride: Boolean(localTestOverride),
            expectedDigestSRI: serviceExpectedDigest ?? null,
            mediaType: finalMediaType,
            mediaTypeDispatch,
            quietDiscoveryStage: effectiveStage,
            visitorEngaged: Boolean(effectiveEngaged),
            contentRole,
            admittedPlaceOrigins: [...admittedOrigins],
            originRole: options.quietDiscovery?.originRole ?? rawQd.originRole ?? "place",
        };
        const qdCheck = checkQuietDiscoveryHandoff(handoffRecord, { resolvedOrigin: urlPreviewCheck.origin, didDocumentOrigin });
        if (!qdCheck.ok) {
            return buildDenied({
                code: qdCheck.code,
                message: qdCheck.reason,
                hops,
                didDocumentOrigin,
                serviceEndpointRaw,
                resolvedIp,
                effectiveMediaType: finalMediaType,
                effectiveDigestSRI: serviceExpectedDigest,
                admittedPlaceOrigins: [...admittedOrigins],
            });
        }

        return freezeDeep({
            schema: URI_RESOLVER_SCHEMA,
            recordId,
            environment,
            inputUri: rawUri,
            inputScheme,
            resolverKind,
            resolutionTrace: {
                didMethod,
                serviceParam,
                relativeRef,
                spatialddsAuthority,
                spatialddsTopicOrService,
                spatialddsObjectId,
                didDocumentOrigin,
                serviceEndpointRaw,
                resolvedUrl: urlPreviewCheck.url,
                resolvedScheme: urlPreviewCheck.scheme,
                resolvedIp,
                redirectCount: finalRedirectCount,
                resolutionHops: hops,
                resolverFetchedRawContent: false,
            },
            assetAdmissionHandoff: handoffRecord,
            failurePlaceholder: {
                enabled: false,
                label: null,
                fallbackGeometry: "none",
            },
            decision: {
                status: "resolved-for-admission",
                refusalCode: null,
                reason: null,
            },
        });
    }

    return freezeDeep({
        schema: URI_RESOLVER_SCHEMA,
        environment,
        localTestOverride: Boolean(localTestOverride),
        maxHops: cappedMaxHops,
        resolve,
        evaluate: evaluateUriResolverRecord,
    });
}

/**
 * Validate a `uri-resolver/1` record and translate it into an `asset-admission/1` request payload.
 */
export function prepareAssetAdmissionHandoff(descriptor, extraOptions = {}) {
    const evaluation = evaluateUriResolverRecord(descriptor);
    if (!evaluation.ok || descriptor?.decision?.status !== "resolved-for-admission") {
        const placeholder = evaluation.failurePlaceholder ?? buildFailurePlaceholder({
            code: evaluation.failureCode ?? "uri-resolution-denied",
            message: "URI descriptor denied prior to asset admission",
        });
        const err = new Error(`${placeholder.code}: ${placeholder.message}`);
        err.refusalCode = placeholder.code;
        err.failurePlaceholder = placeholder;
        err.resolution = descriptor ?? null;
        throw err;
    }
    const trace = descriptor.resolutionTrace;
    const handoff = descriptor.assetAdmissionHandoff;
    return freezeDeep({
        ...extraOptions,
        sourceUri: trace.resolvedUrl,
        mediaType: extraOptions.mediaType ?? handoff.mediaType,
        expectedDigestSRI: extraOptions.expectedDigestSRI ?? handoff.expectedDigestSRI ?? null,
        resolvedIp: extraOptions.resolvedIp ?? trace.resolvedIp ?? null,
        redirectCount: trace.redirectCount ?? 0,
        quietDiscoveryContext: extraOptions.quietDiscoveryContext ?? {
            stage: handoff.quietDiscoveryStage ?? (handoff.visitorEngaged ? "engage" : "card"),
            visitorEngaged: Boolean(handoff.visitorEngaged),
            admittedPlaceOrigins: [...(handoff.admittedPlaceOrigins ?? [])],
            extensionEntityDeferredUntilSelect: true,
        },
        uriResolution: descriptor,
    });
}
