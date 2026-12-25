/*
 * What an errand is made of, for the person's page, the agent, the play bank and the shop: signed notes, one payment
 * and the three x402 headers. Nothing here talks to a network, except the two small classes at the end, which are the
 * person's side.
 *
 * Read with this file: x402 protocol version 2 and its HTTP transport, github.com/x402-foundation/x402, read on
 * 2026-12-24. README.md says what fits and what does not.
 */

import { bytesToBase64, base64ToBytes, base64UrlToBytes, bytesToBase64Url, bytesToHex, canonicalize, generateKeyPair, publicKeyToDidKey, resolveDidKey, signBytes, verifyBytes } from "../../web/signing/index.mjs";

/** Play money: not a chain and not a registered x402 network. XTS is the ISO 4217 code reserved for testing. */
export const PLAY = Object.freeze({ scheme: "exact", network: "play:coins", asset: "XTS" });
/** The x402 extension by which a shop says that it sells to agents on an errand, and an agent names the errand. */
export const EXTENSION = "agent-errand";
export const KINDS = Object.freeze({ note: "errand+jwt", proof: "errand-proof+jwt", stop: "errand-stop+jwt", receipt: "JWT" });

const text = new TextEncoder();
const seconds = () => Math.floor(Date.now() / 1000);
export const random = (bytes = 16) => bytesToHex(crypto.getRandomValues(new Uint8Array(bytes)));

/** A key made for one errand. Its did:key is the only name it has. */
export async function newKey() {
  const pair = await generateKeyPair();
  return { did: publicKeyToDidKey(pair.rawPublicKey), sign: async (bytes) => bytesToBase64Url(await signBytes(bytes, pair.privateKey)) };
}

/** The public key inside a did:key, as 64 hex digits. */
export const keyHex = (did) => bytesToHex(resolveDidKey(did).rawPublicKey);

const part = (value) => bytesToBase64Url(text.encode(JSON.stringify(value)));

/** A signed statement (JWS, EdDSA) whose signer is named in it. */
export async function signed(typ, claims, key) {
  const input = `${part({ alg: "EdDSA", typ, kid: `${key.did}#${key.did.slice("did:key:".length)}` })}.${part(claims)}`;
  return `${input}.${await key.sign(text.encode(input))}`;
}

/** Whether `did` signed the bytes. One key has one name, so another spelling of it (did:key:zK#zK) is no name. */
const checks = (did, bytes, signature) => {
  try {
    const { rawPublicKey } = resolveDidKey(did);
    return publicKeyToDidKey(rawPublicKey) === did && verifyBytes(bytes, base64UrlToBytes(signature), rawPublicKey);
  } catch { return false; }
};

/** The claims of a signed statement of one kind, if `did` signed it (or, without `did`, whoever its `iss` names). */
export async function opened(typ, statement, did) {
  if (typeof statement !== "string") return null;
  const [head, body, signature, more] = statement.split(".");
  let header, claims;
  try { [header, claims] = [head, body].map((p) => JSON.parse(new TextDecoder().decode(base64UrlToBytes(p)))); } catch { return null; }
  if (more !== undefined || !signature || !header || header.alg !== "EdDSA" || header.typ !== typ || !claims || typeof claims !== "object") return null;
  return await checks(did || claims.iss, text.encode(`${head}.${body}`), signature) ? claims : null;
}

/**
 * The note the agent shows the shop. It says that whoever holds `key` lets the holder of `agentKey` buy one thing here,
 * until a time. It names no person and does not say that the price has a limit: the limit is between the person and the
 * bank. The shop sees `now` in it. It is the bank's time (Account.clock): a person's own clock is a little wrong, always by
 * the same amount, and that would link her errands.
 */
export const writeNote = ({ key, agentKey, shop, buy, until, now = seconds() }) =>
  signed(KINDS.note, { iss: key.did, sub: key.did, aud: shop, iat: now, exp: until, jti: random(), cnf: { kid: agentKey }, errand: { buy, count: 1 } }, key);

/** The agent shows that the note was given to it: only the holder of the note's `cnf` key can sign this. */
export const proveHolder = ({ key, note, shop, agent }) =>
  signed(KINDS.proof, { iss: key.did, aud: shop, iat: seconds(), agent, note: note.split(".")[2] }, key);

export const writeStop = ({ key, shop, now = seconds() }) => signed(KINDS.stop, { iss: key.did, aud: shop, iat: now, jti: random() }, key);

/** What the agent signs to pay: x402's exact authorization, with the asset, the network and the thing bought added. */
export async function writePayment({ key, errand, required, resource, now = seconds() }) {
  const authorization = { from: errand, to: required.payTo, value: required.amount, asset: required.asset, network: required.network, resource, validAfter: String(now - 5), validBefore: String(now + required.maxTimeoutSeconds), nonce: `0x${random(32)}` };
  return { authorization, signature: await key.sign(canonicalize(authorization)) };
}
export const paymentSignedBy = (did, { authorization, signature }) => checks(did, canonicalize(authorization), signature);

/** x402 carries each of its messages as base64 of JSON in one header. */
export const toHeader = (message) => bytesToBase64(text.encode(JSON.stringify(message)));
export function fromHeader(value) {
  try { const message = JSON.parse(new TextDecoder().decode(base64ToBytes(String(value)))); return message && typeof message === "object" ? message : null; } catch { return null; }
}

/** Why something was refused, for a person. The codes are ours: x402 has none for a permission that ran out. */
export const REASONS = Object.freeze({
  errand_over_limit: "The price is over the limit.",
  errand_ended: "The time is over.",
  errand_spent: "This errand has already bought its one thing.",
  errand_stopped: "The person stopped this errand.",
  errand_too_long: "The errand lasts longer than this shop allows.",
  agent_banned: "This world does not admit that agent.",
  errand_unknown: "The bank does not know this errand.",
  errand_not_yours: "This errand was given to another agent.",
  errand_elsewhere: "This errand is for another place.",
  errand_other_item: "This errand is for something else.",
  payment_not_by_agent: "The agent of this errand did not sign this payment.",
  payment_other_errand: "This payment belongs to another errand.",
  payment_wrong_terms: "The payment does not match the price list.",
});

/** Everything a text says, with what is folded inside it: JSON in strings, and JSON in base64 or base64url. */
export function unfold(value, depth = 0) {
  const said = typeof value === "string" ? value : JSON.stringify(value) || "";
  const inner = depth > 5 ? [] : [...new Set(said.match(/[A-Za-z0-9+/_-]{12,}={0,2}/g) || [])].flatMap((run) => {
    try { const plain = new TextDecoder("utf-8", { fatal: true }).decode(base64UrlToBytes(run.replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_"))); return /^[\x20-\x7e\s\u00a0-\uffff]{6,}$/.test(plain) ? [unfold(plain, depth + 1)] : []; } catch { return []; }
  });
  return [said.replace(/\\"/g, '"'), ...inner].join("\n");
}

async function call(url, { token, method = "GET", body } = {}) {
  const r = await fetch(url, { method, headers: { Accept: "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}), referrerPolicy: "no-referrer", cache: "no-store" });
  const json = await r.json().catch(() => null);
  if (!r.ok) throw Object.assign(new Error((json && json.error) || `${url} answered ${r.status}`), { status: r.status });
  return json;
}

/** The person's account at the play bank. The bank knows whose it is. Each answer also sets the clock by the bank's. */
export class Account {
  constructor(bank, opened) { Object.assign(this, { bank, ...opened }); }
  static async open(bank, holder) { return new Account(bank, await call(new URL("account", bank), { method: "POST", body: { holder } })); }
  set now(ms) { this.ahead = ms - Date.now(); }
  /** The bank's time, in ms. It decides when an errand is over. */
  clock() { return Date.now() + this.ahead; }
  async look() { const { now, ...seen } = await call(new URL("account", this.bank), { token: this.token }); this.now = now; return seen; }
  ask(path, body) { return call(new URL(path, this.bank), { token: this.token, method: "POST", body }); }
}

/**
 * One errand, from the person's side. The person talks to the bank and to the agent, never to the shop. Every errand has
 * a new key, so two errands of one person have no name in common.
 */
export class Errand {
  constructor(parts) { Object.assign(this, parts); }

  /** Write the note, set the money aside at the bank, and hand the note to the agent. `orders` are for the demo's agent. */
  static async send({ account, agent, shop, limit, seconds: lasts, orders = {}, key }) {
    const { id, agent_key: agentKey, agent: name } = await call(new URL("errand", agent), { method: "POST", body: {} });
    const mine = key || await newKey();
    const now = Math.floor(account.clock() / 1000);
    const until = now + lasts;
    const note = await writeNote({ key: mine, agentKey, shop: shop.base, buy: shop.sells[0].url, until, now });
    await account.ask("errand", { note, limit });
    const errand = new Errand({ account, agent, id, name, key: mine, note, limit, until, shop });
    await errand.tell("go", { note, limit, ...orders });
    return errand;
  }
  tell(what, body = {}) { return call(new URL(`errand/${this.id}/${what}`, this.agent), { method: "POST", body }); }
  /** Seconds left, by the bank's clock. */
  left() { return this.until - this.account.clock() / 1000; }
  state() { return call(new URL(`errand/${this.id}`, this.agent)); }
  /** What the shop wrote down about this errand. The agent asks for it; the person does not go near the shop. */
  shopRecord() { return call(new URL(`errand/${this.id}/shop-record`, this.agent)); }

  /** Stop at the bank first, which ends the money and tells the shop. Then tell the agent, which may or may not listen. */
  async stop() {
    const told = await this.account.ask("errand/stop", { stop: await writeStop({ key: this.key, shop: this.shop.base, now: Math.floor(this.account.clock() / 1000) }) });
    await this.tell("stop").catch(() => null);
    return told;
  }

  /** Whether the shop's receipt is the shop's own and is for this errand. */
  async receiptHolds(receipt) {
    const claims = receipt && await opened(KINDS.receipt, receipt.signature, this.shop.pay_to);
    return Boolean(claims) && claims.payer === this.key.did && claims.resourceUrl === this.shop.sells[0].url && claims.network === PLAY.network ? claims : null;
  }
}
