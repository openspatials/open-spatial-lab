/*
 * The page of the place directory. The list comes from /places.json. What is in a world and what it asks for come from
 * the world itself, read when a visitor opens the place. Walking in uses the Lab's own crossing (wow-portal.mjs) and,
 * when the world asks for something, the Lab's own handshake (wow-handshake.mjs): the world gets what the visitor chose
 * to give, and nothing before the visitor presses Walk in.
 */

import { crossPortal, REFUSAL } from "../wow-portal.mjs";
import { askedOf, checkCounterpart, enterWorld, readWorld } from "../wow-handshake.mjs";
import { pagePilot } from "../wow-handshake-mount.mjs";

const AGAIN_MS = 5000;
const TIMEOUT_MS = 10000;
const MOST_THINGS = 30;
const MOST_ASKED = 8;
const MOST_BYTES = 300_000;
const SVG = "http://www.w3.org/2000/svg";
const MAP_TOP = 8; // degrees left out at the top, so that the map shows 82 N to 46 S
const MAP_TALL = 128;

const $ = (id) => document.getElementById(id);
const visitor = { name: "", language: false };
let list = { hosts: [], places: [] };
let chosen = null;
const rows = new Map();

function make(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (name in node) node[name] = value;
    else node.setAttribute(name, value);
  }
  node.append(...children.filter((child) => child !== null));
  return node;
}
const fold = (text) => text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
const short = (value) => String(value ?? "").slice(0, 200);
const listOf = (names) => new Intl.ListFormat("en").format(names);
const timed = (url, init = {}) => fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS), credentials: "omit", referrerPolicy: "no-referrer" });

/** The same, for what a world says about itself: a world that answers without end does not fill this page. */
async function limited(url, init) {
  const response = await timed(url, init);
  const chunks = [];
  let size = 0;
  if (response.body) {
    const reader = response.body.getReader();
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
      size += part.value.length;
      if (size > MOST_BYTES) { await reader.cancel(); throw new Error("the answer is too long"); }
      chunks.push(part.value);
    }
  }
  return new Response(chunks.length ? new Blob(chunks) : null, { status: response.status, headers: response.headers });
}

function when(iso) {
  const at = new Date(iso ?? NaN);
  if (Number.isNaN(at.getTime())) return null;
  const today = at.toDateString() === new Date().toDateString();
  return today ? `today at ${at.toLocaleTimeString("en", { hour: "numeric", minute: "2-digit" })}` : `on ${at.toLocaleDateString("en", { day: "numeric", month: "long", year: "numeric" })}`;
}

/** What a host that is not open says about the place, in a sentence or two. */
export function closedSentence(claim) {
  const at = when(claim.on);
  if (claim.state === "offline") return `${claim.host} is not answering. It was last seen ${when(claim.last_seen) ?? "some time ago"}.`;
  if (claim.state === "withdrawn") return `${claim.host} closed this place${at ? ` ${at}` : ""}.${claim.why ? ` ${claim.unlisted ? claim.why : `It says: “${claim.why}”`}` : ""}`;
  if (claim.state === "moved") {
    if (claim.confirmed) return `It moved from ${claim.host} to ${claim.to_host}${at ? ` ${at}` : ""}.`;
    if (claim.to_host) return `${claim.host} says that it moved to ${claim.to_host}, but ${claim.to_host} does not list it.`;
    return `${claim.host} says that it moved to a host that is not in this list${claim.to ? `: ${claim.to}` : ""}.`;
  }
  return `This entry from ${claim.host} is not confirmed. ${claim.why}`;
}

function chipOf(place) {
  if (place.state === "offline") return "Offline";
  if (place.state === "moved") return "Moved";
  if (place.state === "withdrawn") return "Closed";
  if (place.state === "unconfirmed") return "Not confirmed";
  return place.claims.some((claim) => claim.state === "moved" && claim.confirmed) ? "Moved" : null;
}

const NEEDS = { display_name: "your name", preferences: "your language", avatar: "your avatar", age: "your age", no_adverts: "whether you want no adverts", body: "your body's measures", items: "what you carry" };
const needs = (name) => NEEDS[name] ?? short(name).replaceAll("_", " ");

function askRow({ name, required }) {
  const extra = required ? " (needed)" : " (your choice)";
  if (name === "display_name") {
    const input = make("input", { type: "text", value: visitor.name, maxLength: 60, autocomplete: "off", required, oninput: () => { visitor.name = input.value; } });
    return make("li", { className: "ask" }, make("label", {}, make("span", { textContent: `Your name${extra}` }), input));
  }
  if (name === "preferences") {
    const input = make("input", { type: "checkbox", checked: visitor.language, onchange: () => { visitor.language = input.checked; } });
    return make("li", { className: "ask" }, make("label", { className: "tick" }, input, make("span", { textContent: `Your language${extra}` })));
  }
  return make("li", { className: "ask", textContent: `${needs(name).replace(/^./, (c) => c.toUpperCase())}${extra}. This page cannot give it.` });
}

/** What the visitor gives to this world: only what its card asked for, whatever the world asks a moment later. */
const held = (asked) => Object.fromEntries(Object.entries({
  ...(visitor.name.trim() ? { display_name: visitor.name.trim() } : {}),
  ...(visitor.language ? { preferences: { language: navigator.language || "en" } } : {}),
}).filter(([name]) => asked.some((c) => c.name === name)));

/** Why the way is not open, for a person. */
function refusalOf({ reason }, host) {
  if (reason.startsWith(REFUSAL.NO_ARRIVAL)) return `${host} has no such place to arrive at. You are still here.`;
  if (reason.includes("HTTP 410")) return `${host} has just closed this place. You are still here.`;
  return `${host} did not answer. You are still here.`;
}

/** Check that the way is open, give the world what the visitor chose, and go. Returns a sentence when the visitor stays. */
async function walkIn(claim, asked) {
  const options = { fetch: timed };
  for (const destination of [claim.world, claim.enter]) {
    const checked = await crossPortal({ destination }, options);
    if (!checked.crossed) return refusalOf(checked, claim.host);
  }
  if (asked.length) {
    const joined = await enterWorld(claim.world, { wallet: { claims: held(asked), pilot: pagePilot() }, fetch: timed });
    if (joined.refused) return "This world gives another address as its own. Nothing was sent, and you are still here.";
    const { outcome, not_satisfied: missing = [], user } = joined.answer ?? {};
    if (outcome === "deny") {
      const needed = missing.filter((c) => c.required).map((c) => needs(c.name));
      return needed.length ? `This world needs ${listOf(needed)}. You are still here.` : "This world said no. You are still here.";
    }
    if (outcome !== "proceed" && outcome !== "proceed-in-part") return "This world gave no clear answer. You are still here.";
    // The 3D view makes a visitor of its own on arrival. End this one, or the world counts the person twice.
    if (typeof user === "string") await timed(new URL(user, claim.world), { method: "DELETE" }).catch(() => {});
  }
  location.assign(claim.enter);
  return null;
}

/** Fill a claim's card from its world. */
async function readClaim(claim, place, card) {
  const [world, contents] = await Promise.all([
    readWorld(claim.world, { fetch: limited }),
    limited(claim.contents).then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); }),
  ]);
  const sound = checkCounterpart(world, claim.world);
  if (!sound.ok) throw new Error(sound.reason);
  const asked = askedOf(world);
  if (asked.length > MOST_ASKED) throw new Error("it asks for too much");
  const things = (Array.isArray(contents.objects) ? contents.objects : []).filter((thing) => thing?.name).slice(0, MOST_THINGS);
  const answer = make("p", { className: "answer", role: "alert" });
  const walk = make("button", { type: "button", className: "walk", textContent: "Walk in", "aria-label": `Walk in to ${place.name}, ${claim.host}` });
  walk.addEventListener("click", async () => {
    if (walk.getAttribute("aria-disabled") === "true") return;
    walk.setAttribute("aria-disabled", "true");
    answer.textContent = "";
    const stay = await walkIn(claim, asked).catch(() => "The world stopped answering. You are still here.");
    if (stay === null) return;
    walk.removeAttribute("aria-disabled");
    answer.textContent = stay;
  });
  const { lat, lon, h } = place.position;
  const facts = [["Place ID", place.id], ["Name on the map", place.map_name], ["Position", `${lat}, ${lon}`], ["Height", `${h} m`], ["Host address", claim.host_url], ["Signed by the host", claim.record?.signature ? "Yes" : "No"], ["Owner checked", "No"]];
  card.append(
    make("div", { className: "two" },
      make("div", {}, make("h4", { textContent: "In this world" }), things.length
        ? make("ul", {}, ...things.map((thing) => make("li", {}, short(thing.name), thing.state ? make("span", { className: "state", textContent: `: ${short(thing.state).toLowerCase()}` }) : null)))
        : make("p", { textContent: "Nothing is listed." })),
      make("div", {}, make("h4", { textContent: "It asks for" }), asked.length
        ? make("ul", {}, ...asked.map(askRow)) : make("p", { textContent: "Nothing." }))),
    make("div", { className: "go" }, walk, make("p", { textContent: matchMedia("(any-pointer: coarse) and (not (any-pointer: fine))").matches ? "You need a keyboard to walk." : "Then hold W to walk through the ring." }),
    make("details", {}, make("summary", { textContent: "?", "aria-label": `Facts about ${place.name}, ${claim.host}` }),
      make("dl", {}, ...facts.flatMap(([term, value]) => [make("dt", { textContent: term }), make("dd", { textContent: value })]))), answer),
  );
}

function claimCard(claim, place) {
  if (claim.state !== "open") return make("section", { className: "claim closed" }, make("p", { textContent: closedSentence(claim) }));
  const card = make("section", { className: "claim", "aria-busy": "true", "aria-label": claim.host }, make("h3", { textContent: claim.host }));
  const wait = make("p", { textContent: "Asking the world", role: "status" });
  card.append(wait);
  readClaim(claim, place, card).catch((error) => {
    card.classList.add("closed");
    card.dataset.why = String(error?.message ?? error);
    const again = make("button", { type: "button", className: "walk", textContent: "Try again", onclick: () => { const next = claimCard(claim, place); card.replaceWith(next); next.tabIndex = -1; next.focus(); } });
    card.append(make("p", { textContent: "This world is not answering now." }), make("div", {}, again));
  }).finally(() => { wait.remove(); card.removeAttribute("aria-busy"); });
  return card;
}

const signature = (place) => JSON.stringify(place, (name, value) => (name === "record" || (name === "last_seen" && place.state === "open") ? undefined : value));
const keyOf = (place) => place.key;

function fillMore(row) {
  const { place } = row;
  const running = place.claimed_by.length;
  const inside = row.inner.contains(document.activeElement);
  row.inner.replaceChildren(
    ...(running > 1 ? [make("p", { textContent: `${listOf(place.claimed_by)} ${running === 2 ? "both" : "all"} say that they run this place. None has shown that it is theirs.` })] : []),
    ...place.claims.map((claim) => claimCard(claim, place)),
  );
  if (inside) row.head.focus({ preventScroll: true }); // the button they stood on is gone: they go on from the name of the place
}

function openRow(row, open) {
  row.head.setAttribute("aria-expanded", String(open));
  row.node.classList.toggle("chosen", open);
  if (open) { row.more.hidden = false; fillMore(row); requestAnimationFrame(() => row.more.classList.add("grown")); }
  else { row.more.classList.remove("grown"); row.more.hidden = true; row.inner.replaceChildren(); }
}

function choose(key, { scroll = false } = {}) {
  if (rows.has(chosen)) openRow(rows.get(chosen), false);
  chosen = chosen === key && !scroll ? null : key;
  if (chosen === null) return drawMap();
  const row = rows.get(chosen);
  openRow(row, true);
  if (!scroll && matchMedia("(max-width: 38rem)").matches) row.node.scrollIntoView({ block: "start" });
  if (scroll) { row.head.focus({ preventScroll: true }); row.node.scrollIntoView({ block: "center" }); }
  return drawMap();
}

function makeRow(key) {
  const id = `more-${rows.size + 1}`;
  const head = make("button", { type: "button", className: "head", "aria-expanded": "false", "aria-controls": id, onclick: () => choose(key) });
  const inner = make("div", { className: "inner" });
  const more = make("div", { className: "more", id, hidden: true }, make("div", {}, inner));
  return { node: make("li", { className: "place" }, make("h2", {}, head), more), head, more, inner, place: null, said: null };
}

function drawRows() {
  for (const place of list.places) {
    const key = keyOf(place);
    if (!rows.has(key)) rows.set(key, makeRow(key));
    const row = rows.get(key);
    const said = signature(place);
    if (row.said === said) continue;
    Object.assign(row, { place, said });
    const chip = chipOf(place);
    row.head.replaceChildren(
      make("span", { className: "name" }, place.name, make("span", { className: "city", textContent: place.city ?? "" })),
      make("span", { className: "by", textContent: listOf((place.claimed_by.length ? place.claimed_by : place.claims.map((c) => c.host))) }),
      ...(chip ? [make("span", { className: "chip", textContent: chip })] : []),
    );
    if (chosen === key) fillMore(row);
  }
  const now = new Set(list.places.map(keyOf));
  for (const [key, row] of rows) if (!now.has(key)) { row.node.remove(); rows.delete(key); if (chosen === key) chosen = null; }
}

const shown = ({ name, city, id, claims }) => fold(`${name} ${city} ${id} ${claims.map((c) => c.host).join(" ")}`).includes(fold($("search").value.trim()));

function filterRows() {
  const visible = list.places.filter(shown).map((place) => rows.get(keyOf(place)).node);
  const current = [...$("places").children];
  if (visible.length !== current.length || visible.some((node, i) => node !== current[i])) {
    const focused = document.activeElement;
    $("places").replaceChildren(...visible);
    if (focused?.isConnected && focused !== document.activeElement) focused.focus({ preventScroll: true });
  }
  const down = list.hosts.filter((h) => h.state === "offline").map((h) => h.name);
  const doubted = list.hosts.filter((h) => h.state === "unconfirmed").map((h) => h.name);
  const text = `${visible.length === 0 ? "No place matches" : visible.length === 1 ? "1 place" : `${visible.length} places`}${down.length ? `. ${listOf(down)} ${down.length === 1 ? "is" : "are"} offline` : ""}${doubted.length ? `. The list from ${listOf(doubted)} is not confirmed` : ""}`;
  if ($("count").textContent !== text) $("count").textContent = text;
  drawMap();
}

let dots = null;
function drawMap() {
  if (!dots) return;
  dots.replaceChildren(...list.places.filter((p) => p.position).map((place) => {
    const dot = document.createElementNS(SVG, "circle");
    const key = keyOf(place);
    dot.setAttribute("cx", place.position.lon + 180);
    dot.setAttribute("cy", 90 - place.position.lat);
    dot.setAttribute("r", key === chosen ? 3.2 : 2);
    dot.setAttribute("class", ["dot", place.state === "open" ? "" : "off", shown(place) ? "" : "out", key === chosen ? "chosen" : ""].join(" "));
    dot.addEventListener("click", () => choose(key, { scroll: true }));
    return dot;
  }));
  dots.append(...dots.querySelectorAll(".chosen"));
}

async function startMap() {
  const text = await (await fetch("/places/land.svg")).text();
  const land = new DOMParser().parseFromString(text, "image/svg+xml").querySelector("path");
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", `0 ${MAP_TOP} 360 ${MAP_TALL}`);
  land.setAttribute("class", "land");
  dots = document.createElementNS(SVG, "g");
  svg.append(document.importNode(land, true), dots);
  $("map").append(svg);
  drawMap();
}

async function refresh() {
  try {
    const response = await fetch("/places.json", { signal: AbortSignal.timeout(2 * TIMEOUT_MS) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    list = await response.json();
  } catch {
    $("count").textContent = "The list is not answering. Trying again.";
    return;
  }
  drawRows();
  filterRows();
  document.body.dataset.ready = "true";
}

$("find").addEventListener("submit", (event) => event.preventDefault());
$("search").addEventListener("input", filterRows);
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || chosen === null || event.target === $("search")) return;
  const { head } = rows.get(chosen);
  choose(chosen);
  head.focus();
});
// Coming back with the browser's Back button shows the page as it was left, with the button still busy.
addEventListener("pageshow", (event) => { if (event.persisted && rows.has(chosen)) fillMore(rows.get(chosen)); });

startMap().catch(() => $("map").remove());
(async function keepFresh() {
  if (!document.hidden) await refresh();
  setTimeout(keepFresh, AGAIN_MS);
})();
