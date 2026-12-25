/*
 * The signed place list of a host. Browser and Node; the Lab's own signing code (web/signing) does the work.
 *
 * A host has one key. The directory knows its public half before it reads anything (`key`, a did:key).
 *   each record   names its publisher and carries the host's signature, so a client can show who published it
 *   the list      names the host, the time and the digest of each record, and is signed too
 * With both, a reader sees a record that was changed, left out, added or swapped on the way, and a list that is old.
 *
 * The signature form is the Lab's own (Ed25519 over canonical JSON). A signature says who published a record. It does not
 * say that the place belongs to them.
 */

import { attachSignatureProfileA, base64UrlToBytes, bytesToBase64Url, canonicalize, generateKeyPair, publicKeyToDidKey, derivePublicKeyRaw, verifyManifestProfileA } from "../signing/index.mjs";

export const RECORD_TYPE = "osl-place-record";
export const LIST_TYPE = "osl-place-list";
const OLDEST_MS = 10 * 60 * 1000;
const FUTURE_MS = 60 * 1000;

/** A host's key: { did, secret }. `secret` is text to keep in a file that only the host can read. */
export async function newKey() {
  const { seed, rawPublicKey } = await generateKeyPair();
  return { did: publicKeyToDidKey(rawPublicKey), secret: bytesToBase64Url(seed) };
}
export async function keyFrom(secret) {
  return { did: publicKeyToDidKey(await derivePublicKeyRaw(base64UrlToBytes(secret))), secret };
}
const sign = (value, key) => attachSignatureProfileA(value, base64UrlToBytes(key.secret), { created: null });
/** Records seen to be sound before, by key and digest, so that a list that did not change costs one check and not one for each record. */
/** A longer record is not taken: the directory hands each one on to every reader. Ours have some 2,000 characters. */
const RECORD_CHARS = 8000;
const lengthOf = (value) => { try { return JSON.stringify(value).length; } catch { return Infinity; } };
const sound = new Set();
async function soundRecord(record, digest, url, key) {
  const name = `${key} ${url} ${digest}`;
  if (sound.has(name)) return true;
  if (record.publisher !== key || record.host !== url || !await signedBy(record, key)) return false;
  if (sound.size > 5000) sound.clear();
  sound.add(name);
  return true;
}
const signedBy = async (value, did) => { try { return (await verifyManifestProfileA(value, { didOrKey: did })).ok; } catch { return false; } };
async function digestOf(value) {
  return `sha-256:${bytesToBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", canonicalize(value))))}`;
}
const idOf = (record) => { const places = record?.anchor?.places; return Array.isArray(places) ? places.find((p) => p?.scheme === "gers" && p?.role === "subject")?.id ?? null : null; };

/** One record with its publisher and the signature. */
export const signRecord = (record, { url, key }) => sign({ type: RECORD_TYPE, publisher: key.did, host: url, ...record }, key);

/** What a host answers: { host, places, list }. Records that are signed already are left as they are. */
export async function signList({ host, places }, { url, key, at = new Date().toISOString() }) {
  const signed = await Promise.all(places.map((p) => (p?.signature || !p || typeof p !== "object" || Array.isArray(p) ? p : signRecord(p, { url, key }))));
  const records = await Promise.all(signed.map(async (p) => ({ id: idOf(p), digest: await digestOf(p) })));
  return { host, places: signed, list: await sign({ type: LIST_TYPE, host: url, as_of: at, records }, key) };
}

/**
 * Read a host's answer. `host` is { url, key }; `after` is the time of the last list taken from it. Returns
 * { ok, why, as_of, places, changed }: `places` are the records that are as the host signed them, `changed` the place IDs
 * whose record did not arrive as signed. When the list itself does not hold, `ok` is false, and nothing in it counts.
 */
export async function readSigned(answer, { url, key }, { now = Date.now(), after = null, most = 100 } = {}) {
  const no = (why) => ({ ok: false, why, as_of: null, places: [], changed: [] });
  if (typeof key !== "string" || !key.startsWith("did:key:")) return no("This directory has no key for this host.");
  const list = answer?.list;
  if (!list || typeof list !== "object" || !Array.isArray(list.records)) return no("Its list is not signed.");
  if (list.type !== LIST_TYPE || list.host !== url || !await signedBy(list, key)) return no("Its list was changed on the way, or another host signed it.");
  const at = Date.parse(list.as_of);
  if (!Number.isFinite(at) || at > now + FUTURE_MS || now - at > OLDEST_MS || (after && at < Date.parse(after))) return no("Its list is an old one, sent again.");
  const wanted = new Map(list.records.slice(0, most).map((r) => [r?.digest, r?.id]));
  const places = [];
  for (const record of (Array.isArray(answer.places) ? answer.places : []).slice(0, most)) {
    const digest = await digestOf(record).catch(() => null);
    if (!wanted.has(digest)) continue;
    if (lengthOf(record) > RECORD_CHARS) continue;
    if (record && typeof record === "object" && !await soundRecord(record, digest, url, key)) continue;
    wanted.delete(digest);
    places.push(record);
  }
  return { ok: true, why: null, as_of: list.as_of, places, changed: [...wanted.values()].filter((id) => typeof id === "string") };
}
