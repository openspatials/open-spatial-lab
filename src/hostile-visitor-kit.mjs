// A world server, or the page's server with two worlds behind it, in a process of its own, for checks that try to stop it:
// one that hangs or dies takes nothing else along. Used by hostile-visitor-check.mjs and hostile-flood-check.mjs.
//   const lab = await startLab({ world: "a", options: {...} })      lab.port, lab.ask("memory"), lab.end()
//   const lab = await startLab({ front: true, lineLimits: {...} })  lab.port is the page server's, lab.worlds the worlds' ports
import { fork } from "node:child_process";
import { createRequire } from "node:module";
import { connect } from "node:net";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
/** Waits until `test` gives something, else throws `what`. */
export async function until(test, what, limit_ms = 20000) {
  for (const end = performance.now() + limit_ms; ;) {
    const got = await test();
    if (got) return got;
    if (performance.now() > end) throw new Error(typeof what === "function" ? what() : what);
    await sleep(20);
  }
}

export async function startLab(spec) {
  const dir = mkdtempSync(join(tmpdir(), "osl-hostile-"));
  const child = fork(fileURLToPath(import.meta.url), [JSON.stringify(spec)], { stdio: ["ignore", "ignore", "pipe", "ipc"], execArgv: ["--expose-gc"], env: { ...process.env, OSL_WOW_SPATIAL_DIR: dir, OSL_HOSTILE_LAB: "1" } });
  const waiting = new Map();
  let serial = 0, errors = "", ended = null;
  child.stderr.on("data", (chunk) => { errors = (errors + chunk).slice(-4000); });
  child.on("exit", (code, signal) => { ended = signal || `code ${code}`; for (const done of waiting.values()) done(null); });
  const started = new Promise((done) => child.once("message", done));
  child.on("message", ({ id, value }) => { waiting.get(id)?.(value); waiting.delete(id); });
  const first = await Promise.race([started, new Promise((done) => child.once("exit", () => done(null)))]);
  if (!first) throw new Error(`the lab did not start: ${errors.slice(-600)}`);
  const lab = {
    ...first, base: `http://127.0.0.1:${first.port}`,
    get ended() { return ended; },
    get errors() { return errors; },
    ask: (what, about) => new Promise((done) => { if (ended) { done(null); return; } serial += 1; waiting.set(serial, done); child.send({ id: serial, what, about }); }),
    /** Throws unless the process is there and answers. */
    async answers(after, limit_ms = 25000) {
      const end = performance.now() + limit_ms;
      for (let reason = "nothing came in time"; ;) {
        if (ended) throw new Error(`the server stopped after ${after}: ${(errors.match(/^\w*Error.*$/m) || [ended])[0]}`);
        const left = end - performance.now();
        if (left <= 0) throw new Error(`the server answers nothing after ${after} (${reason})`);
        // One connection may be refused on a busy machine; a server that is there takes the next one.
        try { const answer = await fetch(`${lab.base}/wow/world`, { headers: { Connection: "close" }, signal: AbortSignal.timeout(Math.ceil(left)) }); await answer.arrayBuffer(); return; } catch (error) { reason = String(error.cause?.code ?? error.name); }
        await sleep(200);
      }
    },
    post: (path, body, headers = {}) => fetch(lab.base + path, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) })),
    get: (path) => fetch(lab.base + path).then((r) => r.json()),
    async end() { if (!ended) { child.kill("SIGKILL"); await new Promise((done) => (ended ? done() : child.once("exit", done))); } rmSync(dir, { recursive: true, force: true }); },
  };
  return lab;
}

export const pose = (at, over = {}, bytes = 24) => ({
  payloadSchema: "avatar-pose-snapshot/1", frameKind: "keyframe", capturedAt_ms: Date.now(), bodyKind: "glb-body", sceneRepresentation: "skinned-mesh", jointSubsetMode: "root-locomotion-only",
  root: { position_m: at, velocity_mps: [0, 0, 0], yaw_rad: 0, turnRate_radps: 0, grounded: true, gait: "walk", jumpPhase: "none", posture: "kinematic" },
  quantizationApplied: { positionResolution_mm: 1, quaternionEncoding: "smallest-three-10bit", encodedBytes: bytes }, ...over,
});

/** A visitor on a world's /presence line. `token` is sent first in a world that asks for a pass. */
export async function visitor(lab, name, { at = [0, 0, 0], join: more = {}, id = null, token = null, path = "/presence", joins = true } = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${lab.port}${path}`), frames = [];
  let seq = 0;
  const me = {
    name, ws, frames, closed: null, bytes: 0,
    raw: (message) => { if (ws.readyState === 1) ws.send(typeof message === "string" ? message : JSON.stringify(message)); },
    go: (place, over, bytes) => me.raw({ kind: "pose", seq: ++seq, payload: { poseSnapshot: pose(place, over, bytes) } }),
    join: (extra = {}, as = id) => me.raw({ kind: "join", ...(as ? { sessionVisitorId: as } : {}), payload: { bodyKind: "glb-body", displayName: name, position_m: at, requestedTtl_ms: 60000, ...more, ...extra } }),
    of: (kind, from = null, since = 0) => frames.slice(since).filter((f) => f.kind.startsWith(kind) && (!from || f.sessionVisitorId === from.id)),
  };
  ws.onclose = (event) => { me.closed = { code: event.code, reason: event.reason }; };
  ws.onmessage = (event) => { me.bytes += event.data.length; const frame = JSON.parse(event.data); if (frame.kind) frames.push(frame); };
  await new Promise((done, fail) => { ws.onopen = done; ws.onerror = () => fail(new Error(`${name} cannot open a line`)); });
  if (token) me.raw({ type: "auth", token });
  if (joins) {
    me.join();
    await until(() => me.of("hello").length || me.of("error").length || me.closed, `${name} hears nothing after joining`);
    me.id = me.of("hello")[0]?.sessionVisitorId ?? null;
  }
  return me;
}

/** A plain connection that has asked for the stream `path`, to send any bytes on. */
export async function rawLine(port, path = "/presence") {
  const socket = connect(port, "127.0.0.1");
  // A server that is gone refuses the line: the caller asks the server itself whether it goes on.
  await new Promise((done) => { socket.once("connect", done); socket.on("error", done); });
  socket.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: abcdefghijklmnopqrstuv==\r\nSec-WebSocket-Version: 13\r\n\r\n`);
  return socket;
}
/** One text message as a client's frame. */
export function frame(text) {
  const body = Buffer.from(text), size = body.length < 126 ? Buffer.from([0x80 | body.length]) : body.length < 65536 ? Buffer.from([0xfe, body.length >> 8, body.length & 255]) : Buffer.from([0xff, 0, 0, 0, 0, body.length >>> 24, (body.length >> 16) & 255, (body.length >> 8) & 255, body.length & 255]);
  return Buffer.concat([Buffer.from([0x81]), size, Buffer.alloc(4), body]);
}

if (process.env.OSL_HOSTILE_LAB && process.send) {
  const spec = JSON.parse(process.argv[2]), require = createRequire(import.meta.url), { createServer } = require("../runtime/world-server/src/server.js");
  console.log = console.warn = () => {};
  const listen = (server) => new Promise((done) => server.listen(0, "127.0.0.1", () => done(server.address().port)));
  const worlds = {}, built = {};
  // Imported by its path in both trees: an earlier Lab has no table of owners, and its worlds take the setting without a word.
  let owners = null;
  try { owners = require("../runtime/world-server/src/runtime-presence-owners.js").createPresenceOwners(); } catch { /* an earlier Lab */ }
  for (const key of spec.front ? ["lobby", "a"] : [spec.world || "a"]) {
    built[key] = createServer(key, { bind_port: 0, http_port: 0, ...(owners ? { presence_owners: owners } : {}), ...spec.options });
    worlds[key] = await listen(built[key].server);
  }
  let port = Object.values(worlds)[0];
  let front = null;
  if (spec.front) { front = await require("./serve.js").createFrontendServer(0, { host: "127.0.0.1", backendPorts: worlds, lineLimits: spec.lineLimits }); port = front.address().port; }
  const main = Object.values(built).at(-1);
  const answers = {
    memory: () => { global.gc(); return process.memoryUsage(); },
    cpu: () => process.cpuUsage().user / 1000,
    waiting: () => Math.max(0, ...process._getActiveHandles().map((handle) => handle.writableLength || 0)),
    lines: () => process._getActiveHandles().filter((handle) => handle.remoteAddress).length,
    /** Every open line, with whose side it is and what state it is in: the page's, the page server's to a world, the world's. */
    lineDetail: () => {
      const where = (handle) => {
        if (handle.server === front) return "page's side";
        if (handle.server) { const key = Object.keys(built).find((name) => built[name].server === handle.server); return key ? `world ${key}'s side` : "another server's side"; }
        if (handle._httpMessage) return "page server's side to a world";
        return "no side known";
      };
      return process._getActiveHandles().filter((handle) => handle.remoteAddress).map((handle) => ({
        where: where(handle),
        state: `${handle.readable ? "readable" : "not readable"}${handle.writable ? ", writable" : ", not writable"}${handle.readableEnded ? ", read ended" : ""}${handle.writableEnded ? ", write ended" : ""}${handle.destroyed ? ", destroyed" : ""}`,
      }));
    },
    /** The same count, split by what the socket is: an HTTP message, an upgraded line, or a bare socket. */
    lineKinds: () => {
      const kinds = {};
      for (const handle of process._getActiveHandles().filter((item) => item.remoteAddress)) {
        const kind = handle._httpMessage ? "http" : handle.parser ? "upgraded" : "bare";
        kinds[kind] = (kinds[kind] || 0) + 1;
      }
      return kinds;
    },
    files: () => { try { return readdirSync("/dev/fd").length; } catch { return null; } },
    sessions: () => main.presenceWs.getMetrics().activeSessions,
    token: (subject) => main.auth.issueToken(subject),
    withdraw: ({ subject, scope }) => main.auth.grants.records().filter((g) => g.subject === subject && g.scope === scope).map((g) => main.auth.grants.withdraw(g.id)).length,
    records: async (count) => { for (let i = 0; i < count; i += 1) await main.handshake.join({ manifest: { subject: "did:key:none", claims: {} }, note: "x" }); return main.handshake.records().length; },
  };
  process.on("message", async ({ id, what, about }) => { process.send({ id, value: await answers[what](about) }); });
  process.on("disconnect", () => process.exit(0));
  process.send({ port, worlds });
}
