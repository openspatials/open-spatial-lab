// The checks of the place directory. Run in the Lab's code folder:
//   node tools/places/check.mjs [--port 27970] [--only list,agent] [--pictures <folder>]
//   node tools/places/check.mjs --plant [--only F1,F2]     each planted fault must turn its own check red
// It starts the directory and three hosts on six ports from --port, and stops them. A headless Chrome for Testing is
// used (tools/find-browser.mjs), or the one that BROWSER_PATH names. ANGLE picks its graphics (default swiftshader).
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readHost, asOffline, changedEntries, dropped, placeList, placeIdOf, recall } from "../../web/places/place-list.mjs";
import { newKey, readSigned, signList } from "../../web/places/signed-list.mjs";
import { crossPortal } from "../../web/wow-portal.mjs";
import { askedOf, enterWorld, readWorld } from "../../web/wow-handshake.mjs";

const CODE = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const flag = (name) => { const at = process.argv.indexOf(`--${name}`); return at < 0 ? null : process.argv[at + 1] ?? ""; };
const PORT = Number(flag("port") || process.env.OSL_PLACES_PORT) || 27970;
const ONLY = (flag("only") || "").split(",").filter(Boolean);
const PICTURES = flag("pictures");
/** Open lines that one address may have here; the hosts take it from the environment, as the page server does. */
const LINES = 60;
process.env.OSL_MAX_LINES_PER_ADDRESS = String(LINES);
const at = (index, path = "") => `http://127.0.0.1:${PORT + index}/${path}`;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const json = async (url, init) => { const r = await fetch(url, init); assert.equal(r.status, 200, `${url} answered ${r.status}`); return r.json(); };
const file = (name) => JSON.parse(readFileSync(join(CODE, "tools", "places", name), "utf8"));
const MOUNTED = 600000; // a first 3D page on a very busy machine; the waits end as soon as the page is ready

async function until(what, test, ms = 120000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await test();
    if (value) return value;
    if (Date.now() > end) throw new Error(`not in ${ms / 1000} s: ${what}`);
    await sleep(150);
  }
}

/**
 * Press the way in and follow it to the next page. On a busy machine a world may answer too late; then the page says so and
 * keeps the visitor, who presses again. Any other answer is a refusal and ends the check with its words.
 */
async function goIn(page, press) {
  for (let tries = 1; ; tries += 1) {
    const stop = new AbortController();
    const left = page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: MOUNTED, signal: stop.signal }).then(() => null);
    left.catch(() => {});
    try {
      await press(); // it clears the answer to the press before
      const kept = page.waitForFunction(() => document.querySelector(".claim .answer")?.textContent || null, { timeout: MOUNTED, signal: stop.signal }).then((said) => said.jsonValue());
      const said = await Promise.race([left, kept.catch(() => left)]);
      if (said === null) return;
      if (tries === 3 || !/answer/.test(said)) throw new Error(`the page keeps the visitor: ${said}`);
    } finally { stop.abort(); }
  }
}

/* ---- the conclusions, with no network ---- */
const known = file("known-ids.json");
const HOSTS = [{ name: "North host", url: "http://north.test/" }, { name: "South host", url: "http://south.test/" }];
const ON = "2026-12-24T00:00:00.000Z";
function recordOf(name, change = (r) => r) {
  const all = ["north", "south", "ocean"].flatMap((h) => file(`hosts/${h}.json`).places);
  const { key, kit, asks, listed, ...place } = structuredClone(all.find((p) => p.name === name));
  return change({ ...place, world: `w/${key}/`, enter: "w/hall/#join=node.1" });
}
const heard = (index, ...records) => readHost({ places: records }, { ...HOSTS[index], last_seen: ON }, known);
const withId = (id) => (r) => { placeIdOf(r).id = id; return r; };

const CHECKS = {
  async rules() {
    const eiffel = recordOf("Eiffel Tower");
    const british = placeIdOf(recordOf("British Museum")).id;
    for (const [what, change, why] of [
      ["an invented ID", withId("11111111-1111-4111-8111-111111111111"), /not in our public place data/],
      ["the ID of another place", withId(british), /belongs to British Museum/],
      ["a broken ID", withId("eiffel-tower"), /not valid/],
      ["another licence", (r) => ({ ...r, licence: { data: "all rights reserved" } }), /licence/],
      ["a world on another host", (r) => ({ ...r, world: "http://elsewhere.test/w/x/" }), /not on its own host/],
      ["a script address", (r) => ({ ...r, enter: "javascript:alert(1)" }), /not on its own host/],
      ["a position far away", (r) => { r.anchor.geoPose.position.lat += 1; return r; }, /belongs to Eiffel Tower/],
    ]) {
      const list = placeList([...heard(0, recordOf("British Museum")), ...heard(1, recordOf("Eiffel Tower", change))], HOSTS);
      const bad = list.find((p) => p.name === "Eiffel Tower");
      assert.equal(bad?.state, "unconfirmed", `${what}: is not marked`);
      assert.match(bad.claims[0].why, why, what);
      assert.equal(bad.claims[0].enter, undefined, `${what}: still has a way in`);
      assert.deepEqual(list.find((p) => p.name === "British Museum").claimed_by, ["North host"], `${what}: joined another place`);
    }
    const twice = placeList(heard(1, eiffel, recordOf("Eiffel Tower")), HOSTS);
    assert.deepEqual(twice.map((p) => p.state), ["open", "unconfirmed"], "one host cannot claim a place twice");
    const moved = (to) => recordOf("Eiffel Tower", (r) => ({ ...r, moved: { on: ON, to } }));
    const claimsAfter = (...entries) => placeList(entries.flat(), HOSTS)[0].claims.find((c) => c.state === "moved");
    const left = (to) => recall(heard(1, eiffel), heard(1, moved(to)));
    assert.equal(claimsAfter(left(HOSTS[0].url), heard(0, eiffel)).confirmed, true);
    assert.equal(claimsAfter(heard(1, moved(HOSTS[0].url)), heard(0, eiffel)), undefined, "a host that never ran a place marks it as moved");
    assert.equal(claimsAfter(left(HOSTS[0].url)).confirmed, false, "a move that the new host does not confirm counts as confirmed");
    assert.equal(claimsAfter(left("http://elsewhere.test/ call 555"), heard(0, eiffel)).confirmed, false);
    // A host's own words: not in the name, town or position of a place, few, short and last.
    const [plainPlace] = placeList(heard(1, recordOf("Eiffel Tower", (r) => { r.locality = "OFFICIAL"; r.anchor.geoPose.position.h = 9e9; return r; })), HOSTS);
    assert.deepEqual([plainPlace.city, plainPlace.position.h], ["Paris", 80], "a host writes the town or the height of a place");
    const flood = placeList([...heard(1, ...Array.from({ length: 40 }, (_, i) => recordOf("Louvre", (r) => ({ ...r, name: `AAA ${i}` })))), ...heard(0, eiffel)], HOSTS);
    assert.deepEqual([flood.length, flood[0].name], [6, "Eiffel Tower"], "a host fills the list with its own words");
    const [{ claims: [spoken] }] = placeList(heard(1, recordOf("Louvre", (r) => ({ ...r, withdrawn: { on: ON, why: `\u202Eabc${"x".repeat(150)}` } }))), HOSTS);
    assert.ok(!/\u202E/.test(spoken.why) && spoken.why.length <= 160, "a host turns the text of the page around");
    const before = heard(1, eiffel, recordOf("Louvre"));
    const gone = dropped(before, heard(1, eiffel), ON);
    assert.deepEqual(gone.map((e) => [e.place.name, e.claim.state]), [["Louvre", "withdrawn"]], "a place that a host drops without a word disappears");
    const changed = recall(before, changedEntries([placeIdOf(recordOf("Louvre")).id], { ...HOSTS[1], last_seen: ON }, known));
    assert.deepEqual(dropped(changed, heard(1, eiffel), ON).map((e) => [e.place.name, e.claim.state]), [["Louvre", "withdrawn"]], "a place dropped after its record was changed on the way disappears");
    assert.ok(asOffline(before).every((e) => e.claim.state === "offline" && !e.claim.enter), "an offline host still offers a way in");
  },

  async signed() {
    const [host, other] = await Promise.all(HOSTS.map(async (h) => ({ url: h.url, key: await newKey() })));
    const places = [recordOf("Eiffel Tower"), recordOf("Louvre")];
    const make = (at, by = host) => signList({ host: {}, places }, { url: host.url, key: by.key, ...(at && { at }) });
    const read = (answer, more) => readSigned(answer, { url: host.url, key: host.key.did }, more);
    const good = await read(await make());
    assert.deepEqual([good.ok, good.places.length, good.changed], [true, 2, []]);
    const louvre = placeIdOf(places[1]).id;
    const altered = async (change) => { const answer = structuredClone(await make()); change(answer); return read(answer); };
    for (const [what, change] of [
      ["changed", (a) => { a.places[1].world = a.places[0].world; }], ["left out", (a) => { a.places.pop(); }],
      ["given another ID", (a) => { placeIdOf(a.places[1]).id = placeIdOf(places[0]).id; }], ["without its signature", (a) => { delete a.places[1].signature; }],
    ]) { const got = await altered(change); assert.deepEqual([got.ok, got.places.length, got.changed], [true, 1, [louvre]], `a record ${what} on the way is believed`); }
    assert.equal((await altered((a) => { a.places.push(a.places[0]); })).places.length, 2, "a record sent twice counts twice");
    // A record of any depth or length would be handed on to every reader of the directory.
    const deep = JSON.parse(`${"[".repeat(2500)}${"]".repeat(2500)}`);
    const swollen = await read(await signList({ host: {}, places: [places[0], { ...places[1], x: [deep, "x".repeat(6000)] }] }, { url: host.url, key: host.key }));
    assert.deepEqual([swollen.ok, swollen.places.length, swollen.changed], [true, 1, [louvre]], "a record of any size is handed on");
    for (const [what, answer, more] of [
      ["not signed", (({ list, ...rest }) => rest)(await make())], ["signed by another host", await make(null, other)],
      ["with a digest changed", (() => { const a = structuredClone(good); return { places: a.places, list: { records: [] } }; })()],
      ["an hour old", await make(new Date(Date.now() - 3600000).toISOString())], ["older than the last one", await make(new Date(Date.now() - 5000).toISOString()), { after: new Date().toISOString() }],
      ["from the future", await make(new Date(Date.now() + 3600000).toISOString())],
    ]) { const got = await read(answer, more); assert.deepEqual([got.ok, got.places], [false, []], `a list ${what} is believed`); assert.ok(got.why); }
  },

  async altered({ page, press }) {
    await page.reopen();
    await page.open("Louvre");
    await press("alter");
    try {
      await page.chip("Louvre", "Not confirmed");
      await until("the way in is gone", async () => !(await page.$(".walk")));
      assert.match(await page.text(".claim"), /This entry from South host is not confirmed\. Its record was changed on the way/);
      const { places, hosts } = await json(at(0, "places.json"));
      assert.equal(places.find((p) => p.name === "Louvre").claims[0].enter, undefined, "the changed record still has a way in");
      assert.equal(places.filter((p) => p.state === "open").length, 19, "one changed record closes other places");
      // An agent can check a record by itself, with the host's key.
      const eiffel = places.find((p) => p.name === "Eiffel Tower").claims[0].record;
      const { verifyManifestProfileA } = await import("../../web/signing/index.mjs");
      const { key } = hosts.find((h) => h.name === "South host");
      assert.equal((await verifyManifestProfileA(eiffel, { didOrKey: key })).ok, true);
      assert.equal((await verifyManifestProfileA({ ...eiffel, name: "Louvre" }, { didOrKey: key })).ok, false);
      await page.picture("record-changed");
    } finally { await press("alter"); }
    await page.chip("Louvre", null);
  },

  async loops() {
    // Addresses that the Lab's page server would send on to this same port, for ever.
    for (const path of ["/wow/world", "/placement", "/api/x/wow/world", "//x/wow/world", "/w/./louvre/wow/world", "/w/hall/api/louvre/wow/world", "/w/%6couvre/wow/world"]) {
      const status = await new Promise((done, fail) => { const r = httpRequest({ host: "127.0.0.1", port: PORT + 2, path, timeout: 30000 }, (response) => { response.resume(); done(response.statusCode); }); r.once("timeout", () => { r.destroy(); fail(new Error(`${path} never answers`)); }); r.once("error", fail); r.end(); });
      assert.ok([200, 400, 404].includes(status), `${path} answered ${status}`);
    }
  },

  async lines() {
    // The worlds of a host answer on its own port; its open lines have the limits of the Lab's page server.
    const tried = await Promise.all(Array.from({ length: LINES + 15 }, () => new Promise((done) => {
      const socket = new WebSocket(at(1, "w/hall/events").replace("http", "ws"));
      socket.onopen = () => done({ socket, open: true });
      socket.onerror = () => done({ socket, open: false });
    })));
    const open = tried.filter((one) => one.open).length;
    for (const { socket } of tried) socket.close();
    assert.ok(open <= LINES && open > 0, `one address has ${open} open lines where ${LINES} are allowed`);
  },

  async slow() {
    // One host that answers, and one that accepts a call and then says nothing.
    const { createDirectory } = createRequire(import.meta.url)("./directory.js");
    const { createServer } = await import("node:http");
    let silent = false;
    const listen = (name, mute) => new Promise((done) => { const server = createServer(async (request, response) => { if (!(mute && silent)) response.end(JSON.stringify(await signList({ host: {}, places: [recordOf(name)] }, { url: server.url, key: server.key }))); }).listen(0, "127.0.0.1", async () => { server.key = await newKey(); server.url = `http://127.0.0.1:${server.address().port}/`; done(server); }); });
    const servers = [await listen("Louvre", false), await listen("Eiffel Tower", true)];
    try {
      const hosts = servers.map((server, i) => ({ name: HOSTS[i].name, url: server.url, key: server.key.did }));
      const directory = await createDirectory({ hosts, timeoutMs: 5000, freshMs: 0, patienceMs: 60000 });
      const states = async () => (await directory.current()).places.map((p) => `${p.name}: ${p.state}`);
      assert.deepEqual(await states(), ["Eiffel Tower: open", "Louvre: open"]);
      silent = true;
      assert.deepEqual(await states(), ["Eiffel Tower: open", "Louvre: open"], "one slow answer makes a host offline");
      assert.deepEqual(await states(), ["Eiffel Tower: offline", "Louvre: open"], "a host that never answers stays open");
      const hasty = await createDirectory({ hosts, timeoutMs: 5000, freshMs: 0, patienceMs: 100 });
      await hasty.current();
      const asked = Date.now();
      await hasty.current();
      assert.ok(Date.now() - asked < 4000, "one slow host makes everybody wait");
      silent = false;
      assert.deepEqual(await states(), ["Eiffel Tower: open", "Louvre: open"]);
    } finally { for (const server of servers) { server.closeAllConnections(); server.close(); } }
  },

  async list({ page }) {
    await page.reopen();
    const expected = ["north", "south", "ocean"].flatMap((h) => { const { host, places } = file(`hosts/${h}.json`); return places.filter((p) => p.listed !== false).map((p) => `${p.name} | ${host.name}`); }).sort();
    const { places } = await json(at(0, "places.json"));
    assert.equal(places.length, 20);
    assert.deepEqual(places.flatMap((p) => p.claims.map((c) => `${p.name} | ${c.host}`)).sort(), expected);
    const rows = await page.rows();
    assert.equal(rows.length, 20);
    for (const row of rows) assert.equal(row.by, new Intl.ListFormat("en").format(places.find((p) => p.name === row.name).claimed_by), row.name);
    assert.deepEqual(rows.map((r) => r.chip).filter(Boolean), []);
    const found = async (text) => { await page.search(text); return (await page.rows()).map((r) => r.name); };
    assert.deepEqual(await found("park guell"), ["Park Güell"]);
    assert.deepEqual(await found("ROME"), ["Colosseum", "Trevi Fountain"]);
    assert.deepEqual(await found("atlantis"), []);
    assert.equal(await page.text("#count"), "No place matches");
    assert.equal((await found("ocean host")).length, 8);
    await page.search("");
    assert.equal(await page.$$eval(".dot", (dots) => dots.length), 20);
    await page.picture("list");
  },

  async says({ page }) {
    const things = async (base) => (await json(`${base}wow/contents`)).objects.map((o) => `${o.name}: ${o.state.toLowerCase()}`);
    await page.reopen();
    for (const [name, base, asks] of [
      ["British Museum", at(1, "w/british-museum/"), ["Your name (your choice)"]],
      ["Louvre", at(2, "w/louvre/"), []],
      ["Ueno Zoo", at(3, "w/ueno-zoo/"), ["Your name (needed)", "Your language (your choice)"]],
    ]) {
      await page.open(name);
      const [card] = await page.cards();
      assert.deepEqual(card.things, await things(base), `${name}: what is in the world${card.why ? ` (${card.why})` : ""}`);
      assert.deepEqual(card.asks, asks, `${name}: what the world asks for`);
      assert.equal(askedOf(await readWorld(base)).length, asks.length);
    }
    await page.picture("place-open");
    const { objects: [lamp] } = await json(at(1, "w/british-museum/wow/contents"));
    await json(at(1, `w/british-museum/${lamp.action.href}`), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: lamp.action.name }) });
    await page.open("British Museum");
    assert.equal((await page.cards())[0].things[0], "Desk lamp: on", "the page shows an old state");
    await page.evaluate(() => { for (const d of document.querySelectorAll("details")) d.open = true; });
    assert.match(await page.text(".claim dl"), /5ad6dc0a-96a0-4799-9f68-56c1c4bcc58e.*The British Museum.*Signed by the host\s*Yes.*Owner checked\s*No/s);
  },

  async asks({ page }) {
    const sent = [];
    const listen = (request) => { if (!["GET", "OPTIONS"].includes(request.method())) sent.push({ method: request.method(), url: request.url(), body: request.postData() }); };
    page.on("request", listen);
    try {
      await page.reopen();
      await page.open("Ueno Zoo");
      await page.type(".ask input[type=text]", "Test visitor");
      await sleep(500);
      assert.deepEqual(sent, [], "something was sent before the visitor pressed Walk in");
      await page.open("Ueno Zoo");
      await page.$eval(".ask input[type=text]", (input) => { input.value = ""; input.dispatchEvent(new Event("input")); });
      await page.click(".walk");
      await until("the page says what is missing", async () => /needs your name/.test(await page.text(".answer")));
      assert.equal(page.url(), at(0), "a visitor who gave no name left the page");
      assert.equal(sent.length, 1);
      assert.deepEqual(JSON.parse(sent[0].body).manifest.claims, {}, "a claim was sent that the visitor did not give");
      await page.picture("name-needed");
      sent.length = 0;
      await page.type(".ask input[type=text]", "Test visitor");
      await goIn(page, () => page.click(".walk"));
      const joins = sent.filter((r) => r.url === at(3, "w/ueno-zoo/wow/user"));
      assert.equal(joins.length, 1);
      const { manifest, pilot } = JSON.parse(joins[0].body);
      assert.deepEqual(Object.entries(manifest.claims).map(([name, claim]) => [name, claim.value]), [["display_name", "Test visitor"]]);
      assert.equal(pilot, "agent", "a driven browser says that a person is there");
      assert.ok(page.url().startsWith(at(3, "w/hall/#join=node.")), page.url());
      assert.equal((await json(at(3, "w/ueno-zoo/wow/world"))).users.active_user_count, 0, "the visitor is counted before arriving");
      // A world that asks for a name on the card, and for the language too when the visitor walks in.
      sent.length = 0;
      let later = false;
      await page.setRequestInterception(true);
      const more = async (request) => {
        if (request.url() !== at(1, "w/british-museum/wow/world")) return request.continue();
        const world = await json(request.url());
        if (later) world.claims.push({ name: "preferences", required: false });
        return request.respond({ contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: JSON.stringify(world) });
      };
      page.on("request", more);
      try {
        await page.reopen();
        await page.open("Ueno Zoo");
        await page.type(".ask input[type=text]", "Test visitor");
        await page.click(".ask input[type=checkbox]");
        await page.open("British Museum");
        later = true;
        await goIn(page, () => page.$eval(".walk", (b) => b.click()));
        assert.deepEqual(Object.keys(JSON.parse(sent[0].body).manifest.claims), ["display_name"], "a world gets what it asked for later");
      } finally { page.off("request", more); await page.setRequestInterception(false); }
      await page.goto("about:blank");
    } finally { page.off("request", listen); }
  },

  async walk({ page }) {
    await page.reopen();
    const refused = [];
    const watch = (response) => { if (response.status() === 400) refused.push(response.url()); };
    page.on("response", watch);
    await page.open("Van Gogh Museum");
    await goIn(page, () => page.click(".walk"));
    const where = () => page.evaluate(() => { const s = window.__assembly?.debugState?.(); return s?.avatar ? { place: s.location_id, ring: s.controls?.portal_focus_portal_id, joined: document.body.dataset.mainJoinArrival } : null; }).catch(() => null);
    const ready = () => page.evaluate(() => document.body.dataset.assemblyReady === "1").catch(() => false);
    await until("the hall is ready", ready, MOUNTED);
    const start = await until("the visitor stands in the hall", async () => { const s = await where(); return s?.joined ? s : null; }, MOUNTED);
    assert.equal(start.place, "location-hall");
    assert.equal(JSON.parse(start.joined).arrived, true);
    await page.evaluate(() => document.querySelector('[data-testid="start-exploring"]')?.click());
    await sleep(4000);
    await page.picture("hall");
    await page.keyboard.down("w");
    try {
      const end = await until("the visitor walks into another world", async () => { const s = await where(); return s && s.place !== "location-hall" ? s : null; }, MOUNTED);
      assert.equal(end.place, "location-van-gogh-museum", "the ring leads to another place");
    } finally { await page.keyboard.up("w"); }
    await sleep(4000);
    page.off("response", watch);
    assert.deepEqual(refused, [], "a request was refused by a world");
    await page.picture("arrived");
    await page.goto("about:blank");
  },

  async offline({ page, press }) {
    await page.reopen();
    await page.open("Louvre");
    await press("stop");
    try {
      // Not a click at a point: the list may follow the host at this moment, and the rows then move.
      await page.$$eval(".walk", ([walk]) => walk?.click());
      const answer = await until("an answer, or another page", async () => (page.url() === at(0) ? page.evaluate(() => (document.querySelector(".answer") ?? document.querySelector(".claim")).textContent).catch(() => null) : "gone"));
      assert.equal(page.url(), at(0), "the visitor was sent to a host that does not answer");
      assert.match(answer, /South host (did not answer|is not answering)/);
      await until("the page says that the host is offline", async () => /South host is offline/.test(await page.text("#count")));
      const rows = await page.rows();
      assert.equal(rows.length, 20, "places of the stopped host are missing");
      assert.equal(rows.filter((r) => r.chip === "Offline").length, 6);
      assert.match(await page.text(".claim"), /South host is not answering\. It was last seen today at/);
      assert.equal(await page.$(".walk"), null);
      await page.picture("host-offline");
      await page.open("Colosseum");
      assert.deepEqual((await page.cards()).map((c) => c.closed), [false, true], "the other host's world of the same place is not offered");
    } finally { await press("stop"); }
    await page.chip("Louvre", null);
  },

  async closed({ page, press }) {
    await page.reopen();
    await press("close");
    try {
      await page.chip("Trevi Fountain", "Closed");
      await page.open("Trevi Fountain");
      assert.match(await page.text(".claim"), /South host closed this place today at .*This is a test of the list\./);
      assert.equal(await page.$(".walk"), null);
      assert.equal((await fetch(at(2, "w/trevi-fountain/wow/world"))).status, 410, "the closed world still answers");
      const hall = await json(at(2, "w/hall/wow/contents"));
      assert.equal(hall.portals.find((p) => p.name.startsWith("Trevi")).destination, null, "the hall still has a ring to the closed place");
      await page.picture("closed");
    } finally { await press("close"); }
    await page.chip("Trevi Fountain", null);
  },

  async moved({ page, press }) {
    await page.reopen();
    await press("move");
    try {
      await page.chip("Stanley Park", "Moved");
      await page.open("Stanley Park");
      const cards = await page.cards();
      assert.deepEqual(cards.map((c) => c.closed), [false, true]);
      assert.equal(cards[0].host, "North host");
      assert.match(await page.text(".claim.closed"), /It moved from Ocean host to North host today at/);
      assert.equal((await fetch(at(3, "w/stanley-park/wow/world"))).status, 410);
      const row = (await page.rows()).find((r) => r.name === "Stanley Park");
      assert.equal(row.by, "North host");
      await page.picture("moved");
    } finally { await press("move"); }
    await page.chip("Stanley Park", null);
  },

  async claims({ page }) {
    await page.reopen();
    await page.open("Colosseum");
    const cards = await page.cards();
    assert.deepEqual(cards.map((c) => c.host), ["Ocean host", "South host"], "one of the two hosts is not shown");
    assert.match(await page.text(".inner > p"), /Ocean host and South host both say that they run this place\. None has shown that it is theirs\./);
    assert.deepEqual(cards.map((c) => c.asks.length), [2, 0], "each host's world asks for its own things");
    await page.picture("two-hosts");
    await goIn(page, () => page.$$eval(".walk", (buttons) => buttons[1].click()));
    assert.ok(page.url().startsWith(at(2)), `the second host's button leads to ${page.url()}`);
    await page.goto("about:blank");
  },

  async keyboard({ page, press: flip }) {
    await page.reopen();
    const focus = () => page.evaluate(() => { const e = document.activeElement; return { id: e.id, name: e.className === "head" ? e.querySelector(".name").firstChild.textContent : null, className: e.className, outline: getComputedStyle(e).outlineStyle }; });
    const press = async (key) => { await page.keyboard.press(key); return focus(); };
    assert.equal((await press("Tab")).className, "skip");
    assert.equal((await press("Tab")).id, "search");
    await page.keyboard.type("louvre");
    const row = await press("Tab");
    assert.equal(row.name, "Louvre");
    assert.equal(row.outline, "solid", "the focus cannot be seen");
    await page.keyboard.press("Enter");
    await page.loaded();
    assert.equal((await press("Tab")).className, "walk");
    // On a busy machine the host may really go away for a moment, and then the button is drawn anew: the visitor goes on from
    // the name of the place. A page that draws anew at every reading does so each time.
    let stayed = false;
    for (let tries = 0; tries < 4 && !stayed; tries += 1) {
      await sleep(6000);
      const now = await focus();
      stayed = now.className === "walk";
      if (stayed) break;
      assert.equal(now.name, "Louvre", "a change of the place loses the visitor's position");
      await page.chip("Louvre", null);
      await page.loaded();
      if ((await focus()).className !== "walk") await press("Tab");
    }
    assert.ok(stayed, "a new reading of the list takes the focus away");
    assert.equal((await press("Escape")).name, "Louvre", "Escape does not go back to the place");
    // The place changes while the visitor stands on its button.
    await page.keyboard.press("Space");
    await page.loaded();
    assert.equal((await press("Tab")).className, "walk");
    await flip("alter");
    try {
      await page.chip("Louvre", "Not confirmed");
      assert.equal((await focus()).name, "Louvre", "a change of the place loses the visitor's position");
    } finally { await flip("alter"); }
    await page.chip("Louvre", null);
    await page.keyboard.press("Escape");
    assert.equal(await page.$eval(".head", (e) => e.getAttribute("aria-expanded")), "false");
    await page.keyboard.press("Space");
    await page.loaded();
    await page.keyboard.press("Tab");
    await goIn(page, () => page.keyboard.press("Enter"));
    assert.ok(page.url().startsWith(at(2, "w/hall/#join=node.")));
    await page.goto("about:blank");
  },

  async reader({ page }) {
    await page.reopen();
    const nodes = async () => { const all = []; const walk = (n, inside) => { all.push({ ...n, children: undefined, inside }); for (const c of n.children ?? []) walk(c, n.role === "list" ? n.name : inside); }; walk(await page.accessibility.snapshot({ interestingOnly: false }), null); return all; };
    const buttons = (all) => all.filter((n) => n.role === "button");
    let all = await nodes();
    assert.equal(all.filter((n) => n.role === "listitem" && n.inside === "Places").length, 20, "the list named Places does not have 20 items");
    assert.ok(buttons(all).some((b) => b.name === "Colosseum Rome Ocean host and South host"), `a place's button does not say its name, city and host: ${buttons(all)[0]?.name}`);
    assert.ok(all.some((n) => n.role === "searchbox" && n.name === "Search"));
    assert.ok(!all.some((n) => n.role === "circle" || n.role === "img"), "the map is read out");
    await page.open("Ueno Zoo");
    all = await nodes();
    assert.equal(buttons(all).filter((b) => b.expanded).length, 1, "the open place is not said to be open");
    assert.ok(buttons(all).some((b) => b.name === "Walk in to Ueno Zoo, Ocean host"));
    assert.ok(all.some((n) => n.role === "textbox" && n.name === "Your name (needed)" && n.required));
    assert.ok(all.some((n) => n.role === "checkbox" && n.name === "Your language (your choice)"));
    assert.equal(await page.$eval("#count", (e) => e.getAttribute("role")), "status");
    assert.equal(await page.$eval(".answer", (e) => e.getAttribute("role")), "alert");
  },

  async agent() {
    // An agent that knows only the page's address and how the Web of Worlds works. It opens no browser.
    const html = await (await fetch(at(0))).text();
    const link = /<link[^>]+rel="alternate"[^>]+type="application\/json"[^>]+href="([^"]+)"/.exec(html);
    assert.ok(link, "the page does not say where the data is");
    const list = await json(new URL(link[1], at(0)));
    const sent = await (await fetch(new URL(link[1], at(0)))).text();
    assert.equal(sent.length, JSON.stringify(JSON.parse(sent)).length, "the list is sent with space that grows with its depth");
    const zoo = list.places.find((p) => p.city === "Tokyo");
    assert.equal(zoo.state, "open");
    const [claim] = zoo.claims;
    assert.equal(claim.host, "Ocean host");
    assert.equal((await json(claim.contents)).objects.length, 3);
    const asked = askedOf(await json(claim.asks));
    assert.deepEqual(asked.filter((c) => c.required).map((c) => c.name), ["display_name"]);
    const joined = await enterWorld(claim.world, { wallet: { claims: { display_name: "Errand agent" }, pilot: "agent" } });
    assert.equal(joined.answer.outcome, "proceed-in-part");
    assert.equal((await json(new URL(joined.answer.user, claim.world))).pilot, "agent");
    assert.equal((await fetch(new URL(joined.answer.user, claim.world), { method: "DELETE" })).status, 200);
    const crossed = await crossPortal({ destination: claim.enter });
    assert.equal(crossed.crossed, true, crossed.reason);
    assert.equal((await fetch(at(0, "places.json"), { method: "POST" })).status, 405);
    for (const path of ["..%2f..%2fpackage.json", "places/", "vendor/universal-manifest/..%2f..%2f..%2f..%2fpackage.json"]) assert.equal((await fetch(at(0, path))).status, 404, path);
  },

  async safe({ page }) {
    const evil = '<img src=x onerror="document.title=1">';
    await page.setRequestInterception(true);
    const answer = async (request) => {
      if (!request.url().endsWith("/places.json")) return request.continue();
      const list = await json(at(0, "places.json"));
      list.places[0].name = evil;
      list.places[0].city = evil;
      return request.respond({ contentType: "application/json", body: JSON.stringify(list) });
    };
    page.on("request", answer);
    try {
      await page.reopen();
      assert.equal(await page.$("#places img"), null, "a host's text is read as HTML");
      assert.equal((await page.rows())[0].name, evil);
    } finally { page.off("request", answer); await page.setRequestInterception(false); }
    const post = (origin) => fetch(at(4), { method: "POST", redirect: "manual", headers: { origin }, body: "flip=stop" });
    assert.equal((await post("http://elsewhere.test")).status, 403, "another site can press the switches");
    assert.equal((await fetch(at(1, "w/hall/wow/portal/1"), { method: "PUT", headers: { "content-type": "application/json" }, body: "{}" })).status, 403, "a stranger can change a ring");
  },

  async phone({ page }) {
    await page.setViewport({ width: 375, height: 800 });
    try {
      await page.reopen();
      await page.open("Colosseum");
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "the page scrolls sideways");
      const small = await page.$$eval("button, summary, input[type=text], select", (all) => all.filter((e) => e.getClientRects().length && e.getBoundingClientRect().height < 44).map((e) => e.outerHTML.slice(0, 80)));
      assert.deepEqual(small, [], "a control is too small for a finger");
      await page.picture("phone");
    } finally { await page.setViewport({ width: 1180, height: 900 }); }
  },
};
const NO_BROWSER = ["rules", "signed", "slow", "agent", "loops", "lines"];
const NO_SERVERS = ["rules", "signed", "slow"];

/* ---- planted faults: each must turn the named check red for the named reason ---- */
const FAULTS = [
  ["F1", "rules", /another place: is not marked/, "web/places/place-list.mjs", "if (record.name !== real.name || metresBetween(position, real) > TOLERANCE_METRES)", "if (false)"],
  ["F2", "rules", /does not confirm counts as confirmed/, "web/places/place-list.mjs", "claim.confirmed = Boolean(claim.ran && target && claims.some((c) => c.host_url === target.url && (c.state === \"open\" || c.state === \"offline\")));", "claim.confirmed = Boolean(target);"],
  ["F23", "slow", /one slow answer/, "tools/places/directory.js", "if (error.name === 'TimeoutError' &&", "if (false &&"],
  ["F24", "slow", /stays open/, "tools/places/directory.js", "&& !slow.has(host.url)", ""],
  ["F3", "rules", /disappears/, "web/places/place-list.mjs", "return before.filter(({ key, claim }) =>", "return [].filter(({ key, claim }) =>"],
  ["F4", "list", /Colosseum/, "web/places/places.mjs", "place.claimed_by.length ? place.claimed_by :", "place.claimed_by.length ? place.claimed_by.slice(0, 1) :"],
  ["F5", "says", /what the world asks for/, "web/places/places.mjs", "const asked = askedOf(world);", "const asked = [];"],
  ["F6", "says", /what is in the world/, "web/places/places.mjs", "thing.state ? make(", "false ? make("],
  ["F7", "asks", /before the visitor pressed/, "web/places/places.mjs", "const asked = askedOf(world);", "const asked = askedOf(world); if (asked.length) await enterWorld(claim.world, { wallet: { claims: held(asked), pilot: pagePilot() }, fetch: timed });"],
  ["F8", "asks", /counted before arriving/, "web/places/places.mjs", "{ method: \"DELETE\" }", "{ method: \"HEAD\" }"],
  ["F9", "walk", /leads to another place/, "tools/places/host.js", "`w/${HALL}/#join=node.${inHall.before}`", "`w/${HALL}/#join=node.${inHall.before - 3}`"],
  ["F10", "offline", /missing/, "tools/places/directory.js", "entries: asOffline(before.entries)", "entries: []"],
  ["F11", "offline", /was sent to a host that does not answer/, "web/places/places.mjs", "if (!checked.crossed) return", "if (false) return"],
  ["F12", "closed", /Trevi Fountain shows Closed/, "tools/places/host.js", "if (withdrawn) return { ...about, withdrawn };", ""],
  ["F13", "closed", /still answers/, "tools/places/host.js", "if (place && !isOpen(place)) {", "if (false) {"],
  ["F14", "claims", /one of the two hosts/, "web/places/places.mjs", "...place.claims.map((claim) =>", "...place.claims.slice(0, 1).map((claim) =>"],
  ["F15", "keyboard", /Escape does not go back/, "web/places/places.mjs", "  head.focus();\n", "  document.body.focus(); head.blur();\n"],
  ["F33", "signed", /a record of any size is handed on/, "web/places/signed-list.mjs", "if (lengthOf(record) > RECORD_CHARS) continue;", ""],
  ["F34", "agent", /space that grows with its depth/, "tools/places/directory.js", "JSON.stringify(await current())", "JSON.stringify(await current(), null, 2)"],
  ["F35", "lines", /one address has 75 open lines/, "tools/places/host.js", "const line = keeper.open(request, socket);", "const line = { heard() {} };"],
  ["F32", "keyboard", /loses the visitor's position/, "web/places/places.mjs", "if (inside) row.head.focus", "if (false) row.head.focus"],
  ["F16", "keyboard", /takes the focus away/, "web/places/places.mjs", "if (row.said === said) continue;", ""],
  ["F17", "reader", /not said to be open/, "web/places/places.mjs", "row.head.setAttribute(\"aria-expanded\", String(open));", ""],
  ["F18", "reader", /map is read out|20 items/, "web/places/index.html", " aria-label=\"Places\"", ""],
  ["F19", "agent", /does not say where the data is/, "web/places/index.html", "rel=\"alternate\"", "rel=\"help\""],
  ["F20", "safe", /read as HTML/, "web/places/places.mjs", "    if (chosen === key) fillMore(row);", "    row.head.innerHTML = place.name;"],
  ["F21", "safe", /press the switches/, "tools/places/start.js", "if (request.headers.origin !== own ||", "if (false &&"],
  ["F25", "signed", /sent twice counts twice/, "web/places/signed-list.mjs", "if (!wanted.has(digest)) continue;", ""],
  ["F26", "signed", /an hour old is believed/, "web/places/signed-list.mjs", "now - at > OLDEST_MS", "false"],
  ["F27", "signed", /signed by another host is believed/, "web/places/signed-list.mjs", "|| !await signedBy(list, key)", ""],
  ["F28", "loops", /never answers|answered 502|answered 500|socket hang up|ECONNRESET/, "tools/places/host.js", "if (!route && /^\\/(wow|placement|api)(\\/|\\?|$)/.test(url)) return send(", "if (false) return send("],
  ["F29", "rules", /never ran a place/, "web/places/place-list.mjs", "if (heard.length) place.claims = heard;", ""],
  ["F30", "walk", /refused by a world/, "web/live-adapter-fabric-prefetch-controller.mjs", "portal && portal.placed !== true", "portal"],
  ["F31", "asks", /asked for later/, "web/places/places.mjs", ".filter(([name]) => asked.some((c) => c.name === name))", ""],
  ["F22", "moved", /Stanley Park shows Moved/, "web/places/place-list.mjs", "if (record.moved) return { ...claim, state: \"moved\"", "if (record.moved) return { ...claim, state: \"withdrawn\""],
];

async function plant() {
  const { plantFaults } = await import("../arch-i4/main-demo/lab.mjs");
  const work = mkdtempSync(join(tmpdir(), "places-plant-"));
  let missed = 0;
  for (const [id, check, reason, target, find, replace] of FAULTS.filter(([id]) => !ONLY.length || ONLY.includes(id))) {
    const code = plantFaults({ dir: join(work, id), edits: [{ file: target, find, replace }] });
    const run = spawnSync(process.execPath, [join(code, "tools/places/check.mjs"), "--port", String(PORT), "--only", check], { cwd: code, encoding: "utf8", timeout: 1500000 });
    const line = (run.stdout.match(/^RED .*(\n  .*)*/m) ?? [""])[0];
    const caught = run.status === 1 && reason.test(line);
    if (!caught) missed += 1;
    console.log(`${caught ? "CAUGHT" : "MISSED"} ${id} (${check}) ${line.replace(/\s+/g, " ").slice(0, 170) || (run.stdout + run.stderr).slice(-300)}`);
    rmSync(join(work, id), { recursive: true, force: true });
  }
  rmSync(work, { recursive: true, force: true });
  console.log(missed ? `${missed} planted faults were not caught for their own reason` : "every planted fault was caught for its own reason");
  process.exit(missed ? 1 : 0);
}

/* ---- the run ---- */
async function openBrowser() {
  const puppeteer = createRequire(join(CODE, "package.json"))("puppeteer-core");
  const executablePath = process.env.BROWSER_PATH || (await import("../find-browser.mjs")).findBrowser();
  const browser = await puppeteer.launch({
    executablePath, headless: "new", protocolTimeout: 300000, defaultViewport: { width: 1180, height: 900 },
    args: ["--no-sandbox", "--enable-webgl", "--ignore-gpu-blocklist", `--use-angle=${process.env.ANGLE || "swiftshader"}`, "--enable-unsafe-swiftshader"],
  });
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (error) => { if (page.url().startsWith(at(0))) errors.push(error.message); });
  Object.assign(page, {
    reopen: async () => { await page.goto(at(0), { waitUntil: "load", timeout: 180000 }); await page.waitForFunction(() => document.body.dataset.ready === "true", { timeout: 180000 }); },
    text: (selector) => page.$eval(selector, (e) => e.textContent),
    search: (text) => page.$eval("#search", (input, value) => { input.value = value; input.dispatchEvent(new Event("input")); }, text),
    rows: () => page.$$eval(".place", (all) => all.map((row) => ({ name: row.querySelector(".name").firstChild.textContent, by: row.querySelector(".by").textContent, chip: row.querySelector(".chip")?.textContent ?? null }))),
    chip: (name, chip) => until(`${name} shows ${chip ?? "no mark"}`, async () => ((await page.rows()).find((r) => r.name === name) ?? {}).chip === chip),
    loaded: () => page.waitForFunction(() => document.querySelector(".claim") && !document.querySelector(".claim[aria-busy]"), { timeout: 120000 }),
    open: async (name) => {
      await page.$$eval(".head", (all, wanted) => { const head = all.find((h) => h.querySelector(".name").firstChild.textContent === wanted); if (head.getAttribute("aria-expanded") === "true") head.click(); head.click(); }, name);
      await page.loaded();
    },
    cards: () => page.$$eval(".claim", (all) => all.map((card) => {
      const [things, asks] = [...card.querySelectorAll(".two > div")].map((half) => [...half.querySelectorAll("li")].map((li) => li.textContent));
      return { host: card.querySelector("h3")?.textContent ?? null, closed: card.classList.contains("closed"), things, asks, why: card.dataset.why ?? (card.classList.contains("closed") ? card.textContent : null) };
    })),
    picture: async (name) => { if (PICTURES) { mkdirSync(PICTURES, { recursive: true }); await sleep(500); await page.evaluate(() => document.querySelector(".place.chosen")?.scrollIntoView({ block: "center" })); await page.screenshot({ path: join(resolve(PICTURES), `${name}.png`) }); } },
  });
  return { page, errors, close: async () => { const { pid } = browser.process(); await Promise.race([browser.close(), sleep(8000)]).catch(() => {}); try { process.kill(pid, "SIGKILL"); } catch { /* it has ended */ } } };
}

async function run() {
  const names = Object.keys(CHECKS).filter((name) => !ONLY.length || ONLY.includes(name));
  const work = mkdtempSync(join(tmpdir(), "places-check-"));
  let child = null;
  let browser = null;
  let red = 0;
  try {
    if (names.some((name) => !NO_SERVERS.includes(name))) {
      child = spawn(process.execPath, [join(CODE, "tools/places/start.js"), String(PORT), work], { stdio: ["ignore", "pipe", "inherit"] });
      await new Promise((done, fail) => { let said = ""; child.stdout.on("data", (d) => { said += d; if (said.includes("Switches:")) done(); }); child.once("exit", (code) => fail(new Error(`the servers did not start (${code}): ${said}`))); });
    }
    if (names.some((name) => !NO_BROWSER.includes(name))) browser = await openBrowser();
    const press = async (flip) => { const r = await fetch(at(4), { method: "POST", redirect: "manual", headers: { origin: at(4).slice(0, -1) }, body: `flip=${flip}` }); assert.equal(r.status, 303, await r.text()); };
    for (const name of names) {
      const started = Date.now();
      try {
        await CHECKS[name]({ page: browser?.page, press });
        console.log(`GREEN ${name} (${((Date.now() - started) / 1000).toFixed(1)} s)`);
      } catch (error) {
        red += 1;
        console.log(`RED ${name}\n  ${error.message.split("\n").slice(0, 12).join("\n  ")}`);
      }
    }
    if (browser?.errors.length) { red += 1; console.log(`RED page errors\n  ${browser.errors.join("\n  ")}`); }
  } finally {
    await browser?.close();
    if (child && child.exitCode === null) { child.kill("SIGTERM"); await Promise.race([new Promise((done) => child.once("exit", done)), sleep(10000)]); }
    rmSync(work, { recursive: true, force: true });
  }
  console.log(red ? `${red} red` : "all green");
  process.exit(red ? 1 : 0);
}

await (process.argv.includes("--plant") ? plant() : run());
