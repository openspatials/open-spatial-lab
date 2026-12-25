import { ADA, Agent, Visit } from "../visitor.mjs";

const NAMES = { display_name: "Her name", avatar: "Her avatar", preferences: "Her height and captions", no_adverts: "No adverts, please", age: "her age", home_address: "her home address" };
const MAY = ["read", "observe", "enter", "order"];
const $ = (id) => document.getElementById(id);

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
const facts = (rows) => el("dl", {}, ...rows.flatMap(([k, v]) => [el("dt", { textContent: k }), el("dd", { textContent: v })]));
const more = (title, ...body) => el("details", {}, el("summary", { textContent: title }), ...body);
const say = (text, kind = "") => el("p", { textContent: text, className: kind });
/** Every entry carries these two, whatever a world asks for (web/wow-handshake.mjs). */
const ALSO = ["Also sent", "that a person is at the controls, and an ID made for this visit"];
const list = (words) => words.join(", ") || "nothing";

const told = {
  avatar: (v) => `a file, at an address made for this visit only: ${v.uri}`,
  preferences: (v) => `${v.preferred_height_m} m tall, captions ${v.captions ? "on" : "off"}`,
  no_adverts: (v) => (v ? "yes" : "no"),
};
const value = (claim) => (told[claim.name] || String)(claim.value);

const state = { step: 0, done: [] };
let config;

function draw(id, things, extras = []) {
  const dots = things.flatMap((t) => {
    const [x, z] = [t.localTransform[12], t.localTransform[14]];
    const orders = (t.children || []).filter((c) => c.label.startsWith("Order"));
    return [
      mark("rect", { class: "thing", x: x - 0.45, y: z - 0.45, width: 0.9, height: 0.9, rx: 0.2 }),
      mark("text", { x, y: z + 0.95 }, t.label),
      ...orders.slice(-4).map((_, i) => mark("circle", { class: "order", cx: x - 0.2 + i * 0.25, cy: z, r: 0.13 })),
    ];
  });
  $(id).replaceChildren(...dots, ...extras);
}
const person = (x, y) => [mark("circle", { class: "ada", cx: x, cy: y, r: 0.32 }), mark("text", { x, y: y - 0.5 }, "Ada")];
const helper = (x, y) => [mark("circle", { class: "agent", cx: x, cy: y, r: 0.26 }), mark("text", { x, y: y - 0.45 }, "Agent")];

async function drawB() {
  const extras = (state.adverts || []).flatMap((a, i) => {
    const y = -2.75;
    const x = -3.1 + i * 3.1;
    return [mark("rect", { class: "advert", x: x - 1.45, y: y - 0.35, width: 2.9, height: 0.7, rx: 0.12 }), mark("text", { x, y: y + 0.12 }, a.stays ? "Sponsor sign" : a.label)];
  });
  extras.push(...person(-2.2, 1.6));
  if (state.agent && !state.stopped) extras.push(...helper(2.2, 1.6));
  draw("map-b", await state.b.things(), extras);
}

const steps = [
  {
    title: "Enter World A",
    text: "World A asks for one thing: a name.",
    button: "Enter",
    async run() {
      state.a = await Visit.begin(config.a, location.origin);
      const entry = await state.a.enter(ADA);
      const [portal] = await state.a.portals();
      state.portal = portal;
      draw("map-a", await state.a.things(), person(1.4, 0.2));
      $("where-a").textContent = "Ada is here";
      state.b = await Visit.begin(portal.destination, location.origin);
      state.asks = (await state.b.world()).claims;
      return [say("Ada is in. World A got the one thing it asked for.", "yes"), more("What World A saw", facts([["Sent", list(entry.sent.map((n) => NAMES[n]))], ALSO, ["Its doorway leads to", portal.destination]]))];
    },
  },
  {
    title: "Cross to World B",
    text: "World B asks for four things. Untick what Ada keeps back.",
    button: "Cross",
    body() {
      return el("ul", { className: "asks" }, ...state.asks.map((c) => el("li", {}, el("label", {}, el("input", { type: "checkbox", name: c.name, checked: true }), el("span", {}, `${NAMES[c.name]}${c.required ? " (needed to enter)" : ""}`, ...(c.terms ? [el("small", { textContent: `World B says: ${c.terms}` })] : []))))));
    },
    async run(card) {
      const kept = [...card.querySelectorAll("input:not(:checked)")].map((i) => i.name);
      const entry = await state.b.enter(ADA, kept);
      const { outcome, not_satisfied: missed } = entry.answer;
      if (outcome === "deny") {
        state.b = await Visit.begin(state.portal.destination, location.origin);
        throw new Error(`World B said no. It needs: ${list(missed.filter((c) => c.required).map((c) => NAMES[c.name].toLowerCase()))}.`);
      }
      await state.a.leave();
      const got = await state.b.received();
      const shown = await state.b.adverts();
      state.adverts = shown.adverts;
      draw("map-a", await state.a.things());
      $("where-a").textContent = "Ada left";
      $("where-b").textContent = outcome === "proceed" ? "Ada is here" : "Ada is here, in part";
      await drawB();
      const words = outcome === "proceed" ? "Ada is in. World B met everything she asked." : `Ada is in, in part. ${shown.left_out ? `${shown.left_out} adverts are gone, but the sponsor sign stays.` : "World B did not get everything it asked for."}`;
      const never = Object.keys(ADA.claims).filter((n) => !got.received.some((r) => r.name === n));
      return [say(words, "yes"), more("What World B asked for and received", facts([
        ...got.asked.map((c) => { const r = got.received.find((x) => x.name === c.name); return [NAMES[c.name], r ? value(r) : "asked for, not sent"]; }),
        ALSO,
        ["Never sent", list(never.map((n) => NAMES[n].toLowerCase()))],
        ["Its answer", [outcome === "proceed-in-part" ? "in part" : "in", ...missed.map((c) => `${NAMES[c.name]}: ${c.reason}`)].join(". ")],
      ]))];
    },
  },
  {
    title: "Send an agent",
    text: "Ada lets an agent look around World B and leave one kind of order. Nothing else.",
    button: "Send",
    async run() {
      const agent = new Agent(config.agent);
      const { id } = await agent.about();
      const note = await state.b.allowAgent(id, MAY);
      const run = await agent.send(note, state.b.entry.answer.user.replace("wow/user/", "user "));
      state.agent = agent;
      $("where-b").textContent = "Ada and her agent";
      await drawB();
      return [say("The agent crossed too. World B knows whose agent it is.", "yes"), more("What the agent showed World B", facts([["The agent", run.agent], ["Acting for", `${run.acts_for} (World B's name for Ada)`], ["May", "read, watch, enter, and leave orders on the order board"], ["World B is not told", `that the agent came from ${run.came_from}`]]))];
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
    text: "The agent tries to change the lantern's price. Ada never allowed that.",
    button: "Try",
    async run() {
      const r = await state.agent.try("price");
      if (r.status !== 403) throw new Error(`World B should have refused, but answered ${r.status}.`);
      return [say("Refused. World B stopped it, not the agent.", "no"), more("What World B answered", facts([["Answer", `${r.status}, ${r.reason}`]]))];
    },
  },
  {
    title: "Take it back",
    text: "Ada withdraws. The agent then tries to order again.",
    button: "Withdraw",
    async run() {
      const { at } = await state.b.withdrawAgent();
      let { stream } = await state.agent.state();
      while (stream.open && Date.now() - at < 6000) { await new Promise((r) => setTimeout(r, 50)); ({ stream } = await state.agent.state()); }
      const again = await state.agent.try("order");
      if (stream.open || again.status !== 403) throw new Error("World B did not stop the agent.");
      state.stopped = true;
      $("where-b").textContent = "Ada is here, her agent is out";
      await drawB();
      const { entries } = await state.b.log();
      const acted = entries.filter((e) => e.actors.length && e.method !== "GET");
      return [say("The agent is out. Its next order was refused and its live view closed.", "no"), more("World B's record of the agent", facts([["Live view", `closed: ${stream.closed.reason}`], ...acted.map((e) => [`${e.method} ${e.decision}`, `${e.actors.join(", ")} for ${e.subject}, ${e.path}`])]))];
    },
  },
];

function show() {
  $("steps").replaceChildren(...steps.map((step, i) => {
    const now = i === state.step;
    const card = el("li", { className: now ? "now" : i < state.step ? "past" : "later" }, el("h2", { textContent: `${i + 1}. ${step.title}` }));
    if (i < state.step) card.append(...state.done[i]);
    if (now) {
      const button = el("button", { textContent: step.button });
      button.addEventListener("click", () => act(step, card, button));
      card.append(say(step.text), ...(step.body ? [step.body()] : []), button);
    }
    return card;
  }));
  if (state.step === steps.length) {
    const again = el("button", { textContent: "Again" });
    again.addEventListener("click", () => location.reload());
    $("steps").append(el("li", { className: "now" }, el("h2", { textContent: "That is the whole crossing" }), say("Ada chose what to share, sent an agent, and stopped it."), again));
  }
}

async function act(step, card, button) {
  button.disabled = true;
  $("problem").hidden = true;
  try {
    state.done[state.step] = await step.run(card);
    state.step += 1;
    show();
    document.querySelector(".now button").focus({ preventScroll: true });
    document.querySelector(".now").scrollIntoView({ block: "nearest", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  } catch (error) {
    $("problem").textContent = error.message;
    $("problem").hidden = false;
    button.disabled = false;
  }
}

config = await (await fetch("/config.json")).json();
if (config.b_run_by) $("owners").replaceChildren(el("b", { textContent: `World A is ours. World B is run by ${config.b_run_by}.` }), " They are separate programs with separate addresses, keys and permission records, and separate people run them.");
draw("map-a", []);
draw("map-b", []);
show();
