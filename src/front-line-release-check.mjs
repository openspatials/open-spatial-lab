// A page's line goes through the page's server to the world behind it. When the page's line goes — a clean close, a
// client that disappears, a reset — the page's server must let go of the line it opened to the world, and keep none.
// The page's server's own count of open lines is the judge, so the check does not depend on any timing of the world's.
// A page that only listens keeps its lines, one that is gone does not, 200 visitors get in with every line, and more lines
// than the limits allow are refused (src/line-keeper.js).
//   OSL_LINE_REAL_TIMES=1   the listening pages wait through the Lab's own times (three minutes) in place of short ones
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { connect, createServer as createTcpServer } from "node:net";
import { nodeChecks } from "../tools/behavior/node-checks.mjs";
import { frame, rawLine, sleep, startLab, until, visitor } from "./hostile-visitor-kit.mjs";

const { check, finish } = nodeChecks("front-line-release", { alone: true });
const WAYS = 10; // lines per way of going (30 in all): a clean end, a client that disappears, a reset
const edit = (file, find, replace) => ({ file, find, replace });
const fault = (statement, name, expect, ...edits) => ({ statement, name, expect, edits });

await check("release-on-close", "When a page's line goes, however it goes, the page's server lets go of the line it opened to the world", async () => {
  const lab = await startLab({ front: true });
  try {
    const before = await lab.ask("lines");
    const open = [];
    for (let i = 0; i < WAYS * 3; i += 1) {
      const line = await rawLine(lab.port, "/api/a/presence");
      line.write(frame(JSON.stringify({ kind: "join", payload: { bodyKind: "glb-body", displayName: `p${i}`, position_m: [1, 0, 1], requestedTtl_ms: 60000 } })));
      open.push(line);
    }
    await sleep(1200);
    const held = await lab.ask("lines");
    assert.ok(held >= before + WAYS, `the lines did not open: ${held - before} more than before`);
    // A clean end, a client that disappears, and a reset, each group of twenty in turn, and the count after each.
    const told = [`${held - before} opened`];
    for (const [name, go, which] of [["a clean end", (line) => line.end(), 0], ["a client that disappears", (line) => line.destroy(), 1], ["a reset", (line) => line.resetAndDestroy(), 2]]) {
      for (let i = which; i < open.length; i += 3) go(open[i]);
      let left = await lab.ask("lines");
      for (let i = 0; i < 24 && left > before + 10; i += 1) { await sleep(250); left = await lab.ask("lines"); }
      told.push(`${name}: ${left - before} kept`);
    }
    const left = await lab.ask("lines");
    assert.ok(left <= before + 10, `${left - before} lines are kept after every page's line went (${told.join("; ")})`);
  } finally { await lab.end(); }
});

const KINDS = ["events", "runtime-state", "presence"];
const JOIN = (name) => JSON.stringify({ kind: "join", payload: { bodyKind: "glb-body", displayName: name, position_m: [1, 0, 1], requestedTtl_ms: 60000 } });
/** A page's line as a browser opens it: it answers the world's pings by itself, and sends nothing else. */
const listen = (port, path) => new Promise((done) => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`), line = { ws, path, open: false, closed: false, heard: [] };
  ws.onopen = () => { line.open = true; done(line); };
  // Of the whole states only the newest is kept: 200 readers of every state would fill this check's own memory.
  ws.onmessage = (event) => { if (path.endsWith("runtime-state")) line.heard = [event.data]; else line.heard.push(event.data); };
  ws.onclose = (event) => { line.closed = `${path} (${event.code} ${event.reason})`; done(line); };
  ws.onerror = () => done(line); // a refused line gives an error in Node, and no close
});
/** Somebody comes into world a: every events line there is told. */
const somebodyComes = async (lab, name) => { const answer = await lab.post("/api/a/fabric/presence/register", { player_id: name, display_name: name, position: [0, 0, 0], rotation_y: 0, requested_ttl_ms: 10000 }); assert.equal(answer.status, 201, `${name} is not let in: ${JSON.stringify(answer.body)}`); };
const toldOf = (line, name) => line.heard.some((text) => text.includes('"user_joined"') && text.includes(name));

const REAL = Boolean(process.env.OSL_LINE_REAL_TIMES);
const SHORT = REAL ? {} : { options: { stream_ping_ms: 400, stream_silent_ms: 1500 }, lineLimits: { idleMs: 2000, sweepMs: 200 } };
await check("listening-stays-open", "A page that only listens, whose visitor joined and stands still, keeps all three kinds of line for more than twice the limit, and still hears what happens", async () => {
  const lab = await startLab({ front: true, ...SHORT });
  try {
    const lines = await Promise.all(["events", "runtime-state"].map((kind) => listen(lab.port, `/api/a/${kind}`)));
    assert.ok(lines.every((line) => line.open), "a line did not open");
    // A presence line is a visitor's own: a world closes one that nobody joins (runtime-presence-ws.js). This one joins with
    // the longest time a visitor may ask for, a minute, and then says that it is still there only when half of it has gone.
    const ann = await visitor(lab, "ann", { path: "/api/a/presence" }), here = REAL ? setInterval(() => ann.go([0, 0, 0]), 30000) : null;
    await sleep(REAL ? 170000 : 5000);
    clearInterval(here);
    const gone = [...lines.filter((line) => line.closed).map((line) => line.path), ...(ann.closed ? [`/api/a/presence ${JSON.stringify(ann.closed)}`] : [])];
    assert.deepEqual(gone, [], `a page that only listens was cut off: ${gone.join(", ")}`);
    await somebodyComes(lab, "late-guest");
    await until(() => toldOf(lines[0], "late-guest"), "the page that listened is not told who came", 5000);
    const bob = await visitor(lab, "bob", { path: "/api/a/presence" });
    await until(() => ann.of("join", bob).length, "the visitor who stood still is not told who joined", 5000);
    for (const line of [...lines, ann, bob]) line.ws.close();
  } finally { await lab.end(); }
});

/** Lines whose machine is gone: it says nothing, answers nothing and never closes. */
async function vanished(spec, path) {
  const lab = await startLab(spec), lines = [];
  try {
    for (let i = 0; i < 12; i += 1) { const line = await rawLine(lab.port, path(KINDS[i % 3])); line.resume(); lines.push(line); }
    let left = 0;
    await until(async () => { left = await lab.ask("lines"); return left >= 12; }, () => `the lines did not open: ${left}`, 5000);
    await until(async () => { left = await lab.ask("lines"); return left === 0; }, () => `${left} lines of machines that are gone are kept`, 8000);
  } finally { for (const line of lines) line.destroy(); await lab.end(); }
}
await check("vanished-let-go-by-world", "A world lets go of a line whose machine gives no sign any more", () => vanished({ world: "a", options: { stream_ping_ms: 300, stream_silent_ms: 1000 } }, (kind) => `/${kind}`));
await check("vanished-let-go-by-front", "The page's server lets go of such a line by itself, whatever the world does", () => vanished({ front: true, options: { stream_ping_ms: 300, stream_silent_ms: 600000 }, lineLimits: { idleMs: 1500, sweepMs: 200 } }, (kind) => `/api/a/${kind}`));

await check("two-hundred-visitors", "200 visitors behind one address have all their lines open at once with the Lab's own limits, and every one is told what happens", async () => {
  const lab = await startLab({ front: true });
  try {
    // They come ten at a time: a machine's queue for new connections can be shorter than 600.
    const lines = [];
    for (let i = 0; i < 20; i += 1) lines.push(...await Promise.all(Array.from({ length: 10 }, () => KINDS.map((kind) => listen(lab.port, `/api/a/${kind}`))).flat()));
    const shut = lines.filter((line) => !line.open).length;
    assert.equal(shut, 0, `${shut} of 600 lines were refused`);
    lines.filter((line) => line.path.endsWith("presence")).forEach((line, i) => line.ws.send(JOIN(`visitor-${i}`)));
    await until(() => lines.filter((line) => line.path.endsWith("presence")).every((line) => line.heard.some((text) => text.includes('"hello"'))), "a visitor hears nothing after joining", 30000);
    await somebodyComes(lab, "guest-201");
    const events = lines.filter((line) => line.path.endsWith("events"));
    await until(() => events.every((line) => toldOf(line, "guest-201")), () => `${events.filter((line) => !toldOf(line, "guest-201")).length} of 200 visitors are not told who came`, 20000);
    // Each of them has the newest state too, though not every one on the way to it.
    const states = lines.filter((line) => line.path.endsWith("runtime-state"));
    await until(() => states.every((line) => line.heard.at(-1).includes('guest-201')), () => `${states.filter((line) => !line.heard.at(-1).includes('guest-201')).length} of 200 visitors do not get the newest state`, 20000);
    const closed = lines.filter((line) => line.closed), memory = await lab.ask("memory");
    assert.equal(closed.length, 0, `${closed.length} of 600 lines were closed, such as ${closed[0]?.closed}`);
    console.log(`      600 lines open, ${Math.round((memory.heapUsed + memory.external) / 1e6)} MB in use by the page's server and two worlds together`);
  } finally { await lab.end(); }
});

/** One line asked for plainly: the answer's status says whether it was opened (101) or refused (503). */
const askLine = (port, headers = "") => new Promise((done) => {
  const socket = connect(port, "127.0.0.1"), answer = { socket, status: 0, text: "", closed: false };
  const timer = setTimeout(() => done(answer), 5000);
  const settle = () => { clearTimeout(timer); done(answer); };
  socket.once("connect", () => socket.write(`GET /api/a/events HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: abcdefghijklmnopqrstuv==\r\nSec-WebSocket-Version: 13\r\n${headers}\r\n`));
  socket.on("data", (chunk) => { answer.text += chunk; answer.status = Number(answer.text.split(" ")[1]); if (answer.status === 101) settle(); });
  socket.once("error", settle);
  socket.once("close", () => { answer.closed = true; settle(); });
});
/** `count` lines asked for one after the other: how many were opened, and that every other one was refused plainly. */
async function ask(lab, sockets, count, from = null) {
  let opened = 0;
  for (let i = 0; i < count; i += 1) {
    const answer = await askLine(lab.port, from ? `X-Forwarded-For: ${from}\r\n` : "");
    sockets.push(answer.socket);
    if (answer.status === 101) opened += 1;
    else assert.ok(answer.status === 503 && answer.closed && answer.text.includes("too_many_lines"), `a line over the limit is not refused plainly: ${answer.status}, closed: ${answer.closed}`);
  }
  return opened;
}
async function withLimits(lineLimits, run) {
  const lab = await startLab({ front: true, lineLimits }), sockets = [];
  try { await run(lab, sockets); await lab.answers("the limit"); } finally { for (const socket of sockets) socket.destroy(); await lab.end(); }
}
await check("refuse-over-the-total", "More lines than the server may hold are refused at once with the reason, and there is room again when some have gone", () => withLimits({ lines: 10, linesPerAddress: 100 }, async (lab, sockets) => {
  const opened = await ask(lab, sockets, 14);
  assert.equal(opened, 10, `${opened} lines were opened where 10 may be`);
  for (const socket of sockets.splice(0, 5)) socket.destroy();
  await until(async () => (await lab.ask("lines")) <= 22, "the lines that went are kept", 5000);
  const again = await ask(lab, sockets, 6);
  assert.equal(again, 5, `${again} lines were opened after 5 had gone`);
}));
await check("refuse-over-the-address", "One address gets no more than its share, and another address still gets in", () => withLimits({ lines: 100, linesPerAddress: 6, trustedProxies: "127.0.0.1, 10.1.0.0/16" }, async (lab, sockets) => {
  const one = await ask(lab, sockets, 9, "198.51.100.7"), two = await ask(lab, sockets, 3, "198.51.100.8");
  assert.equal(one, 6, `${one} lines were opened for an address that may have 6`);
  assert.equal(two, 3, `another address got ${two} of 3 lines`);
  // A caller can write anything in front; what the trusted proxies added comes last. A whole IPv6 network is one visitor.
  const invented = await ask(lab, sockets, 2, "203.0.113.9, 198.51.100.7, 10.1.2.3");
  assert.equal(invented, 0, "an invented address in front of the real one opened a line");
  const withPort = await ask(lab, sockets, 1, "198.51.100.7:50123");
  assert.equal(withPort, 0, "an address written with its port is not known as the same one");
  let sixth = 0;
  for (let i = 0; i < 8; i += 1) sixth += await ask(lab, sockets, 1, i % 2 ? `[2001:db8:1:2::${i + 1}]:443` : `2001:db8:1:2::${i + 1}`);
  assert.equal(sixth, 6, `${sixth} lines were opened for one IPv6 network that may have 6`);
}));
await check("forwarded-only-from-a-named-proxy", "A caller that no setting names as a proxy is counted by its own address, whatever it says", () => withLimits({ lines: 100, linesPerAddress: 6 }, async (lab, sockets) => {
  let opened = 0;
  for (let i = 0; i < 10; i += 1) opened += await ask(lab, sockets, 1, `198.51.100.${i + 1}`);
  assert.equal(opened, 6, `a caller that invents addresses opened ${opened} lines where one address may have 6`);
}));

await check("waiting-bytes-stay-bounded", "What waits for readers who do not read stays under one limit for the whole server, and a page that reads keeps its line", async () => {
  const require = createRequire(import.meta.url), { createFrontendServer } = require("./serve.js"), LIMIT = 2e6, log = console.log;
  // A world that sends to every line as fast as it is taken.
  const world = createTcpServer((socket) => {
    const piece = Buffer.alloc(65536, 1), more = () => { while (!socket.destroyed && socket.write(piece)); };
    socket.on("error", () => {}); socket.on("drain", () => setTimeout(more, 5));
    socket.once("data", () => { socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n"); more(); });
  });
  await new Promise((done) => world.listen(0, "127.0.0.1", done));
  console.log = () => {};
  const front = await createFrontendServer(0, { host: "127.0.0.1", backendPorts: { a: world.address().port }, lineLimits: { waitingBytes: LIMIT, sweepMs: 100 } }).finally(() => { console.log = log; });
  const port = front.address().port, held = new Set(), stopped = [];
  front.on("connection", (socket) => { held.add(socket); socket.once("close", () => held.delete(socket)); });
  const reader = await rawLine(port, "/api/a/events"); let read = 0;
  reader.on("data", (chunk) => { read += chunk.length; });
  try {
    for (let i = 0; i < 60; i += 1) { const line = await rawLine(port, "/api/a/events"); line.pause(); stopped.push(line); }
    let most = 0;
    for (let i = 0; i < 60; i += 1) { await sleep(50); most = Math.max(most, [...held].reduce((sum, socket) => sum + socket.writableLength, 0)); }
    const before = read;
    await sleep(500);
    assert.ok(most > LIMIT / 4, `the readers who do not read held only ${most} bytes: the check tries nothing`);
    assert.ok(most <= LIMIT * 1.25, `${most} bytes wait where ${LIMIT} may`);
    assert.ok(!reader.destroyed && read > before, "the page that reads lost its line");
  } finally { reader.destroy(); for (const line of stopped) line.destroy(); for (const socket of held) socket.destroy(); front.close(); world.close(); }
});

const KEEPER = "src/line-keeper.js", WORLD = "runtime/world-server/src/server.js";
await finish({ checkFile: "src/front-line-release-check.mjs", faults: [
  fault("release-on-close", "the page's line goes and the world's line is kept", /lines are kept/, edit("src/serve.js", "  clientSocket.once('close', () => world?.destroy());\n", ""), edit("src/serve.js", "clientSocket.on('end', () => { pageEnded = true; if (worldOpen) world.end(); });", "")),
  fault("listening-stays-open", "the world asks nobody for a sign", /was cut off/, edit(WORLD, "            else if (socket.writable) socket.write(PING);\n", "")),
  fault("listening-stays-open", "an answer to a ping does not count as life", /was cut off/, edit("src/serve.js", "      line.heard();\n", "")),
  fault("vanished-let-go-by-world", "the world keeps a silent line", /lines of machines that are gone are kept/, edit(WORLD, "if (now - stream.heardAt > STREAM_SILENT_MS) socket.destroy();\n            else if", "if")),
  fault("vanished-let-go-by-front", "the page's server keeps a silent line", /lines of machines that are gone are kept/, edit(KEEPER, "if (now - line.heardAt > limits.idleMs) letGo(line); else measure(line);", "measure(line);")),
  fault("two-hundred-visitors", "the limits are those for 32 visitors", /of 600 lines were refused/, edit(KEEPER, "lines: 1200, linesPerAddress: 800,", "lines: 96, linesPerAddress: 64,")),
  fault("two-hundred-visitors", "the last visitors are told nothing", /are not told who came/, edit(WORLD, "unsubscribe = runtime.subscribeEvents(evt => sendFrame(view.event(evt)));", "if (streams.size < 300) unsubscribe = runtime.subscribeEvents(evt => sendFrame(view.event(evt)));")),
  fault("two-hundred-visitors", "every state on the way is kept for a reader who is behind", /of 600 lines were closed|do not get the newest state|are not told who came|hears nothing after joining/, edit(WORLD, "if (taking) { newest = snapshot; return; }", "if (taking) { sendFrame({ type : 'state', state : view.state(snapshot) }); return; }")),
  fault("refuse-over-the-total", "there is no limit in all", /lines were opened where 10 may be/, edit(KEEPER, "lines.size >= limits.lines || ", "")),
  fault("refuse-over-the-total", "a refused line is left half open", /is not refused plainly/, edit("src/serve.js", "${body}`);\n  socket.destroySoon();", "${body}`);")),
  fault("refuse-over-the-address", "there is no limit for one address", /for an address that may have 6/, edit(KEEPER, " || held >= limits.linesPerAddress", "")),
  fault("refuse-over-the-address", "the first address in the header is believed", /an invented address/, edit(KEEPER, "    return countedAs(address);", "    if (isTrusted(plain(request.socket.remoteAddress))) address = plain(String(request.headers['x-forwarded-for'] || '').split(',')[0]);\n    return countedAs(address);")),
  fault("forwarded-only-from-a-named-proxy", "anybody's word for its address is taken", /a caller that invents addresses/, edit(KEEPER, "const isTrusted = (address) => net.isIP(address) !== 0 && trusted.check(address, familyOf(address));", "const isTrusted = (address) => net.isIP(address) !== 0;")),
  fault("waiting-bytes-stay-bounded", "nothing limits what waits in all", /bytes wait where/, edit(KEEPER, "    if (waiting <= limits.waitingBytes) return;\n    for", "    if (waiting) return;\n    for")),
] });
