import { ADA, Agent, Visit, askAtDoor, forgetMe } from "../visitor.mjs";
import { browserKeys } from "../../../web/visit-keys.mjs";
import { AGREEMENTS, PRACTICES, cardOf } from "../../../web/wow-terms.mjs";

const NAMES = { display_name: "Her name", avatar: "Her avatar", preferences: "Her height and captions", age: "her age", home_address: "her home address" };
const MAY = ["read", "observe", "enter", "order"];
const $ = (id) => document.getElementById(id);
const problem = $("problem");

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}
function mark(tag, attributes, text) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attributes)) node.setAttribute(k, v);
  if (text) node.textContent = text;
  return node;
}
const facts = (rows) => el("dl", {}, ...rows.flatMap(([k, v]) => [el("dt", { textContent: k }), el("dd", {}, v)]));
const more = (title, ...body) => el("details", {}, el("summary", { textContent: title }), ...body);
const say = (text, kind = "") => el("p", { textContent: text, className: kind });
const list = (words) => words.join(", ") || "nothing";
/** Every entry carries these two, whatever a world asks for (web/wow-handshake.mjs). */
const ALSO = ["Also sent", "that a person is at the controls, and an ID made for this visit"];
const nameOf = (name) => NAMES[name] ?? String(name).slice(0, 60);
/** Stop when a world said no: name what it still needs, or else give its own reason. */
function admitted(world, { outcome, reason, not_satisfied: missed }) {
  const needs = missed.filter((c) => c.required && c.reason === "not sent").map((c) => nameOf(c.name).toLowerCase());
  if (outcome === "deny") throw new Error(`${world} said no. ${needs.length ? `It needs: ${list(needs)}.` : `It says: ${reason}`}`);
}

const told = {
  avatar: (v) => `a file, at an address made for this visit only: ${v.uri}`,
  preferences: (v) => `${v.preferred_height_m} m tall, captions ${v.captions ? "on" : "off"}`,
};
const value = (claim) => (told[claim.name] || String)(claim.value);

/** "?key=old" in the address makes Ada a visitor whose program signs only with Ed25519. */
const METHODS = new URLSearchParams(location.search).get("key") === "old" ? ["Ed25519"] : undefined;
const keys = browserKeys();
const lasting = { visit: "lasting", keys, methods: METHODS };
const day = (iso) => new Date(iso).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
const state = { step: 0, done: [] };
let config;

/** What this browser keeps for Ada: what she refuses, and the records of what was agreed. Without storage, this page only. */
const kept = {
  get(name, otherwise) { try { return JSON.parse(localStorage.getItem(`crossing-${name}`)) ?? otherwise; } catch { return otherwise; } },
  set(name, value) { try { localStorage.setItem(`crossing-${name}`, JSON.stringify(value)); } catch { /* this page still has it */ } },
};
state.refuses = [kept.get("refuses", ADA.refuses)].flat().filter((p) => Object.hasOwn(PRACTICES, p));
const refuses = () => Object.keys(PRACTICES).filter((p) => state.refuses.includes(p));
const ada = () => ({ ...ADA, refuses: refuses() });

/** The short list of what Ada refuses. `changed` runs after each tick. */
function refusals(changed) {
  const boxes = Object.entries(PRACTICES).map(([name, { title }]) => {
    const box = el("input", { type: "checkbox", name: `refuse-${name}`, checked: state.refuses.includes(name) });
    box.addEventListener("change", () => {
      state.refuses = box.checked ? [...state.refuses, name] : state.refuses.filter((p) => p !== name);
      kept.set("refuses", refuses());
      changed();
    });
    return el("label", {}, box, el("span", { textContent: title }));
  });
  return el("fieldset", { className: "refuses" }, el("legend", { textContent: "Ada refuses" }), ...boxes);
}

/** One world's answer, with the reason behind it. */
function answerRow(card, note) {
  const row = el("li", { className: card.answer }, el("b", { textContent: card.world }), el("span", {}, card.says, ...(note ? [` ${note}`] : [])));
  const about = card.agreement ? [["Her data", card.agreement.says]] : [];
  const why = facts([...(card.why.length ? [["Why", card.why.join(" ")]] : []), ...(card.left_out.length ? [["Not shown to her", list(card.left_out)]] : []), ...about]);
  why.hidden = true;
  const ask = el("button", { type: "button", className: "ask", textContent: "?", ariaLabel: `Why ${card.world} answers this`, ariaExpanded: "false" });
  ask.addEventListener("click", () => { why.hidden = !why.hidden; ask.ariaExpanded = String(!why.hidden); });
  row.append(ask, why);
  return row;
}

const agreedWords = (r) => [r.closed.length ? `Closed to her: ${list(r.closed)}` : "All places are open to her", ...(r.left_out.length ? [`Not shown to her: ${list(r.left_out)}`] : [])].join(". ");

/** A kept record in words, and as it is kept. */
const agreement = (k) => el("div", {}, facts([
  ["She refuses", list(k.record.refuses)], ["Closed", list(k.record.closed)], ["Not shown", list(k.record.left_out)],
  ["Her data", el("a", { href: k.record.agreement, rel: "noreferrer", target: "_blank", textContent: `${(AGREEMENTS[k.record.agreement] || {}).code || "agreement"} on the MyTerms list` })],
  ["Signed by", "Ada and World B, on the same record"],
]), el("pre", { textContent: JSON.stringify(k, null, 1), tabIndex: 0 }));

function draw(id, things, extras = []) {
  const places = id === "map-b" && state.b ? state.b.terms.wants.flatMap((w) => w.closes) : [];
  const dots = things.flatMap((t) => {
    const [x, z] = [t.localTransform[12], t.localTransform[14]];
    const orders = (t.children || []).filter((c) => c.label.startsWith("Order"));
    const kind = t.properties?.practice === "adverts" ? "advert" : places.includes(t.label) ? "place" : "thing";
    return [
      mark("rect", { class: kind, x: x - 0.45, y: z - 0.45, width: 0.9, height: 0.9, rx: 0.2 }),
      mark("text", { x, y: z + 0.95 }, String(t.label).slice(0, 40)),
      ...orders.slice(-4).map((_, i) => mark("circle", { class: "order", cx: x - 0.2 + i * 0.25, cy: z, r: 0.13 })),
    ];
  });
  $(id).replaceChildren(...dots, ...extras);
  $(id).closest(".world").classList.toggle("empty", !extras.length);
}
const person = (x, y) => [mark("circle", { class: "ada", cx: x, cy: y, r: 0.32 }), mark("text", { x, y: y - 0.5 }, "Ada")];
const helper = (x, y) => [mark("circle", { class: "agent", cx: x, cy: y, r: 0.26 }), mark("text", { x, y: y - 0.45 }, "Agent")];

/** World B as Ada sees it; when it has banned her, as she last saw it. */
async function drawB(who) {
  const agentIn = state.agent && !state.stopped;
  const { record } = state.b.agreements.at(-1);
  if (!state.out) state.thingsB = await state.b.things();
  $("where-b").textContent = who || `${agentIn ? "Ada and her agent are here" : state.agent ? "Ada is here, her agent is out" : "Ada is here"}${record.closed.length ? ", in part" : ""}`;
  draw("map-b", state.thingsB, state.out ? [] : [...person(-3.4, 2), ...(agentIn ? helper(3.4, 2) : [])]);
}

const steps = [
  {
    title: "What does Ada refuse?",
    button: "Go to World B",
    body(button) {
      const answers = el("ul", { className: "answers", ariaLive: "polite" });
      const show = () => {
        const b = cardOf("World B", state.termsB, ada());
        const c = cardOf("World C", state.termsC, ada());
        answers.replaceChildren(answerRow(b), answerRow(c, c.go && "This walk goes on in World B."));
        button.disabled = !b.go;
      };
      show();
      return [refusals(show), answers];
    },
    async run() {
      state.a = await Visit.begin(config.a, location.origin, METHODS);
      const entry = await state.a.enter(ADA);
      admitted("World A", entry.answer);
      const [portal, other] = await state.a.portals();
      state.portal = portal;
      state.asks = (await askAtDoor(portal.destination)).claims;
      draw("map-a", await state.a.things(), person(-0.2, 0.9));
      $("where-a").textContent = "Ada is at the door";
      document.querySelector(".stage").hidden = false;
      return [say(`Ada refuses ${list(refuses().map((p) => PRACTICES[p].title.toLowerCase()))}. She walks through World A.`), more("What World A saw", facts([["Sent", list(entry.sent.map((n) => NAMES[n]))], ALSO, ["Its doors lead to", `${portal.destination} and ${other.destination}`], ["Signed with", entry.method]]))];
    },
  },
  {
    title: "World B asks for this",
    text: "Untick what Ada keeps to herself.",
    button: "Go in",
    body() {
      return [el("ul", { className: "asks" }, ...state.asks.map((c) => el("li", {}, el("label", {}, el("input", { type: "checkbox", name: c.name, checked: true }), el("span", {}, `${nameOf(c.name)}${c.required ? " (needed)" : ""}`)))))];
    },
    async run(card) {
      const keptBack = [...card.querySelectorAll(".asks input:not(:checked)")].map((i) => i.name);
      const stopped = (error) => { throw new Error(`Ada cannot enter World B: ${error.message}.`); };
      state.b = await Visit.begin(state.portal.destination, location.origin, { methods: METHODS }).catch(stopped); // each try has a pass of its own
      state.b.shown = state.asks; // she sends nothing that was not on the list she read
      const entry = await state.b.enter(ada(), keptBack).catch(stopped);
      admitted("World B", entry.answer);
      const { outcome } = entry.answer;
      await state.a.leave().catch((error) => { if (error.status !== 401) throw error; }); // her pass at A ran out, and her visit with it
      const got = await state.b.received();
      draw("map-a", await state.a.things());
      $("where-a").textContent = "Ada left";
      await drawB();
      const { record } = state.b.agreements.at(-1);
      const words = outcome === "proceed" ? "Ada is in. World B met everything she asked." : `Ada is in, in part. ${record.closed.length || record.left_out.length ? `${agreedWords(record)}.` : "World B did not get everything it asked for."}`;
      const never = Object.keys(ADA.claims).filter((n) => !got.received.some((r) => r.name === n));
      return [say(words, "yes"), more("What World B asked for and received", facts([
        ...got.asked.map((c) => { const r = got.received.find((x) => x.name === c.name); return [nameOf(c.name), r ? value(r) : "asked for, not sent"]; }),
        ALSO,
        ["Signed with", `${entry.method} (World B accepts ${list(entry.world.osl_signing_methods)})`],
        ["Never sent", list(never.map((n) => NAMES[n].toLowerCase()))],
      ])), more("What they agreed", agreement(state.b.agreements.at(-1)))];
    },
  },
  {
    title: "Change her mind",
    text: "Ada can do this at any time.",
    button: "Keep it",
    body(button) {
      const before = list(refuses());
      const answers = el("ul", { className: "answers", ariaLive: "polite" });
      const show = () => {
        const b = cardOf("World B", state.b.terms, ada());
        answers.replaceChildren(answerRow({ ...b, says: b.answer === "enter" ? "Then all of it is open." : b.says.replace("Come in, to part of it.", "Stay, in part.") }));
        button.textContent = list(refuses()) === before ? "Keep it" : "Change it";
        button.disabled = !b.go;
      };
      show();
      return [refusals(show), answers];
    },
    async run() {
      const [last] = state.b.agreements.slice(-1);
      if (list(refuses()) === list(last.record.refuses)) return [say("Nothing changed.")];
      const now = await state.b.change(ada());
      await drawB();
      return [say(`World B agreed at once. ${agreedWords(now.record)}.`, "yes"), more("What they agree now", agreement(now))];
    },
  },
  {
    title: "Send an agent",
    text: "It may look around and leave an order. Nothing else.",
    button: "Send",
    async run() {
      const agent = new Agent(config.agent);
      const note = await state.b.allowAgent(await agent.idAt(state.b.base), MAY);
      const run = await agent.send(note, state.b.entry.answer.user.replace("wow/user/", "user "));
      state.agent = agent;
      await drawB();
      return [say("The agent crossed too. World B knows whose agent it is.", "yes"), more("What the agent showed World B", facts([["The agent", run.agent], ["Acting for", `${run.acts_for} (World B's name for Ada)`], ["May", "read, watch, enter, and write on the order board"], ["World B is not told", `that the agent came from ${run.came_from}`]]))];
    },
  },
  {
    title: "Let it order",
    text: "Ada allowed this.",
    button: "Order",
    async run() {
      const r = await state.agent.try("order");
      if (r.status !== 200) throw new Error(`World B refused the order: ${r.reason}`);
      await drawB();
      return [say("Done. One lantern is on the order board.", "yes")];
    },
  },
  {
    title: "Let it overstep",
    text: "The agent tries to change a price. Ada never allowed that.",
    button: "Try",
    async run() {
      const r = await state.agent.try("price");
      if (r.status !== 403) throw new Error(`World B should have refused, but answered ${r.status}.`);
      return [say("Refused. World B stopped it, not the agent.", "no"), more("What World B answered", facts([["Answer", `${r.status}, ${r.reason}`]]))];
    },
  },
  {
    title: "Take it back",
    text: "Ada stops the agent. It then tries to order again.",
    button: "Stop it",
    async run() {
      const { at } = await state.b.withdrawAgent();
      let { stream } = await state.agent.state();
      while (stream.open && Date.now() - at < 6000) { await new Promise((r) => setTimeout(r, 50)); ({ stream } = await state.agent.state()); }
      const again = await state.agent.try("order");
      if (stream.open || again.status !== 403) throw new Error("World B did not stop the agent.");
      state.stopped = true;
      await drawB();
      const { entries } = await state.b.log();
      const acted = entries.filter((e) => e.actors.length && e.method !== "GET");
      return [say("The agent is out. Its next order was refused and its live view closed.", "no"), more("World B's record of the agent", facts([["Live view", `closed: ${stream.closed.reason}`], ...acted.map((e) => [`${e.method} ${e.decision}`, `${e.actors.join(", ")} for ${e.subject}, ${e.path}`])]))];
    },
  },
  {
    title: "Leave",
    text: "Ada ends the agreement and leaves World B.",
    button: "Leave",
    async run() {
      await state.b.end();
      const theirs = await state.b.theirRecords();
      const same = await state.b.sameRecords();
      state.left = true;
      $("where-b").textContent = "Ada left";
      draw("map-b", []);
      return [say(`The agreement has ended. ${same ? "Ada and World B keep the same" : "World B does not keep the same"} ${theirs.length} records.`, same ? "yes" : "no"), more("The records", ...theirs.map((k) => el("pre", { textContent: JSON.stringify(k, null, 1), tabIndex: 0 })))];
    },
  },
];
const CROSSING = steps.length;

/** What Ada may do after she left: come back as somebody World B knows. */
const returning = [
  {
    title: "Let World B know her",
    text: "Ada comes back, and agrees to be recognized. She gets one lasting ID, for World B alone.",
    button: "Agree",
    async run() {
      const { visits } = await askAtDoor(state.b.base);
      await keys.forget(state.b.base);
      const first = await Visit.begin(state.b.base, location.origin, lasting);
      if (first.remembered === false) throw new Error("World B's list of visitors is full today. It will not know Ada next time.");
      state.b = await Visit.begin(state.b.base, location.origin, lasting);
      await state.b.enter(ada());
      state.left = false;
      if (!state.b.knownSince || state.b.key.did !== first.key.did) throw new Error("World B did not recognize Ada.");
      state.agent = new Agent(config.agent);
      state.stopped = false;
      state.note = await state.b.allowAgent(await state.agent.idAt(state.b.base), MAY);
      await state.agent.send(state.note, "Ada");
      await drawB("Ada is back, with her agent");
      return [say("World B knew her. No other world ever sees this ID.", "yes"), more("What World B remembers", facts([["Ada", `known since ${state.b.knownSince}, as a scrambled form of her ID`], ["It forgets her", `after ${visits.known_days} days away`], ["Each visit", `kept ${visits.visit_days} days, so that it can still ban someone who left`], ["The ID itself", "is in the agreement they signed, and goes when her pass ends"], ["Her key", "stays in this browser. No page can copy it out, but the browser may delete it."]]))];
    },
  },
  {
    title: "Ban her",
    text: "Now you run World B. Ban Ada for an hour, and see her and her agent try to come back.",
    button: "Ban",
    async run() {
      await state.b.banMe();
      const back = await Visit.begin(state.b.base, location.origin, lasting).then(() => null, (error) => error.answer);
      const agentBack = await new Agent(config.agent).send(state.note, "Ada").then(() => null, (error) => error.message);
      const order = await state.agent.try("order");
      if (!back || !agentBack || order.status !== 403) throw new Error("World B did not keep Ada or her agent out.");
      state.out = state.stopped = true;
      await drawB("Ada is banned");
      return [say("Refused, both of them. The ban holds in World B only.", "no"), more("What World B told Ada", facts([["Answer", back.error], ["Reason", back.reason], ["Until", day(back.until)], ...(back.contact ? [["Write to", back.contact]] : []), ["It told her agent", agentBack]]))];
    },
  },
  {
    title: "Forget the key",
    text: "Ada can delete her key for World B. The ban on the old ID stays, but World B recognizes a key, not a person. Without it, she is new.",
    button: "Forget",
    async run() {
      const answer = await forgetMe(state.b.base, keys);
      state.b = await Visit.begin(state.b.base, location.origin, lasting);
      await state.b.enter(ada());
      if (state.b.knownSince) throw new Error("World B still knows Ada.");
      await forgetMe(state.b.base, keys);
      state.out = false;
      await drawB("Ada is here, as someone new");
      return [say("World B let her in as a new visitor. A ban stops a returning ID, not a determined person.", "yes"), more("What World B did", facts([["Known visitor", answer && answer.was_known ? "dropped, because she asked" : "it did not answer"], ["The ban on the old ID", answer && answer.banned_until ? `stays until ${day(answer.banned_until)}` : "none"], ["Also lost", "anything World B had tied to the old ID"]]))];
    },
  },
];

/** After each step in World B: say so when it shows Ada something it agreed not to. */
async function watchWords() {
  if (!state.b || !state.b.agreements.length) return;
  kept.set("records", [...kept.get("records", []).filter((k) => k.record.visitor !== state.b.key.did), ...state.b.agreements.map((k) => ({ ...k, terms: state.b.terms }))].slice(-20)); // the terms hold the world's key, which shows later whose signature it is
  if (state.left || state.out) return;
  const broken = await state.b.brokenWords();
  if (!broken.length) return;
  problem.replaceChildren(`World B broke its word. ${broken.join(" ")} Ada has the record that World B signed.`);
  problem.hidden = false;
}

/** The step to take now, and below it what has happened, the latest first. */
function show() {
  const cards = [];
  const countOf = (i) => (i < CROSSING ? `${i + 1} of ${CROSSING}` : `${i - CROSSING + 1} of ${returning.length}`);
  if (state.step < steps.length) {
    const step = steps[state.step];
    const card = el("li", { className: "now" }, el("h2", {}, el("span", { textContent: step.title }), el("span", { className: "count", textContent: countOf(state.step) })));
    const button = el("button", { className: "go", textContent: step.button });
    button.addEventListener("click", () => act(step, card, button));
    card.append(...(step.text ? [say(step.text)] : []), ...(step.body ? step.body(button) : []), button);
    cards.push(card);
  } else {
    const again = el("button", { className: "go", textContent: "Start again" });
    again.addEventListener("click", () => location.reload());
    if (steps.length === CROSSING) {
      const back = el("button", { className: "go", textContent: "She comes back" });
      back.addEventListener("click", () => { steps.push(...returning); show(); document.querySelector(".now .go").focus({ preventScroll: true }); });
      again.className = "other";
      cards.push(el("li", { className: "now" }, el("h2", { textContent: "Ada left" }), say("She chose what to share and what to refuse, sent an agent, stopped it, and left."), back, again));
    } else cards.push(el("li", { className: "now" }, el("h2", { textContent: "That is all" }), say("Ada chose what to share, what to refuse, and when to be known."), again));
  }
  for (let i = state.step - 1; i >= 0; i -= 1) {
    const past = el("li", { className: "past" }, el("h2", { textContent: steps[i].title }), ...state.done[i]);
    past.dataset.step = String(i + 1);
    cards.push(past);
  }
  $("steps").replaceChildren(...cards);
  document.querySelector(".now").append(problem); // where the person is looking
}

async function act(step, card, button) {
  button.disabled = true;
  problem.hidden = true;
  try {
    state.done[state.step] = await step.run(card);
    state.step += 1;
    // Look before the next button shows: a look that overlaps a change would call an honest world a liar.
    try { await watchWords(); } finally { show(); }
    document.querySelector(".now .go").focus({ preventScroll: true });
    document.querySelector(".now").scrollIntoView({ block: "nearest", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  } catch (error) {
    problem.textContent = error.message;
    problem.hidden = false;
    button.disabled = false;
  }
}

async function begin() {
  try {
    config = await (await fetch("/config.json")).json();
    if (config.b_run_by) $("owners").replaceChildren(el("b", { textContent: `Worlds A and C are ours. World B is run by ${String(config.b_run_by).slice(0, 80)}.` }), " Ada is made up.");
    [state.termsB, state.termsC] = await Promise.all([Visit.terms(config.b), Visit.terms(config.c)]);
  } catch (error) {
    const again = el("button", { className: "go", textContent: "Try again" });
    again.addEventListener("click", begin);
    $("steps").replaceChildren(el("li", { className: "now" }, el("h2", { textContent: "A world does not answer" }), say(error.message), again));
    return;
  }
  draw("map-a", []);
  draw("map-b", []);
  show();
}
await begin();
