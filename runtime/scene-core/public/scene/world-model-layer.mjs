/**
 * Non-Destructive Semantic World Model Layers Runtime (`world-model-layer/1`).
 *
 * Mounts read-only semantic meaning overlays (`kind: "meaning"`, `role: "overlay"`) onto Scene
 * layers without ever owning geometry/entities or mutating foreign target layers, while preserving
 * importer metadata (`KHR_xmp_json_ld`, `x3d:MetadataSet`, etc.) and tracking orphaned targets
 * seamlessly via `retain-inactive-orphan` lifecycle state transitions.
 */

import { freezeDeep } from "./check.mjs";

export const WML_SCHEMA = "world-model-layer/1";

export const IDENTITY_PLACEMENT = freezeDeep({
    translation: [0, 0, 0],
    rotation: [0, 0, 0, 1],
    scale: [1, 1, 1],
});

function isIdentityVec(actual, expected, eps = 1e-6) {
    return Array.isArray(actual)
        && actual.length === expected.length
        && expected.every((val, i) => typeof actual[i] === "number" && Number.isFinite(actual[i]) && Math.abs(actual[i] - val) <= eps);
}

export function isIdentityPlacement(placement) {
    if (!placement || typeof placement !== "object") return false;
    return isIdentityVec(placement.translation, IDENTITY_PLACEMENT.translation)
        && isIdentityVec(placement.rotation, IDENTITY_PLACEMENT.rotation)
        && isIdentityVec(placement.scale, IDENTITY_PLACEMENT.scale);
}

function extractClassificationTerms(val) {
    if (typeof val === "string") return [val];
    if (!Array.isArray(val)) return [];
    return val.map((item) => (typeof item === "string"
        ? item
        : `${item?.vocabulary ?? ""}#${item?.term ?? ""}`));
}

function validateWmlEntry(entry, idx, violations) {
    const pushErr = (code, msg) => violations.push({ code, message: msg });
    const prefix = `entries[${idx}]`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        pushErr("invalid-wml-entry", `${prefix} must be an object`);
        return;
    }
    if (!entry.target || typeof entry.target !== "object" || !entry.target.layer || !entry.target.id) {
        pushErr("invalid-wml-entry", `${prefix}.target must specify non-empty { layer, id }`);
    }
    const meaning = entry.meaning;
    if (!meaning || typeof meaning !== "object" || Array.isArray(meaning)) {
        pushErr("invalid-wml-entry", `${prefix}.meaning must be an object`);
        return;
    }
    if (meaning.confidence !== undefined) {
        if (typeof meaning.confidence !== "number" || !Number.isFinite(meaning.confidence) || meaning.confidence < 0 || meaning.confidence > 1) {
            pushErr("invalid-confidence", `${prefix}.meaning.confidence=${meaning.confidence} must lie in [0.0, 1.0]`);
        }
    }
    if (meaning.classification !== undefined && meaning.is !== undefined) {
        const isTerms = extractClassificationTerms(meaning.is);
        const classTerms = new Set(extractClassificationTerms(meaning.classification));
        if (isTerms.length === 0 || isTerms.some((t) => !classTerms.has(t))) {
            pushErr("classification-mismatch", `${prefix}.meaning.is (${JSON.stringify(meaning.is)}) disagrees with classification (${JSON.stringify(meaning.classification)})`);
        }
    }
    const prov = meaning.provenance;
    if (prov && typeof prov === "object") {
        if (prov.preservedImporterMetadata !== undefined && (!prov.preservedImporterMetadata || typeof prov.preservedImporterMetadata !== "object")) {
            pushErr("dropped-metadata-or-dangling-crash", `${prefix}.meaning.provenance.preservedImporterMetadata must be preserved object`);
        }
        if (Array.isArray(prov.droppedMetadataKeys) && prov.droppedMetadataKeys.length > 0) {
            pushErr("dropped-metadata-or-dangling-crash", `${prefix} dropped importer metadata keys: ${prov.droppedMetadataKeys.join(", ")}`);
        }
    }
}

/**
 * Evaluate a serialized `world-model-layer/1` record offline against all immutability,
 * metadata preservation, confidence, and `retain-inactive-orphan` target lifecycle rules.
 */
export function evaluateWorldModelLayer(doc) {
    const violations = [];
    const pushErr = (code, message) => violations.push({ code, message });

    if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
        pushErr("invalid-wml-record", "world-model-layer/1 record must be a plain object");
        return freezeDeep({ ok: false, status: "refused", refusalCode: "invalid-wml-record", violations });
    }
    if (doc.schema !== WML_SCHEMA) {
        pushErr("invalid-schema", `schema must be ${JSON.stringify(WML_SCHEMA)}`);
    }

    const hdr = doc.layerHeader;
    if (!hdr || typeof hdr !== "object") {
        pushErr("invalid-layer-header", "layerHeader required");
    } else {
        if (hdr.kind !== "meaning") pushErr("meaning-kind-mismatch", `layerHeader.kind must be 'meaning' (got ${JSON.stringify(hdr.kind)})`);
        if (hdr.role !== "overlay") pushErr("meaning-role-mismatch", `layerHeader.role must be 'overlay' (got ${JSON.stringify(hdr.role)})`);
        if (!Array.isArray(hdr.entities) || hdr.entities.length > 0) {
            pushErr("foreign-geometry-mutation", `WML meaning layer must own zero entities (found ${Array.isArray(hdr.entities) ? hdr.entities.length : "non-array"})`);
        }
        if (hdr.environment !== null) pushErr("meaning-has-env", "WML layerHeader.environment must be null");
        if (hdr.navigation !== null) pushErr("meaning-has-env", "WML layerHeader.navigation must be null");
        if (!isIdentityPlacement(hdr.placement)) {
            pushErr("non-identity-placement", "WML layerHeader.placement must be identity TRS");
        }
    }

    const policy = doc.immutabilityPolicy;
    if (!policy || typeof policy !== "object") {
        pushErr("foreign-geometry-mutation", "immutabilityPolicy required");
    } else {
        if (policy.readOnlyTargetLayers !== true) {
            pushErr("foreign-geometry-mutation", "immutabilityPolicy.readOnlyTargetLayers must be true");
        }
        if (!Array.isArray(policy.targetLayerMutations) || policy.targetLayerMutations.length > 0) {
            pushErr("foreign-geometry-mutation", `targetLayerMutations must be empty (found ${Array.isArray(policy.targetLayerMutations) ? policy.targetLayerMutations.length : "invalid"})`);
        }
        if (policy.importerMetadataPreserved !== true || !Array.isArray(policy.droppedMetadataKeys) || policy.droppedMetadataKeys.length > 0) {
            pushErr("dropped-metadata-or-dangling-crash", `importer metadata must be preserved with droppedMetadataKeys=[] (got preserved=${policy.importerMetadataPreserved}, dropped=${JSON.stringify(policy.droppedMetadataKeys)})`);
        }
        if (policy.orphanHandlingMode !== "retain-inactive-orphan") {
            pushErr("dropped-metadata-or-dangling-crash", `orphanHandlingMode=${JSON.stringify(policy.orphanHandlingMode)} must be 'retain-inactive-orphan'`);
        }
    }

    const layerMap = new Map();
    for (const kl of doc.knownTargetLayers ?? []) {
        if (kl && typeof kl.layerName === "string") {
            layerMap.set(kl.layerName, {
                present: Boolean(kl.present),
                entityIds: new Set(Array.isArray(kl.entityIds) ? kl.entityIds : []),
            });
        }
    }

    const orphanedMap = new Map();
    for (const o of doc.orphanedTargets ?? []) {
        if (o && o.entryId) orphanedMap.set(o.entryId, o);
    }

    const entries = Array.isArray(doc.entries) ? doc.entries : [];
    const activeEntries = [];
    const orphanedTargets = [];

    entries.forEach((entry, idx) => {
        validateWmlEntry(entry, idx, violations);
        if (!entry?.target) return;
        const targetInfo = layerMap.get(entry.target.layer);
        const targetExists = Boolean(targetInfo && targetInfo.present && targetInfo.entityIds.has(entry.target.id));

        if (targetExists) {
            if (entry.state !== "active") {
                pushErr("orphan-state-mismatch", `entry ${entry.entryId} target exists so state must be 'active' (got ${JSON.stringify(entry.state)})`);
            }
            if (orphanedMap.has(entry.entryId)) {
                pushErr("orphan-state-mismatch", `entry ${entry.entryId} is listed in orphanedTargets while target is present`);
            }
            activeEntries.push(entry);
        } else {
            if (entry.state !== "orphaned") {
                pushErr("dropped-metadata-or-dangling-crash", `entry ${entry.entryId} missing target ${entry.target.layer}:${entry.target.id} must transition to state='orphaned' cleanly`);
            }
            const orphanRec = orphanedMap.get(entry.entryId);
            if (!orphanRec || orphanRec.retainedInactive !== true) {
                pushErr("dropped-metadata-or-dangling-crash", `entry ${entry.entryId} must appear in orphanedTargets with retainedInactive=true`);
            }
            if (orphanRec) orphanedTargets.push(orphanRec);
        }
    });

    const refusalCode = violations[0]?.code ?? null;
    return freezeDeep({
        ok: violations.length === 0,
        status: violations.length === 0 ? "valid" : "refused",
        refusalCode,
        violations,
        activeEntries,
        orphanedTargets,
    });
}

function sceneHasLayer(scene, name) {
    return Boolean(scene && typeof scene.layers === "function" && scene.layers().includes(name));
}

function sceneHasTarget(scene, target) {
    if (!scene || !target || !target.layer || !target.id) return { layerPresent: false, entityPresent: false };
    if (!sceneHasLayer(scene, target.layer)) return { layerPresent: false, entityPresent: false };
    try {
        const entity = scene.get({ layer: target.layer, id: target.id });
        return { layerPresent: true, entityPresent: Boolean(entity) };
    } catch {
        return { layerPresent: true, entityPresent: false };
    }
}

function cloneJsonSafe(value) {
    if (value == null || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map(cloneJsonSafe);
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = cloneJsonSafe(v);
    return out;
}

/**
 * Create a live non-destructive WML meaning overlay runtime controller bound to an optional `Scene`.
 * Supports read-only target inspection, importer metadata preservation audit, and orphan/reactivation
 * transitions (`retain-inactive-orphan`) without ever mutating foreign geometry or layers.
 */
export function createWorldModelLayerRuntime({
    layerName = "wml-semantics",
    order = 300,
    visible = true,
    owner = { writerKind: "scene-manager", writerId: "engine:wml-runtime" },
    preservedImporterMetadata = {},
    expectedMetadataKeys = [],
    entries = [],
    exportable = true,
} = {}) {
    if (typeof layerName !== "string" || !layerName.trim()) {
        throw new TypeError("createWorldModelLayerRuntime: layerName must be a non-empty string");
    }

    const baseMetadata = cloneJsonSafe(preservedImporterMetadata ?? {});
    const droppedKeys = expectedMetadataKeys.filter((k) => !(k in baseMetadata));
    if (droppedKeys.length > 0) {
        const err = new Error(`dropped-metadata-or-dangling-crash: missing expected importer metadata keys: ${droppedKeys.join(", ")}`);
        err.code = "dropped-metadata-or-dangling-crash";
        throw err;
    }

    const entryViolations = [];
    const normalizedEntries = entries.map((entry, idx) => {
        validateWmlEntry(entry, idx, entryViolations);
        const entryProvMeta = entry?.meaning?.provenance?.preservedImporterMetadata ?? baseMetadata;
        const entryExpectedKeys = entry?.meaning?.provenance?.expectedMetadataKeys ?? expectedMetadataKeys;
        for (const k of entryExpectedKeys) {
            if (!(k in entryProvMeta)) {
                entryViolations.push({
                    code: "dropped-metadata-or-dangling-crash",
                    message: `entry ${entry.entryId ?? idx} dropped metadata key ${JSON.stringify(k)}`,
                });
            }
        }
        return freezeDeep({
            entryId: entry.entryId ?? `wml:${idx}`,
            target: { layer: entry.target?.layer, id: entry.target?.id },
            meaning: {
                ...cloneJsonSafe(entry.meaning ?? {}),
                provenance: {
                    ...cloneJsonSafe(entry.meaning?.provenance ?? {}),
                    preservedImporterMetadata: cloneJsonSafe(entryProvMeta),
                    droppedMetadataKeys: [],
                },
            },
            extras: cloneJsonSafe(entry.extras ?? {}),
        });
    });

    if (entryViolations.length > 0) {
        const err = new Error(`${entryViolations[0].code}: ${entryViolations[0].message}`);
        err.code = entryViolations[0].code;
        err.violations = entryViolations;
        throw err;
    }

    let lastEntriesSnapshot = normalizedEntries.map((e) => ({ ...e, state: "orphaned" }));
    let lastOrphaned = [];
    const targetLayerMutations = [];

    function reconcile(scene) {
        const knownLayersMap = new Map();
        if (scene) {
            for (const ln of scene.layers()) {
                if (ln === layerName) continue;
                const refs = scene.find({ layer: ln });
                knownLayersMap.set(ln, {
                    layerName: ln,
                    present: true,
                    entityIds: refs.map((r) => r.id),
                });
            }
        }

        const nextEntries = [];
        const nextOrphans = [];

        for (const entry of normalizedEntries) {
            const status = sceneHasTarget(scene, entry.target);
            if (!status.layerPresent && !knownLayersMap.has(entry.target.layer)) {
                knownLayersMap.set(entry.target.layer, {
                    layerName: entry.target.layer,
                    present: false,
                    entityIds: [],
                });
            }
            if (status.layerPresent && status.entityPresent) {
                nextEntries.push(freezeDeep({ ...entry, state: "active" }));
            } else {
                const reason = status.layerPresent ? "target-entity-removed" : "target-layer-removed";
                nextEntries.push(freezeDeep({ ...entry, state: "orphaned" }));
                nextOrphans.push(freezeDeep({
                    entryId: entry.entryId,
                    target: entry.target,
                    reason,
                    retainedInactive: true,
                }));
            }
        }

        lastEntriesSnapshot = nextEntries;
        lastOrphaned = nextOrphans;

        return freezeDeep({
            schema: WML_SCHEMA,
            recordId: `${layerName}-snapshot`,
            roadmapNode: "wml",
            sceneLayersSchemaRef: "scene-layers/1",
            layerHeader: {
                name: layerName,
                kind: "meaning",
                role: "overlay",
                order,
                visible: Boolean(visible),
                placement: IDENTITY_PLACEMENT,
                owner,
                environment: null,
                navigation: null,
                entities: [],
                exportable: Boolean(exportable),
            },
            immutabilityPolicy: {
                readOnlyTargetLayers: true,
                targetLayerMutations,
                importerMetadataPreserved: true,
                droppedMetadataKeys: [],
                orphanHandlingMode: "retain-inactive-orphan",
            },
            knownTargetLayers: [...knownLayersMap.values()],
            entries: nextEntries,
            orphanedTargets: nextOrphans,
            decision: { status: "valid", refusalCode: null, reason: null },
        });
    }

    function mount(scene) {
        if (!scene) throw new TypeError("worldModelLayerRuntime.mount: scene required");
        const snap = reconcile(scene);
        if (!sceneHasLayer(scene, layerName)) {
            scene.addLayer({
                name: layerName,
                kind: "meaning",
                role: "overlay",
                order,
                visible: Boolean(visible),
                placement: IDENTITY_PLACEMENT,
                owner,
                environment: null,
                navigation: null,
                entities: [],
                exportable: Boolean(exportable),
                schema: WML_SCHEMA,
                orphanHandlingMode: "retain-inactive-orphan",
                entries: normalizedEntries.map((e) => ({
                    target: e.target,
                    meaning: e.meaning,
                    extras: e.extras,
                })),
            });
        }
        return snap;
    }

    return freezeDeep({
        schema: WML_SCHEMA,
        layerName,
        preservedImporterMetadata: freezeDeep(baseMetadata),
        mount,
        reconcile,
        entries: () => freezeDeep([...lastEntriesSnapshot]),
        orphanedTargets: () => freezeDeep([...lastOrphaned]),
        targetLayerMutations: () => freezeDeep([...targetLayerMutations]),
    });
}
