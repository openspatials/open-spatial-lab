// The signature methods the Lab's own crossing can use, and the rule for choosing one.
//
// WHERE IT APPLIES: the Lab's visit manifest, holder proof and claim credential (web/wow-handshake.mjs), a world's
// access tokens (runtime/world-server/src/world-auth.js) and the note a visitor signs for an agent
// (tools/crossing-demo). It does NOT change Universal Manifest documents: that standard registers Ed25519 and ES256
// only, so a Universal Manifest signed with ES384 is not a valid one.
//
// THE METHODS (all the cryptography is the platform's WebCrypto; nothing here computes on a curve):
//   ES384    ECDSA on P-384 with SHA-384 (RFC 7518 §3.4). A stopgap: it is not safe against a quantum computer.
//   Ed25519  RFC 8032, as before. Its JWT name stays "EdDSA" (RFC 8037), so older programs still read it.
// ES256 (P-256) is left out on purpose: the advisory that casts doubt on Ed25519 covers P-256 too.
//
// THE RULE. Each side holds an explicit list. A world's list comes from its own settings, best first, and no request
// can add to it. The method is the first of the world's list that the visitor also has. The visitor signs its own list
// into its proof, so the world can repeat the choice from its real list: when somebody changed that list on the way and
// the visitor used a weaker method, the two choices differ and the world refuses. While a world accepts a method, it is only as strong as that method against somebody who can
// forge it. Only a list without the weak method ends that.

import { base58btcDecode, base58btcEncode, base64ToBytes, base64UrlToBytes, bytesToBase64, bytesToBase64Url } from "./codecs.mjs";
import { publicKeyToDidKey, resolveDidKey } from "./did.mjs";
import { derivePublicKeyRaw, importPrivateKey, signBytes, verifyBytes } from "./ed25519.mjs";
import { attachSignatureProfileA, computeSigningInput, verifyManifestProfileA } from "./um-signature-profile-a.mjs";

const subtle = () => globalThis.crypto.subtle;
const bytes = async (promise) => new Uint8Array(await promise);
const P384 = { name: "ECDSA", namedCurve: "P-384" };
const P384_SIGN = { name: "ECDSA", hash: "SHA-384" };
const P384_MULTICODEC = [0x81, 0x24]; // p384-pub, 0x1201 as a varint

const ED25519 = Object.freeze({
  jwt: "EdDSA",
  async make({ seed, lasting }) {
    if (seed) return { privateKey: await importPrivateKey(seed), publicKey: await derivePublicKeyRaw(seed) };
    const pair = await subtle().generateKey("Ed25519", !lasting, ["sign", "verify"]);
    return { privateKey: pair.privateKey, publicKey: await bytes(subtle().exportKey("raw", pair.publicKey)) };
  },
  check: async (publicKey) => { if (publicKey.length !== 32) throw new Error("an Ed25519 public key has 32 bytes"); },
  did: publicKeyToDidKey,
  sign: signBytes,
  verify: (message, signature, publicKey) => verifyBytes(message, signature, publicKey),
});

const ES384 = Object.freeze({
  jwt: "ES384",
  async make({ seed, lasting }) {
    if (seed) throw new Error("an ES384 key is not made from a seed");
    const pair = await subtle().generateKey(P384, !lasting, ["sign", "verify"]);
    return { privateKey: pair.privateKey, publicKey: await bytes(subtle().exportKey("raw", pair.publicKey)) };
  },
  // The platform refuses a point that is not on the curve.
  check: async (publicKey) => { await subtle().importKey("raw", publicKey, P384, true, ["verify"]); },
  /** did:key of the uncompressed point (0x04, X, Y): the multicodec, then X with one byte for the sign of Y. */
  did(publicKey) {
    if (publicKey.length !== 97 || publicKey[0] !== 4) throw new Error("a P-384 public key has 97 bytes and starts with 04");
    return `did:key:z${base58btcEncode(Uint8Array.from([...P384_MULTICODEC, 2 + (publicKey[96] & 1), ...publicKey.subarray(1, 49)]))}`;
  },
  sign: (message, privateKey) => bytes(subtle().sign(P384_SIGN, privateKey, message)),
  async verify(message, signature, publicKey) {
    if (signature.length !== 96) return false;
    return subtle().verify(P384_SIGN, await subtle().importKey("raw", publicKey, P384, true, ["verify"]), signature, message);
  },
});

export const METHODS = Object.freeze({ ES384, Ed25519: ED25519 });
/** What the Lab's visitor signs with, best first. */
export const VISITOR_METHODS = Object.freeze(["ES384", "Ed25519"]);
/** What a world that states no list accepts: every such world predates the list. */
export const UNSTATED_METHODS = Object.freeze(["Ed25519"]);

function methodNamed(name) {
  if (!Object.hasOwn(METHODS, name)) throw new Error(`no such signature method: ${JSON.stringify(name)}`);
  return METHODS[name];
}

/** A new key: { method, privateKey, publicKey, did }. `seed` is for Ed25519 only. No code can copy out the private half of a `lasting` key. */
export async function makeKey(method, { seed, lasting = false } = {}) {
  const key = await methodNamed(method).make({ seed, lasting });
  return { method, ...key, did: methodNamed(method).did(key.publicKey) };
}
/** The did:key of a public key, once the platform has accepted the key. */
export async function didOf(method, publicKey) {
  await methodNamed(method).check(publicKey);
  return methodNamed(method).did(publicKey);
}
/** The method of the key that a did:key names. */
export function methodOfDid(did) {
  const [first, second] = base58btcDecode(String(did).slice("did:key:z".length));
  return first === P384_MULTICODEC[0] && second === P384_MULTICODEC[1] ? "ES384" : "Ed25519";
}
/**
 * The public key that a did:key names. For ES384 the name holds only half of the point, so the signer sends the key along
 * as a JWK (`jwk`, RFC 7517); it counts only when it makes the same did:key.
 */
export async function publicKeyOf(did, jwk) {
  if (methodOfDid(did) === "Ed25519") return resolveDidKey(did).rawPublicKey;
  const publicKey = Uint8Array.from([4, ...base64UrlToBytes(jwk.x), ...base64UrlToBytes(jwk.y)]);
  if (await didOf("ES384", publicKey) !== did) throw new Error("the key sent along is not the signer's");
  return publicKey;
}
/** The members of a JWT header that name a key's method and, for ES384, bring the key itself. */
export function jwtHeader({ method, publicKey }) {
  const half = (from) => bytesToBase64Url(publicKey.subarray(from, from + 48));
  return { alg: jwtName(method), ...(method === "ES384" ? { jwk: { kty: "EC", crv: "P-384", x: half(1), y: half(49) } } : {}) };
}
export const jwtName = (method) => methodNamed(method).jwt;
export const signWith = (key, message) => methodNamed(key.method).sign(message, key.privateKey);
/** False for a bad signature and for a key or signature that cannot be read. */
export async function verifyWith(method, publicKey, message, signature) {
  try { return await methodNamed(method).verify(message, signature, publicKey); } catch { return false; }
}

/** The first of the world's list that the visitor also has, or null. */
export const chooseMethod = (world, visitor) => world.find((m) => visitor.includes(m)) || null;

/**
 * Why a world must refuse a signature made with `used`, or null. `own` is the world's list; `visitor` is the list the
 * visitor signed. A visitor that predates the lists sends none (undefined).
 */
export function refuseMethod(own, used, visitor) {
  if (typeof used !== "string") return "the signature names no method";
  if (!own.includes(used)) return `this world accepts ${own.join(" or ")} signatures, not ${used.slice(0, 40)}`;
  if (visitor === undefined) return null;
  const best = Array.isArray(visitor) ? chooseMethod(own, visitor) : null;
  if (best === null) return "the visitor's list of signature methods cannot be used";
  return best === used ? null : `both sides have ${best}, but the visitor signed with ${used}; somebody may have changed this world's list on the way`;
}

/** Sign one of the Lab's own forms. Ed25519 gives exactly the bytes and shape it always has. */
export async function signForm(form, key) {
  if (key.method === undefined || key.method === "Ed25519") return attachSignatureProfileA(form, key.privateKey, { created: null, ...(key.publicKey ? { publicKey: key.publicKey } : {}) });
  const spki = await bytes(subtle().exportKey("spki", await subtle().importKey("raw", key.publicKey, P384, true, ["verify"])));
  const value = bytesToBase64Url(await signWith(key, computeSigningInput(form)));
  return { ...form, signature: { algorithm: key.method, canonicalization: "JCS-RFC8785", keyRef: `${key.did}#${key.did.slice("did:key:".length)}`, publicKeySpkiB64: bytesToBase64(spki), value } };
}

/** Was `form` signed by `did`, with a method in `accepted`? { ok, reason }; a key or name that cannot be read is a reason, never a fault. */
export async function verifyForm(form, did, accepted) {
  const signature = form && form.signature;
  if (!signature || typeof signature !== "object") return { ok: false, reason: "missing-signature" };
  const refused = refuseMethod(accepted, signature.algorithm);
  if (refused) return { ok: false, reason: refused };
  try {
    if (signature.algorithm === "Ed25519") {
      // One key has one name: with a second spelling (did:key:zK#zK) a banned key would come back under it.
      if (publicKeyToDidKey(resolveDidKey(did).rawPublicKey) !== did) return { ok: false, reason: "the signer's name is not written as its key gives it" };
      return await verifyManifestProfileA(form, { didOrKey: did });
    }
    if (signature.canonicalization !== "JCS-RFC8785") return { ok: false, reason: "unsupported-profile" };
    const key = await subtle().importKey("spki", base64ToBytes(signature.publicKeySpkiB64), P384, true, ["verify"]);
    const publicKey = await bytes(subtle().exportKey("raw", key));
    if (ES384.did(publicKey) !== did) return { ok: false, reason: "the key in the signature is not the signer's" };
    const ok = await ES384.verify(computeSigningInput(form, { strictNumbers: true }), base64UrlToBytes(signature.value), publicKey);
    return { ok, reason: ok ? "verified" : "signature-verification-failed" };
  } catch (error) { return { ok: false, reason: `unreadable signature: ${String(error.message).slice(0, 300)}` }; }
}
