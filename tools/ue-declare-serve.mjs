#!/usr/bin/env node
// tools/ue-declare-serve.mjs
//
// For a live screen share: serves the Lab page and the Declare test world on 127.0.0.1 and prints the address to open
// in a browser, and a second address for the same widget on three surfaces. Stops on
// Ctrl-C. Local only; nothing is deployed.
//
//   node tools/ue-declare-serve.mjs [port]     (default 18391; never 8742)
import { createRequire } from "node:module";
import { startServers, stopServer } from "../src/fixtures/extension-host/check-server.mjs";

const PORT = Number(process.argv[2]) || 18391;
if (PORT === 8742) { console.error("port 8742 is reserved"); process.exit(2); }
const { loadWorlds, publicWorlds } = createRequire(import.meta.url)("../src/worlds-config.js");
const servers = await startServers({ port: PORT, netOrigin: `http://127.0.0.1:${PORT}`, pages: { "/worlds.json": { type: ".json", body: JSON.stringify(publicWorlds(loadWorlds())) } } });
const world = "/fixtures/extension-host/declare/declare-world.json";
console.log(`Open: http://127.0.0.1:${PORT}/index.html?role=source&intro=bypass&wow=${encodeURIComponent(world)}`);
// The same widget on three surfaces: the card, a bent wall beside it, a small panel in front of the viewer.
const surfaces = "/fixtures/extension-host/declare/declare-world-surfaces.json";
console.log(`Three surfaces: http://127.0.0.1:${PORT}/index.html?role=source&intro=bypass&wow=${encodeURIComponent(surfaces)}`);
console.log("Ctrl-C stops the server.");
const stop = async () => { for (const server of servers) await stopServer(server); process.exit(0); };
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
