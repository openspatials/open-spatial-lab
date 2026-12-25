// What a check needs from outside the code, and how it says that this is missing: "not run: <what is missing>".
// That is neither a pass nor a failure, and the runner (tools/run-checks.mjs) counts it by itself. Only the exact reason
// counts as missing. Whatever else goes wrong with Python or with the browser is a failure, as before.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { findBrowser } from "./find-browser.mjs";

const puppeteer = createRequire(import.meta.url)("puppeteer-core");

/** The exit code of a check file that did not run. The last line it prints says why. */
export const NOT_RUN = 77;

/** Thrown by one check of a file, when only that check lacks something (tools/behavior/node-checks.mjs). */
export class NotRun extends Error {}

/** End a check file here when `missing` names something; go on when it is null. */
export function runWith(missing) {
  if (!missing) return;
  console.log(`not run: ${missing}`);
  process.exit(NOT_RUN);
}

/** Python with Pillow and its WebP support (PYTHON names another interpreter). */
export function missingPillow(python = process.env.PYTHON || "python3") {
  const asked = spawnSync(python, ["-c", "from PIL import features; assert features.check('webp'), 'Pillow has no WebP support'"], { encoding: "utf8" });
  if (asked.error?.code === "ENOENT") return `Python with Pillow (there is no ${python}; PYTHON can name another one)`;
  if (/No module named '?PIL'?\s*$/m.test(asked.stderr || "")) return `Pillow for ${python} (PYTHON can name another one)`;
  if (/Pillow has no WebP support/.test(asked.stderr || "")) return `WebP support in the Pillow of ${python}`;
  return null;
}

/**
 * The declarec compiler. This looks at the computer by itself, in the places the kit (tools/ue-declare-kit.mjs) names, so
 * that a kit that no longer finds a compiler that is there fails. A variable that names a wrong file is a failure too.
 */
export function missingCompiler(env = process.env) {
  if ([env.OSL_DECLAREC, env.DECLAREC].some((file) => file && file.trim())) return null;
  const folders = [resolve(fileURLToPath(import.meta.url), "..", "..", "node_modules", ".bin"), ...String(env.PATH || "").split(delimiter).filter(Boolean)];
  if (folders.some((folder) => ["declarec", "declarec.mjs"].some((name) => existsSync(join(folder, name))))) return null;
  return "the declarec compiler (OSL_DECLAREC names it; see the top of src/ue-declare-kit-check.mjs)";
}

/** Chrome's own sandbox. The checks of extensions run with it, because it is part of what they prove. Starts Chrome as they do. */
export async function missingSandbox(browser = findBrowser()) {
  try {
    const started = await puppeteer.launch({ executablePath: browser, headless: true, args: ["--no-first-run", "--no-default-browser-check"] });
    await started.close();
  } catch (error) {
    if (/No usable sandbox!/.test(error.message)) return "a sandbox for Chrome (this computer does not let Chrome make one)";
  }
  return null;
}
