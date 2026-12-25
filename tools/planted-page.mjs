// Planted faults for a check that opens the real page and wants a quiet console: src/header-navigation-e2e.mjs and
// src/homepage-scroll-e2e.mjs. With --faults, such a check runs itself again for each entry, with one screen size and with
// the page made to say something. Each run must turn red, for the reason named here.
import { spawnSync } from "node:child_process";

const PLANTS = {
  "page-error": { says: "an error in the page", expect: /pages? emitted page errors[^]*planted page error/, run: () => setTimeout(() => { throw new Error("planted page error"); }, 3000) },
  "page-warning": { says: "a warning of the page", expect: /console warnings\/errors[^]*planted warning/, run: () => setTimeout(() => console.warn("planted warning"), 3000) },
  "nearly-a-notice": { says: "a message that only begins like a graphics notice", expect: /console warnings\/errors[^]*and a planted fault/, run: () => setTimeout(() => console.warn("[.WebGL-0x1a2b]GL Driver Message (OpenGL, Performance, GL_CLOSE_PATH_NV, High): GPU stall due to ReadPixels and a planted fault"), 3000) },
};

/** The plant this process runs with, or null. */
export const planted = PLANTS[process.env.OSL_PLANTED_PAGE] || null;

/** Call it for each new page, before it opens an address. */
export async function plantIn(page) {
  if (planted) await page.evaluateOnNewDocument(planted.run);
}

/** Run `file` once for each plant, one after the other. Returns whether every one was caught for its own reason. */
export function plantedRuns(file) {
  let good = true;
  for (const [name, plant] of Object.entries(PLANTS)) {
    const { status, stdout, stderr } = spawnSync(process.execPath, [file], { env: { ...process.env, OSL_PLANTED_PAGE: name }, encoding: "utf8", timeout: 600000, maxBuffer: 64 * 1024 * 1024 });
    const verdict = status === 0 ? "MISSED" : plant.expect.test(`${stderr}`) ? "CAUGHT" : "HARNESS ERROR";
    if (verdict !== "CAUGHT") good = false;
    console.log(`${verdict}  planted: ${plant.says}${verdict === "HARNESS ERROR" ? ` -> red for another reason: ${`${stdout}${stderr}`.trim().slice(-400)}` : ""}`);
  }
  return good;
}
