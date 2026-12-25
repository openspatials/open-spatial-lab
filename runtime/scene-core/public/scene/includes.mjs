// Included sources (docs/engine/SCENE-CONTRACT-V0.md, section 14 and section 17): the Scene Manager's step that turns
// each `include` of a layer into children of its entity, before the layer enters the Scene or during post-load include
// grafting. It knows no format: the application hands it the admit rule (`resolve`) and the importers by media type,
// and the media type of the answer picks the importer. Each address is fetched and imported once; every entity that
// includes it gets the same children, whose ids are the included file's ids with the including entity's id in front,
// and the same assets, whose keys are the address and the included file's own key. An include that cannot be fetched,
// has no importer or fails to import leaves its entity in place, empty, and is listed in the load report. An included
// file's own includes are resolved the same way, to a depth limit, and an address that would include itself is refused.
// The application may claim an include, to fill it itself: its admit rule answers { claimed: true } for that address.
// A claimed include is fetched by no one here, its entity stays in place, empty, and the load report lists it under
// `claimed`, apart from the includes not fetched.
import { freezeDeep } from "./check.mjs";

const ASSET_KINDS = ["images", "textures", "materials", "geometries", "bodies", "skeletons", "splats"];
const TEXTURE_SLOTS = ["baseColorTexture", "metallicRoughnessTexture", "normalTexture", "occlusionTexture", "emissiveTexture"];
const MEDIA_TYPE = /^([^;\s]+)/;

/** An answer of the admit rule: bytes alone (no media type known), or { bytes | text, mediaType, uri }. */
function asAnswer(value, uri) {
    if (value instanceof Uint8Array || value instanceof ArrayBuffer) return { uri, bytes: value instanceof Uint8Array ? value : new Uint8Array(value), mediaType: null };
    if (value && typeof value === "object" && (typeof value.text === "string" || value.bytes)) {
        const bytes = value.bytes instanceof ArrayBuffer ? new Uint8Array(value.bytes) : value.bytes;
        const mediaType = typeof value.mediaType === "string" ? MEDIA_TYPE.exec(value.mediaType.trim())?.[1]?.toLowerCase() ?? null : null;
        return { uri: typeof value.uri === "string" ? value.uri : uri, ...(typeof value.text === "string" ? { text: value.text } : { bytes }), mediaType };
    }
    throw new TypeError("the admit rule answered with neither bytes nor text");
}

/** The address an include names, against the layer's own address when it is relative. */
function target(uri, base) {
    if (!base) return uri;
    try { return new URL(uri, base).href; } catch { return base.includes("/") && !/^[a-z][a-z0-9+.-]*:/i.test(uri) && !uri.startsWith("/") ? base.slice(0, base.lastIndexOf("/") + 1) + uri : uri; }
}

/** One included layer's entities and assets, keyed for the host: entities under `host`, assets under `prefix`. */
function graft(included, host, prefix) {
    const asset = (key) => (key === null || key === undefined ? key : `${prefix}#${key}`);
    const entities = included.entities.map((entity) => {
        const components = { ...entity.components };
        if (components.mesh) components.mesh = { ...components.mesh, primitives: components.mesh.primitives.map((p) => ({ ...p, geometry: asset(p.geometry), material: asset(p.material) })) };
        if (components.collider) components.collider = { ...components.collider, shape: asset(components.collider.shape) };
        if (components.body?.dynamicGeometry) components.body = { ...components.body, dynamicGeometry: asset(components.body.dynamicGeometry) };
        if (components.joint) components.joint = { ...components.joint, bodyA: `${host.id}/${components.joint.bodyA}`, bodyB: `${host.id}/${components.joint.bodyB}` };
        if (components.text?.material) components.text = { ...components.text, material: asset(components.text.material) };
        if (components.skin) {
            if (Object.hasOwn(components.skin, "body")) {
                components.skin = { ...components.skin, body: asset(components.skin.body) };
            } else {
                components.skin = {
                    ...components.skin,
                    skeleton: asset(components.skin.skeleton),
                    meshes: (components.skin.meshes ?? []).map((m) => ({
                        ...m,
                        primitives: (m.primitives ?? []).map((p) => ({ ...p, geometry: asset(p.geometry), material: asset(p.material) })),
                    })),
                };
            }
        }
        if (components.splat) {
            const sop = components.splat.skeletonOrProxy;
            components.splat = {
                ...components.splat,
                asset: asset(components.splat.asset),
                ...(sop?.kind === "skeleton" ? { skeletonOrProxy: { ...sop, skeleton: asset(sop.skeleton) } }
                    : sop?.kind === "cage" ? { skeletonOrProxy: { ...sop, cageGeometry: asset(sop.cageGeometry) } } : {}),
            };
        }
        if (components.splatField) components.splatField = { ...components.splatField, splats: components.splatField.splats.map(asset) };
        // The host's arrival camera stays the one the visitor arrives at.
        if (components.camera?.arrival) { const { arrival, ...camera } = components.camera; components.camera = camera; }
        return { ...entity, id: `${host.id}/${entity.id}`, parent: entity.parent === null ? host.id : `${host.id}/${entity.parent}`, components };
    });
    const assets = {};
    for (const kind of ASSET_KINDS) {
        assets[kind] = {};
        for (const [key, value] of Object.entries(included.assets?.[kind] ?? {})) {
            let made = value;
            if (kind === "materials") {
                made = { ...value };
                for (const slot of TEXTURE_SLOTS) if (made[slot]) made[slot] = { ...made[slot], texture: asset(made[slot].texture) };
            }
            if (kind === "textures" && value.image) made = { ...value, image: asset(value.image) };
            if (kind === "splats" && value.binding) {
                if (value.binding.mode === "joint-weights") made = { ...value, binding: { ...value.binding, skeleton: asset(value.binding.skeleton) } };
                else if (value.binding.mode === "cage-deform") made = { ...value, binding: { ...value.binding, cageGeometry: asset(value.binding.cageGeometry) } };
            }
            assets[kind][asset(key)] = made;
        }
    }
    return { entities, assets };
}

/**
 * The layer with every include resolved. Nothing is fetched but through `resolve`.
 * @param {object} layer A layer an importer returned.
 * @param {{resolve: Function, importers: Record<string, object>, signal?: AbortSignal, mode?: "strict"|"report",
 *   maxDepth?: number}} options resolve(uri, { signal }) is the admit rule; importers maps a media type to an importer;
 *   mode goes to the included importers.
 * @returns {Promise<{layer: object, report: object}>}
 */
export async function resolveIncludes(layer, { resolve, importers = {}, signal, mode = "strict", maxDepth = 4, chain = [] } = {}) {
    if (!layer || !Array.isArray(layer.entities)) throw new TypeError("resolveIncludes: expected a layer");
    signal?.throwIfAborted();
    const hosts = layer.entities.filter((entity) => entity.components?.include);
    const report = { ...layer.report, translated: { ...layer.report?.translated }, kept: [...(layer.report?.kept ?? [])], skipped: [...(layer.report?.skipped ?? [])],
        refused: [...(layer.report?.refused ?? [])], claimed: [...(layer.report?.claimed ?? [])], diagnostics: [...(layer.report?.diagnostics ?? [])] };
    if (!hosts.length) return freezeDeep({ layer: { ...layer, report }, report });
    const base = layer.source?.uri ?? null;
    // One fetch and one import per address, shared by every entity that includes it.
    const imports = new Map();
    const importOnce = (address, include) => {
        if (!imports.has(address)) imports.set(address, (async () => {
            if (chain.includes(address)) throw Object.assign(new Error("the address includes itself"), { kind: "refused" });
            if (chain.length >= maxDepth) throw Object.assign(new Error(`more than ${maxDepth} levels of included sources`), { kind: "refused" });
            if (typeof resolve !== "function") throw Object.assign(new Error("no admit rule was given; nothing is fetched"), { kind: "skipped" });
            let answer;
            try { answer = await resolve(address, { signal }); }
            catch (error) { if (error?.name === "AbortError") throw error; throw Object.assign(new Error(`not fetched: ${error?.message ?? error}`), { kind: "skipped" }); }
            if (answer?.claimed === true) throw Object.assign(new Error("claimed by the application, which fills it itself"), { kind: "claimed" });
            try { answer = asAnswer(answer, address); }
            catch (error) { throw Object.assign(new Error(`not fetched: ${error?.message ?? error}`), { kind: "skipped" }); }
            signal?.throwIfAborted();
            const mediaType = answer.mediaType ?? include.mediaType ?? null;
            const importer = mediaType ? importers[mediaType] : null;
            if (!importer) throw Object.assign(new Error(mediaType ? `no importer for ${mediaType}` : "the answer names no media type"), { kind: "refused" });
            // The included importer's own linked files go through the same admit rule, as bytes.
            const linked = async (uri, options) => { const got = asAnswer(await resolve(uri, options), uri); return got.bytes ?? new TextEncoder().encode(got.text); };
            let made;
            try {
                made = await importer.import({ uri: answer.uri, mediaType, ...(answer.text !== undefined ? { text: answer.text } : { bytes: answer.bytes }) },
                    { resolve: linked, signal, mode, options: { name: "include" } });
            } catch (error) { if (error?.name === "AbortError") throw error; throw Object.assign(new Error(`not read: ${error?.message ?? error}`), { kind: "refused" }); }
            signal?.throwIfAborted();
            const nested = await resolveIncludes(made.layer, { resolve, importers, signal, mode, maxDepth, chain: [...chain, address] });
            return { mediaType, format: importer.format ?? null, layer: nested.layer };
        })());
        return imports.get(address);
    };
    const outcomes = await Promise.all(hosts.map(async (host) => {
        const address = target(host.components.include.uri, base);
        try { return { host, address, made: await importOnce(address, host.components.include) }; }
        catch (error) {
            if (error?.name === "AbortError" || signal?.aborted) throw signal?.reason ?? error;
            return { host, address, error };
        }
    }));
    signal?.throwIfAborted();

    const entities = [], assets = Object.fromEntries(ASSET_KINDS.map((kind) => [kind, { ...layer.assets?.[kind] }]));
    const grafted = new Set(), byHost = new Map(outcomes.map((o) => [o.host.id, o]));
    for (const entity of layer.entities) {
        const outcome = byHost.get(entity.id);
        if (!outcome) { entities.push(entity); continue; }
        const { address, made, error } = outcome;
        if (error) {
            const line = { path: entity.source?.path ?? entity.id, type: "include", reason: `${address}: ${error.message}; the entity stays, empty` };
            (error.kind === "claimed" ? report.claimed : error.kind === "skipped" ? report.skipped : report.refused).push(line);
            entities.push(entity);
            continue;
        }
        const part = graft(made.layer, entity, address);
        entities.push({ ...entity, extras: { ...entity.extras, included: { uri: address, mediaType: made.mediaType, format: made.format,
            source: made.layer.source ?? null, ...(made.layer.extras && Object.keys(made.layer.extras).length ? { extras: made.layer.extras } : {}) } } });
        entities.push(...part.entities);
        report.translated.included = (report.translated.included ?? 0) + 1;
        if (grafted.has(address)) continue;
        grafted.add(address);
        for (const kind of ASSET_KINDS) Object.assign(assets[kind], part.assets[kind]);
        // The included file's own report, once per address, each line under the address.
        const own = made.layer.report ?? {};
        for (const list of ["kept", "skipped", "refused", "diagnostics"]) for (const line of own[list] ?? []) report[list].push({ ...line, path: `${address}#${line.path}` });
        for (const [type, count] of Object.entries(own.translated ?? {})) report.translated[`${address}#${type}`] = count;
    }
    const resolved = { ...layer, entities, assets, report };
    return freezeDeep({ layer: resolved, report });
}
