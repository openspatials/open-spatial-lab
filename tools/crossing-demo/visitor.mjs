/*
 * The visitor's side of the crossing demo, in the browser and in Node: the page (page/page.mjs) and the check
 * (check.js) walk the same steps through it. What a visitor sends to a world is decided by web/wow-handshake.mjs.
 */

import { baseOf, checkCounterpart, checkVisit, enterWorld, keepKey, keyForVisit, pickMethod, presentation, readWorld } from "../../web/wow-handshake.mjs";
import { ANSWER, KEPT, brokenWords, compare, draft, ending, isAgreed, sameValue, servedProblem, signRecord } from "../../web/wow-terms.mjs";
import { VISITOR_METHODS, bytesToBase64Url, jwtHeader, signWith } from "../../web/signing/index.mjs";

/**
 * Ada, who never existed. B asks for three of these. It never asks for the last two, so they are never sent. Her avatar is
 * a file on her own side; Visit.enter() gives each world an address of its own for it. `refuses` and `agreements` are what
 * she says to a world with terms (web/wow-terms.mjs): the agreement is from the public MyTerms list.
 */
export const ADA = Object.freeze({
  pilot: "human",
  claims: Object.freeze({
    display_name: "Ada",
    avatar: "ada",
    preferences: Object.freeze({ preferred_height_m: 1.72, captions: true }),
    age: 36,
    home_address: "12 Example Street",
  }),
  refuses: Object.freeze(["adverts"]),
  agreements: Object.freeze(["https://customercommons.org/myterm/SD-BY/0.9/"]),
});

async function call(url, { token, method = "GET", body } = {}) {
  const r = await fetch(url, {
    method,
    headers: { Accept: "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
    referrerPolicy: "no-referrer",
    cache: "no-store",
  });
  const json = await r.json().catch(() => null);
  if (!r.ok) throw Object.assign(new Error((json && (json.error_description || json.error)) || `${url} answered ${r.status}`), { status: r.status, answer: json });
  return json;
}

const compact = (value) => bytesToBase64Url(new TextEncoder().encode(JSON.stringify(value)));

/** An address for the visitor's avatar that no other world is given (avatar.js). */
export const ownAddress = async (home, avatar) => (await call(new URL("avatar", home), { method: "POST", body: { avatar } })).uri;

/** What a world says before a visitor sends it anything: who it is, what it asks for, and which visits it takes. */
export async function askAtDoor(url) {
  const base = baseOf(url);
  const stated = await call(new URL("door/", base));
  const check = checkCounterpart(stated, base);
  if (!check.ok) throw new Error(check.reason);
  return stated;
}

const proofOf = (key, base, methods) => presentation({ values: {}, key, audience: base, pilot: ADA.pilot, methods });

/**
 * Clear the visitor's keys for one world: the next lasting visit there has a new ID. The world is told first, unless the
 * visitor does not want that, so that it drops them from its known visitors. A ban there stays. Returns the world's
 * answer, or null when it was not told. The keys go even when the world does not answer.
 */
export async function forgetMe(url, keys, { tell = true } = {}) {
  const base = baseOf(url);
  const tellOf = async (key) => call(new URL("door/forget", base), { method: "POST", body: await proofOf(key, base, [key.method]) }).catch(() => null);
  const answers = tell ? await Promise.all((await keys.all(base)).map(tellOf)) : [];
  await keys.forget(base);
  return answers.find((a) => a && a.was_known) || answers.find(Boolean) || null;
}

/** Stop, with the reason, when a world's terms leave no way in. */
function possible(terms, visitor) {
  const { answer, why } = compare(terms, visitor);
  if (answer === ANSWER.NO) throw new Error(`Not possible. ${why[0]}`);
}

/**
 * One visit to one world: a pass from its door, then what the visitor does there. `home` is the visitor's own side. A visit
 * is one-time unless the visitor asks for a lasting one, which needs `keys` (web/visit-keys.mjs).
 * `methods` are the signature methods this visitor uses, best first.
 */
export class Visit {
  constructor(base, pass, key, home) { this.base = base; this.token = pass.token; this.subject = pass.subject; this.knownSince = pass.known_since; this.remembered = pass.remembered; this.key = key; this.home = home; this.agreements = []; }

  /** A world's terms, read before anything is asked or sent. */
  static async terms(url) {
    const base = baseOf(url);
    const terms = await call(new URL("door/terms", base));
    const problem = servedProblem(terms, base);
    if (problem) throw new Error(`The terms of this world cannot be used: ${problem}.`);
    return terms;
  }

  static async begin(url, home, { visit = "one-time", keys, keyWith = keyForVisit, methods = VISITOR_METHODS, ask = askAtDoor } = {}) {
    const base = baseOf(url);
    const stated = await ask(base);
    const kind = checkVisit(stated.visits, visit);
    if (!kind.ok) throw new Error(kind.reason);
    const { method, reason } = pickMethod(stated, methods);
    if (!method) throw new Error(reason);
    const key = await keyWith(base, { visit, keys, method });
    const pass = await call(new URL("door/pass", base), { method: "POST", body: { visit, ...await proofOf(key, base, methods) } });
    await keepKey(base, { visit, keys, key });
    const begun = new Visit(base, pass, key, home);
    if (pass.terms) begun.terms = await Visit.terms(base);
    begun.methods = methods;
    return begun;
  }

  at(path) { return new URL(path, this.base).href; }
  read(path) { return call(this.at(path), { token: this.token }); }
  world() { return readWorld(this.base, { token: this.token }); }
  /** What the world asks for. After this, enter() sends nothing that was not in this answer, whatever the world asks later. */
  async asks() { this.shown = (await this.world()).claims; return this.shown; }

  /**
   * Join, sending only what the world asks for and the visitor has not kept back. At a world with terms the visitor also
   * signs what they agree to; when there is no way in, nothing is sent.
   */
  async enter(wallet, withhold = [], { enterWith = enterWorld, address = ownAddress } = {}) {
    if (this.terms) possible(this.terms, wallet);
    const held = { ...wallet.claims, avatar: { uri: await address(this.home, wallet.claims.avatar) } };
    const claims = this.shown ? Object.fromEntries(Object.entries(held).filter(([name]) => this.shown.some((c) => c.name === name))) : held;
    const agree = this.terms && (async (key) => this.sign(await draft(this.terms, wallet, { visitor: key.did })));
    this.entry = await enterWith(this.base, { wallet: { ...wallet, claims }, withhold, token: this.token, key: this.key, methods: this.methods, ...(agree ? { agree } : {}) });
    if (this.entry.refused) throw new Error(this.entry.refused);
    if (this.terms && this.entry.answer.user) await this.keep(this.entry.answer.agreement);
    this.record = this.entry.answer.record.split("/").pop();
    return this.entry;
  }

  leave() { return call(this.at(this.entry.answer.user), { token: this.token, method: "DELETE" }); }
  received() { return this.read(`door/received/${this.record}`); }

  /** The record signed by this visit's key, ready to send. It is remembered, to compare with what the world returns. */
  async sign(record) { this.sent = record; return { record, visitor_signature: await signRecord(record, this.key) }; }
  /** Keep what the world returned, if it is the record that was sent with both signatures. */
  async keep(agreement) {
    if (!await isAgreed(agreement, this.terms) || !sameValue(agreement.record, this.sent)) throw new Error("This world did not sign the record it was sent.");
    this.agreements.push(agreement);
    return agreement;
  }
  /** Say something else during the visit. Nothing is sent when the world's terms leave no way to stay. */
  async change(wallet) {
    possible(this.terms, wallet);
    const [last] = this.agreements.slice(-1);
    const { replaces } = await ending(last.record);
    return this.keep(await call(this.at("door/agreement"), { token: this.token, method: "POST", body: await this.sign(await draft(this.terms, wallet, { visitor: this.key.did, replaces })) }));
  }
  /** End the agreement. The visit ends with it. */
  async end() {
    const [last] = this.agreements.slice(-1);
    return this.keep(await call(this.at("door/agreement"), { token: this.token, method: "POST", body: await this.sign(await ending(last.record)) }));
  }
  /** Whether the world keeps the same records. Each side keeps the last KEPT. */
  async sameRecords() { return sameValue(await this.theirRecords(), this.agreements.slice(-KEPT)); }
  async theirRecords() { return (await this.read("door/agreement")).agreements; }
  /** Where the world breaks its word, in short sentences. Not while a change is on its way: the two would be compared crosswise. */
  async brokenWords(judge = brokenWords) {
    const [last] = this.agreements.slice(-1);
    return judge(last, this.terms, { things: await this.things(), theirs: (await this.theirRecords()).at(-1) });
  }
  log() { return this.read("door/log"); }

  /** The things in the world, and the ways out of it. */
  async things() {
    const { rootNodeID } = await this.read("wow/spatial/1");
    return (await this.read(`wow/spatial/1/node/${rootNodeID}`)).children;
  }
  async portals() {
    const { portals } = await this.world();
    return Promise.all(Array.from({ length: portals.portal_count }, (_, i) => this.read(`wow/portal/${i + 1}`)));
  }

  /**
   * Let an agent act for this visitor here. The world gives a ticket for it, and the visitor signs a note with the key of
   * their ID at this world. The agent can exchange the note for a token of its own. The note opens nothing by itself.
   */
  async allowAgent(agent, may) {
    const { ticket } = await call(this.at("door/agent"), { token: this.token, method: "POST", body: { agent, may } });
    return this.note(agent, ticket);
  }
  async note(agent, ticket) {
    const iat = Math.floor(Date.now() / 1000);
    const input = `${compact({ ...jwtHeader(this.key), typ: "JWT" })}.${compact({ iss: this.key.did, sub: this.key.did, aud: agent, jti: ticket, iat, exp: iat + 600 })}`;
    return `${input}.${bytesToBase64Url(await signWith(this.key, new TextEncoder().encode(input)))}`;
  }
  withdrawAgent() { return call(this.at("door/agent"), { token: this.token, method: "DELETE" }); }

  /** Demo only: play this world's moderator, and ban this visit's own ID for an hour. */
  banMe() { return call(this.at("door/ban-me"), { token: this.token, method: "POST", body: {} }); }
}

/** A world's event stream. The token is the first message, never part of the address. */
export function watch(base, token, { onEvent = () => {}, onClose = () => {} } = {}) {
  const url = new URL("events", base);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(url.href);
  socket.addEventListener("open", () => socket.send(JSON.stringify({ type: "auth", token })));
  socket.addEventListener("message", (m) => onEvent(JSON.parse(m.data)));
  socket.addEventListener("close", (e) => onClose({ code: e.code, reason: e.reason, at: Date.now() }));
  return socket;
}

/** The agent's own process, asked to run an errand and to try things. */
export class Agent {
  constructor(base) { this.base = base; }
  /** The agent's ID at one world. It has another at every world. */
  async idAt(world) { return (await call(new URL(`about?world=${encodeURIComponent(baseOf(world))}`, this.base))).id; }
  async send(note, visitor) { this.run = await call(new URL("errand", this.base), { method: "POST", body: { note, visitor } }); return this.run; }
  try(what) { return call(new URL(`errand/${this.run.id}/${what}`, this.base), { method: "POST", body: {} }); }
  state() { return call(new URL(`errand/${this.run.id}`, this.base)); }
}
