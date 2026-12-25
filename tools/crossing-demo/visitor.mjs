/*
 * The visitor's side of the crossing demo, in the browser and in Node: the page (page/page.mjs) and the check
 * (check.js) walk the same steps through it. What a visitor sends to a world is decided by web/wow-handshake.mjs.
 */

import { baseOf, enterWorld, readWorld } from "../../web/wow-handshake.mjs";
import { bytesToBase64Url, bytesToHex, generateKeyPair, publicKeyToDidKey, signBytes } from "../../web/signing/index.mjs";

/**
 * Ada, who never existed. B asks for four of these. It never asks for the last two, so they are never sent. Her avatar is
 * a file on her own side; Visit.enter() gives each world an address of its own for it.
 */
export const ADA = Object.freeze({
  pilot: "human",
  claims: Object.freeze({
    display_name: "Ada",
    avatar: "ada",
    preferences: Object.freeze({ preferred_height_m: 1.72, captions: true }),
    no_adverts: true,
    age: 36,
    home_address: "12 Example Street",
  }),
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
  if (!r.ok) throw Object.assign(new Error((json && (json.error_description || json.error)) || `${url} answered ${r.status}`), { status: r.status });
  return json;
}

const compact = (value) => bytesToBase64Url(new TextEncoder().encode(JSON.stringify(value)));

/** An address for the visitor's avatar that no other world is given (avatar.js). */
export const ownAddress = async (home, avatar) => (await call(new URL("avatar", home), { method: "POST", body: { avatar } })).uri;

/** One visit to one world: a pass from its door, then what the visitor does there. `home` is the visitor's own side. */
export class Visit {
  constructor(base, pass, home) { this.base = baseOf(base); this.token = pass.token; this.subject = pass.subject; this.home = home; }

  static async begin(url, home) {
    const base = baseOf(url);
    return new Visit(base, await call(new URL("door/pass", base), { method: "POST", body: {} }), home);
  }

  at(path) { return new URL(path, this.base).href; }
  read(path) { return call(this.at(path), { token: this.token }); }
  world() { return readWorld(this.base, { token: this.token }); }

  /** Join, sending only what the world asks for and the visitor has not kept back. */
  async enter(wallet, withhold = [], { enterWith = enterWorld, address = ownAddress } = {}) {
    const claims = { ...wallet.claims, avatar: { uri: await address(this.home, wallet.claims.avatar) } };
    this.entry = await enterWith(this.base, { wallet: { ...wallet, claims }, withhold, token: this.token });
    if (this.entry.refused) throw new Error(this.entry.refused);
    this.record = this.entry.answer.record.split("/").pop();
    return this.entry;
  }

  leave() { return call(this.at(this.entry.answer.user), { token: this.token, method: "DELETE" }); }
  received() { return this.read(`door/received/${this.record}`); }
  adverts() { return this.read(`door/adverts/${this.record}`); }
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
   * Let an agent act for this visitor here. The visitor makes a key for this world, gives the world its public half,
   * and signs a note the agent can exchange for a token of its own. The note opens nothing by itself.
   */
  async allowAgent(agent, may) {
    const pair = await generateKeyPair();
    await call(this.at("door/agent"), { token: this.token, method: "POST", body: { key: bytesToHex(pair.rawPublicKey), agent, may } });
    const iat = Math.floor(Date.now() / 1000);
    const input = `${compact({ alg: "EdDSA", typ: "JWT" })}.${compact({ iss: publicKeyToDidKey(pair.rawPublicKey), sub: this.subject, aud: agent, iat, exp: iat + 600 })}`;
    return `${input}.${bytesToBase64Url(await signBytes(new TextEncoder().encode(input), pair.privateKey))}`;
  }
  withdrawAgent() { return call(this.at("door/agent"), { token: this.token, method: "DELETE" }); }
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
  about() { return call(new URL("about", this.base)); }
  async send(note, visitor) { this.run = await call(new URL("errand", this.base), { method: "POST", body: { note, visitor } }); return this.run; }
  try(what) { return call(new URL(`errand/${this.run.id}/${what}`, this.base), { method: "POST", body: {} }); }
  state() { return call(new URL(`errand/${this.run.id}`, this.base)); }
}
