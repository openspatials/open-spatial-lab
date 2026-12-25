import { ADA, Visit } from "../../crossing-demo/visitor.mjs";
import { Account, Errand, unfold } from "../errand.mjs";

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const el = (tag, props = {}, ...children) => { const node = Object.assign(document.createElement(tag), props); node.append(...children); return node; };
const press = (textContent, onclick, kind = "") => el("button", { className: `press ${kind}`, type: "button", textContent, onclick });
const clock = (s) => new Date(s * 1000 - state.side.account.ahead).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" });
const coins = (n) => `${n} coin${n === 1 ? "" : "s"}`;

/** The code says errand; the page says order. */
const plain = (words) => words.replaceAll("errand", "order");

const TIMES = [[30, "30 seconds"], [120, "2 minutes"], [600, "10 minutes"]];
const WHERE = { waiting: "home", crossing: "door", in_shop: "shop", price: "shop" };
const OVER = ["bought", "too_dear", "too_late", "stopped", "refused", "failed"];
const form = { limit: 15, seconds: 120 };
const state = { errand: null, seen: null, lines: [], result: null };
let config;

/** The person's side of a demo step: an account at the bank and the shop's address, which the bank knows. */
async function prepare() {
  const account = await Account.open(config.bank, ADA.claims.display_name);
  const { shops: [shop] } = await (await fetch(new URL("shops", config.bank), { cache: "no-store" })).json();
  return { account, shop };
}
const send = (side, limit, seconds, orders) => Errand.send({ ...side, agent: config.agent, limit, seconds, orders });

async function until(errand, done, tick = () => {}) {
  for (;;) {
    const seen = await errand.state();
    tick(seen);
    if (done(seen.state) || OVER.includes(seen.state)) return seen;
    await sleep(200);
  }
}

function scene(at, says = "", lantern = false) {
  $("scene").dataset.at = at;
  $("scene").classList.toggle("has-lantern", lantern);
  $("says").textContent = says;
}

const card = (...children) => $("errand").replaceChildren(...children);
const said = (big, small) => el("div", {}, el("p", { className: "big", textContent: big }), el("p", { textContent: small }));
/** Say a step to people who cannot see the picture. */
const tell = (words) => { if ($("status").textContent !== words) $("status").textContent = words; };
const lasts = () => TIMES.find(([s]) => s === form.seconds)[1];

/** The order, with one thing to do. The limits open when asked for. */
function ready() {
  scene("home");
  const words = el("p", { className: "big" });
  const out = el("output", {});
  const less = el("button", { className: "step", type: "button", textContent: "−", ariaLabel: "One coin less" });
  const more = el("button", { className: "step", type: "button", textContent: "+", ariaLabel: "One coin more" });
  const time = el("select", { id: "time", onchange: () => { form.seconds = Number(time.value); show(); } }, ...TIMES.map(([value, textContent]) => el("option", { value, textContent, selected: value === form.seconds })));
  const show = () => {
    out.textContent = form.limit;
    less.disabled = form.limit <= 1;
    more.disabled = form.limit >= state.side.account.coins;
    words.textContent = `Buy one lantern for ${coins(form.limit)} or less, within ${lasts()}.`;
  };
  const by = (n) => () => { form.limit += n; show(); };
  less.onclick = by(-1);
  more.onclick = by(1);
  form.limit = Math.min(form.limit, state.side.account.coins);
  show();
  card(el("div", {}, words, el("details", { className: "limits" }, el("summary", { textContent: "Change the limits" }),
    el("div", { className: "fields" }, el("div", {}, el("span", { textContent: "Most it may cost" }), less, out, more), el("div", {}, el("label", { htmlFor: "time", textContent: "Time" }), time)))), press("Send your agent", run));
  views();
}

/** One errand, from the press to its end. The Stop button is there the whole time. */
async function run() {
  $("problem").hidden = true;
  Object.assign(state, { errand: null, seen: null, lines: [], result: null, told: null });
  const line = said("Your agent sets off.", "");
  const [big, left] = line.children;
  const stop = press("Stop", async () => { stop.disabled = true; state.told = await state.errand.stop().catch((e) => { fail(e); stop.disabled = false; return null; }); }, "stop");
  stop.disabled = true;
  card(line, stop);
  views();
  try {
    const errand = state.errand = await send(state.side, form.limit, form.seconds, {});
    stop.disabled = false;
    stop.focus({ preventScroll: true });
    const tick = async (seen) => {
      const price = (seen.steps.find((s) => s.price) || {}).price;
      const words = { waiting: "Your agent sets off.", crossing: "Your agent goes to the shop’s world.", in_shop: "Your agent asks for the price.", price: `The lantern costs ${coins(price)}. Your agent pays.` }[seen.state];
      if (words) { big.textContent = words; tell(words); scene(WHERE[seen.state], { in_shop: "How much?", price: `Here are ${coins(price)}.` }[seen.state]); }
      left.textContent = `${Math.max(0, Math.ceil(errand.left()))} seconds left`;
      if (state.seen !== seen.state) { state.seen = seen.state; await look(); }
    };
    // A stop that came too late leaves the agent on its way back with the lantern. An agent that never answers is not waited for.
    const end = await until(errand, () => (state.told && state.told.was !== "spent") || errand.left() < -5, (seen) => { tick(seen).catch(() => {}); });
    await finish(end);
  } catch (error) { fail(error); ready(); }
}

/** What happened, by the bank's own statement. The agent's word is not enough: it could say that it bought nothing. */
async function finish(end) {
  const { errand, side } = state;
  const last = end.steps.at(-1) || {};
  const statement = async () => { const { coins: now, lines } = await side.account.look(); side.account.coins = now; return lines.find((l) => l.errand === errand.key.did); };
  let sale = await statement();
  if (!sale && !state.told) { await errand.stop(); sale = await statement(); } // after a stop nothing more can be bought, and the coins set aside are free
  state.result = sale ? "bought" : state.told && state.told.stopped ? "stopped" : end.state === "too_dear" ? "too_dear" : end.state === "too_late" || last.code === "errand_ended" || (state.told && state.told.was === "ended") ? "too_late" : "refused";
  await look();
  const have = `You have ${coins(side.account.coins)}.`;
  const next = side.account.coins < 12
    ? press("Start again", async () => { try { state.side = await prepare(); again(); } catch (error) { fail(error); } })
    : press("Send it again", again);
  scene("home", "", Boolean(sale));
  let box;
  if (sale) {
    const receipt = end.bought && await errand.receiptHolds(end.bought.receipt).catch(() => null);
    const real = receipt && receipt.transaction === sale.transaction;
    const late = state.told ? "It was bought before you pressed Stop. " : "";
    box = said(`You bought a lantern for ${coins(-sale.coins)}.`, `${late}${real ? "" : "Your bank says so, but your agent brought no receipt from the shop. "}${have}`);
    if (real) box.append(el("details", {}, el("summary", { textContent: "See the shop’s signed receipt" }), el("pre", { textContent: JSON.stringify(receipt, null, 2) })));
  } else {
    box = {
      stopped: () => said("Stopped. Nothing was bought.", have),
      too_dear: () => said("Too expensive. Nothing was bought.", `The lantern costs ${coins(last.price)}. Your limit was ${errand.limit}. ${have}`),
      too_late: () => said("The time ran out. Nothing was bought.", have),
      refused: () => said("Nothing was bought.", `${plain(last.error || "Your agent did not say why.")} ${have}`),
    }[state.result]();
  }
  tell(box.firstChild.textContent);
  card(box, next);
  next.focus({ preventScroll: true });
}
function again() { Object.assign(state, { errand: null, lines: [], result: null, told: null }); ready(); $("errand").querySelector(".press").focus({ preventScroll: true }); }

function fail(error) {
  $("problem").textContent = `Something went wrong: ${error.message}`;
  $("problem").hidden = false;
}

async function look() {
  if (state.errand) state.lines = (await state.errand.shopRecord().catch(() => ({ lines: state.lines }))).lines;
  views();
}

/** The two lists. The first is read from the shop's own record of this errand, and the second one searches it. */
function views() {
  const { lines, result } = state;
  const row = (words, small, mark = "") => el("li", { className: mark }, el("span", { textContent: words }), ...(small ? [el("small", { textContent: small })] : []));
  const find = (what) => lines.find((l) => l[what]);
  const [note, sale, stopped] = [find("note"), find("sold"), find("stopped")];
  const refused = lines.filter((l) => l.refused && !/header is required/.test(l.refused)).at(-1);
  const over = Boolean(result);
  $("saw").querySelector("h2").textContent = over ? "The shop learned" : "The shop will learn";
  $("saw").querySelector("ul").replaceChildren(...(over && !note ? [row(stopped || result === "stopped" ? "That an order was stopped" : "Nothing", "No agent came in.")] : [
    row("An agent came", note && `It is called ${note.brought_by}.`, note ? "known" : ""),
    row("Someone allowed it", note ? `Until ${clock(note.note.exp)}. The bank does not say who.` : "The bank does not say who.", note ? "known" : ""),
    ...(over && !sale ? [] : [row(sale ? `${coins(sale.price)} were paid` : "What was paid", sale && "From a name used only once.", sale ? "known" : "")]),
    ...(refused ? [row("It refused the agent", null, "known")] : []),
    ...(over && stopped && result === "stopped" ? [row("The order was stopped", null, "known")] : []),
  ]));

  const all = lines.length ? unfold(lines) : null;
  const searched = (what, value, small) => {
    const found = all !== null && new RegExp(`(^|[^A-Za-z0-9])${value.replace(/[^\w-]/g, "\\$&")}([^A-Za-z0-9]|$)`, "i").test(all);
    return row(what, found ? "The shop wrote it down." : all === null ? small : null, all === null ? "" : found ? "found" : "clear");
  };
  $("unseen").querySelector("h2").textContent = over ? "The shop did not learn" : "The shop will not learn";
  $("unseen").querySelector("ul").replaceChildren(
    searched("Your name", ADA.claims.display_name, "Ada"),
    searched("Your bank account", state.side.account.id),
    searched("Your name in your own world", state.a.subject));
  $("unseen").querySelector("p").hidden = !lines.length;
  $("record").hidden = !lines.length;
  $("record").querySelector("pre").textContent = lines.map((l) => JSON.stringify(l, null, 1)).join("\n");
}

/** Five ways to cheat. Each is a whole errand with an account of its own, and an agent that ignores the person. */
const careless = { careless: true, quick: true };
/** Send an agent that waits in the shop, then cheat. If it did not get in, that refusal is the answer. */
async function fromInside(side, seconds, cheat) {
  const errand = await send(side, 15, seconds, { ...careless, wait: true });
  const seen = await until(errand, (s) => s === "in_shop");
  return seen.state === "in_shop" ? cheat(errand) : seen.steps.at(-1);
}
const TRICKS = [
  { title: "Pay more than you allowed", async run(side) {
    return (await until(await send(side, 5, 60, careless), () => false)).steps.at(-1);
  } },
  { title: "Buy after the time is over", run: (side, say) => fromInside(side, 8, async (errand) => {
    for (; errand.left() > -0.4; await side.account.look()) { say(`The agent waits in the shop until the time is over: ${Math.max(0, Math.ceil(errand.left()))}`); await sleep(200); }
    return errand.tell("buy");
  }) },
  { title: "Buy a second lantern", sold: 1, async run(side) {
    const errand = await send(side, 30, 60, careless);
    const first = await until(errand, () => false);
    if (first.state !== "bought") throw new Error("The first lantern was not sold.");
    return errand.tell("buy");
  } },
  { title: "Give the order to another agent", run: (side) => fromInside(side, 60, async (errand) => {
    const tries = Object.values(await errand.tell("copy"));
    return tries.find((t) => t.status < 400) || tries[0];
  }) },
  { title: "Buy after you stopped it", run: (side) => fromInside(side, 60, async (errand) => {
    await errand.stop();
    return errand.tell("buy");
  }) },
];

function tricks() {
  $("tricks").replaceChildren(...TRICKS.map((trick) => {
    const result = el("p", { className: "result", ariaLive: "polite" });
    const button = press("Try", async () => {
      button.disabled = true;
      Object.assign(result, { className: "result", textContent: "The agent is on its way." });
      try {
        const side = await prepare();
        const end = await trick.run(side, (words) => { result.textContent = words; });
        const sold = (await side.account.look()).lines.filter((l) => l.errand).length; // the bank's word, not the agent's
        const held = end.code && end.by && sold === (trick.sold || 0);
        Object.assign(result, { className: `result ${held ? "held" : "broke"}`, textContent: held ? `The ${end.by} refused. ${plain(end.error)}` : `Not refused. ${end.error || ""}` });
      } catch (error) { Object.assign(result, { className: "result broke", textContent: `It did not run: ${error.message}` }); }
      button.disabled = false;
    }, "quiet");
    button.ariaLabel = `Try: ${trick.title}`;
    return el("li", {}, el("p", { textContent: trick.title }), result, button);
  }));
}

try {
  config = await (await fetch("/config.json")).json();
  state.a = await Visit.begin(config.a, location.origin);
  await state.a.enter(ADA);
  state.side = await prepare();
  ready();
  tricks();
} catch (error) { card(said("The demo did not start.", "Reload the page to try again.")); fail(error); }
