// The extension host in a web page, step 2 of 2: the panel cases of src/fixtures/extension-host/cases.mjs
// (isPanelCase: ue:host@0.3.0 panels on the page, the keyboard and size cases, and the card on a surface in the world),
// run by browser-check.html?part=panel. Reported as one check per case, the ids prefixed "web-", each with its planted
// faults. Step 1, src/extension-host-browser-check.mjs, runs the host cases; the engines runner
// (tools/extension-host-engines.mjs) runs both in WebKit and Firefox.
//
// It serves the code folder on OSL_EXTENSION_HOST_PANEL_BROWSER_PORT (default 18342) and opens the page in Chrome for
// Testing, headless, through puppeteer-core (src/fixtures/extension-host/host-page-run.mjs), with the network cases'
// test server on a second, free port. The panel cases load the Lab's panel modules from web/ and the world card cases
// the Scene from runtime/scene-core/; the server serves the whole code folder. The browser and both ports are always
// closed, including on failure.
import { nodeChecks } from "../tools/behavior/node-checks.mjs";
import { missingSandbox, runWith } from "../tools/check-needs.mjs";
import { CASES, isPanelCase } from "./fixtures/extension-host/cases.mjs";
import { runHostPage } from "./fixtures/extension-host/host-page-run.mjs";

const { check, finish } = nodeChecks("extension-host-panel-browser");
runWith(await missingSandbox());
const PORT = Number(process.env.OSL_EXTENSION_HOST_PANEL_BROWSER_PORT) || 18342;

const { results, problem } = await runHostPage({ port: PORT, part: "panel" });
// OSL_CASE_TIMES=1 lists the slowest cases (the page's own time for each).
if (process.env.OSL_CASE_TIMES) console.log(`case times (ms): ${[...results.values()].sort((a, b) => (b.ms || 0) - (a.ms || 0)).slice(0, 12).map((item) => `${item.id} ${item.ms}`).join(", ")}`);
for (const item of CASES.filter((entry) => entry.only !== "node" && isPanelCase(entry))) {
  await check(`web-${item.id}`, item.says, () => {
    const result = results.get(item.id);
    if (!result) throw new Error(`the page reported no result${problem ? ` (${problem})` : ""}`);
    if (!result.ok) throw new Error(result.detail);
  });
}

const FILTER = "web/wow-extension-panel-filter.mjs";
const PANEL = "web/wow-extension-panel.mjs";
const WORLD_PANEL = "web/wow-extension-world-panel.mjs";
await finish({ checkFile: "src/extension-host-panel-browser-check.mjs", faults: [
  { statement: "web-panel-hostile-refused", name: "the filter strips a refused element and shows the rest", expect: /was shown/,
    edits: [{ file: FILTER, find: "if (!PANEL_ELEMENTS.includes(tag)) refuse(`element ${named(tag)} is not allowed`);", replace: "if (!PANEL_ELEMENTS.includes(tag)) continue;" }] },
  { statement: "web-panel-no-outside-load", name: "the image element is built before the check", expect: /the recording server saw [1-9]\d* request/,
    edits: [{ file: FILTER, find: "if (name === \"src\") checkImage(value);", replace: "if (name === \"src\") { new win.Image().src = value; checkImage(value); }" }] },
  { statement: "web-panel-limits", name: "no depth limit", expect: /a document of 17 deep was shown/,
    edits: [{ file: FILTER, find: "if (depth + 1 > PANEL_MAX_DEPTH) refuse(`the document is more than ${PANEL_MAX_DEPTH} elements deep`);", replace: "" }] },
  { statement: "web-panel-click-event", name: "the event goes to every attachment", expect: /the click reached another extension/,
    edits: [{ file: PANEL, find: "const targets = [entry];", replace: "const targets = [...entries.values()];" }] },
  { statement: "web-panel-change-event", name: "the change event carries no value", expect: /the change events/,
    edits: [{ file: PANEL, find: "{ type: \"panel\", attachment: target.attachment, size, id, event, ...(value === undefined ? {} : { value }) }", replace: "{ type: \"panel\", attachment: target.attachment, size, id, event }" }] },
  { statement: "web-panel-full-after-click", name: "the full panel shows at once", expect: /the full panel shows before any click in the card/,
    edits: [{ file: PANEL, find: "const size = entry.view === \"full\" && entry.panels.full ? \"full\"", replace: "const size = entry.panels.full ? \"full\"" }] },
  { statement: "web-panel-frame-holds", name: "the panel is built in the page, not in the frame", expect: /control is covered by|the page left of the frame shows the panel|the page holds [1-9]\d* of the panel's own elements/,
    edits: [{ file: PANEL, find: "const target = frameTarget();", replace: "const target = { doc, root: box, head: box };" }] },
  { statement: "web-rp1-panels-shown", name: "the rml root is refused as an unknown element", expect: /camera\.rml was not shown: .*element rml is not allowed/,
    edits: [{ file: "web/wow-extension-rml.mjs", find: "return `<html>${inner}</html>`;", replace: "return text;" }] },
  { statement: "web-kb-tab-order", name: "the panel traps focus", expect: /Tab from the glance through the card/,
    edits: [{ file: PANEL, find: "    if (event.key === \"Escape\") {\n      event.preventDefault();",
      replace: "    if (event.key === \"Tab\" && !event.shiftKey && event.target === close) {\n      event.preventDefault();\n      (proxies.length ? proxies[0].proxy : close).focus();\n      return;\n    }\n    if (event.key === \"Escape\") {\n      event.preventDefault();" }] },
  { statement: "web-kb-activate", name: "Space on the checkbox sends nothing", expect: /the events/,
    edits: [{ file: PANEL, find: "        proxy.addEventListener(\"change\", () => toggle(control));\n", replace: "" }] },
  { statement: "web-kb-focus-mark", name: "no ring", expect: /no ring shows on order/,
    edits: [{ file: PANEL, find: "    ring.style.display = \"block\";\n", replace: "" }] },
  { statement: "web-kb-escape", name: "focus is lost to the page body", expect: /focus after Escape/,
    edits: [{ file: PANEL, find: "      if (inside && opener && opener.key === key && opener.element && opener.element.isConnected) opener.element.focus();\n", replace: "" }] },
  { statement: "web-kb-names", name: "proxies have no names", expect: /the accessibility data .* has \[/,
    edits: [{ file: PANEL, find: "    const name = nameOf(control, kind);", replace: "    const name = \"\";" }] },
  { statement: "web-kb-silent", name: "focus sends an event", expect: /focus sent [1-9]\d* event/,
    edits: [{ file: PANEL, find: "  function onProxyFocus(item) {\n    focused = item;", replace: "  function onProxyFocus(item) {\n    send(item.control, \"focus\");\n    focused = item;" }] },
  { statement: "web-tall-grows", name: "the card stays 200", expect: /the card is 320 by 200, not 320 by 300/,
    edits: [{ file: PANEL, find: "    setFrame(width, Math.min(PANEL_MAX_HEIGHTS[shownAs], Math.max(height, tall)), scale);", replace: "    setFrame(width, height, scale);" }] },
  { statement: "web-tall-scrolls", name: "no scroll", expect: /the wheel did not scroll/,
    edits: [{ file: PANEL, find: "    area.scrollTop = Math.max(0, top);\n", replace: "" }] },
  { statement: "web-wide-and-rp1", name: "the wide document is clipped", expect: /the right edge of the wide card/,
    edits: [{ file: PANEL, find: "    const scale = wide > width ? Math.max(PANEL_MIN_SCALE, width / wide) : 1;", replace: "    const scale = 1;" }] },
  { statement: "web-world-card-paints", name: "writeImage is not called", expect: /the red point \(40, 60\) of the card's picture is \[0,0,0\]/,
    edits: [{ file: WORLD_PANEL, find: "    surface.write(painted.pixels);\n", replace: "" }] },
  { statement: "web-world-card-paints", name: "the picture is a Blob URL", expect: /no card surface after the panel-set|the red point/,
    edits: [{ file: WORLD_PANEL, find: "    image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;", replace: "    image.src = View.URL.createObjectURL(new View.Blob([svg], { type: \"image/svg+xml\" }));" }] },
  { statement: "web-world-card-click", name: "the uv is read with its origin at the bottom left", expect: /no click event reached the owning attachment/,
    edits: [{ file: WORLD_PANEL, find: "  const x = uv[0] * layout.width, y = uv[1] * pictureHeight;", replace: "  const x = uv[0] * layout.width, y = (1 - uv[1]) * pictureHeight;" }] },
] });
