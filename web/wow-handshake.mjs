/*
 * The visitor's side of the identity handshake (iteration 5, stage A). Browser and Node.
 *
 * A world states who it is, the claims it asks a visitor for and the credential types it issues, in its
 * World resource (`identity`, `claims`, `issues`). Before it discloses anything, the visitor's agent:
 *
 *   1. reads the World resource from the base URL it is about to post to;
 *   2. checks that the World names that same base URL as its identity (otherwise it sends nothing);
 *   3. picks, from what the visitor holds, only the claims the World asks for, minus any the visitor
 *      withholds;
 *   4. picks the signature method: the first of the world's list (`osl_signing_methods`) that is also in its own list. A
 *      world that states no list takes Ed25519. With no method in common it sends nothing. Then it
 *      takes a key for this world; its did:key is the pointer the world receives, so two worlds never receive the
 *      same pointer, signature or proof value. The key is new for this visit, unless the visitor chose a lasting visit:
 *      then it is the one kept for this world (keyForVisit);
 *   5. signs a manifest that carries only those claims (the integrity check), and signs a holder proof
 *      over its digest, a fresh nonce and the world's base URL as the audience (the holder proof);
 *   6. posts both in the body of `POST {base}wow/user`, with the visitor's pilot statement (`pilot`: human, agent
 *      or hybrid; every join carries one, and the agent sends nothing when the visitor states none), and returns the
 *      world's answer: the outcome (proceed, proceed-in-part or deny) and the claims satisfied and not satisfied.
 *
 * The world copies the pilot statement onto the User it makes (User.pilot). It is the visitor's statement, not proof
 * of who is at the controls. A client shows a user whose pilot is hybrid as an agent (pilotShownAs, userLabel). A
 * join without a pilot statement (a client that predates it) is not refused for that: the world makes its User with
 * pilot "unstated", which a client shows as "pilot not stated", never as human. This agent always sends one.
 *
 * A world that fits visitors may also ask for `body` (the visitor's body: its avatar file's digest, height, bones,
 * hands, feet and volumes) and `items` (a list of items, each with its `fit`), in the wire form of the contract's body
 * and item section. The agent sends them only when the world asks, as it does every claim, and unchanged. The world
 * checks their shapes, refuses a bad item alone (`items_refused` in its answer) and copies what it accepted onto the
 * User, so every client draws the visitor with the same fit (runtime/scene-core/public/process/body/visitor-wire.mjs reads them).
 *
 * Nothing goes in a URL. The manifest and the holder proof are the lab's own shapes, labelled as a
 * proposal: the World API gives their format by reference, and no manifest format is chosen here.
 * Signing reuses web/signing/ (methods.mjs: ES384 or Ed25519; JCS RFC 8785; did:key).
 */

import { UNSTATED_METHODS, VISITOR_METHODS, canonicalize, chooseMethod, bytesToBase64Url, makeKey, signForm } from "./signing/index.mjs";
import { buildAndSignSessionV07 } from "./manifest/um-manifest-emitter.mjs";
import { makeAvatarRecordFacet, makeUserPreferencesFacet } from "./manifest/interfaces.mjs";
import { mintFreshHandle, toUtcWholeSeconds } from "#um-lab-evaluator";

export const UM_V07_HANDSHAKE_TYPE = "um:Manifest";
export const UM_V07_TARGET_TYPE = "um:TargetPresentation";

export const CLAIM_NAMES = Object.freeze(["avatar", "display_name", "preferences", "age", "body", "items"]);
export const OUTCOME = Object.freeze({ PROCEED: "proceed", PART: "proceed-in-part", DENY: "deny" });
export const TRUST = Object.freeze({ SELF: "self-asserted", ISSUER: "issuer-verified" });
export const MANIFEST_TYPE = "osl-visit-manifest";
export const HOLDER_PROOF_TYPE = "osl-holder-proof";
export const CREDENTIAL_TYPE = "osl-claim-credential";
export const LABEL = "lab proposal; not a conformance claim for any manifest format";
/** The pilot statements a join carries (User.pilot): who the visitor states is at the controls. */
export const PILOTS = Object.freeze(["human", "agent", "hybrid"]);

/** How a client shows a user's pilot: "agent" for agent and hybrid, "human" for human, "pilot not stated" for unstated, null when there is none. */
export function pilotShownAs(pilot) {
  if (pilot === "unstated") return "pilot not stated";
  return pilot === "agent" || pilot === "hybrid" ? "agent" : pilot === "human" ? "human" : null;
}

/** A user's label, wherever a client shows another user's name: the name and how its pilot is shown, e.g. "Ada (agent)". */
export function userLabel(user) {
  const name = user && typeof user.name === "string" && user.name.trim() ? user.name : `user ${user && user.id}`;
  return `${name} (${pilotShownAs(user && user.pilot) || "pilot not stated"})`;
}

/** The base URL of a world, from any of its resource URLs (or the base itself): up to and with the `/` before `wow/`. */
export function baseOf(url) {
  const u = new URL(url);
  const at = u.pathname.indexOf("/wow/");
  if (at !== -1) u.pathname = u.pathname.slice(0, at + 1);
  else if (!u.pathname.endsWith("/")) u.pathname += "/";
  u.search = "";
  u.hash = "";
  return u.href;
}

/**
 * The Authorization header for a world that requires a token (iteration 6): the token goes in this header, never in a
 * URL. No token: no header.
 */
export function authorization(token) {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/** A fetch that sends `token` in the Authorization header of every request it makes; no token: `f` itself. */
export function authorizedFetch(f, token) {
  if (!token) return f;
  return (url, init = {}) => f(url, { ...init, headers: { ...(init.headers || {}), ...authorization(token) } });
}

/** A refusal in one line, in the world's own words when it gave some. */
function refusalText(what, status, body) {
  const said = body && [body.error_description || String(body.error || "").replace(/_/g, " "), body.detail].filter((t) => typeof t === "string" && t).join(": ");
  return `the world refused ${what}: ${said || "it gave no reason"} (${status})`;
}

/** Why a world did not answer a join; null when it did (proceed, proceed-in-part or deny). */
const unanswered = (status, answer) => (answer && answer.outcome ? null : refusalText("the join", status, answer));

/** Read a world's World resource; `token` is sent in the Authorization header when given. */
export async function readWorld(base, { fetch: f = globalThis.fetch, token } = {}) {
  const r = await f(new URL("wow/world", base).href, { headers: { ...authorization(token), Accept: "application/wow+json, application/json" } });
  if (!r.ok) throw new Error(refusalText("to describe itself", r.status, await r.json().catch(() => null)));
  return r.json();
}

/**
 * Before disclosing anything: does the World resource name, as its identity, the base URL the agent is
 * about to post to? It must state its claims too. Returns { ok, reason }.
 */
export function checkCounterpart(world, base) {
  const stated = world && world.identity && typeof world.identity.base === "string" ? world.identity.base : null;
  if (!stated) return { ok: false, reason: "the world states no identity (identity.base)" };
  let same = false;
  try { same = baseOf(stated) === baseOf(base); } catch { same = false; }
  if (!same) return { ok: false, reason: `the world names ${stated} as its base URL, not ${baseOf(base)}` };
  if (!Array.isArray(world.claims)) return { ok: false, reason: "the world states no claims list" };
  if (!Array.isArray(world.issues)) return { ok: false, reason: "the world states no issues list" };
  return { ok: true, reason: null };
}

/** What the world asks for, normalised: [{ name, required, issuers? }]. */
export function askedOf(world) {
  return (Array.isArray(world && world.claims) ? world.claims : [])
    .filter((c) => c && typeof c.name === "string")
    .map((c) => ({ name: c.name, required: c.required === true, ...(Array.isArray(c.issuers) ? { issuers: c.issuers.slice() } : {}) }));
}

/**
 * The disclosure plan: of the claims the world asks for, those the visitor holds and does not withhold.
 * Claims the world does not ask for are never in it (UC04-R02).
 */
export function planDisclosure(asked, wallet, { withhold = [] } = {}) {
  const held = (wallet && wallet.claims) || {};
  const send = [];
  const withheld = [];
  const missing = [];
  for (const claim of asked) {
    if (withhold.includes(claim.name)) withheld.push(claim.name);
    else if (Object.prototype.hasOwnProperty.call(held, claim.name)) send.push(claim.name);
    else missing.push(claim.name);
  }
  return { send, withheld, missing };
}

const subtle = () => globalThis.crypto.subtle;
async function sha256(bytes) { return new Uint8Array(await subtle().digest("SHA-256", bytes)); }

/** sha-256 of the manifest's JCS bytes, base64url: what the holder proof signs over. */
export async function manifestDigest(manifest) {
  return "sha-256:" + bytesToBase64Url(await sha256(canonicalize(manifest)));
}

/** A fresh key. Its did:key is the pointer a world receives. No code can copy out the private half of a lasting key. */
export async function visitKey(method = "Ed25519", { lasting = false } = {}) {
  return makeKey(method, { lasting });
}

/**
 * The signature method for a world: { method, reason }; `methods` is the visitor's own list.
 */
export function pickMethod(world, methods) {
  const stated = world && world.osl_signing_methods;
  if (stated !== undefined && !(Array.isArray(stated) && stated.length)) return { method: null, reason: "the world's list of signature methods cannot be read" };
  const method = chooseMethod(stated || UNSTATED_METHODS, methods);
  if (!method) return { method: null, reason: `the world accepts ${(stated || UNSTATED_METHODS).join(" or ")} signatures, and this visitor signs with ${methods.join(" or ")}` };
  return { method, reason: null };
}

/**
 * The kinds of visit (a Lab proposal; no manifest version names them). At a one-time visit the visitor's ID is new. At a
 * lasting visit it is the same as at the visitor's earlier lasting visits to that world, and to no other.
 */
export const VISITS = Object.freeze(["one-time", "lasting"]);

/**
 * Whether a world takes the kind of visit the visitor wants: { ok, reason }. `visits` is what the world states
 * ({ takes: [kind] }); a world that states nothing takes one-time visits. The visitor's software asks before it sends
 * anything, and never turns a one-time visit into a lasting one by itself.
 */
export function checkVisit(visits, visit = "one-time") {
  const takes = visits && Array.isArray(visits.takes) ? visits.takes : ["one-time"];
  if (!VISITS.includes(visit)) return { ok: false, reason: `a visit is ${VISITS.join(" or ")}, not ${JSON.stringify(visit)}` };
  return takes.includes(visit) ? { ok: true, reason: null } : { ok: false, reason: `this world takes only ${takes.join(" and ")} visits` };
}

/**
 * The key for one visit to `world` (its stated base URL). A lasting visit needs `keys`, a store (web/visit-keys.mjs).
 *
 * The world's list of methods can be changed on the way, so nothing that comes from it may bind the visitor for good:
 *   - a kept key is used only for the best method both sides state (`method`). For another method the visit has another key;
 *   - a new key is stored only after the world took it (keepKey), and the world refuses the weaker of two methods;
 *   - a kept key is never replaced, so a forged answer cannot take the visitor's ID away.
 * This is the safe side, and it has a price: when a world begins to accept a better method, it knows its visitors as new, once.
 */
export async function keyForVisit(world, { visit = "one-time", keys, method } = {}) {
  if (visit === "one-time") return visitKey(method);
  if (visit !== "lasting" || !keys) throw new TypeError("a lasting visit needs a place to keep its key");
  return await keys.get(baseOf(world), method) || visitKey(method, { lasting: true });
}
/** The world took this visit's key: a lasting visit keeps it from now on. Of two first visits at once, the first key stays. */
export async function keepKey(world, { visit, keys, key }) {
  if (visit === "lasting" && keys) await keys.keep(baseOf(world), key);
}

function nonce() {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

/** A lab issuer signs one claim for one subject (a credential bound to that subject's key). */
export async function issueCredential(issuer, { subject, claim, value, issued = new Date().toISOString() }) {
  const body = { type: CREDENTIAL_TYPE, issuer: issuer.did, subject, claim, value, issued };
  return signForm(body, issuer);
}

/**
 * The manifest and holder proof for one world and one visit.
 *   values       { name: value } of the claims to send, and nothing else
 *   credentials  { name: issuer } for claims a lab issuer signs for this visit's key (optional)
 *   pilot        the visitor's pilot statement: human, agent or hybrid (required; sent beside the manifest)
 *   methods      the visitor's own list of signature methods, signed into the holder proof so the world can see a downgrade
 *                (optional)
 */
export async function presentation({ values, key, audience, credentials = {}, created = new Date().toISOString(), pilot, methods }) {
  if (!PILOTS.includes(pilot)) throw new TypeError(`a join carries a pilot statement (human, agent or hybrid), not ${JSON.stringify(pilot)}`);
  const claims = {};
  for (const [name, value] of Object.entries(values)) {
    claims[name] = { value };
    if (credentials[name]) claims[name].credential = await issueCredential(credentials[name], { subject: key.did, claim: name, value });
  }
  const manifest = await signForm({ type: MANIFEST_TYPE, label: LABEL, subject: key.did, claims }, key);
  const proof = await signForm({
    type: HOLDER_PROOF_TYPE,
    audience: baseOf(audience),
    nonce: nonce(),
    created,
    manifest_digest: await manifestDigest(manifest),
    pilot, // signed too, so that nobody on the way can turn an agent into a human
    ...(methods ? { signing_methods: methods.slice() } : {}),
  }, key);
  return { manifest, proof, pilot };
}

/**
 * Enter a world: read it, check it, disclose only what it asks for, and post the join.
 *   base      any URL of the world (its base URL is taken from it)
 *   wallet    { claims: { name: value }, credentials?: { name: issuer }, pilot: "human" | "agent" | "hybrid" }
 *             (what the visitor holds, and the visitor's pilot statement)
 *   withhold  names the visitor keeps back this time (never the pilot statement: every join carries it)
 *   token     an access token of a world that requires one (iteration 6): sent in the Authorization header of
 *             the read and of the join, never in a URL
 *   visit     "one-time" (default) or "lasting"; a lasting visit needs `keys`, a store (web/visit-keys.mjs)
 *   key       the key of a visit that has already begun, instead of `visit` and `keys`
 *   agree     for a world with terms (web/wow-terms.mjs): given this visit's key, returns the signed agreement to send
 *   methods   the signature methods the visitor uses, its own explicit list; no world can make it use another
 * Returns { base, world, asked, plan, sent, pilot, pointer, method, status, answer, refused }.
 * `refused` is set, and nothing is sent, when the counterpart check fails, the visitor states no pilot, or the two sides
 * have no signature method in common. It is also set, with a status, when the world refused the join without an outcome (a
 * pass that ran out, too many requests).
 */
export async function enterWorld(base, { wallet, withhold = [], fetch: f = globalThis.fetch, token, visit, keys, key: begun, agree, methods = VISITOR_METHODS } = {}) {
  base = baseOf(base);
  f = authorizedFetch(f, token);
  const world = await readWorld(base, { fetch: f });
  const check = checkCounterpart(world, base);
  const asked = askedOf(world);
  if (!check.ok) return { base, world, asked, plan: null, sent: [], pointer: null, status: null, answer: null, refused: check.reason };
  const pilot = wallet && wallet.pilot;
  if (!PILOTS.includes(pilot)) return { base, world, asked, plan: null, sent: [], pilot: null, pointer: null, status: null, answer: null, refused: "the visitor states no pilot (human, agent or hybrid)" };
  const plan = planDisclosure(asked, wallet, { withhold });
  const values = {};
  for (const name of plan.send) values[name] = wallet.claims[name];
  const credentials = {};
  for (const name of plan.send) if (wallet.credentials && wallet.credentials[name]) credentials[name] = wallet.credentials[name];
  const { method, reason } = pickMethod(world, methods);
  const stop = (why) => ({ base, world, asked, plan, sent: [], pilot, pointer: null, status: null, answer: null, refused: why });
  if (!begun && !method) return stop(reason);
  const key = begun || await keyForVisit(base, { visit, keys, method });
  const accepted = pickMethod(world, [key.method]);
  if (!accepted.method) return stop(accepted.reason);
  const agreement = agree ? { agreement: await agree(key) } : {};
  const body = await presentation({ values, key, audience: base, credentials, pilot, methods });
  const r = await f(new URL("wow/user", base).href, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/wow+json, application/json" },
    body: JSON.stringify({ ...body, ...agreement }),
    referrerPolicy: "no-referrer",
  });
  if (r.status === 201 && !begun) await keepKey(base, { visit, keys, key });
  let answer = null;
  try { answer = await r.json(); } catch { answer = null; }
  return { base, world, asked, plan, sent: plan.send.slice(), pilot, pointer: key.did, method: key.method, status: r.status, answer, refused: unanswered(r.status, answer) };
}

/**
 * The members a `preferences` claim may hold, each optional (provisional names; the lab world names the same
 * ones in runtime/world-server/src/runtime-handshake.js): preferred_height_m (a positive number of meters),
 * language (a BCP 47 tag) and the accessibility members captions, reduced_motion, seated, reduced_flashing
 * (booleans), text_scale (a positive number) and input (preferred input modalities, strings). At least one is
 * sent; the world reports each member it received as applied or not (`osl_preferences_applied` in its answer).
 * The agent sends whichever of them the visitor holds, unchanged.
 */
export const PREFERENCE_MEMBERS = Object.freeze(["preferred_height_m", "language", "captions", "reduced_motion", "seated", "text_scale", "input", "reduced_flashing"]);

/** The lab visitor of the after view: what they hold. Fixture values, provisional claim names. */
export const LAB_WALLET = Object.freeze({
  claims: Object.freeze({
    avatar: Object.freeze({ uri: "/assets/actionforge/characters/sophie/sophie.glb", label: "Sophie" }),
    display_name: "Ada",
    preferences: Object.freeze({ preferred_height_m: 1.85 }),
    age: 99,
  }),
});

/**
 * Standard UM v0.7 handshake presentation (paired v2 um:TargetPresentation or
 * EXT-OPT §O4.6 ephemeral first-contact um:Manifest + did-auth presentationProof + actorState).
 */
export async function presentationUmV07({
  values = {},
  audience,
  pilot,
  regime,
  relationshipPin,
  worldId = "world-local",
  created,
  keyPair,
  pqKeyPair,
  sizeProfileBytes,
} = {}) {
  if (!PILOTS.includes(pilot)) {
    throw new TypeError(`a join carries an actorState.executor.type (human, agent or hybrid), not ${JSON.stringify(pilot)}`);
  }
  const effectiveRegime = regime || (relationshipPin ? "pairwise-v2-target" : "ephemeral-first-contact");
  // The proof names the world's full base URL: another world may share its origin. No address, no proof.
  const worldOrigin = baseOf(audience);

  const facets = [];
  const requestedItems = [];
  if (values.avatar && typeof values.avatar === "object") {
    facets.push(
      makeAvatarRecordFacet({
        facetId: mintFreshHandle(),
        entityId: mintFreshHandle(),
        avatarId: values.avatar.avatarId || values.avatar.label || "visitor-avatar",
        displayName: values.display_name || values.avatar.label || "Visitor",
        modelFiles: values.avatar.uri
          ? [
              {
                use: "model",
                uri: values.avatar.uri,
                digestSRI: values.avatar.digestSRI || "sha384-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
                mediaType: "model/gltf-binary",
              },
            ]
          : [],
      })
    );
    requestedItems.push("avatar.dressed");
  }
  if ((values.preferences && typeof values.preferences === "object") || typeof values.display_name === "string") {
    const prefs = values.preferences && typeof values.preferences === "object" ? values.preferences : {};
    facets.push(
      makeUserPreferencesFacet({
        facetId: mintFreshHandle(),
        entityId: mintFreshHandle(),
        displayName: typeof values.display_name === "string" ? values.display_name : "Visitor",
        preferredHeight_m: prefs.preferred_height_m ?? 1.68,
        shareBodyDetails: prefs.shareBodyDetails || "none",
        language: prefs.language,
      })
    );
    requestedItems.push("preferences.portable");
  }

  const built = await buildAndSignSessionV07(
    {
      encounterRegime: effectiveRegime,
      worldId,
      worldOrigin,
      relationshipPin,
      facets,
      requestedItems,
      consentPurpose: effectiveRegime === "pairwise-v2-target" ? "world-session-avatar-presentation" : "world-crossing-arrival",
      consentScope: ["read", "display"],
      pilot,
      issuedAt: toUtcWholeSeconds(created || new Date()),
      ...(sizeProfileBytes ? { sizeProfileBytes } : {}),
    },
    {
      ...(keyPair ? { keyPair } : {}),
      ...(pqKeyPair ? { pqKeyPair } : {}),
      ...(sizeProfileBytes ? { sizeProfileBytes } : {}),
    }
  );

  return {
    um_session_v07: built.session,
    manifest: built.manifest,
    proof: built.manifest.presentationProof, // a join carries the holder proof beside the manifest (UserJoin)
    actorState: built.manifest.actorState,
    evalTrace: built.evalTrace,
    receipt: built.receipt,
  };
}

/**
 * What a world gets of a Universal Manifest join: the manifest, its proof, the visit's ids and any signed status. The
 * visitor's own evaluation (evalTrace, receipt) stays here: no world takes the visitor's word for it, and with it the join
 * was four times as large.
 */
const sentOf = ({ manifest, proof, um_session_v07: { sessionSchema, sessionId, exchangeId, stapledStatus, statusListSnapshot } }) => ({ manifest, proof, um_session_v07: { sessionSchema, sessionId, exchangeId, stapledStatus, statusListSnapshot } });

/** Enter a world using a standard UM v0.7 um-lab-session/1 presentation over POST {base}wow/user. */
export async function enterWorldUmV07(
  base,
  { wallet, withhold = [], fetch: f = globalThis.fetch, token, relationshipPin, sizeProfileBytes } = {}
) {
  base = baseOf(base);
  f = authorizedFetch(f, token);
  const world = await readWorld(base, { fetch: f });
  const counterpart = checkCounterpart(world, base);
  const asked = askedOf(world);
  if (!counterpart.ok) {
    return { base, world, asked, plan: null, sent: [], pointer: null, status: null, answer: null, refused: counterpart.reason };
  }
  const pilot = wallet && wallet.pilot;
  if (!PILOTS.includes(pilot)) {
    return { base, world, asked, plan: null, sent: [], pilot: null, pointer: null, status: null, answer: null, refused: "the visitor states no pilot (human, agent or hybrid)" };
  }
  const plan = planDisclosure(asked, wallet, { withhold });
  const values = Object.fromEntries(plan.send.map((claimName) => [claimName, wallet.claims[claimName]]));
  const body = await presentationUmV07({ values, audience: base, pilot, relationshipPin, sizeProfileBytes });
  const joinUrl = new URL("wow/user", base).href;
  const reqHeaders = { Accept: "application/wow+json, application/json", "Content-Type": "application/json" };
  const response = await f(joinUrl, {
    method: "POST",
    headers: reqHeaders,
    body: JSON.stringify(sentOf(body)),
    referrerPolicy: "no-referrer",
  });
  let answer = null;
  try { answer = await response.json(); } catch { answer = null; }
  return {
    base,
    world,
    asked,
    plan,
    sent: plan.send.slice(),
    pilot,
    pointer: body.manifest.subject,
    sessionId: body.um_session_v07.sessionId,
    status: response.status,
    answer,
    refused: unanswered(response.status, answer),
  };
}
