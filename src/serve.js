'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const WEB_ROOT = path.join(ROOT, 'web');
const SCENE_CORE_ROOT = path.join(ROOT, 'runtime', 'scene-core', 'public');
const UM_CORE_ROOT = path.join(ROOT, 'runtime', 'um-core', 'public');
const NODE_MODULES = path.join(ROOT, 'node_modules');
const { loadWorlds, publicWorlds, withPort } = require('./worlds-config.js');
const localOnly = require('../runtime/world-server/src/local-only.js');
const { asSeenFrom } = require('../runtime/world-server/src/request-address.js');

// The worlds this frontend routes to (/w/{key}/, /api/{key}/, /wow on a world's page) come from the worlds
// configuration (worlds.json, or OSL_WORLDS), so a new world needs no change here.
function configuredWorlds() {
  return loadWorlds({ strict: true });
}

const MIME = Object.freeze({
  '.css': 'text/css; charset=utf-8',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jsonld': 'application/ld+json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.vrm': 'model/gltf-binary',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
});

function safeJoin(root, urlPath) {
  let decoded;
  try { decoded = decodeURIComponent(urlPath); }
  catch { return null; }
  const candidate = path.resolve(root, `.${decoded.startsWith('/') ? decoded : `/${decoded}`}`);
  return candidate === root || candidate.startsWith(`${root}${path.sep}`) ? candidate : null;
}

function sendJson(response, status, value) {
  const body = Buffer.from(JSON.stringify(value, null, 2));
  response.writeHead(status, {
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
    'Content-Length': body.length,
    'Content-Type': 'application/json; charset=utf-8',
  });
  response.end(body);
}

function serveFile(response, filePath) {
  fs.readFile(filePath, (error, bytes) => {
    if (error) {
      response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('404 not found');
      return;
    }
    response.writeHead(200, {
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
      'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
    });
    response.end(bytes);
  });
}

function backendHealth(key, port) {
  return new Promise((resolve) => {
    const request = http.get({ hostname: '127.0.0.1', port, path: '/healthz', timeout: 1200 }, (response) => {
      response.resume();
      response.on('end', () => resolve({ key, ok: response.statusCode === 200, status: response.statusCode || 0 }));
    });
    request.on('timeout', () => request.destroy(new Error('timeout')));
    request.on('error', () => resolve({ key, ok: false, status: 0 }));
  });
}

function proxyHttp(key, request, response, backendPorts, frontend) {
  const prefix = `/api/${key}`;
  const targetPath = request.url.startsWith(prefix) ? request.url.slice(prefix.length) || '/' : request.url;
  // The local-only switch (runtime/world-server/src/local-only.js), on the frontend too: a frontend that is not
  // bound to 127.0.0.1 must not carry placement writes to a world server that is. Judged by this server's
  // bound address, as the world server judges its own. A path that cannot be read is refused if it writes.
  let targetPathname = null;
  try { targetPathname = new URL(targetPath, 'http://127.0.0.1').pathname; } catch { targetPathname = null; }
  const policy = localOnly.placementPolicy(frontend());
  if (!policy.allowed) {
    if (targetPathname === null ? !['GET', 'HEAD', 'OPTIONS'].includes(request.method) : localOnly.isPlacementWrite(request.method, targetPathname)) {
      sendJson(response, 403, localOnly.refusalBody(policy, request.method, targetPathname || targetPath));
      return;
    }
    if (request.method === 'GET' && targetPathname === '/placement') {
      sendJson(response, 200, policy);
      return;
    }
  }
  const proxy = http.request({
    hostname: '127.0.0.1',
    port: backendPorts[key],
    path: targetPath,
    method: request.method,
    headers: { ...request.headers, host: `127.0.0.1:${backendPorts[key]}`, 'x-forwarded-host': request.headers.host },
  }, (backendResponse) => {
    const headers = { ...backendResponse.headers };
    delete headers['access-control-allow-origin'];
    headers['access-control-allow-origin'] = '*';
    response.writeHead(backendResponse.statusCode || 502, headers);
    backendResponse.pipe(response);
  });
  proxy.on('error', (error) => sendJson(response, 502, { ok: false, error: 'backend_unavailable', message: error.message }));
  request.pipe(proxy);
}

function proxyWebSocket(request, clientSocket, head, backendPorts, defaultKey) {
  let parsed;
  try { parsed = new URL(request.url, 'http://127.0.0.1'); } catch (error) {
    clientSocket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    return;
  }
  // The root serves the default world's /wow/ resources, so its event stream answers at the root too: /events, and
  // /wow/events (the World resource's services.events read against the resource's own address).
  const rootEvents = /^\/(?:wow\/)?(events|presence)$/.test(parsed.pathname);
  const rootMatch = rootEvents ? parsed.pathname.match(/^\/(?:wow\/)?(events|presence)$/) : null;
  const match = rootMatch ? [parsed.pathname, defaultKey, rootMatch[1]] : parsed.pathname.match(/^\/api\/([a-z0-9-]+)\/(runtime-state|events|presence)$/);
  if (!match || !Object.prototype.hasOwnProperty.call(backendPorts, match[1])) {
    clientSocket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    return;
  }
  const [, key, route] = match;
  const proxy = http.request({
    hostname: '127.0.0.1',
    port: backendPorts[key],
    path: `/${route}${parsed.search}`,
    method: 'GET',
    headers: { ...request.headers, host: `127.0.0.1:${backendPorts[key]}` },
  });
  const fail = () => {
    if (!clientSocket.destroyed) clientSocket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
  };
  proxy.once('upgrade', (backendResponse, backendSocket, backendHead) => {
    const headers = [];
    for (let index = 0; index < backendResponse.rawHeaders.length; index += 2) {
      headers.push(`${backendResponse.rawHeaders[index]}: ${backendResponse.rawHeaders[index + 1]}`);
    }
    clientSocket.write(`HTTP/${backendResponse.httpVersion} ${backendResponse.statusCode} ${backendResponse.statusMessage}\r\n${headers.join('\r\n')}\r\n\r\n`);
    if (backendHead.length) clientSocket.write(backendHead);
    if (head.length) backendSocket.write(head);
    backendSocket.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => backendSocket.destroy());
    backendSocket.pipe(clientSocket);
    clientSocket.pipe(backendSocket);
  });
  proxy.once('response', (backendResponse) => { backendResponse.resume(); fail(); });
  proxy.once('error', fail);
  proxy.end();
}

function createFrontendServer(port = 8143, options = {}) {
  const config = options.worlds || configuredWorlds();
  const configuredPorts = Object.fromEntries(config.worlds.map((world) => [world.key, world.port]));
  const backendPorts = { ...configuredPorts, ...(options.backendPorts || {}) };
  const isWorld = (key) => Object.prototype.hasOwnProperty.call(backendPorts, key);
  // A request target the handler cannot read is answered 400 and must never stop the process.
  const server = http.createServer((request, response) => {
    handleRequest(request, response).catch((error) => {
      if (response.headersSent) { response.destroy(); return; }
      const unreadable = error instanceof URIError || (error && error.code === 'ERR_INVALID_URL');
      sendJson(response, unreadable ? 400 : 500, { ok: false, error: unreadable ? 'bad_request_target' : 'internal_error' });
    });
  });
  async function handleRequest(request, response) {
    const parsed = new URL(request.url, 'http://127.0.0.1');
    let urlPath = parsed.pathname;
    let worldKey = config.worlds[0] ? config.worlds[0].key : 'a';
    const worldMatch = urlPath.match(/^\/w\/([a-z0-9-]+)(\/.*)?$/);
    if (worldMatch && isWorld(worldMatch[1])) {
      worldKey = worldMatch[1];
      if (!worldMatch[2]) {
        response.writeHead(301, { Location: `/w/${worldKey}/${parsed.search}`, 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      urlPath = worldMatch[2];
      request.url = `${urlPath}${parsed.search}`;
    }

    if (request.method === 'OPTIONS' && (urlPath.startsWith('/api/') || urlPath.startsWith('/wow'))) {
      // The same preflight answer the world servers give for Web of Worlds reads and conditional writes.
      response.writeHead(204, {
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept, If-None-Match, If-Match, X-OSL-WoW-Node-Form, X-OSL-WoW-Spatial-Form',
        'Access-Control-Allow-Methods': 'GET, HEAD, POST, PUT, DELETE, OPTIONS',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Max-Age': '600',
      });
      response.end();
      return;
    }
    if (urlPath === '/favicon.ico') {
      response.writeHead(204);
      response.end();
      return;
    }
    // The list of worlds, for the browser client: the launcher, the player's endpoints and the placement tool.
    if (request.method === 'GET' && urlPath === '/worlds.json') {
      const listed = publicWorlds(config);
      listed.worlds = listed.worlds.map((world) => ({
        ...world,
        port: backendPorts[world.key],
        address: asSeenFrom(request, backendPorts[world.key] === world.port ? world.address : withPort(world.address, backendPorts[world.key])),
      }));
      sendJson(response, 200, listed);
      return;
    }
    if (request.method === 'GET' && urlPath === '/healthz') {
      const backends = await Promise.all(Object.entries(backendPorts).map(([key, backendPort]) => backendHealth(key, backendPort)));
      const ok = backends.every((backend) => backend.ok);
      sendJson(response, ok ? 200 : 503, { ok, frontend: { ok: true }, backends });
      return;
    }
    if (urlPath === '/wow' || urlPath.startsWith('/wow/') || urlPath === '/placement') {
      proxyHttp(worldKey, request, response, backendPorts, () => server);
      return;
    }
    const apiMatch = urlPath.match(/^\/api\/([a-z0-9-]+)(?:\/|$)/);
    if (apiMatch && isWorld(apiMatch[1])) {
      proxyHttp(apiMatch[1], request, response, backendPorts, () => server);
      return;
    }

    const staticRoutes = [
      ['/vendor/scene-core/', SCENE_CORE_ROOT],
      ['/vendor/universal-manifest/', UM_CORE_ROOT],
      ['/vendor-three-examples/', path.join(NODE_MODULES, 'three', 'examples', 'jsm')],
      ['/vendor/extension-host/', path.join(ROOT, 'runtime', 'extension-host')],
      ['/fixtures/extension-host/', path.join(ROOT, 'src', 'fixtures', 'extension-host')],
    ];
    for (const [prefix, root] of staticRoutes) {
      if (!urlPath.startsWith(prefix)) continue;
      const file = safeJoin(root, urlPath.slice(prefix.length));
      if (!file) {
        response.writeHead(400);
        response.end('bad path');
      } else {
        serveFile(response, file);
      }
      return;
    }
    if (urlPath === '/') urlPath = '/index.html';
    const file = safeJoin(WEB_ROOT, urlPath);
    if (!file) {
      response.writeHead(400);
      response.end('bad path');
    } else {
      serveFile(response, file);
    }
  }

  server.on('upgrade', (request, socket, head) => proxyWebSocket(request, socket, head, backendPorts, config.worlds[0] ? config.worlds[0].key : 'a'));
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    const host = options.host || localOnly.bindHost();
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      console.log(`[frontend] Open Spatial Lab listening on http://${host}:${port}`);
      resolve(server);
    });
  });
}

module.exports = { createFrontendServer };

if (require.main === module) {
  let worlds;
  try { worlds = configuredWorlds(); }
  catch (error) {
    console.error(`Open Spatial Lab frontend failed: ${error.message}`);
    process.exit(1);
  }
  const port = Number(process.argv[2]) || worlds.frontend.port;
  // Lab adjustment: OSL_FRONTEND_HOST sets the frontend's bind address alone (a container sets 0.0.0.0 and keeps the
  // world servers on 127.0.0.1); unset, it follows OSL_BIND_HOST as before.
  const host = process.env.OSL_FRONTEND_HOST || undefined;
  createFrontendServer(port, { worlds, host }).catch((error) => {
    console.error(`Open Spatial Lab frontend failed: ${error.message}`);
    process.exit(1);
  });
}
