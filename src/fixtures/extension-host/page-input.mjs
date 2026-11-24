// Real input for the browser cases: the check that drives the page (puppeteer in src/extension-host-browser-check.mjs,
// Playwright in tools/extension-host-engines.mjs) exposes one function, window.__ueInput(action), before the page
// loads. A case awaits it to press keys, turn the wheel or drag with the browser's own input (not events made in the
// page), and to read the accessibility data of an element. Without it (Node), the keyboard cases cannot run.
//
// Actions:
//   { kind: "press", key }            one key, with modifiers as "Shift+Tab"
//   { kind: "type", text }
//   { kind: "wheel", x, y, dx, dy }   the pointer to (x, y) in page pixels, then one wheel turn
//   { kind: "drag", from, to }        press at from [x, y], move to `to` in steps, release
//   { kind: "accessibility", selector } -> { source, nodes: [{ role, name }] } for the element and what it holds:
//     Chrome's own accessibility tree (CDP) through puppeteer; Playwright's ariaSnapshot() in WebKit and Firefox, which
//     Playwright computes from the page and is not the engine's platform tree.

export const PAGE_INPUT = "__ueInput";

/** The roles and names of an ariaSnapshot text (lines "- role \"name\""). */
function ariaNodes(text) {
  const nodes = [];
  for (const line of String(text || "").split("\n")) {
    const match = /^\s*-\s+([a-z]+)(?:\s+"((?:[^"\\]|\\.)*)")?/.exec(line);
    if (match) nodes.push({ role: match[1], name: match[2] === undefined ? "" : JSON.parse(`"${match[2]}"`) });
  }
  return nodes;
}
/** The roles and names of a puppeteer accessibility snapshot, depth first. */
function treeNodes(node, out = []) {
  if (!node) return out;
  if (node.role) out.push({ role: node.role, name: node.name || "" });
  for (const child of node.children || []) treeNodes(child, out);
  return out;
}

/** Exposes PAGE_INPUT on `page`; `kind` is "puppeteer" or "playwright". Call before the page loads. */
export async function exposePageInput(page, kind) {
  const press = async (key) => {
    const parts = String(key).split("+");
    const main = parts.pop();
    if (kind === "playwright") return page.keyboard.press(key);
    for (const modifier of parts) await page.keyboard.down(modifier);
    await page.keyboard.press(main);
    for (const modifier of parts.reverse()) await page.keyboard.up(modifier);
    return undefined;
  };
  await page.exposeFunction(PAGE_INPUT, async (action) => {
    if (action.kind === "press") await press(action.key);
    else if (action.kind === "type") await page.keyboard.type(String(action.text));
    else if (action.kind === "wheel") {
      await page.mouse.move(action.x, action.y);
      if (kind === "playwright") await page.mouse.wheel(action.dx || 0, action.dy || 0);
      else await page.mouse.wheel({ deltaX: action.dx || 0, deltaY: action.dy || 0 });
    } else if (action.kind === "drag") {
      await page.mouse.move(action.from[0], action.from[1]);
      await page.mouse.down();
      await page.mouse.move(action.to[0], action.to[1], { steps: 8 });
      await page.mouse.up();
    } else if (action.kind === "accessibility") {
      if (kind === "playwright") return { source: "playwright ariaSnapshot", nodes: ariaNodes(await page.locator(action.selector).ariaSnapshot()) };
      const root = await page.$(action.selector);
      return { source: "chrome accessibility tree", nodes: treeNodes(root && await page.accessibility.snapshot({ root, interestingOnly: false })) };
    } else throw new Error(`unknown input ${JSON.stringify(action.kind)}`);
    return true;
  });
}

export default { PAGE_INPUT, exposePageInput };
