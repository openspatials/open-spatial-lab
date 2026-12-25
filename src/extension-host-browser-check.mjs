// The extension host in a web page, step 1 of 2: every host case of src/fixtures/extension-host/cases.mjs (each case
// that is not a panel case, isPanelCase), run by browser-check.html?part=host with each extension in its own module Web
// Worker, plus web-sandbox-is-worker. Reported as one check per case, the ids prefixed "web-". The panel cases run in
// step 2, src/extension-host-panel-browser-check.mjs; together the two hold every browser case and its planted faults.
//
// It serves the code folder on OSL_EXTENSION_HOST_BROWSER_PORT (default 18341) and opens the page in Chrome for Testing,
// headless, through puppeteer-core (src/fixtures/extension-host/host-page-run.mjs). The network cases fetch from the
// check's own test server (fixtures/extension-host/net-server.mjs) on a second, free port of 127.0.0.1, with CORS
// headers for the page's origin; its address reaches the page as ?net=. The browser and both ports are always closed,
// including on failure.
import { nodeChecks } from "../tools/behavior/node-checks.mjs";
import { missingSandbox, runWith } from "../tools/check-needs.mjs";
import { CASES, isPanelCase } from "./fixtures/extension-host/cases.mjs";
import { runHostPage } from "./fixtures/extension-host/host-page-run.mjs";

const { check, finish } = nodeChecks("extension-host-browser");
runWith(await missingSandbox());
const PORT = Number(process.env.OSL_EXTENSION_HOST_BROWSER_PORT) || 18341;

const { results, problem } = await runHostPage({ port: PORT, part: "host" });
// OSL_CASE_TIMES=1 lists the slowest cases (the page's own time for each).
if (process.env.OSL_CASE_TIMES) console.log(`case times (ms): ${[...results.values()].sort((a, b) => (b.ms || 0) - (a.ms || 0)).slice(0, 12).map((item) => `${item.id} ${item.ms}`).join(", ")}`);
for (const item of CASES.filter((entry) => entry.only !== "node" && !isPanelCase(entry))) {
  await check(`web-${item.id}`, item.says, () => {
    const result = results.get(item.id);
    if (!result) throw new Error(`the page reported no result${problem ? ` (${problem})` : ""}`);
    if (!result.ok) throw new Error(result.detail);
  });
}

const HOST = "runtime/extension-host/extension-host.mjs";
const WEB = "runtime/extension-host/sandbox-web.mjs";
const UE_BINDING = "runtime/extension-host/bindings/ue-core.mjs";
await finish({ checkFile: "src/extension-host-browser-check.mjs", faults: [
  { statement: "web-net-no-credentials", name: "use credentials: \"include\"", expect: /saw a cookie/,
    edits: [{ file: UE_BINDING, find: "credentials: \"omit\",", replace: "credentials: \"include\"," }] },
  { statement: "web-net-redirect-refused", name: "follow redirects", expect: /redirect target was requested/,
    edits: [{ file: UE_BINDING, find: "redirect: \"manual\",", replace: "redirect: \"follow\"," }] },
  { statement: "web-net-fetch-ok", name: "send the result to every attachment", expect: /reached another attachment/,
    edits: [{ file: UE_BINDING, find: "const targets = [request.attachment];", replace: "const targets = attachments();" }] },
  { statement: "web-grant-live", name: "apply a grant change only on reload", expect: /without a reload/,
    edits: [{ file: HOST, find: "  function setGrant(index, next) {\n", replace: "  function setGrant(index, next) {\n    return { ok: true, error: null, grant: [] };\n" }] },
  { statement: "web-cpu-watchdog", name: "disable the watchdog timer in the web adapter", expect: /did not end the run/,
    edits: [{ file: WEB, find: "const watchdog = setTimeout(() => expire(), budgetMs);", replace: "const watchdog = null;" }] },
  { statement: "web-memory-growth", name: "do not write the cap", expect: /never returned -1/,
    edits: [{ file: HOST, find: "const capped = capMemory(code, budgetPages);", replace: "const capped = code;" }] },
  { statement: "web-ue-core-timer-directed", name: "send the event to every attachment", expect: /set no timer got a timer event/,
    edits: [{ file: HOST, find: "const targets = [timer.attachment];", replace: "const targets = [...attachments];" }] },
  { statement: "web-integrity", name: "skip the hash check", expect: /a wrong integrity loads/,
    edits: [{ file: HOST, find: "if (digest !== declaration.module.integrity)", replace: "if (false)" }] },
  { statement: "web-event-soft-overrun", name: "end the worker at the soft limit", expect: /ended at the soft limit/,
    edits: [{ file: HOST, find: "const hardMs = kind === \"init\" ? limits.initMs : limits.eventHardMs;", replace: "const hardMs = kind === \"init\" ? limits.initMs : limits.eventMs;" }] },
  { statement: "web-second-budget-holds", name: "no hold", expect: /no event of the busy extension was held/,
    edits: [{ file: HOST, find: "if (usedMs() >= limits.secondMs) return hold(item);", replace: "if (false) return hold(item);" }] },
  { statement: "web-sandbox-is-worker", name: "run the guest on the main page instead of in a Worker", expect: /not a DedicatedWorkerGlobalScope/,
    edits: [{ file: WEB, find: "const worker = new Worker(new URL(import.meta.url), { type: \"module\" });", replace: [
      "const worker = (() => {",
      "  const page = new EventTarget(), guest = new EventTarget();",
      "  const send = (target, data) => setTimeout(() => target.dispatchEvent(new MessageEvent(\"message\", { data })), 0);",
      "  page.postMessage = (data) => send(guest, data);",
      "  page.terminate = () => {};",
      "  guest.addEventListener(\"message\", (event) => runGuest({ post: (data) => send(page, data), onMessage: (handler) => guest.addEventListener(\"message\", (next) => handler(next.data)) }, event.data), { once: true });",
      "  return page;",
      "})();",
    ].join("\n") }] },

] });
