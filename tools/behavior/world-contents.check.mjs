// The browser half of "a world that can say what is in it": what a visitor's panel lists and does, against the list an
// agent reads at one address (GET {base}wow/contents) and the scene graph both come from. The permission half is
// world-contents.node.check.mjs. Run: node tools/behavior/world-contents.check.mjs [--faults]
import { getJson } from "../arch-i4/main-demo/world-data.mjs";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CODE } from "../arch-i4/main-demo/lab.mjs";
import { expect, pageFacts, planar, runBehavior, sleep, waitUntil } from "./kit.mjs";

const PANEL = "web/world-objects-controller.mjs";
const SERVER = "runtime/world-server/src/world-contents.js";
const AUTHORED = JSON.parse(readFileSync(join(CODE, "web", "worlds", "workshop.json"), "utf8")).objects;
const BUTTON = "#btn-semantic-destinations";

const withWorkshop = (first) => ({
  extra: [{ key: "workshop", name: "Workshop", port: first + 5, address: `http://127.0.0.1:${first + 5}/`, anchor: { lat: 47.7, lon: -122.31, h: 11.5 }, room: "#8f7bd8", objects: "workshop.json" }],
});
const playerUrl = (ctx, key) => `${ctx.lab.front}/w/${key}/?role=player&intro=bypass`;
const line = ({ name, state, action }) => `${name}. ${state}. ${action}.`;

/** What an agent reads: one GET, at the world's own address. */
async function agentList(ctx, key = "workshop") {
  const { json } = await getJson(`${ctx.lab.address(key)}wow/contents`);
  return json;
}
const agentLines = (list) => list.objects.map((object) => line({ ...object, action: object.action && object.action.name }));

/** What the scene graph itself declares, read node by node and not through the list. */
async function sceneLines(ctx) {
  const base = `${ctx.lab.address("workshop")}wow/spatial/1`;
  const { json: spatial } = await getJson(base);
  const { json: root } = await getJson(`${base}/node/${spatial.rootNodeID}`);
  return root.children.filter((node) => node.webofworlds_extension?.states).map((node) => {
    const state = node.webofworlds_extension.states[node.properties.state];
    return line({ name: node.label, state: state.name, action: state.action.name });
  });
}

/** What a screen reader is given: the names of the buttons in the list, from the browser's accessibility tree. */
async function spokenLines(page, selector = "#world-objects-list") {
  const root = await page.$(selector);
  const tree = root && await page.accessibility.snapshot({ root, interestingOnly: false });
  const names = [];
  const walk = (node) => { if (node.role === "button") names.push(node.name); for (const child of node.children || []) walk(child); };
  if (tree) walk(tree);
  return names;
}
const drawnLines = (page) => page.$$eval("#world-objects-list button", (buttons) => buttons.map((button) => {
  const [name, state, action] = [...button.children].map((part) => part.textContent);
  return `${name}. ${state}. ${action}.`;
}));
const focusedLine = (page) => page.evaluate(() => document.activeElement?.getAttribute("aria-label") || document.activeElement?.id || null);
const statusLine = (page) => page.$eval("#world-objects-status", (element) => element.textContent);

function sameLines(left, right, what) {
  const differ = Array.from({ length: Math.max(left.length, right.length) }, (_, i) => i).filter((i) => left[i] !== right[i]);
  expect(!differ.length, `${what} differ: ${left.length} and ${right.length} objects; first difference "${left[differ[0]]}" and "${right[differ[0]]}"`);
}

const workshopPage = (ctx) => ctx.once("workshop", async () => {
  const page = await ctx.visit(playerUrl(ctx, "workshop"));
  await page.waitForSelector(BUTTON, { visible: true, timeout: 20000 });
  await page.focus(BUTTON);
  await page.keyboard.press("Enter");
  await waitUntil(async () => (await drawnLines(page)).length > 0, "the panel lists no object", { limitMs: 20000 });
  return page;
});

async function buttonStatement(ctx) {
  const page = await ctx.visit(playerUrl(ctx, "lobby"));
  const shown = await page.$eval(BUTTON, (element) => ({ width: element.getBoundingClientRect().width, tab: element.tabIndex, name: element.getAttribute("aria-label") }));
  expect(shown.width >= 30 && shown.tab === 0, `a visitor's button is ${shown.width} px wide with tab index ${shown.tab}`);
  const [spoken] = await spokenLines(page, BUTTON);
  expect(spoken === "What is here", `a screen reader is given "${spoken}" for the button`);
  await page.focus(BUTTON);
  await page.keyboard.press("Enter");
  const portals = await waitUntil(async () => { const labels = await page.$$eval("#semantic-destinations-list strong", (list) => list.map((e) => e.textContent)); return labels.length ? labels : null; }, "the button opened no portal list");
  const told = (await agentList(ctx, "lobby")).portals.map((portal) => portal.name);
  expect(portals.length === 3 && portals.join("|") === told.join("|"), `the visitor's portals are [${portals}], the agent's [${told}]`);
  await page.close();
  const observer = await ctx.visit(`${ctx.lab.front}/index.html?role=source&active=source&intro=0`, { open: false });
  await observer.goto(`${ctx.lab.front}/index.html?role=source&active=source&intro=0`, { waitUntil: "domcontentloaded" });
  await observer.waitForFunction(() => document.body.dataset.assemblyReady === "1", { timeout: 120000 });
  expect(await observer.$eval(BUTTON, (element) => getComputedStyle(element).display === "none"), "the server view, which has no visitor, shows the button");
  await observer.close();
  return `a visitor sees the button, and it lists ${portals.length} portals, the ones the agent reads; the server view does not show it`;
}

async function matchStatement(ctx) {
  const page = await workshopPage(ctx);
  const agent = agentLines(await agentList(ctx));
  expect(agent.length === 10 && AUTHORED.length === 10, `the agent reads ${agent.length} objects, the world has ${AUTHORED.length}`);
  sameLines(agent, await sceneLines(ctx), "the agent's list and the scene");
  sameLines(await spokenLines(page), agent, "the visitor's spoken list and the agent's list");
  sameLines(await drawnLines(page), agent, "the visitor's drawn list and the agent's list");
  const drawn = (await pageFacts(page, { with: ["objects"] })).objects.sort();
  expect(drawn.join() === AUTHORED.map((object) => object.object_id).sort().join(), `the room draws [${drawn}]`);
  return `${agent.length} objects, the same name, state and action in the scene, the agent's list, the drawn list and the screen reader's`;
}

async function keyboardStatement(ctx) {
  const page = await workshopPage(ctx);
  const start = (await pageFacts(page)).position;
  const agent = agentLines(await agentList(ctx));
  await page.focus("#world-objects-list button");
  const heard = [await focusedLine(page)];
  for (let i = 1; i < agent.length; i += 1) { await page.keyboard.press("ArrowDown"); heard.push(await focusedLine(page)); }
  sameLines(heard, agent, "the objects stepped through and the agent's list");
  await page.keyboard.press("Home");
  const colour = () => page.evaluate(() => { let hex = null; window.__assembly.viewport.identity().scene._impl.scene.traverse((node) => { if (node.name === "demo-scene-object-desk-lamp") hex = node.material.color.getHexString(); }); return hex; });
  const before = await colour();
  await page.keyboard.press("Space");
  await waitUntil(async () => /^Desk lamp: On\.$/.test(await statusLine(page)), async () => `pressing Space on the desk lamp said "${await statusLine(page)}"`, { limitMs: 10000 });
  const [lamp] = (await agentList(ctx)).objects;
  expect(lamp.state === "On", `after the visitor's action the agent reads "${lamp.state}"`);
  expect(await focusedLine(page) === "Desk lamp. On. Turn off.", `after the action the focus is on "${await focusedLine(page)}"`);
  const after = await waitUntil(async () => { const hex = await colour(); return hex !== before ? hex : null; }, "the lamp in the room kept its colour", { limitMs: 20000 });
  await page.keyboard.press("Enter");
  await waitUntil(async () => /^Desk lamp: Off\.$/.test(await statusLine(page)), async () => `pressing Enter on the desk lamp said "${await statusLine(page)}"`, { limitMs: 10000 });
  await sleep(300);
  const now = await pageFacts(page);
  expect(planar(now.position, start) < 0.05 && Math.abs(now.position[1] - start[1]) < 0.05, `stepping through the list moved the avatar ${planar(now.position, start).toFixed(2)} m`);
  return `${heard.length} objects by Down; Space and Enter each did the action; the lamp's colour went ${before} to ${after}; the avatar stood still`;
}

async function agentActsStatement(ctx) {
  const page = await workshopPage(ctx);
  const fan = (await agentList(ctx)).objects.find((object) => object.name === "Fan");
  const answer = await fetch(new URL(fan.action.href, ctx.lab.address("workshop")), { method: fan.action.method, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: fan.action.name }) });
  expect(answer.status === 200, `the agent's action was answered ${answer.status}`);
  await waitUntil(async () => (await spokenLines(page)).includes("Fan. Slow. Set to fast."), async () => `the agent set the fan to slow, and the visitor's list still says "${(await spokenLines(page))[3]}"`, { limitMs: 10000 });
  sameLines(await spokenLines(page), agentLines(await agentList(ctx)), "after the agent's action the visitor's list and the agent's list");
  return "the agent set the fan to slow at the address the list gave, and the visitor's open list said so";
}

const statements = [
  { id: "button-for-visitors", says: "A visitor sees one button that opens the world's portal list, the same portals an agent reads", lab: withWorkshop, run: buttonStatement },
  { id: "lists-match", says: "The scene, the agent's list and the visitor's list give the same ten objects, each with its name, state and action", lab: withWorkshop, run: matchStatement },
  { id: "keyboard-and-action", says: "A visitor steps through the objects and does an action by keyboard alone, and hears the result", lab: withWorkshop, run: keyboardStatement },
  { id: "agent-acts", says: "An agent does an action from its list, and the visitor's list follows", lab: withWorkshop, run: agentActsStatement },
];

const faults = [
  { statement: "button-for-visitors", name: "the button stays hidden", expect: /button is 0 px wide/, edits: [{ file: "web/semantic-destinations-controller.mjs", find: "toggle.hidden = !getSnapshot().isPlayer;", replace: "toggle.hidden = true;" }] },
  { statement: "lists-match", name: "the visitor's list leaves one object out", expect: /visitor's spoken list and the agent's list differ: 9 and 10/, edits: [{ file: PANEL, find: "draw(body.objects);", replace: "draw(body.objects.slice(0, -1));" }] },
  { statement: "lists-match", name: "the screen reader label guesses the action", expect: /visitor's spoken list and the agent's list differ: 10 and 10.*Use/, edits: [{ file: PANEL, find: "${words.state}. ${words.action}.`", replace: "${words.state}. Use.`" }] },
  { statement: "lists-match", name: "the agent's list gives a state the scene does not", expect: /agent's list and the scene differ/, edits: [{ file: SERVER, find: "state : state ? text(state.name) : null,", replace: "state : 'Ready'," }] },
  { statement: "keyboard-and-action", name: "Space goes to the avatar as well", expect: /pressing Space on the desk lamp said ""/, edits: [{ file: PANEL, find: "if (LIST_KEYS.has(event.key)) event.stopPropagation();", replace: "" }] },
  { statement: "keyboard-and-action", name: "the room does not follow the state", expect: /the lamp in the room kept its colour/, edits: [{ file: SERVER, find: "if (evt && evt.type === 'node_updated' && evt.node) drawState(evt.node);", replace: "" }] },
  { statement: "agent-acts", name: "an open list is never read again", expect: /the visitor's list still says "Fan. Off/, edits: [{ file: PANEL, find: "timer = isOpen ? setTimer", replace: "timer = false ? setTimer" }] },
];

await runBehavior({ title: "world-contents", firstPort: 36700, statements, faults });
