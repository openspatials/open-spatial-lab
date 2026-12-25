'use strict';

/*
 * The world's side of the identity handshake (iteration 5, stage A). server.js serves it: GET /wow/world adds
 * worldFields(), POST /wow/user calls join(), GET /wow/user/{id} reads user(), DELETE /wow/user/{id} depart(),
 * GET /osl/handshake/record/{id} record().
 *
 * A world that declares a handshake (cfg.handshake) states in its World resource:
 *   identity  { base }   the base URL it stands behind, from its own configuration, never from a request;
 *   claims    [{ name, required, issuers? }]   what it asks a visitor for at entry; `issuers`, when present,
 *             means the claim counts only when one of those issuers signed it;
 *   issues    [credential type]   what it issues (empty until stage B).
 *
 * POST {base}wow/user takes { manifest, proof } and answers with the outcome:
 *   - the integrity check: the manifest's signature verifies against its subject (a did:key);
 *   - the holder proof: signed by that same subject, over the manifest's digest, with this world's base URL
 *     as the audience, a nonce this world has not seen, and a time within the last two minutes;
 *   - each claim the world asked for is satisfied (with its trust level: self-asserted or issuer-verified)
 *     or not (with the reason); claims it did not ask for are not read. A value of the wrong shape is not
 *     satisfied ("malformed"). A claim is issuer-verified only when this world lists the issuer of its
 *     credential; any other credential (the visitor's own key, or a key this world does not list) leaves
 *     it self-asserted, because anyone can make a key and sign;
 *   - the outcome rule (iteration 5 order, ID1): a required claim not satisfied gives "deny"; otherwise an
 *     optional claim not satisfied gives "proceed-in-part"; otherwise "proceed". A failed integrity check
 *     or holder proof gives "deny" with the reason.
 * Every outcome is recorded (UC04-R06). The record keeps the outcome and the claims the answer names, and
 * no pointer, nonce or signature of the visitor. A proceed creates a User whose name, AvatarURI and
 * preferences are what the visitor disclosed and the world accepted, and sends user_joined on the event stream
 * (deps.emitEvent). Its id comes from the world's one User id allocator (deps.nextUserId), which presence uses too, so
 * a handshake user and a presence user never share an id. count() is the number of handshake users present; the World's
 * users.active_user_count includes it. depart() ends that User's visit: the User is no longer present, user_left goes on the stream
 * once, and the record of the join stays.
 *
 * The `preferences` claim holds optional members (PREFERENCE_MEMBERS, provisional names): at least one known
 * member, each of its shape; a member the lab does not know is ignored. When it is accepted, the answer and
 * the record carry `osl_preferences_applied`: every member received, true when this world applied it (the lab
 * applies preferred_height_m), false otherwise. No received member is left out of it.
 *
 * Terms (a Lab proposal): a world may have a terms file (cfg.handshake.terms, web/wow-terms.mjs). A join then also carries
 * `agreement`, a record of what the visitor refuses and what the world closes in return, signed by the visitor's key. It is
 * settled last (runtime-agreements.js). No usable agreement gives "deny" with the reason, an agreement in part gives
 * "proceed-in-part", and the answer returns the record with this world's signature. An agent that acts for a visitor
 * joins under that visitor's agreement and sends none. A join in the UM form carries no agreement yet, so a world with
 * terms refuses it.
 *
 * The pilot statement (User.pilot): a join carries `pilot`, what the visitor states about who is at the controls
 * (human, agent or hybrid; PILOTS). This world copies it onto the User it makes and never supplies human, agent or
 * hybrid. A join with another value gives "deny" with the reason, like a failed holder proof (every claim asked for
 * is listed as not satisfied with that reason), and is recorded. A join without a pilot statement (a client that
 * predates it) is not refused for that: it goes on as far as its claims allow, and its User and its record read
 * pilot "unstated" (UNSTATED), never "human". It is the visitor's statement, not proof of who is at the controls.
 *
 * The body and the items (contract section 9: RB.11, RB.12). A world may ask for `body` (one body: its file's digest,
 * height, bones with rest pose and roles, hands, feet, volumes) and `items` (a list of items, each with its `fit`). It
 * checks them at the join as untrusted data (R5.9; shapeProblem): every number finite, each bone rotation of length 1,
 * each parent before its child, names unique, the required roles and every role a volume names present, grip and
 * forward axes non-zero and not parallel, at most 32 items, nesting inside 10 levels. A bad body is not satisfied
 * ("malformed: expected ..."). A bad item is refused alone: the answer and the record list it in `items_refused`
 * ({ itemId, reason }; the record adds `item`, its place in the list, one entry per item facet) and the other items
 * stay. A User made by such a join carries `body` and the accepted `items` as sent, so every client fits that visitor
 * from the same data, and `osl_drawn_height_m`, the height the world sets for drawing it (RB.5): the visitor's
 * preferred_height_m when this world accepted one, otherwise this world's target height (cfg.handshake.target_height_m,
 * TARGET_HEIGHT_M by default).
 *
 * WHO MAY JOIN. A world may add a rule of its own on the checked ID: cfg.handshake.admits(subject, by) gives null, or the
 * reason of a deny. `by` is the bearer of the request (req.oslAuth: { subject, actors }), or undefined for a world without
 * permissions. It runs after the holder proof, so a visitor who only names an ID never hears that ID's reason. verify()
 * makes the same checks of a manifest and proof without a join, for a world that gives a pass only to a proved ID.
 *
 * Signature methods. A world with the setting `signing_methods` states it as `osl_signing_methods` and accepts nothing
 * else, on this path and for a Universal Manifest join. A holder proof that carries `signing_methods` (the visitor's own
 * list) is refused when a better method was open to both (web/signing/methods.mjs). A visitor that predates the list sends none; it enters only if this world accepts Ed25519.
 *
 * A join counts once, in both forms: this world remembers each proof it took for as long as that proof stays fresh, and
 * takes none made before it started, because it no longer knows which of those it took. One gap stays: a visitor's clock
 * may run up to FUTURE_SKEW_MS fast, so a proof dated after a restart may have been used before it.
 *
 * A Universal Manifest join (joinUmV07). This world, not the visitor, decides what kind of visit it is: only the manifest
 * and what it proves count, never the kind, the policy or the pairing the visitor's session names. The proof names this
 * world's full base URL, as in the lab's own form, because two worlds may share an origin. Without a holder proof nobody
 * gets in, unless the setting `claims_without_proof` lists what this world takes from such a visitor; the World API asks
 * every join for a proof, so a world that sets it departs from that text. This world keeps no pairings, so it takes no
 * paired visit. A claim is satisfied under the same rules as in the lab's own form, and only a satisfied one reaches the User.
 *
 * The manifest and holder-proof shapes are the lab's own proposal (web/wow-handshake.mjs).
 */

const path = require('path');
const crypto = require('crypto');
const { isDeepStrictEqual } = require('util');
const { pathToFileURL } = require('url');
const { createAgreements } = require('./runtime-agreements');
const { signingMethods } = require('./signing-methods');

const WEB = path.join(__dirname, '..', '..', '..', 'web');
const MAX_AGE_MS = 2 * 60 * 1000;
const FUTURE_SKEW_MS = 30 * 1000;
/** What strangers may leave here: records of joins, users present, the characters of all their data, and of one reason, nonce, name or address. */
const RECORDS_KEPT = 5000, USERS_KEPT = 1000, USER_CHARS_KEPT = 8e6, REASON_CHARS = 300, NONCE_CHARS = 200, NAME_CHARS = 200, ADDRESS_CHARS = 4096;

let modules = null;
async function load()
{
    if (!modules)
    {
        const signing = await import(pathToFileURL(path.join(WEB, 'signing', 'index.mjs')).href);
        const shared = await import(pathToFileURL(path.join(WEB, 'wow-handshake.mjs')).href);
        const evaluator = await import(pathToFileURL(path.join(__dirname, '..', '..', 'um-core', 'public', 'lab-evaluator.mjs')).href);
        modules = { signing, shared, evaluator };
    }
    return modules;
}

function sameBase(a, b)
{
    try
    {
        const norm = (u) => { const x = new URL(u); x.search = ''; x.hash = ''; if (!x.pathname.endsWith('/')) x.pathname += '/'; return x.href; };
        return norm(a) === norm(b);
    }
    catch (e) { return false; }
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function isHttpUrl(s)
{
    try { const u = new URL(s); return u.protocol === 'http:' || u.protocol === 'https:'; }
    catch (e) { return false; }
}

const isBool = (v) => typeof v === 'boolean';

/** The pilot statements a join may carry (User.pilot): who the visitor states is at the controls. web/wow-handshake.mjs names the same. */
const PILOTS = Object.freeze(['human', 'agent', 'hybrid']);
/** User.pilot of a join that stated no pilot. */
const UNSTATED = 'unstated';
const isPositive = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0;
const isFiniteNumber = (v) => typeof v === 'number' && Number.isFinite(v);

/** The height a world draws a visitor at when the visitor sent no preferred_height_m (RB.5), in meters. */
const TARGET_HEIGHT_M = 1.7;
/** At most this many items (the architecture contract's RB.12). */
const MAX_ITEMS = 32;
/** A claim value stays inside the manifest nesting limit the architecture contract sets (RB.12): 10 levels. */
const MAX_DEPTH = 10;
/** The roles every body names (the fifteen required humanoid roles). */
const REQUIRED_ROLES = Object.freeze(['hips', 'spine', 'head', ...['left', 'right'].flatMap((s) => ['UpperLeg', 'LowerLeg', 'Foot', 'UpperArm', 'LowerArm', 'Hand'].map((j) => s + j))]);
const FORWARDS = Object.freeze(['+Z', '-Z', '+X', '-X']);
const STRUCTURES = Object.freeze(['actionforge', 'mixamo', 'unreal', 'vrm', 'other']);
const DIGEST = /^sha-256:[0-9a-f]{64}$/;

/** Where a value holds a number that is not finite (NaN or Infinity), as a path, or null. */
function nonFinite(v, at)
{
    if (typeof v === 'number') return isFiniteNumber(v) ? null : at;
    if (Array.isArray(v)) { for (let i = 0; i < v.length; i++) { const got = nonFinite(v[i], at + '[' + i + ']'); if (got) return got; } return null; }
    if (isObject(v)) { for (const k of Object.keys(v)) { const got = nonFinite(v[k], at + '.' + k); if (got) return got; } return null; }
    return null;
}
const depthOf = (v) => (Array.isArray(v) ? 1 + Math.max(0, ...v.map(depthOf)) : isObject(v) ? 1 + Math.max(0, ...Object.values(v).map(depthOf)) : 0);
const isVec = (v, n) => Array.isArray(v) && v.length === n && v.every(isFiniteNumber);
const lengthOf = (v) => Math.hypot(...v);
function axesProblem(a, f, at)
{
    if (!isVec(a, 3) || lengthOf(a) < 1e-6) return at + '.gripAxis three finite numbers, non-zero';
    if (!isVec(f, 3) || lengthOf(f) < 1e-6) return at + '.forwardAxis three finite numbers, non-zero';
    const c = [a[1] * f[2] - a[2] * f[1], a[2] * f[0] - a[0] * f[2], a[0] * f[1] - a[1] * f[0]];
    if (lengthOf(c) / (lengthOf(a) * lengthOf(f)) < 1e-3) return at + '.gripAxis and ' + at + '.forwardAxis not parallel';
    return null;
}

/** What a body claim value is expected to be and is not, or null (RB.12). */
function bodyProblem(v)
{
    if (!isObject(v)) return 'a body object';
    const bad = nonFinite(v, 'body');
    if (bad) return 'a body whose numbers are all finite (' + bad + ' is not)';
    if (depthOf(v) > MAX_DEPTH) return 'a body nested at most ' + MAX_DEPTH + ' levels';
    if (!isObject(v.model) || typeof v.model.digest !== 'string' || !DIGEST.test(v.model.digest)) return 'body.model.digest "sha-256:" and 64 hex digits';
    if (!FORWARDS.includes(v.model.forward)) return 'body.model.forward one of ' + FORWARDS.join(', ');
    if (!isFiniteNumber(v.height) || v.height < 0.1 || v.height > 10) return 'body.height a number from 0.1 to 10';
    if (!STRUCTURES.includes(v.structure)) return 'body.structure one of ' + STRUCTURES.join(', ');
    if (!Array.isArray(v.bones) || v.bones.length === 0) return 'body.bones a list of bones';
    const names = new Set();
    const roles = new Set();
    for (let i = 0; i < v.bones.length; i++)
    {
        const b = v.bones[i];
        const at = 'body.bones[' + i + ']';
        if (!isObject(b) || typeof b.name !== 'string' || !b.name) return at + '.name a non-empty string';
        if (names.has(b.name)) return 'bone names unique (' + at + '.name repeats ' + JSON.stringify(b.name) + ')';
        names.add(b.name);
        if (b.parent !== undefined && !(Number.isInteger(b.parent) && b.parent >= 0 && b.parent < i)) return at + '.parent the index of a bone before it';
        if (!isVec(b.t, 3)) return at + '.t three finite numbers';
        if (!isVec(b.r, 4)) return at + '.r four finite numbers';
        if (Math.abs(lengthOf(b.r) - 1) > 0.001) return at + '.r of length 1 within 0.001';
        if (b.role !== undefined)
        {
            if (typeof b.role !== 'string' || !b.role) return at + '.role a non-empty string';
            roles.add(b.role);
        }
    }
    const missing = REQUIRED_ROLES.filter((r) => !roles.has(r));
    if (missing.length) return 'the required roles (missing ' + missing.join(', ') + ')';
    if (!isFiniteNumber(v.forearmRadius) || v.forearmRadius < 0) return 'body.forearmRadius a number of 0 or more';
    for (const side of ['left', 'right'])
    {
        const h = v.hands && v.hands[side];
        const at = 'body.hands.' + side;
        if (!isObject(h)) return at + ' an object';
        const axes = axesProblem(h.gripAxis, h.forwardAxis, at);
        if (axes) return axes;
        if (!isVec(h.palm, 3) || !isPositive(h.length)) return at + '.palm three finite numbers and ' + at + '.length a positive number';
        if (!Array.isArray(h.hollows) || !h.hollows.every((e) => isObject(e) && typeof e.clip === 'string' && isFiniteNumber(e.time) && isVec(e.point, 3) && (e.radius === undefined || isFiniteNumber(e.radius))))
            return at + '.hollows a list of { clip, time, point, radius? }';
        const f = v.feet && v.feet[side];
        const atF = 'body.feet.' + side;
        if (!isObject(f) || !isPositive(f.length) || !isFiniteNumber(f.soleHeight) || !isObject(f.solePoints)
            || !['foot', 'toes'].every((k) => Array.isArray(f.solePoints[k]) && f.solePoints[k].every((p) => isVec(p, 3))))
            return atF + ' { length, soleHeight, solePoints: { foot, toes } } of finite numbers';
    }
    const volumes = v.volumes;
    if (!isObject(volumes)) return 'body.volumes an object';
    const list = [['head', volumes.head], ['torso', volumes.torso], ...(Array.isArray(volumes.torsoParts) ? volumes.torsoParts.map((p, i) => ['torsoParts[' + i + ']', p]) : [])];
    if (!Array.isArray(volumes.torsoParts)) return 'body.volumes.torsoParts a list';
    for (const [name, vol] of list)
    {
        if (!isObject(vol) || typeof vol.bone !== 'string' || !isVec(vol.min, 3) || !isVec(vol.max, 3)) return 'body.volumes.' + name + ' { bone, min, max }';
        if (!roles.has(vol.bone)) return 'every role a volume names (body.volumes.' + name + ' names ' + JSON.stringify(vol.bone) + ')';
    }
    return null;
}

/** What one item is expected to be and is not, or null (RB.12). */
function itemProblem(v)
{
    if (!isObject(v)) return 'an item object';
    const bad = nonFinite(v, 'item');
    if (bad) return 'an item whose numbers are all finite (' + bad + ' is not)';
    if (typeof v.itemId !== 'string' || !v.itemId.trim()) return 'an item with an itemId';
    if (typeof v.assetUri !== 'string' || !isHttpUrl(v.assetUri)) return 'an item with an absolute http(s) assetUri';
    if (v.mode !== undefined && typeof v.mode !== 'string') return 'an item whose mode is a string';
    const fit = v.fit;
    if (!isObject(fit)) return 'an item with a fit';
    if (!isObject(fit.model) || typeof fit.model.digest !== 'string' || !DIGEST.test(fit.model.digest)) return 'fit.model.digest "sha-256:" and 64 hex digits';
    if (fit.size !== undefined && !(isVec(fit.size, 3) && fit.size.every((x) => x > 0))) return 'fit.size three positive numbers';
    if (fit.fileScale !== undefined && !isPositive(fit.fileScale)) return 'fit.fileScale a positive number';
    if (fit.scale !== undefined && !(isObject(fit.scale) && typeof fit.scale.by === 'string' && isPositive(fit.scale.reference))) return 'fit.scale { by, reference }';
    if (fit.contacts !== undefined)
    {
        if (!Array.isArray(fit.contacts) || fit.contacts.length > 2) return 'fit.contacts a list of at most two contacts';
        for (let i = 0; i < fit.contacts.length; i++)
        {
            const c = fit.contacts[i];
            const at = 'fit.contacts[' + i + ']';
            if (!isObject(c) || !['left', 'right'].includes(c.hand)) return at + '.hand left or right';
            if (c.on !== undefined && !['hollow', 'palm'].includes(c.on)) return at + '.on hollow or palm';
            if (!isVec(c.point, 3)) return at + '.point three finite numbers';
            const axes = axesProblem(c.gripAxis, c.forwardAxis, at);
            if (axes) return axes;
            if (c.slide !== undefined && !(isFiniteNumber(c.slide) && c.slide >= 0)) return at + '.slide a number of 0 or more';
        }
    }
    if (fit.placement !== undefined)
    {
        const p = fit.placement;
        if (!isObject(p) || typeof p.anchor !== 'string' || !p.anchor) return 'fit.placement with an anchor role';
        if (p.rotation !== undefined && !(isVec(p.rotation, 4) && Math.abs(lengthOf(p.rotation) - 1) <= 0.001)) return 'fit.placement.rotation of length 1 within 0.001';
        if (p.attachPoint !== undefined && !isVec(p.attachPoint, 3)) return 'fit.placement.attachPoint three finite numbers';
        if (p.clearOfTorso !== undefined && !(isFiniteNumber(p.clearOfTorso) && p.clearOfTorso >= 0)) return 'fit.placement.clearOfTorso a number of 0 or more';
        if (p.offset !== undefined && !(isObject(p.offset) && Object.entries(p.offset).every(([k, o]) => ['right', 'up', 'forward'].includes(k) && isObject(o)
            && (o.measure === undefined || typeof o.measure === 'string') && (o.factor === undefined || isFiniteNumber(o.factor)) && (o.add === undefined || isFiniteNumber(o.add)))))
            return 'fit.placement.offset of right, up and forward, each { measure?, factor?, add? }';
    }
    for (const k of ['stance', 'grip']) if (fit[k] !== undefined && !(isObject(fit[k]) && typeof fit[k].clip === 'string')) return 'fit.' + k + ' with a clip';
    return null;
}

/** The items claim as a whole (RB.12): a list of at most MAX_ITEMS, inside the nesting limit. One bad item is refused alone. */
function itemsProblem(v)
{
    if (!Array.isArray(v)) return 'a list of items';
    if (v.length > MAX_ITEMS) return 'at most ' + MAX_ITEMS + ' items (got ' + v.length + ')';
    if (depthOf(v) > MAX_DEPTH) return 'items nested at most ' + MAX_DEPTH + ' levels';
    return null;
}

/** A well-formed BCP 47 language tag (RFC 5646 langtag, or a private-use tag; irregular grandfathered tags are not accepted). */
const BCP47 = /^(?:(?:[A-Za-z]{2,3}(?:-[A-Za-z]{3}){0,3}|[A-Za-z]{4,8})(?:-[A-Za-z]{4})?(?:-(?:[A-Za-z]{2}|[0-9]{3}))?(?:-(?:[A-Za-z0-9]{5,8}|[0-9][A-Za-z0-9]{3}))*(?:-[0-9A-WY-Za-wy-z](?:-[A-Za-z0-9]{2,8})+)*(?:-[Xx](?:-[A-Za-z0-9]{1,8})+)?|[Xx](?:-[A-Za-z0-9]{1,8})+)$/;

/**
 * The members of the `preferences` claim the lab knows, each optional, with its shape (provisional names; the
 * accessibility members are a placeholder vocabulary). web/wow-handshake.mjs names the same members.
 */
const PREFERENCE_MEMBERS = Object.freeze({
    preferred_height_m : isPositive,
    language : (v) => typeof v === 'string' && v.length <= 100 && BCP47.test(v),
    captions : isBool,
    reduced_motion : isBool,
    seated : isBool,
    text_scale : isPositive,
    input : (v) => Array.isArray(v) && v.every((m) => typeof m === 'string' && m.trim().length > 0),
    reduced_flashing : isBool,
});
/** The members this lab world applies. It reports every other member it receives as not applied. */
const PREFERENCES_APPLIED = Object.freeze(['preferred_height_m']);

const knownPreferences = (v) => Object.keys(v).filter((k) => Object.prototype.hasOwnProperty.call(PREFERENCE_MEMBERS, k));

/** At least one known member, each of its shape; unknown members are ignored. */
function preferencesOk(v)
{
    if (!isObject(v)) return false;
    const known = knownPreferences(v);
    if (known.length === 0) return false;
    return known.every((k) => PREFERENCE_MEMBERS[k](v[k]));
}

/**
 * The shapes of the claim values the lab knows (provisional names; no overlay defines them yet). A value of
 * another shape is not satisfied. A claim name the lab does not know takes any value.
 */
const SHAPES = {
    avatar : { ok : (v) => isObject(v) && typeof v.uri === 'string' && v.uri.length <= ADDRESS_CHARS && isHttpUrl(v.uri) && (v.label === undefined || typeof v.label === 'string'), expected : 'an object with an absolute http(s) uri' },
    display_name : { ok : (v) => typeof v === 'string' && v.trim().length > 0 && v.length <= NAME_CHARS, expected : 'a non-empty string' },
    preferences : { ok : preferencesOk, expected : 'an object with at least one of ' + Object.keys(PREFERENCE_MEMBERS).join(', ') + ', each of its shape' },
    age : { ok : (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0, expected : 'a number of years' },
};
/** The body and the items (RB.12): each check names what it expected, or gives null. */
const DETAIL_SHAPES = { body : bodyProblem, items : itemsProblem };

/** What a claim value (or, for 'item', one item) is expected to be and is not: "malformed: expected ...", or null. */
function shapeProblem(name, value)
{
    if (name === 'item') { const p = itemProblem(value); return p ? 'malformed: expected ' + p : null; }
    if (DETAIL_SHAPES[name]) { const p = DETAIL_SHAPES[name](value); return p ? 'malformed: expected ' + p : null; }
    const shape = SHAPES[name];
    if (!shape) return null;
    return shape.ok(value) ? null : 'malformed: expected ' + shape.expected;
}

function createHandshake(cfg, deps)
{
    const spec = cfg && cfg.handshake;
    if (!spec) return null;
    deps = deps || {};
    const now = deps.now || (() => Date.now());
    const asked = (spec.claims || []).map((c) => ({
        name : String(c.name),
        required : c.required === true,
        ...(Array.isArray(c.issuers) ? { issuers : c.issuers.map(String) } : {}),
    }));
    const issues = (spec.issues || []).map(String);
    const methods = signingMethods(cfg);
    const targetHeight = isPositive(spec.target_height_m) ? spec.target_height_m : TARGET_HEIGHT_M;
    const agreements = spec.terms ? createAgreements({ terms : spec.terms, base : spec.base, now, methods : methods.list }) : null;
    const records = [];
    const recordsById = new Map();
    const users = new Map();
    const seenNonces = new Map();
    const holders = new Map(); // in a world with terms and no passes: whose agreement a User came in under
    const startedAt = now();
    const unproved = Array.isArray(spec.claims_without_proof) ? spec.claims_without_proof.map(String) : null;
    // The world's one User id allocator, shared with presence (runtime.nextWowUserId).
    const nextUserId = deps.nextUserId;
    if (typeof nextUserId !== 'function') throw new Error('createHandshake needs deps.nextUserId, the world\'s one User id allocator');
    const emitEvent = typeof deps.emitEvent === 'function' ? deps.emitEvent : () => {};
    const admits = typeof spec.admits === 'function' ? spec.admits : () => null;

    /** The World resource members this world adds. */
    function worldFields()
    {
        return {
            identity : { base : spec.base, ...(spec.label ? { label : spec.label } : {}) },
            claims : asked.map((c) => Object.assign({}, c, c.issuers ? { issuers : c.issuers.slice() } : {})),
            issues : issues.slice(),
            ...(methods.stated ? { osl_signing_methods : methods.list.slice() } : {}),
        };
    }

    /** A User is present from now on. When there are too many, or their data is too much, the one who came first departs. */
    let userChars = 0;
    const charsOf = (user) => JSON.stringify(user).length;
    function present(id, user)
    {
        users.set(id, user);
        userChars += charsOf(user);
        while (users.size > USERS_KEPT || (userChars > USER_CHARS_KEPT && users.size > 1)) depart(users.keys().next().value);
    }

    function rememberNonce(nonce, at)
    {
        for (const [n, t] of seenNonces) if (at - t > MAX_AGE_MS + FUTURE_SKEW_MS) seenNonces.delete(n);
        seenNonces.set(nonce, at);
    }

    /** The pilot statement a join carries (User.pilot): { ok, reason, pilot }. None stated reads "unstated", never "human". */
    function statedPilot(body)
    {
        if (body.pilot === undefined) return { ok : true, reason : null, pilot : UNSTATED };
        if (!PILOTS.includes(body.pilot)) return { ok : false, reason : 'pilot statement malformed: expected human, agent or hybrid' };
        return { ok : true, reason : null, pilot : body.pilot };
    }

    /** The integrity check and the holder proof. Returns { ok, reason, subject, pilot }. */
    async function verifyPresentation(body, at)
    {
        const { signing, shared } = await load();
        const manifest = body && body.manifest;
        const proof = body && body.proof;
        if (!isObject(manifest) || !isObject(manifest.claims) || typeof manifest.subject !== 'string')
            return { ok : false, reason : 'no manifest with a subject and claims' };
        if (!manifest.subject.startsWith('did:key:'))
            return { ok : false, reason : 'the manifest subject is not a did:key' };
        // The integrity check: the manifest, as received, is what its subject signed.
        const integrity = await signing.verifyForm(manifest, manifest.subject, methods.list);
        if (!integrity.ok) return { ok : false, reason : 'integrity check failed: ' + integrity.reason };
        // The holder proof.
        if (!isObject(proof) || proof.type !== shared.HOLDER_PROOF_TYPE) return { ok : false, reason : 'holder proof missing' };
        const held = await signing.verifyForm(proof, manifest.subject, methods.list);
        if (!held.ok) return { ok : false, reason : 'holder proof failed: not signed by the manifest subject (' + held.reason + ')' };
        const downgraded = signing.refuseMethod(methods.list, proof.signature.algorithm, methods.stated ? proof.signing_methods : undefined);
        if (downgraded) return { ok : false, reason : 'signature method refused: ' + downgraded };
        if (proof.manifest_digest !== await shared.manifestDigest(manifest)) return { ok : false, reason : 'holder proof failed: it was made for another manifest' };
        if (!sameBase(proof.audience, spec.base)) return { ok : false, reason : 'holder proof failed: it was made for ' + String(proof.audience).slice(0, REASON_CHARS) + ', not this world' };
        const created = Date.parse(proof.created);
        if (!Number.isFinite(created) || at - created > MAX_AGE_MS || created - at > FUTURE_SKEW_MS)
            return { ok : false, reason : 'holder proof failed: it is not fresh; is the clock of this device right?' };
        if (created < startedAt) return { ok : false, reason : 'holder proof failed: it was made before this world started; please try again' };
        // The pilot statement (User.pilot): stated by the visitor; none stated is "unstated", not a reason to refuse.
        const stated = statedPilot(body);
        if (!stated.ok) return stated;
        // A proof from before this member says nothing about it.
        if (proof.pilot !== undefined && proof.pilot !== body.pilot) return { ok : false, reason : 'holder proof failed: the pilot statement is not the one the visitor signed' };
        if (typeof proof.nonce !== 'string' || proof.nonce.length < 22 || proof.nonce.length > NONCE_CHARS) return { ok : false, reason : 'holder proof failed: no nonce' };
        if (seenNonces.has(proof.nonce)) return { ok : false, reason : 'holder proof failed: its nonce was already used (a replay)' };
        rememberNonce(proof.nonce, at);
        return { ok : true, reason : null, subject : manifest.subject, pilot : stated.pilot };
    }

    /** One asked claim: { satisfied, trust, reason }. Reads only claims the world asked for. */
    async function claimStatus(claim, manifest)
    {
        const { signing, shared } = await load();
        const entry = manifest.claims[claim.name];
        if (!isObject(entry) || entry.value === undefined) return { satisfied : false, reason : 'not sent' };
        const shape = SHAPES[claim.name];
        if (shape && !shape.ok(entry.value)) return { satisfied : false, reason : 'malformed: expected ' + shape.expected };
        const detail = DETAIL_SHAPES[claim.name] ? shapeProblem(claim.name, entry.value) : null;
        if (detail) return { satisfied : false, reason : detail };
        let trust = shared.TRUST.SELF;
        let issuer = null;
        if (entry.credential !== undefined)
        {
            const c = entry.credential;
            if (!isObject(c) || c.type !== shared.CREDENTIAL_TYPE || typeof c.issuer !== 'string' || !c.issuer.startsWith('did:key:'))
                return { satisfied : false, reason : 'its credential is malformed' };
            const v = await signing.verifyForm(c, c.issuer, methods.list);
            if (!v.ok) return { satisfied : false, reason : 'its credential does not verify (' + v.reason + ')' };
            if (c.subject !== manifest.subject || c.claim !== claim.name || JSON.stringify(c.value) !== JSON.stringify(entry.value))
                return { satisfied : false, reason : 'its credential was issued for another subject or value' };
            issuer = c.issuer;
            // Issuer-verified only when this world lists the issuer. Otherwise the claim stays self-asserted.
            if (claim.issuers && claim.issuers.indexOf(c.issuer) !== -1) trust = shared.TRUST.ISSUER;
        }
        if (claim.issuers && trust !== shared.TRUST.ISSUER)
            return { satisfied : false, trust, reason : issuer ? 'this world does not accept the issuer of ' + claim.name + '; the claim is ' + trust : 'this world requires an issuer for ' + claim.name + '; the claim is ' + trust };
        return { satisfied : true, trust };
    }

    const shortened = (value) => JSON.parse(JSON.stringify(value), (_, member) => (typeof member === 'string' ? member.slice(0, 2 * REASON_CHARS) : member));
    function record(answer, extra)
    {
        const id = crypto.randomBytes(12).toString('hex');
        // Reasons and names may repeat what a visitor sent, at any length: the record keeps the start of each.
        const rec = shortened({
            id,
            at : new Date(now()).toISOString(),
            outcome : answer.outcome,
            ...(answer.reason ? { reason : answer.reason } : {}),
            satisfied : answer.satisfied.map((c) => Object.assign({}, c)),
            not_satisfied : answer.not_satisfied.map((c) => Object.assign({}, c)),
            ...(answer.osl_preferences_applied ? { osl_preferences_applied : Object.assign({}, answer.osl_preferences_applied) } : {}),
            ...(answer.user ? { user : answer.user } : {}),
            ...(extra || {}),
        });
        records.push(rec);
        recordsById.set(id, rec);
        if (records.length > RECORDS_KEPT) recordsById.delete(records.shift().id);
        return rec;
    }

    /** The version a manifest states, for the record; anything but a short text is left out. */
    const versionOf = (manifest) => (isObject(manifest) && typeof manifest.manifestVersion === 'string' ? manifest.manifestVersion.slice(0, 20) : undefined);
    /** What makes a Universal Manifest join count once: the proof's nonce, or the manifest's own id when it has no proof. */
    const umOnce = (manifest) => 'um ' + (manifest.presentationProof ? manifest.presentationProof.challenge : crypto.createHash('sha256').update(manifest['@id']).digest('base64url'));

    /** Why this world refuses a Universal Manifest join whose signature and dates the evaluator accepted, or null. */
    function umProblem(body, manifest, proofStatus, base, at)
    {
        const session = body.um_session_v07;
        if (isObject(session) && session.manifest !== undefined && !isDeepStrictEqual(session.manifest, manifest)) return 'the join carries two different manifests';
        if ([].concat(manifest['@type']).includes('um:TargetPresentation')) return 'this world has no pairing with this visitor, so it takes no paired visit';
        const proof = manifest.presentationProof;
        if (!proof)
        {
            // An encounter manifest is always made with a proof: without one, somebody took it off.
            // A world with a rule about IDs (admits) needs the ID proved: anybody can write a name.
            if (!unproved || typeof spec.admits === 'function' || /^urn:um:(ephemeral|pairwise):/.test(manifest.subject)) return 'holder proof missing: this world does not take this visit without one';
        }
        else
        {
            if (body.proof !== undefined && !isDeepStrictEqual(body.proof, proof)) return 'holder proof failed: the proof beside the manifest is not the one in it';
            if (proof.audience !== base) return 'holder proof failed: it was made for ' + String(proof.audience).slice(0, 300) + ', not this world';
            // The signed text joins nonce, address and time with nothing between them, so the nonce's length must be fixed.
            if (!/^[A-Za-z0-9_-]{43}$/.test(proof.challenge)) return 'holder proof failed: its nonce is not 43 characters of base64url';
            if (proofStatus === 'failed') return 'holder proof failed: it does not match this manifest and its key';
        }
        // The evaluator holds the proof to the same time as the manifest.
        const what = proof ? 'holder proof failed: it' : 'the manifest';
        const made = Date.parse(manifest.issuedAt);
        if (at - made > MAX_AGE_MS || made - at > FUTURE_SKEW_MS) return what + ' is not fresh; is the clock of this device right?';
        // The manifest gives whole seconds, so it may have been made up to a second after the time it names.
        if (made + 1000 <= startedAt) return what + ' was made before this world started; please try again';
        if (seenNonces.has(umOnce(manifest))) return what + ' was already used for a join (a replay)';
        return null;
    }

    /** Evaluate a standard UM v0.6 / v0.7 presentation (or refuse bare v0.4) via 6-stage evaluator. */
    async function joinUmV07(body, at, by)
    {
        const { signing, shared, evaluator } = await load();
        const sessionIn = isObject(body.um_session_v07) ? body.um_session_v07 : {};
        const manifest = isObject(body.manifest) ? body.manifest : sessionIn.manifest;
        const refused = methods.stated ? signing.refuseMethod(methods.list, isObject(manifest) && isObject(manifest.signature) ? manifest.signature.algorithm : 'none') : null;
        if (refused)
        {
            const reason = 'signature method refused: ' + refused;
            const answer = { outcome : shared.OUTCOME.DENY, reason, satisfied : [], not_satisfied : asked.map((c) => ({ name : c.name, required : c.required, reason })) };
            answer.record = 'osl/handshake/record/' + record(answer).id;
            return { status : 403, answer };
        }
        const base = shared.baseOf(spec.base);
        const nowIso = new Date(at).toISOString().replace(/\.\d{3}Z$/, 'Z');
        // Of the visitor's session, only its ids and the signed status it brings are read; the rest is this world's to say.
        const sessionEnvelope = {
            sessionId : sessionIn.sessionId,
            exchangeId : sessionIn.exchangeId,
            stapledStatus : sessionIn.stapledStatus,
            statusListSnapshot : sessionIn.statusListSnapshot,
            encounterRegime : isObject(manifest) && manifest.presentationProof ? 'ephemeral-first-contact' : 'public-carrier',
            worldContext : {
                worldId : spec.label || 'world-local',
                worldOrigin : base, // the evaluator compares the proof's audience with this
                engagementState : 'engaged',
                externalNetworkFetches : 0,
                relyingPolicy : {
                    acceptedVersions : ['0.7', '0.6'],
                    intendedPurpose : 'world-crossing-arrival',
                    intendedScope : ['read', 'display'],
                    requestedItems : [],
                    requireActiveStatus : false,
                    clock : { now : nowIso, timeStatus : 'bounded', maxSkewSeconds : 60 },
                },
            },
            manifest,
        };

        const evaluated = evaluator.evaluateLabManifestSession(sessionEnvelope);
        const actor = isObject(manifest && manifest.actorState) ? manifest.actorState : null;
        const executorType = isObject(actor && actor.executor) ? actor.executor.type : undefined;
        let pilot = UNSTATED;
        if (executorType !== undefined)
        {
            if (!PILOTS.includes(executorType))
            {
                const reason = 'actorState.executor.type malformed: expected human, agent or hybrid';
                const answer = {
                    outcome : shared.OUTCOME.DENY,
                    reason,
                    satisfied : [],
                    not_satisfied : asked.map((c) => ({ name : c.name, required : c.required, reason })),
                    evalTrace : evaluated.evalTrace,
                    receipt : evaluated.receipt,
                };
                const rec = record(answer, { um_version : versionOf(manifest) });
                answer.record = 'osl/handshake/record/' + rec.id;
                return { status : 403, answer };
            }
            pilot = executorType;
        }
        else if (body.pilot !== undefined)
        {
            const stated = statedPilot(body);
            if (!stated.ok)
            {
                const answer = {
                    outcome : shared.OUTCOME.DENY,
                    reason : stated.reason,
                    satisfied : [],
                    not_satisfied : asked.map((c) => ({ name : c.name, required : c.required, reason : stated.reason })),
                    evalTrace : evaluated.evalTrace,
                    receipt : evaluated.receipt,
                };
                const rec = record(answer, { um_version : versionOf(manifest) });
                answer.record = 'osl/handshake/record/' + rec.id;
                return { status : 403, answer };
            }
            pilot = stated.pilot;
        }

        const { shortCircuitedAtStage, stages } = evaluated.evalTrace;
        const problem = ['validate', 'normalize'].includes(shortCircuitedAtStage) ? null : umProblem(body, manifest, stages[2].checks.presentationProofStatus, base, at);
        const refusal = !problem && evaluated.ok ? admits(manifest.subject, by) : null;
        if (problem || refusal || !evaluated.ok)
        {
            const reason = problem || refusal || evaluated.reasonCodes[0] || 'um:reason:structure:malformed';
            const answer = {
                outcome : shared.OUTCOME.DENY,
                reason,
                reasonCodes : evaluated.reasonCodes,
                satisfied : [],
                not_satisfied : asked.map((c) => ({ name : c.name, required : c.required, reason })),
                // A receipt that says "accepted" does not go with a deny.
                ...(evaluated.ok ? {} : { evalTrace : evaluated.evalTrace, receipt : evaluated.receipt }),
            };
            const rec = record(answer, { um_version : versionOf(manifest) });
            answer.record = 'osl/handshake/record/' + rec.id;
            return { status : 403, answer };
        }

        // Nothing was awaited since umProblem looked, so of two equal joins that arrive together only one comes this far.
        rememberNonce(umOnce(manifest), at);

        // Project ONLY Stage-5 projected (consented) facets into the world handshake claims.
        const projectedIds = new Set(evaluated.evalTrace.stages[4].checks.projectedFacetIds || []);
        const projectedFacets = (Array.isArray(manifest.facets) ? manifest.facets : []).filter((f) => isObject(f) && projectedIds.has(f['@id']));
        const extracted = {};
        for (const f of projectedFacets)
        {
            const ent = isObject(f.entity) ? f.entity : {};
            const types = Array.isArray(f['@type']) ? f['@type'] : [f['@type']];
            if (types.includes('um:AvatarFacet'))
            {
                const sentUri = ent.model && Array.isArray(ent.model.files) && ent.model.files[0] && ent.model.files[0].uri;
                const modelUri = typeof sentUri === 'string' && sentUri.length <= ADDRESS_CHARS ? sentUri : null;
                extracted.avatar = { uri : modelUri || 'https://local.world.example/avatar.glb', label : (ent.identity && ent.identity.displayName) || ent.avatarId || 'Avatar' };
            }
            if (types.includes('um:UserPreferencesFacet'))
            {
                if (typeof ent.displayName === 'string' && ent.displayName.trim() && ent.displayName.length <= NAME_CHARS) extracted.display_name = ent.displayName;
                const prefs = {};
                if (isPositive(ent.preferredHeight_m)) prefs.preferred_height_m = ent.preferredHeight_m;
                if (typeof ent.language === 'string') prefs.language = ent.language;
                if (Object.keys(prefs).length > 0) extracted.preferences = prefs;
            }
        }

        const satisfied = [];
        const notSatisfied = [];
        for (const claim of asked)
        {
            const value = extracted[claim.name];
            let reason = value === undefined ? 'not sent' : shapeProblem(claim.name, value);
            if (!reason && !manifest.presentationProof && !unproved.includes(claim.name)) reason = 'this world takes ' + claim.name + ' only with a holder proof';
            if (!reason && claim.issuers) reason = 'this world requires an issuer for ' + claim.name + '; the claim is ' + shared.TRUST.SELF;
            if (reason) notSatisfied.push({ name : claim.name, required : claim.required, reason });
            else satisfied.push({ name : claim.name, required : claim.required, trust : shared.TRUST.SELF });
        }
        for (const name of Object.keys(extracted)) if (!satisfied.some((c) => c.name === name)) delete extracted[name];
        const requiredMissing = notSatisfied.filter((c) => c.required);
        const optionalMissing = notSatisfied.filter((c) => !c.required);
        let outcome = shared.OUTCOME.PROCEED;
        if (requiredMissing.length) outcome = shared.OUTCOME.DENY;
        else if (optionalMissing.length) outcome = shared.OUTCOME.PART;

        const answer = {
            outcome,
            satisfied,
            not_satisfied : notSatisfied,
            evalTrace : evaluated.evalTrace,
            receipt : evaluated.receipt,
            ...(evaluated.sharedReceipt ? { sharedReceipt : evaluated.sharedReceipt } : {}),
        };
        if (outcome === shared.OUTCOME.DENY) answer.reason = 'required claim not satisfied: ' + requiredMissing.map((c) => c.name).join(', ');
        if (isObject(extracted.preferences))
        {
            const applied = {};
            for (const member of Object.keys(extracted.preferences)) applied[member] = outcome !== shared.OUTCOME.DENY && PREFERENCES_APPLIED.includes(member);
            answer.osl_preferences_applied = applied;
        }
        if (outcome !== shared.OUTCOME.DENY)
        {
            const id = nextUserId();
            const user = { id };
            user.name = typeof extracted.display_name === 'string' ? extracted.display_name : 'visitor ' + id;
            user.pilot = pilot;
            if (isObject(extracted.avatar) && typeof extracted.avatar.uri === 'string') user.AvatarURI = extracted.avatar.uri;
            if (isObject(extracted.preferences)) user.osl_preferences = JSON.parse(JSON.stringify(extracted.preferences));
            present(id, user);
            answer.user = 'wow/user/' + id;
            emitEvent({ type : 'user_joined', user : Object.assign({}, user), urls : [ 'wow/user/' + id ] });
        }
        const rec = record(answer, { pilot, um_version : versionOf(manifest), ...(manifest.presentationProof ? {} : { holder_proof : false }) });
        answer.record = 'osl/handshake/record/' + rec.id;
        return { status : answer.outcome === shared.OUTCOME.DENY ? 403 : 201, answer };
    }

    /** The agreement a join is made under: the one it carries, or the one its visitor already has (an agent's join). */
    async function agreedAt(signed, subject, visitor)
    {
        const holder = subject || visitor;
        const mine = agreements.current(holder);
        if (!signed && mine) return { ok : true, reason : null, agreement : mine };
        if (signed && signed.record && signed.record.state === 'ended') return { ok : false, reason : 'a join needs an agreement, not the end of one' };
        return agreements.settle(signed, { holder, visitor });
    }

    /** Handle one join by the bearer `by` (WHO MAY JOIN above). Returns { status, answer }. */
    async function join(body, by)
    {
        const at = now();
        const subject = by ? by.subject : undefined;
        const um = isObject(body) && (isObject(body.um_session_v07) || (isObject(body.manifest) && typeof body.manifest.manifestVersion === 'string'));
        const { shared } = await load();
        if (um && !agreements) return joinUmV07(body, at, by).catch((error) => {
            const { reason } = unreadable(error);
            const answer = { outcome : shared.OUTCOME.DENY, reason, satisfied : [], not_satisfied : asked.map((c) => ({ name : c.name, required : c.required, reason })) };
            answer.record = 'osl/handshake/record/' + record(answer).id;
            return { status : 403, answer };
        });
        const presented = um ? { ok : false, reason : 'this world has terms, and this form of join carries no agreement to them' } : await verifyPresentation(body, at).catch(unreadable);
        const refusal = presented.ok ? admits(presented.subject, by) : null;
        if (refusal) Object.assign(presented, { ok : false, reason : refusal });
        let answer;
        let refusedItems = null;
        if (!presented.ok)
        {
            answer = {
                outcome : shared.OUTCOME.DENY,
                reason : presented.reason,
                satisfied : [],
                not_satisfied : asked.map((c) => ({ name : c.name, required : c.required, reason : presented.reason })),
            };
        }
        else
        {
            const manifest = body.manifest;
            const satisfied = [];
            const notSatisfied = [];
            const accepted = {};
            for (const claim of asked)
            {
                const s = await claimStatus(claim, manifest);
                if (s.satisfied)
                {
                    satisfied.push({ name : claim.name, required : claim.required, trust : s.trust });
                    accepted[claim.name] = manifest.claims[claim.name].value;
                }
                else notSatisfied.push({ name : claim.name, required : claim.required, reason : s.reason, ...(s.trust ? { trust : s.trust } : {}) });
            }
            // One bad item is refused alone (RB.12); the other items stay accepted.
            let itemsRefused = null;
            if (Array.isArray(accepted.items))
            {
                itemsRefused = [];
                const kept = [];
                accepted.items.forEach((item, at) => {
                    const why = shapeProblem('item', item);
                    if (why) itemsRefused.push({ itemId : isObject(item) && typeof item.itemId === 'string' ? item.itemId : null, reason : why, item : at });
                    else kept.push(item);
                });
                accepted.items = kept;
            }
            const requiredMissing = notSatisfied.filter((c) => c.required);
            const optionalMissing = notSatisfied.filter((c) => !c.required);
            let outcome = shared.OUTCOME.PROCEED;
            if (requiredMissing.length) outcome = shared.OUTCOME.DENY;
            else if (optionalMissing.length) outcome = shared.OUTCOME.PART;
            const agreed = agreements && outcome !== shared.OUTCOME.DENY ? await agreedAt(body.agreement, subject, manifest.subject) : null;
            if (agreed && !agreed.ok) outcome = shared.OUTCOME.DENY;
            else if (agreed && agreed.agreement.record.answer === 'in-part') outcome = shared.OUTCOME.PART;
            answer = { outcome, satisfied, not_satisfied : notSatisfied };
            if (agreed && agreed.ok && body.agreement) answer.agreement = agreed.agreement;
            if (itemsRefused && itemsRefused.length) answer.items_refused = itemsRefused.map((r) => ({ itemId : r.itemId, reason : r.reason }));
            refusedItems = itemsRefused && itemsRefused.length ? itemsRefused : null;
            if (outcome === shared.OUTCOME.DENY) answer.reason = requiredMissing.length ? 'required claim not satisfied: ' + requiredMissing.map((c) => c.name).join(', ') : agreed.reason;
            // Every preferences member received, and whether this world applied it: none is left out.
            if (isObject(accepted.preferences))
            {
                const applied = {};
                for (const member of Object.keys(accepted.preferences)) applied[member] = outcome !== shared.OUTCOME.DENY && PREFERENCES_APPLIED.includes(member);
                answer.osl_preferences_applied = applied;
            }
            if (outcome !== shared.OUTCOME.DENY)
            {
                const id = nextUserId();
                const user = { id };
                user.name = typeof accepted.display_name === 'string' ? accepted.display_name : 'visitor ' + id;
                user.pilot = presented.pilot;
                if (isObject(accepted.avatar) && typeof accepted.avatar.uri === 'string') user.AvatarURI = accepted.avatar.uri;
                if (isObject(accepted.preferences)) user.osl_preferences = JSON.parse(JSON.stringify(accepted.preferences));
                // Known members only on the User: a member the lab does not know is ignored.
                if (isObject(user.osl_preferences)) for (const k of Object.keys(user.osl_preferences)) if (!Object.prototype.hasOwnProperty.call(PREFERENCE_MEMBERS, k)) delete user.osl_preferences[k];
                // The body and the items as sent, so every client fits this visitor from the same data (RB.11), and the
                // height this world draws it at (RB.5).
                if (isObject(accepted.body))
                {
                    user.body = JSON.parse(JSON.stringify(accepted.body));
                    const preferred = isObject(accepted.preferences) ? accepted.preferences.preferred_height_m : undefined;
                    user.osl_drawn_height_m = isPositive(preferred) ? preferred : targetHeight;
                }
                if (Array.isArray(accepted.items)) user.items = JSON.parse(JSON.stringify(accepted.items));
                if (agreements && !by) holders.set(Number(id), manifest.subject);
                present(id, user);
                answer.user = 'wow/user/' + id;
                emitEvent({ type : 'user_joined', user : Object.assign({}, user), urls : [ 'wow/user/' + id ] });
            }
        }
        // Claims sent that this world did not ask for are not read; the record notes only how many.
        const unasked = body && isObject(body.manifest) && isObject(body.manifest.claims)
            ? Object.keys(body.manifest.claims).filter((n) => !asked.some((c) => c.name === n)).length : 0;
        const rec = record(answer, {
            ...(presented.ok ? { pilot : presented.pilot } : {}),
            ...(unasked ? { unasked_claims_ignored : unasked } : {}),
            ...(refusedItems ? { items_refused : refusedItems } : {}),
        });
        answer.record = 'osl/handshake/record/' + rec.id;
        return { status : answer.outcome === shared.OUTCOME.DENY ? 403 : 201, answer };
    }

    /** A User who joined departs (DELETE /wow/user/{id}). Returns that User, or null for no such User. The record stays. */
    function depart(id)
    {
        const key = Number(id);
        const user = users.get(key);
        if (!user) return null;
        users.delete(key);
        userChars -= charsOf(user);
        // Without passes nobody else says when a visit is over: the agreement goes with the visitor's last User.
        const holder = holders.get(key);
        holders.delete(key);
        if (holder && ![ ...holders.values() ].includes(holder)) agreements.forget(holder);
        emitEvent({ type : 'user_left', userId : key, user : { id : key, name : user.name }, urls : [ 'wow/user/' + key ] });
        return Object.assign({}, user);
    }

    /** A value of a kind nobody expected stopped the reading: a reason for the visitor, never an error of this world. */
    const unreadable = (error) => ({ ok : false, reason : 'this join cannot be read: ' + String(error && error.message).slice(0, REASON_CHARS) });

    /** Drop the records of joins made before `before` (ms). The world keeps them all unless it is asked to forget. */
    function forget(before)
    {
        while (records.length && Date.parse(records[0].at) < before) recordsById.delete(records.shift().id);
    }

    return {
        worldFields,
        agreements,
        join,
        verify : (body) => verifyPresentation(body, now()).catch(unreadable),
        depart,
        forget,
        user : (id) => (users.has(Number(id)) ? Object.assign({}, users.get(Number(id))) : null),
        count : () => users.size,
        targetHeight : () => targetHeight,
        record : (id) => (recordsById.has(id) ? JSON.parse(JSON.stringify(recordsById.get(id))) : null),
        records : () => JSON.parse(JSON.stringify(records)),
    };
}

module.exports = { createHandshake, shapeProblem, MAX_AGE_MS, PREFERENCE_MEMBERS, PILOTS, UNSTATED, TARGET_HEIGHT_M, MAX_ITEMS };
