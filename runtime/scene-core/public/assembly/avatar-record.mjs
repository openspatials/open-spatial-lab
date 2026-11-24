// avatar-record.mjs: the assembly function (docs/engine/AVATAR-RECORD-V0.md, section 8). One avatar record in; one entity
// for the Scene's `visitors` layer out, with its skin, its body (an avatar-render/1 bind description that also carries the
// items it wears) and its items, and a report of everything refused. An avatar is a record, not a system: this module
// holds no state, keeps no value between calls and runs no loop. It runs when an avatar appears and when its record
// changes, never in a frame.
//
// Steps (section 8):
//   1. Check the record's required parts (section 1). A record without one is refused whole, as is a kind other than
//      humanoid (the only kind built) or a humanoid whose role set is not vrm-humanoid/1.
//   2. Fetch each file the record names through the caller's admit rule, asking for its stated type, and check its type
//      and its digest (digestSRI: SHA-256, SHA-384 or SHA-512, base64). A refused file is not used: a refused model
//      refuses the record whole (the caller keeps its own avatar); a refused body record leaves the avatar plain (no
//      items, nothing measured against it); a refused item asset leaves that item off.
//   3. Read the model: the caller's loadBody turns the checked files into the body (Scene contract section 12: the glTF
//      importer does not read skins in version 0.2, so the application passes its own reader).
//   4. Processors, in this order: rig mapping (process/rig/), the drawn height (section 4), clip mapping (process/clips/),
//      item placement (process/items/).
//   5. placeAvatar writes the entity to a layer; removeAvatar takes it out. They are the one writer of an assembled
//      avatar's entity. The motion driver writes its pose each frame (scene.writePose); `motion` and `movement` are handed
//      on by name in the entity's extras, for the Animator and Navigation.
//
// Public API
//   RECORD_SCHEMA                      "avatar-record/1"
//   DEFAULT_HEIGHT_M                   1.75, the engine's drawn height when nothing else gives one
//   checkRecord(record)                the reasons a record is refused whole (required parts, kind, role set); [] when none
//   assembleAvatar({ record, admit, loadBody, preferences, world, base, fetch })
//                                      -> Promise<{ entity, body, report }>; entity and body are null when the record is
//                                      refused whole (report.refused says why)
//       record       the avatar record (plain JSON)
//       admit        (url) -> boolean, the application's yes or no on an address
//       loadBody     async ({ record, model, bodyRecord, clipSet, tuning, items }) -> { description, model }: each file
//                    argument is { uri, mediaType, bytes } of a checked file, or null; items: [{ itemId, mode, uri, bytes, fit }]
//                    of the checked item assets. description: the avatar-render/1 bind description of the model, with
//                    resources.items for the items given. model: the processors' inputs read with it ({ template: the
//                    model's rest scene, data: its prepared data, sourceBody: the clip set rig's body record, clips,
//                    packClip }).
//       preferences  the combined shared preferences ({ preferredHeight_m }), or null
//       world        the world's side ({ requiredHeight_m }), or null
//       base         the address relative file addresses are read against (default: the page's)
//       fetch        the fetch function (default: the global one)
//   placeAvatar(scene, layerName, assembled, { id, pose } = {})
//                                      puts the entity into the layer, after taking out an earlier entity of the same id;
//                                      the layer must already hold the body under the entity's body key. The caller
//                                      names the layer, and may name the entity's id and its starting pose (a completed
//                                      pose): one assembled body then serves several entities, each placed by its own
//                                      pose's rootMatrix (the airport crowd: one body per model, one entity per traveller).
//                                      -> the Scene's revision
//   removeAvatar(scene, ref)           takes the entity out when it is there. -> the Scene's revision
//
// What it reads of the record: @id, @type, recordSchema, avatarId, kind, identity.displayName, the first model file with
// use "model", body (roleSet, record, structure, drawnHeight_m), motion and movement (handed on by name; motion.clipSet and
// the timings file, motion.tuning as a file reference or motion.tuning.prepared, are fetched and checked), outfit.items
// (itemId, asset, mode, attachmentPoint, fit, localTransform), ownerPrefers.mayBeScaled. What it ignores: the rest of
// identity (creator, owner, createdAt, licenseUrl, madeFrom), previews and variants, appearance, outfit.profile, the other
// ownerPrefers fields, any body signature and every reserved section.

import { REQUIRED_ROLES, detectRig } from "../process/rig/roles.mjs";
import { rigFromBody } from "../process/rig/rig.mjs";
import { buildRigMap } from "../process/clips/map-clips.mjs";
import { resolveItem, refusalOf, itemRecord } from "../process/items/placement.mjs";
import { composeTRS, multiplyMat4 } from "../core/math.mjs";

export const RECORD_SCHEMA = "avatar-record/1";
export const DEFAULT_HEIGHT_M = 1.75;
const ROLE_SET = "vrm-humanoid/1";
const KINDS = Object.freeze(["humanoid", "four-legged", "vehicle"]);
const DIGESTS = Object.freeze({ sha256: "SHA-256", sha384: "SHA-384", sha512: "SHA-512" });
const SRI = /^sha(256|384|512)-[A-Za-z0-9+/]+=*$/;
const MODES = Object.freeze(["held", "carried", "worn"]);
const IDENTITY_TRANSFORM = Object.freeze({ translation: Object.freeze([0, 0, 0]), rotation: Object.freeze([0, 0, 0, 1]), scale: Object.freeze([1, 1, 1]) });
const IDENTITY_MATRIX = Object.freeze([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

const isObject = (value) => !!value && typeof value === "object" && !Array.isArray(value);
const isText = (value) => typeof value === "string" && value.length > 0;
const fileRefProblem = (ref, path) => {
    if (!isObject(ref)) return `${path}: missing`;
    if (!isText(ref.uri)) return `${path}.uri: missing`;
    if (typeof ref.digestSRI !== "string" || !SRI.test(ref.digestSRI)) return `${path}.digestSRI: not sha256-, sha384- or sha512- and base64`;
    if (!isText(ref.mediaType)) return `${path}.mediaType: missing`;
    return null;
};
const party = (value) => isText(value) || (isObject(value) && isText(value.id));

/** The reasons a record is refused whole: its required parts (section 1), the kind built (humanoid) and the role set. */
export function checkRecord(record) {
    if (!isObject(record)) return ["the record is not an object"];
    const out = [];
    const need = (ok, reason) => { if (!ok) out.push(reason); };
    need(isText(record["@id"]), "@id: missing");
    need(Array.isArray(record["@type"]) && record["@type"].includes("um:Avatar"), "@type: does not include um:Avatar");
    need(record.recordSchema === RECORD_SCHEMA, `recordSchema: not ${RECORD_SCHEMA}`);
    need(isText(record.avatarId), "avatarId: missing");
    need(KINDS.includes(record.kind), `kind: not one of ${KINDS.join(", ")}`);
    need(isObject(record.identity) && isText(record.identity.displayName), "identity.displayName: missing");
    need(isObject(record.identity) && (party(record.identity.creator) || (Array.isArray(record.identity.creator) && record.identity.creator.length > 0 && record.identity.creator.every(party))), "identity.creator: missing");
    const files = record.model?.files;
    need(Array.isArray(files) && files.some((f) => f?.use === "model"), "model.files: no file with use model");
    if (Array.isArray(files)) files.forEach((f, i) => { const p = fileRefProblem(f, `model.files[${i}]`); if (p) out.push(p); });
    need(isObject(record.body) && isText(record.body.roleSet), "body.roleSet: missing");
    const body = fileRefProblem(record.body?.record, "body.record");
    if (body) out.push(body);
    need(isObject(record.motion) && isText(record.motion.driver), "motion.driver: missing");
    need(isObject(record.movement) && isText(record.movement.model), "movement.model: missing");
    if (out.length) return out;
    if (record.kind !== "humanoid") return [`kind ${record.kind}: not built (humanoid only)`];
    if (record.body.roleSet !== ROLE_SET) return [`body.roleSet ${record.body.roleSet}: not ${ROLE_SET}`];
    return [];
}

function base64(buffer) {
    const bytes = new Uint8Array(buffer);
    let text = "";
    for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(text);
}

/** One file through the admit rule: its address, its type and its digest. -> { use, uri, ok, reason, bytes } */
async function fetchChecked(ref, use, { admit, fetchFile, base }) {
    const out = { use, uri: ref.uri, mediaType: ref.mediaType, ok: false, reason: null, bytes: null };
    let url;
    try { url = new URL(ref.uri, base).href; } catch { return { ...out, reason: "not an address" }; }
    if (admit(url) !== true) return { ...out, reason: "not admitted" };
    let response;
    try { response = await fetchFile(url, { headers: { Accept: ref.mediaType } }); } catch (error) { return { ...out, reason: `fetch failed: ${error?.message ?? error}` }; }
    if (!response.ok) return { ...out, reason: `answered ${response.status}` };
    const type = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (type !== ref.mediaType.toLowerCase()) return { ...out, reason: `type ${type || "none"}, not ${ref.mediaType}` };
    const bytes = await response.arrayBuffer();
    if (Number.isInteger(ref.bytes) && ref.bytes !== bytes.byteLength) return { ...out, reason: `${bytes.byteLength} bytes, not ${ref.bytes}` };
    const at = ref.digestSRI.indexOf("-");
    const got = base64(await crypto.subtle.digest(DIGESTS[ref.digestSRI.slice(0, at)], bytes));
    if (got !== ref.digestSRI.slice(at + 1)) return { ...out, reason: "digest does not match" };
    return { ...out, ok: true, bytes };
}

const fileReport = ({ use, uri, ok, reason, bytes }) => ({ use, uri, ok, reason, bytes: bytes ? bytes.byteLength : null });
const checked = (result) => (result?.ok ? { uri: result.uri, mediaType: result.mediaType, bytes: result.bytes } : null);
const jsonOf = (result) => JSON.parse(new TextDecoder().decode(result.bytes));

/** Section 4: the world's required height, then the record's, then the shared preference, then the engine's default. */
function drawnHeight(record, preferences, world, bodyRecord) {
    const pick = [["world", world?.requiredHeight_m], ["record", record.body.drawnHeight_m], ["preferences", preferences?.preferredHeight_m]]
        .find(([, value]) => Number.isFinite(value) && value > 0) ?? ["engine default", DEFAULT_HEIGHT_M];
    const natural = bodyRecord?.measures?.height_m ?? bodyRecord?.rig?.natural_height_m ?? null;
    const scale = Number.isFinite(natural) && natural > 0 ? Math.round((pick[1] / natural) * 1e6) / 1e6 : null;
    const notes = [];
    if (pick[0] === "world" && record.ownerPrefers?.mayBeScaled === false) notes.push("the world sets the height; the record says mayBeScaled false");
    return { height_m: pick[1], source: pick[0], natural_height_m: natural, scale, notes };
}

/** Each joint's matrix in the avatar holder's frame, from the local matrices and the parents. */
function holderMatrices(jointIds, parentJointIds, locals) {
    const out = new Map();
    const at = (index) => {
        const id = jointIds[index];
        if (out.has(id)) return out.get(id);
        const parent = parentJointIds[index];
        const matrix = parent == null ? [...locals[index]] : multiplyMat4(at(jointIds.indexOf(parent)), locals[index]);
        out.set(id, matrix);
        return matrix;
    };
    jointIds.forEach((_, index) => at(index));
    return out;
}

/** The completed pose at rest (avatar-render/1), with every placed item where its record puts it. */
function restPose(description, placed, roles, catalogKey) {
    const { jointIds, parentJointIds, bindLocalMatrices } = description;
    const world = holderMatrices(jointIds, parentJointIds, bindLocalMatrices);
    return {
        catalogKey, rootMatrix: [...IDENTITY_MATRIX], rootFrame: "world",
        frame: "avatar-holder", jointFrame: description.jointFrame, units: "metres", matrixOrder: "column-major",
        jointIds: [...jointIds], parentJointIds: [...parentJointIds], jointLocalMatrices: bindLocalMatrices.map((m) => [...m]),
        attachments: placed.map((record) => {
            const bone = roles[record.attachmentPoint], parent = world.get(bone);
            const t = record.localTransform;
            return { itemId: record.itemId, catalogKey: null, assetUri: record.assetUri, role: record.attachmentPoint, bone,
                frame: "avatar-holder", units: "metres", matrixOrder: "column-major",
                itemMatrix: multiplyMat4(parent, composeTRS(t.position, t.quaternion, t.scale)), parentMatrix: [...parent], hanimSite: null };
        }),
        attachmentStatus: "evaluated",
    };
}

/** Steps 1 to 4: the record in; the entity, its body and the report out. Nothing is kept between calls. */
export async function assembleAvatar({ record, admit, loadBody, preferences = null, world = null, base = globalThis.location?.href, fetch: fetchFile = globalThis.fetch?.bind(globalThis) }) {
    const report = { contract: RECORD_SCHEMA, avatarId: record?.avatarId ?? null, refused: null, plain: false, files: [], rig: null, drawn: null, clips: null, items: [], motion: null, movement: null };
    const refuse = (reason) => ({ entity: null, body: null, report: { ...report, refused: reason } });
    if (typeof admit !== "function" || typeof loadBody !== "function") throw new TypeError("assembleAvatar: admit and loadBody are needed");

    // 1. The record's required parts.
    const problems = checkRecord(record);
    if (problems.length) return refuse(`record: ${problems.join("; ")}`);

    // 2. Every file through the admit rule; type and digest.
    const io = { admit, fetchFile, base };
    const modelRef = record.model.files.find((f) => f.use === "model");
    const tuningRef = [record.motion.tuning, record.motion.tuning?.prepared].find((ref) => !fileRefProblem(ref, "motion.tuning")) ?? null;
    const clipRef = fileRefProblem(record.motion.clipSet, "motion.clipSet") ? null : record.motion.clipSet;
    const entries = Array.isArray(record.outfit?.items) ? record.outfit.items : [];
    const [model, bodyFile, clipSet, tuning, ...assets] = await Promise.all([
        fetchChecked(modelRef, "model", io), fetchChecked(record.body.record, "body record", io),
        clipRef ? fetchChecked(clipRef, "clip set", io) : null, tuningRef ? fetchChecked(tuningRef, "motion tuning", io) : null,
        ...entries.map((entry, i) => (fileRefProblem(entry?.asset, `outfit.items[${i}].asset`) ? null : fetchChecked(entry.asset, `item ${entry.itemId}`, io))),
    ]);
    let bodyRecord = null;
    if (bodyFile.ok) { try { bodyRecord = jsonOf(bodyFile); } catch { bodyFile.ok = false; bodyFile.reason = "not JSON"; } }
    report.files = [model, bodyFile, clipSet, tuning, ...assets].filter(Boolean).map(fileReport);
    if (!model.ok) return refuse(`model ${modelRef.uri}: ${model.reason}`);

    // 3. Read the model (the application's reader, with the checked files only).
    const items = entries.map((entry, i) => ({ entry, file: assets[i] })).filter(({ entry, file }) => file?.ok && isText(entry.itemId) && MODES.includes(entry.mode) && isObject(entry.fit))
        .map(({ entry, file }) => ({ itemId: entry.itemId, mode: entry.mode, uri: file.uri, bytes: file.bytes, fit: entry.fit }));
    let loaded;
    try {
        loaded = await loadBody({ record, model: checked(model), bodyRecord: checked(bodyFile), clipSet: checked(clipSet), tuning: checked(tuning), items: bodyRecord ? items : [] });
    } catch (error) { return refuse(`model ${modelRef.uri}: not read (${error?.message ?? error})`); }
    const description = loaded?.description;
    if (description?.schema !== "avatar-render/1" || !Array.isArray(description.jointIds)) return refuse(`model ${modelRef.uri}: no avatar-render/1 body`);

    // 4a. Rig mapping: the model's joints to the role set, checked against the body record's roles.
    const rig = detectRig(description.jointIds);
    report.rig = rig ? { structure: rig.structure, source: rig.source, roles: Object.keys(rig.roles).length, missing: rig.missing } : { structure: null, refused: "no rig table covers the required roles" };
    if (rig && bodyRecord) {
        const wanted = record.body.structure ?? bodyRecord.rig?.structure ?? rig.structure;
        const differ = REQUIRED_ROLES.filter((role) => bodyRecord.roles?.[role] !== rig.roles[role]);
        if (wanted !== rig.structure) report.rig.refused = `the model's rig is ${rig.structure}, the record says ${wanted}`;
        else if (differ.length) report.rig.refused = `the body record names other bones for ${differ.join(", ")}`;
    }
    if (!rig || report.rig.refused) bodyRecord = null;
    report.plain = !bodyRecord;

    // 4b. The drawn height (section 4). Applying a scale other than 1 is still the avatar runtime's (web/), not a processor's.
    report.drawn = drawnHeight(record, preferences, world, bodyRecord);

    // 4c. Clip mapping: from the rig the clips were made for to the body's rig.
    const sourceBody = loaded.model?.sourceBody ?? null;
    if (bodyRecord && sourceBody) {
        const map = buildRigMap(rigFromBody(sourceBody), rigFromBody(bodyRecord));
        report.clips = { from: record.motion.clipSetRig ?? sourceBody.rig?.structure ?? null, to: bodyRecord.rig?.structure ?? null, identity: map.identity, roles: map.entries.length };
    } else report.clips = { from: record.motion.clipSetRig ?? null, to: bodyRecord?.rig?.structure ?? null, identity: null, roles: 0, refused: bodyRecord ? "no body record for the clip set's rig" : "no body record" };

    // 4d. Item placement, on the checked body record and the model's rest mesh.
    const library = { ...loaded.model, body: bodyRecord };
    const placed = [];
    entries.forEach((entry, i) => {
        const out = { itemId: entry?.itemId ?? null, mode: entry?.mode ?? null, placed: false, reason: null, attachmentPoint: null, fit: null };
        report.items.push(out);
        if (!isText(entry?.itemId) || !MODES.includes(entry?.mode)) { out.reason = "no itemId or mode"; return; }
        if (!assets[i]?.ok) { out.reason = `asset: ${assets[i]?.reason ?? "no file reference"}`; return; }
        if (!bodyRecord) { out.reason = "no body record: drawn plain"; return; }
        if (!isObject(entry.fit)) { out.reason = "no fit details"; return; }
        if (!description.resources?.items?.[entry.itemId]) { out.reason = "the model reader did not read it"; return; }
        const item = resolveItem(library, { ...entry.fit, id: entry.itemId, mode: entry.mode, file: entry.asset.uri });
        const refusal = refusalOf(library, item);
        if (refusal) { out.reason = refusal; return; }
        const fitted = itemRecord(library, { assetUri: () => entry.asset.uri }, item);
        const given = isObject(entry.localTransform) && isText(entry.attachmentPoint);
        const placement = given ? { ...fitted, attachmentPoint: entry.attachmentPoint, localTransform: entry.localTransform } : fitted;
        if (!bodyRecord.roles?.[placement.attachmentPoint]) { out.reason = `no bone for ${placement.attachmentPoint}`; return; }
        Object.assign(out, { placed: true, attachmentPoint: placement.attachmentPoint, fit: given ? "record" : "fitted",
            ...(isText(entry.attachmentPoint) && entry.attachmentPoint !== placement.attachmentPoint ? { note: `the record names ${entry.attachmentPoint}; fitted on ${placement.attachmentPoint}` } : {}),
            ...(item.face_fit ? { face_fit: { eye_y_m: item.face_fit.eye_y_m, origin_z_m: item.face_fit.origin_z_m, scale_x: item.face_fit.scale_x } } : {}) });
        placed.push(placement);
    });

    // 5 (data): motion and movement, handed on by name.
    report.motion = { driver: record.motion.driver, clipSetRig: record.motion.clipSetRig ?? null, slots: record.motion.slots ?? null };
    report.movement = { model: record.movement.model };
    const id = `record-${record.avatarId}`;
    const keep = new Set(placed.map((p) => p.itemId));
    const body = { ...description, resources: { ...description.resources, items: Object.fromEntries(Object.entries(description.resources?.items ?? {}).filter(([key]) => keep.has(key))) } };
    const roles = bodyRecord?.roles ?? {};
    const entity = {
        id, name: record.identity.displayName, parent: null, transform: IDENTITY_TRANSFORM,
        components: { skin: { body: id, pose: restPose(description, placed, roles, record.avatarId) } },
        source: { uri: null, format: RECORD_SCHEMA },
        extras: { avatarRecord: { recordId: record["@id"], avatarId: record.avatarId, kind: record.kind, plain: report.plain,
            drawn: { height_m: report.drawn.height_m, source: report.drawn.source, scale: report.drawn.scale },
            items: placed, motion: { ...record.motion }, movement: { ...record.movement } } },
    };
    return { entity, body, report };
}

/** Step 5: the entity into the layer (an earlier entity of the same id goes first). The layer must hold its body. */
export function placeAvatar(scene, layerName, assembled, { id = null, pose = null } = {}) {
    const made = assembled?.entity;
    if (!made) throw new TypeError("placeAvatar: nothing assembled");
    const entity = id === null && pose === null ? made
        : { ...made, id: id ?? made.id, components: { ...made.components, skin: { ...made.components.skin, pose: pose ?? made.components.skin.pose } } };
    if (scene.find({ layer: layerName }).some((ref) => ref.id === entity.id)) scene.removeEntity({ layer: layerName, id: entity.id });
    return scene.addEntity(layerName, entity);
}

/** An assembled avatar's entity out of its layer, when it is there. */
export function removeAvatar(scene, ref) {
    if (!scene.layers().includes(ref?.layer) || !scene.find({ layer: ref.layer }).some((r) => r.id === ref.id)) return scene.revision;
    return scene.removeEntity(ref);
}
