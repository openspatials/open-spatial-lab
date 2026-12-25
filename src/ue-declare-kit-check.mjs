// End-to-end verification of the four-command Declare Widget Maker Kit CLI (tools/ue-declare-kit.mjs):
//   1. `new`     scaffolds a fresh widget project from src/fixtures/extension-host/declare/template/
//   2. `build`   compiles widget.declare (--render=dom --kernel=js) via OSL_DECLAREC / PATH and packs via ue-declare-pack.mjs
//   3. `sign`    binds the built bundle into a test-key signed Universal Manifest v0.6 carrier and local test world
//   4. `preview` serves the local Lab test world over loopback HTTP (127.0.0.1)
// Then opens the exact preview URL in headless Chrome for Testing (puppeteer-core + tools/find-browser.mjs) and proves:
//   - quiet discovery: glance renders before selection with 0 widget frames and 0 module fetches at load
//   - selection fetches the built module once, mounts the Declare widget in the page panel (ready), and paints the 3D card
//   - clicking the widget's interactive button triggers postToHost and updates DOM state with 0 console/page errors
//   - preview server and browser shut down cleanly and the temporary widget directory is removed
//
// Run with OSL_DECLAREC pointing at declarec (or declarec on PATH):
//   OSL_DECLAREC=<path-to-declarec> node src/ue-declare-kit-check.mjs
// declarec is tools/declarec.mjs in declarelang v0.7.1 (MIT, github.com/davidtemkin/declarelang) at commit
// 66b451acaee5514426668e9f314f9ef4c2c42987. Build it in that checkout with `npm ci`, then `npx tsc -b`.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { nodeChecks } from "../tools/behavior/node-checks.mjs";
import { NotRun, missingCompiler } from "../tools/check-needs.mjs";
import { findBrowser } from "../tools/find-browser.mjs";
import { sleep, stopBrowser } from "./fixtures/extension-host/check-server.mjs";

const { check, finish } = nodeChecks("ue-declare-kit");
const CODE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const KIT_CLI = join(CODE, "tools", "ue-declare-kit.mjs");
const PORT = process.env.OSL_UE_DECLARE_KIT_PORT !== undefined ? Number(process.env.OSL_UE_DECLARE_KIT_PORT) : 0;
const WIDGET_SLUG = "sample-counter";
const WIDGET_TITLE = "Sample counter";
const QUIET_MS = 1500;
const WAIT_MS = 60000;

const oneLine = (error) => String((error && error.message) || error).replace(/\s+/g, " ").trim();
const pathOf = (url) => { try { return new URL(url).pathname; } catch { return url; } };

const IN_PAGE = `
window.__ueWorld = () => {
  const ext = window.__wowExtensions, world = ext && ext.world;
  if (!world) return null;
  const card = world.card && world.card.shown();
  const marks = [...world.marks.entries()].map(([key, id]) => ({ key, id, at: ext.screenOf(id, 0.5, 0.5) }));
  return { marks, card: card ? { key: card.key, id: card.id, at: ext.screenOf(card.id, 0.5, 0.5) } : null, counts: world.card ? world.card.counts : null };
};
window.__ueDeclare = () => {
  const frames = window.__ueDeclareFrames;
  return frames ? frames.values().map((f) => ({ key: f.key, ready: f.state.ready, posts: f.state.posts, recent: [...f.state.recent], snapshots: f.state.snapshots, errors: [...f.state.errors] })) : [];
};
`;

function runKitSync(args) {
  try {
    const stdout = execFileSync(process.execPath, [KIT_CLI, ...args], {
      cwd: CODE,
      env: process.env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 60000,
    });
    return { ok: true, status: 0, stdout, json: JSON.parse(stdout) };
  } catch (error) {
    return {
      ok: false,
      status: error.status ?? 1,
      stdout: String(error.stdout || ""),
      stderr: String(error.stderr || oneLine(error)),
      json: null,
    };
  }
}

function startPreview(projectDir, port) {
  return new Promise((resolveStart, rejectStart) => {
    const child = spawn(process.execPath, [KIT_CLI, "preview", projectDir, "--port", String(port), "--ready-json"], {
      cwd: CODE,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      rejectStart(new Error(`preview did not emit --ready-json within 15000 ms (stderr: ${stderr.trim()})`));
    }, 15000);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      const lines = stdout.split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) continue;
        try {
          const ready = JSON.parse(trimmed);
          if (ready && ready.ready === true && ready.url) {
            settled = true;
            clearTimeout(timer);
            resolveStart({ child, ready, stderr: () => stderr });
            return;
          }
        } catch {
          // wait for complete JSON line
        }
      }
    });
    child.once("exit", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectStart(new Error(`preview exited early (code=${code}, signal=${signal}): ${stderr.trim() || stdout.trim()}`));
    });
  });
}

function stopPreview(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child ? child.exitCode : null, signal: child ? child.signalCode : null });
  }
  return new Promise((done) => {
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }, 5000);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      done({ code, signal });
    });
    child.kill("SIGTERM");
  });
}

function isPortListening(port) {
  return new Promise((done) => {
    const socket = connect({ host: "127.0.0.1", port });
    const finishSocket = (listening) => { socket.destroy(); done(listening); };
    socket.setTimeout(1000, () => finishSocket(false));
    socket.once("connect", () => finishSocket(true));
    socket.once("error", () => finishSocket(false));
  });
}

async function inWidgetFrame(page, fn, ...args) {
  const handle = await page.$('[data-testid="ue-panel-host"] [data-testid="ue-declare-frame"]');
  const wrapper = handle && await handle.contentFrame();
  const frame = wrapper && wrapper.childFrames()[0];
  if (!frame) return { error: "no widget frame" };
  return frame.evaluate(fn, ...args);
}

async function runFlow() {
  const facts = { consoleErrors: [], pageErrors: [], problem: null };
  const tmpRoot = mkdtempSync(join(tmpdir(), "ue-declare-kit-check-"));
  const projectDir = join(tmpRoot, "widget-workspace");
  facts.tmpRoot = tmpRoot;
  facts.projectDir = projectDir;

  let preview = null;
  let browser = null;
  try {
    // Validation refusal checks on fresh temp paths (no writes left behind).
    facts.badSlug = runKitSync(["new", join(tmpRoot, "bad-slug"), "--name", "Bad Slug!"]);
    facts.longTitle = runKitSync(["new", join(tmpRoot, "long-title"), "--name", "ok-slug", "--title", "A".repeat(45)]);

    // 1. new
    facts.cmdNew = runKitSync(["new", projectDir, "--name", WIDGET_SLUG, "--title", WIDGET_TITLE]);
    if (facts.cmdNew.ok) {
      const cfgPath = join(projectDir, "widget.config.json");
      const decPath = join(projectDir, "widget.declare");
      facts.scaffoldFiles = {
        declareExists: existsSync(decPath),
        configExists: existsSync(cfgPath),
        config: existsSync(cfgPath) ? JSON.parse(readFileSync(cfgPath, "utf8")) : null,
      };
    }

    // 2. build
    if (facts.cmdNew.ok && facts.scaffoldFiles?.declareExists && facts.scaffoldFiles?.configExists) {
      facts.cmdBuild = runKitSync(["build", projectDir]);
      if (facts.cmdBuild.ok) {
        const buildPath = join(projectDir, "dist", "build.json");
        const bundlePath = join(projectDir, "dist", `${WIDGET_SLUG}.declare-ui.js`);
        facts.buildFiles = {
          bundleExists: existsSync(bundlePath),
          buildJsonExists: existsSync(buildPath),
          buildJson: existsSync(buildPath) ? JSON.parse(readFileSync(buildPath, "utf8")) : null,
        };
      }
    }

    // 3. sign
    if (facts.cmdBuild?.ok && facts.buildFiles?.bundleExists && facts.buildFiles?.buildJsonExists) {
      facts.cmdSign = runKitSync(["sign", projectDir, "--key-mode", "test"]);
      if (facts.cmdSign.ok) {
        const carrierPath = join(projectDir, "dist", "carrier.json");
        const worldPath = join(projectDir, "dist", "world.json");
        facts.signFiles = {
          carrierExists: existsSync(carrierPath),
          worldExists: existsSync(worldPath),
          carrier: existsSync(carrierPath) ? JSON.parse(readFileSync(carrierPath, "utf8")) : null,
          world: existsSync(worldPath) ? JSON.parse(readFileSync(worldPath, "utf8")) : null,
        };
      }
    }

    const signReady = !facts.badSlug.ok
      && !facts.longTitle.ok
      && facts.cmdSign?.ok
      && facts.signFiles?.carrierExists
      && facts.signFiles?.worldExists
      && facts.cmdSign.json?.keyMode === "test"
      && /TEST KEY ONLY/i.test(String(facts.cmdSign.json?.disclaimer || ""));

    // 4. preview + headless Chrome for Testing verification
    if (signReady) {
      preview = await startPreview(projectDir, PORT);
      facts.previewReady = preview.ready;

      const { default: puppeteer } = await import("puppeteer-core");
      browser = await puppeteer.launch({
        executablePath: findBrowser(),
        headless: true,
        args: ["--no-first-run", "--no-default-browser-check"],
      });
      const page = await browser.newPage();
      await page.setViewport({ width: 1200, height: 800 });
      await page.evaluateOnNewDocument(IN_PAGE);
      page.on("pageerror", (error) => facts.pageErrors.push(oneLine(error)));
      page.on("console", (msg) => {
        if (msg.type() === "error") facts.consoleErrors.push(msg.text());
      });

      let phase = "before-select";
      const requests = [];
      facts.httpErrors = [];
      page.on("request", (req) => {
        const url = req.url();
        if (/^https?:/.test(url)) requests.push({ url, phase });
      });
      page.on("response", (res) => {
        if (res.status() >= 400) facts.httpErrors.push(`${res.status()} ${pathOf(res.url())}`);
      });

      await page.goto(preview.ready.url, { waitUntil: "load", timeout: WAIT_MS });
      await page.waitForFunction(() => document.body.hasAttribute("data-wow-extensions"), { timeout: WAIT_MS });
      await page.waitForSelector('[data-testid="ue-glance"]', { timeout: 15000 });
      await sleep(QUIET_MS);

      facts.glancesBefore = await page.evaluate(() => [...document.querySelectorAll('[data-testid="ue-glance"]')].map((el) => ({
        key: el.getAttribute("data-ue-glance"),
        state: el.getAttribute("data-ue-glance-state"),
        text: el.textContent.replace(/\s+/g, " ").trim(),
      })));
      facts.framesBeforeSelect = await page.evaluate(() => document.querySelectorAll('[data-testid="ue-declare-frame"]').length);
      facts.requestsBeforeSelect = requests.filter((r) => r.phase === "before-select").map((r) => r.url);

      // Select the glance to mount the Declare widget.
      phase = "after-select";
      await page.click('[data-testid="ue-glance"]');

      facts.ready = await page.waitForFunction(() => {
        const list = window.__ueDeclare();
        return list.length && list[0].ready ? list[0] : null;
      }, { timeout: 25000 }).then((h) => h.jsonValue(), () => null);

      facts.panelHost = await page.evaluate(() => {
        const host = document.querySelector('[data-testid="ue-panel-host"]');
        if (!host) return null;
        return {
          shown: host.style.display !== "none",
          kind: host.getAttribute("data-ue-panel-kind"),
          key: host.getAttribute("data-ue-panel"),
          label: host.querySelector('[data-testid="ue-panel-label"]')?.textContent || "",
        };
      });

      facts.worldCard = await page.waitForFunction(() => {
        const w = window.__ueWorld();
        return w && w.card && w.counts && w.counts.declarePaints > 0 ? w : null;
      }, { timeout: 25000 }).then((h) => h.jsonValue(), () => null);

      await sleep(500);
      facts.requestsAfterSelect = requests.filter((r) => r.phase === "after-select").map((r) => r.url);

      // Inspect DOM text + button location inside the Declare widget frame, then click via real mouse input.
      facts.domBefore = await inWidgetFrame(page, () => {
        const text = (document.body.innerText || "").replace(/\s+/g, " ").trim();
        const buttons = [...document.querySelectorAll("button, [role='button']")];
        const findBtn = (label) => {
          const match = buttons.find((el) => (el.textContent || "").trim() === label);
          if (!match) return null;
          const r = match.getBoundingClientRect();
          return { label, cx: r.left + r.width / 2, cy: r.top + r.height / 2, w: r.width, h: r.height };
        };
        return { text, incrementBtn: findBtn("Count +1"), resetBtn: findBtn("Reset") };
      });

      const frameBox = await page.evaluate(() => {
        const f = document.querySelector('[data-testid="ue-panel-host"] [data-testid="ue-declare-frame"]');
        if (!f || !f.offsetWidth) return null;
        const r = f.getBoundingClientRect();
        return { x: r.left, y: r.top, w: r.width, h: r.height };
      });
      facts.frameBox = frameBox;

      if (frameBox && facts.domBefore?.incrementBtn) {
        const beforeState = await page.evaluate(() => ({
          posts: (window.__ueDeclare()[0] || { posts: 0 }).posts,
          paints: window.__ueWorld()?.counts?.declarePaints || 0,
        }));
        await page.mouse.click(frameBox.x + facts.domBefore.incrementBtn.cx, frameBox.y + facts.domBefore.incrementBtn.cy);
        await page.waitForFunction((want) => {
          const d = window.__ueDeclare();
          return d.length && d[0].posts >= want;
        }, { timeout: 10000 }, beforeState.posts + 1).catch(() => {});
        await sleep(400);
        const afterState = await page.evaluate(() => ({
          declare: window.__ueDeclare()[0] || null,
          paints: window.__ueWorld()?.counts?.declarePaints || 0,
        }));
        const domAfter = await inWidgetFrame(page, () => ({
          text: (document.body.innerText || "").replace(/\s+/g, " ").trim(),
        }));
        facts.incrementClick = { before: beforeState, after: afterState, domAfter };
      }

      if (frameBox && facts.domBefore?.resetBtn) {
        const beforePosts = await page.evaluate(() => (window.__ueDeclare()[0] || { posts: 0 }).posts);
        await page.mouse.click(frameBox.x + facts.domBefore.resetBtn.cx, frameBox.y + facts.domBefore.resetBtn.cy);
        await page.waitForFunction((want) => {
          const d = window.__ueDeclare();
          return d.length && d[0].posts >= want;
        }, { timeout: 10000 }, beforePosts + 1).catch(() => {});
        await sleep(400);
        const afterDeclare = await page.evaluate(() => window.__ueDeclare()[0] || null);
        const domAfterReset = await inWidgetFrame(page, () => ({
          text: (document.body.innerText || "").replace(/\s+/g, " ").trim(),
        }));
        facts.resetClick = { beforePosts, afterDeclare, domAfterReset };
      }

      facts.previewStderr = preview.stderr().trim();
    }
  } catch (error) {
    facts.problem = oneLine(error);
  } finally {
    await stopBrowser(browser);
    browser = null;
    if (preview) {
      const portUsed = preview.ready.port;
      facts.previewExit = await stopPreview(preview.child);
      facts.portStillOpen = await isPortListening(portUsed);
      preview = null;
    }
    rmSync(tmpRoot, { recursive: true, force: true });
    facts.tmpRemoved = !existsSync(tmpRoot);
  }
  return facts;
}

const facts = await runFlow();
// Without the compiler there is no widget to look at. Both must say so: this check's own look at the computer, and the kit.
const noCompiler = !facts.cmdBuild?.ok && /declarec compiler not found:/.test(facts.cmdBuild?.stderr || "") && missingCompiler();
const needsCompiler = () => { if (noCompiler) throw new NotRun(noCompiler); };
const must = (cond, message) => { if (!cond) throw new Error(`${message}${facts.problem ? ` (${facts.problem})` : ""}`); };

await check("kit-validation", "CLI new refuses invalid slugs and titles exceeding glance limits", () => {
  must(facts.badSlug && !facts.badSlug.ok, `expected invalid slug refusal, got: ${JSON.stringify(facts.badSlug)}`);
  must(facts.longTitle && !facts.longTitle.ok, `expected >40-char title refusal, got: ${JSON.stringify(facts.longTitle)}`);
});

await check("kit-new", "CLI new scaffolds widget.declare and widget.config.json with rubberCanvas declaration contract", () => {
  must(facts.cmdNew?.ok && facts.cmdNew.json?.command === "new", `new failed: ${JSON.stringify(facts.cmdNew)}`);
  must(facts.scaffoldFiles?.declareExists && facts.scaffoldFiles?.configExists, `missing scaffold files: ${JSON.stringify(facts.scaffoldFiles)}`);
  const cfg = facts.scaffoldFiles.config;
  must(cfg.id === WIDGET_SLUG && cfg.name === WIDGET_SLUG && cfg.title === WIDGET_TITLE && cfg.line1 === WIDGET_TITLE, `unexpected config metadata: ${JSON.stringify(cfg)}`);
  for (const key of ["levels", "parts", "sentences", "bindings", "people", "fillsView", "gestures"]) {
    must(cfg.rubberCanvas && Object.hasOwn(cfg.rubberCanvas, key), `rubberCanvas missing ${key}`);
  }
});

await check("kit-build", "CLI build compiles with declarec (--render=dom --kernel=js), packs via ue-declare-pack, and writes dist/build.json", () => {
  needsCompiler();
  must(facts.cmdBuild?.ok && facts.cmdBuild.json?.command === "build", `build failed: ${JSON.stringify(facts.cmdBuild)}`);
  must(facts.buildFiles?.bundleExists && facts.buildFiles?.buildJsonExists, `missing dist build files: ${JSON.stringify(facts.buildFiles)}`);
  const meta = facts.buildFiles.buildJson;
  must(meta.bytes > 0 && /^sha256-[A-Za-z0-9+/]{43}=$/.test(meta.integrity) && !Number.isNaN(Date.parse(meta.compiledAt)), `malformed build.json: ${JSON.stringify(meta)}`);
  must(meta.renderer === "dom" && meta.kernel === "js" && meta.binding === "declare-ui/0", `unexpected build targets: ${JSON.stringify(meta)}`);
});

await check("kit-sign", "CLI sign generates a test-key signed v0.6 carrier and local world bound to module.integrity", () => {
  needsCompiler();
  must(facts.cmdSign?.ok && facts.cmdSign.json?.command === "sign", `sign failed: ${JSON.stringify(facts.cmdSign)}`);
  must(facts.cmdSign.json.keyMode === "test" && /TEST KEY ONLY/i.test(facts.cmdSign.json.disclaimer), `missing test-key disclaimer: ${JSON.stringify(facts.cmdSign.json)}`);
  must(facts.signFiles?.carrierExists && facts.signFiles?.worldExists, `missing carrier/world files: ${JSON.stringify(facts.signFiles)}`);
  const entity = facts.signFiles.carrier.facets?.[0]?.entity;
  must(entity?.module?.integrity === facts.buildFiles.buildJson.integrity && entity?.module?.binding === "declare-ui/0", `carrier integrity/binding mismatch: ${JSON.stringify(entity?.module)}`);
  must(entity?.glance?.line1 === WIDGET_TITLE && Array.isArray(entity?.requests) && entity.requests.length > 0, `carrier glance/requests invalid: ${JSON.stringify(entity)}`);
});

await check("kit-quiet-discovery", "Preview loads quietly: glance renders before selection with 0 widget frames and 0 module fetches at load", () => {
  needsCompiler();
  must(facts.previewReady?.ready === true && /\/index\.html\?role=source&intro=bypass&wow=\/__kit\/world\.json$/.test(facts.previewReady.url),
    `unexpected preview URL: ${JSON.stringify(facts.previewReady)}`);
  const glances = facts.glancesBefore || [];
  must(glances.length === 1 && glances[0].text.includes(WIDGET_TITLE) && glances[0].state === "not started", `glances before select: ${JSON.stringify(glances)}`);
  must(facts.framesBeforeSelect === 0, `${facts.framesBeforeSelect} widget frame(s) existed before selection`);
  const origin = new URL(facts.previewReady.url).origin;
  const beforePaths = (facts.requestsBeforeSelect || []).map(pathOf);
  must(beforePaths.includes("/__kit/world.json") && beforePaths.includes("/__kit/carrier.json"), `world/carrier not read at load: ${JSON.stringify(beforePaths)}`);
  must(!beforePaths.includes(facts.previewReady.modulePath), `module fetched before selection: ${JSON.stringify(beforePaths)}`);
  const offOrigin = (facts.requestsBeforeSelect || []).filter((u) => !u.startsWith(`${origin}/`));
  must(offOrigin.length === 0, `off-origin request(s) before selection: ${JSON.stringify(offOrigin)}`);
});

await check("kit-select-and-paint", "Selecting the glance fetches the built module once, mounts the Declare widget ready in the page panel, and paints the 3D world card", () => {
  needsCompiler();
  const afterPaths = (facts.requestsAfterSelect || []).map(pathOf);
  const moduleFetches = afterPaths.filter((p) => p === facts.previewReady.modulePath);
  must(moduleFetches.length === 1, `expected 1 module fetch after selection, saw ${moduleFetches.length}: ${JSON.stringify(afterPaths)}`);
  must(facts.ready?.ready?.ok === true, `widget did not report ready: ${JSON.stringify(facts.ready)}`);
  must(facts.panelHost?.shown === true && facts.panelHost.kind === "declare" && facts.panelHost.label === WIDGET_TITLE,
    `page panel mismatch: ${JSON.stringify(facts.panelHost)}`);
  must(facts.worldCard?.card && facts.worldCard.counts?.declarePaints > 0, `3D world card not painted: ${JSON.stringify(facts.worldCard)}`);
});

await check("kit-interactive-post", "Clicking the widget button triggers postToHost, updates DOM state, repaints the 3D card, and produces 0 console/page errors", () => {
  needsCompiler();
  must(facts.domBefore && /Count: 0 \(0 taps\)/.test(facts.domBefore.text) && facts.domBefore.incrementBtn,
    `initial DOM state missing expected readout/button: ${JSON.stringify(facts.domBefore)}`);
  const inc = facts.incrementClick;
  must(inc && inc.after?.declare?.posts === inc.before.posts + 1, `increment click did not post: ${JSON.stringify(inc)}`);
  must(inc.after.declare.recent.some((entry) => entry === 'count {"action":"increment","count":1}'),
    `missing expected increment post payload: ${JSON.stringify(inc.after.declare.recent)}`);
  must(/Count: 1 \(1 tap\)/.test(inc.domAfter?.text || ""), `DOM text did not update to 1 tap: ${JSON.stringify(inc.domAfter)}`);
  must(inc.after.paints > inc.before.paints, `3D world card did not repaint on state change (${inc.before.paints} -> ${inc.after.paints})`);
  const rst = facts.resetClick;
  must(rst && rst.afterDeclare?.posts === rst.beforePosts + 1 && /Count: 0 \(0 taps\)/.test(rst.domAfterReset?.text || ""),
    `reset button did not reset state cleanly: ${JSON.stringify(rst)}`);
  must(facts.consoleErrors.length === 0 && facts.pageErrors.length === 0,
    `unexpected console/page errors: console=${JSON.stringify(facts.consoleErrors)} page=${JSON.stringify(facts.pageErrors)} http=${JSON.stringify(facts.httpErrors)}`);
});

await check("kit-teardown-cleanup", "Preview server exits cleanly, releases its loopback port, and temp widget folder is removed", () => {
  needsCompiler();
  must(facts.previewExit && facts.previewExit.code === 0, `preview did not exit cleanly with code 0: ${JSON.stringify(facts.previewExit)}`);
  must(facts.portStillOpen === false, "preview loopback port remained open after SIGTERM");
  must(facts.tmpRemoved === true, `temp folder was not removed: ${facts.tmpRoot}`);
});

await finish({
  checkFile: "src/ue-declare-kit-check.mjs",
  faults: [
    {
      statement: "kit-build",
      name: "the kit no longer finds the compiler that OSL_DECLAREC names",
      expect: /build failed: .*declarec compiler not found/,
      edits: [{ file: "tools/ue-declare-kit.mjs", find: 'for (const envName of ["OSL_DECLAREC", "DECLAREC"]) {', replace: 'for (const envName of ["OSL_DECLARECC"]) {' }],
    },
    {
      statement: "kit-validation",
      name: "kit new skips glance line1 length check on --title",
      expect: /expected >40-char title refusal/,
      edits: [
        {
          file: "tools/ue-declare-kit.mjs",
          find: "if ([...title].length > EXTENSION_GLANCE_LIMITS.line1) {",
          replace: "if (false) {",
        },
        {
          file: "tools/ue-declare-kit.mjs",
          find: "if (!glanced.ok) fail(`widget.config.json: ${glanced.detail}`);",
          replace: "if (false) fail(`widget.config.json: ${glanced.detail}`);",
        },
      ],
    },
    {
      statement: "kit-sign",
      name: "kit sign omits TEST KEY ONLY disclaimer",
      expect: /missing test-key disclaimer/,
      edits: [{
        file: "tools/ue-declare-kit.mjs",
        find: 'const TEST_KEY_DISCLAIMER = "TEST KEY ONLY: signed with a fresh ephemeral Ed25519 key for local preview; private key discarded and not for production signing.";',
        replace: 'const TEST_KEY_DISCLAIMER = "ephemeral local preview key";',
      }],
    },
  ],
});
