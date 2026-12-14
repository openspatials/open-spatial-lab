// The extension host's browser page (browser-check.html) run once in Chrome for Testing, headless, through
// puppeteer-core, for the two browser steps: src/extension-host-browser-check.mjs (the host cases, ?part=host) and
// src/extension-host-panel-browser-check.mjs (the panel cases, ?part=panel). It serves the code folder on `port`
// (127.0.0.1 only) and starts the network cases' test server on a second, free port, whose address reaches the page as
// ?net=. The keyboard and tall-panel cases get the browser's own input (page-input.mjs). The browser and both ports are
// always closed, including on failure.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { findBrowser } from "../../../tools/find-browser.mjs";
import { startNetServer } from "./net-server.mjs";
import { exposePageInput } from "./page-input.mjs";

const ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const PAGE = "/src/fixtures/extension-host/browser-check.html";
const RESULT_MARK = "extension-host-case ";
const DONE_MARK = "extension-host-done";
const STALL_MS = 30000;
const TOTAL_MS = 300000;
const TYPES = {
  ".html": "text/html; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".wasm": "application/wasm", ".wit": "text/plain; charset=utf-8",
};

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const oneLine = (error) => String((error && error.message) || error).replace(/\s+/g, " ").trim();

/** A static file server for the code folder, on 127.0.0.1 only. */
function startServer(PORT) {
  const server = createServer(async (request, response) => {
    try {
      const path = decodeURIComponent(new URL(request.url, "http://localhost").pathname);
      const file = resolve(ROOT, `.${path}`);
      if (request.method !== "GET" || (file !== ROOT && !file.startsWith(ROOT + sep))) throw Object.assign(new Error("refused"), { status: 403 });
      const body = await readFile(file);
      response.writeHead(200, { "content-type": TYPES[extname(file)] || "application/octet-stream", "cache-control": "no-store" });
      response.end(body);
    } catch (error) {
      response.writeHead(error.status || 404, { "content-type": "text/plain" });
      response.end(String(error.status || 404));
    }
  });
  return new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(PORT, "127.0.0.1", () => done(server));
  });
}

function stopServer(server) {
  if (!server) return Promise.resolve();
  return new Promise((done) => {
    server.close(() => done());
    server.closeAllConnections();
  });
}

async function stopBrowser(browser) {
  if (!browser) return;
  const child = browser.process();
  await Promise.race([browser.close().catch(() => {}), sleep(10000)]);
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await Promise.race([new Promise((done) => child.once("exit", done)), sleep(5000)]);
  }
}

/**
 * Runs the page once with `part` ("host" or "panel") on `port`. Resolves { results: Map(id -> { id, ok, detail }),
 * problem }, never rejects.
 */
export async function runHostPage({ port: PORT, part }) {
  const results = new Map();
  const pageErrors = [];
  let server = null, netServer = null, browser = null, problem = null;
  try {
    server = await startServer(PORT);
    netServer = await startNetServer({ allowOrigin: `http://127.0.0.1:${PORT}` });
    const { default: puppeteer } = await import("puppeteer-core");
    browser = await puppeteer.launch({ executablePath: findBrowser(), headless: true, args: ["--no-first-run", "--no-default-browser-check"] });
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 900 });
    await exposePageInput(page, "puppeteer");
    let done = false;
    let lastAt = Date.now();
    page.on("console", (message) => {
      const text = message.text();
      if (text.startsWith(RESULT_MARK)) {
        const result = JSON.parse(text.slice(RESULT_MARK.length));
        results.set(result.id, result);
        lastAt = Date.now();
      } else if (text === DONE_MARK) done = true;
    });
    page.on("pageerror", (error) => pageErrors.push(oneLine(error)));
    const response = await page.goto(`http://127.0.0.1:${PORT}${PAGE}?part=${encodeURIComponent(part)}&net=${encodeURIComponent(netServer.origin)}`, { waitUntil: "load", timeout: 30000 });
    if (!response || !response.ok()) throw new Error(`the page answered HTTP ${response && response.status()}`);
    const started = Date.now();
    while (!done && Date.now() - lastAt < STALL_MS && Date.now() - started < TOTAL_MS) await sleep(100);
    if (done) {
      const final = await Promise.race([page.evaluate(() => window.__extensionHostResults || null), sleep(5000).then(() => null)]);
      if (Array.isArray(final)) for (const result of final) results.set(result.id, result);
    } else {
      problem = `the page did not finish: no case result for ${Math.round((Date.now() - lastAt) / 1000)} s`;
    }
  } catch (error) {
    problem = oneLine(error);
  } finally {
    await stopBrowser(browser);
    await stopServer(server);
    if (netServer) await netServer.close();
  }
  if (pageErrors.length) problem = `${problem ? `${problem}; ` : ""}page errors: ${pageErrors.slice(0, 3).join(" | ")}`;
  return { results, problem };
}
