'use strict';

/*
 * The demo's page, on an origin of its own. It is the visitor's side: neither world serves it. It also keeps the avatars.
 * Another demo may name its own `folder` below tools/, the files it needs (`open`) and what its page is told (`tell`).
 */

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { settings, crossOrigin, send, readJson, guard, serve } = require('./common');
const { createShelf } = require('./avatar');

const ROOT = path.resolve(__dirname, '..', '..');
const OPEN = ['/tools/crossing-demo/visitor.mjs', '/web/wow-handshake.mjs', '/web/wow-terms.mjs', '/web/visit-keys.mjs', '/web/signing/', '/web/manifest/', '/runtime/um-core/public/'];
const TYPES = { '.html': 'text/html; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json' };

async function main() {
  const config = settings();
  const folder = config.folder || 'crossing-demo';
  const open = [...OPEN, `/tools/${folder}/page/`, ...(config.open || [])];
  const home = path.join(ROOT, 'tools', folder, 'page', 'index.html');
  const index = fs.readFileSync(home, 'utf8');
  const map = /<script type="importmap">([\s\S]*?)<\/script>/.exec(index)[1];
  const reach = [config.a, config.agent, ...config.reach].flatMap((u) => [new URL(u).origin, new URL(u).origin.replace(/^http/, 'ws')]);
  const policy = `default-src 'none'; script-src 'self' 'sha256-${crypto.createHash('sha256').update(map).digest('base64')}'; style-src 'self'; img-src data:; connect-src 'self' ${reach.join(' ')}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
  const shelf = createShelf(config.base);
  const failed = (res) => (e) => send(res, e.status || 500, { error: e.message });
  const server = http.createServer((req, res) => {
    let pathname;
    try { pathname = path.posix.normalize(new URL(req.url, 'http://page').pathname); } catch (error) { return send(res, 400, { error: 'not an address' }); }
    if (pathname === '/avatar' && req.method === 'POST') {
      if (!crossOrigin(req, res, [new URL(config.base).origin])) return send(res, 403, { error: 'only this page may ask for an address' });
      return readJson(req).then((body) => send(res, 201, { uri: shelf.address(body.avatar) })).catch(failed(res));
    }
    if (pathname.startsWith('/avatar/')) return shelf.serve(pathname.slice('/avatar/'.length), res);
    if (req.method !== 'GET') return send(res, 405, { error: 'read only' });
    if (pathname === '/config.json') return send(res, 200, config.tell || { a: config.a, agent: config.agent, b: config.reach[0], c: config.reach[1], b_run_by: config.b_run_by });
    const file = pathname === '/' ? null : open.some((p) => (p.endsWith('/') ? pathname.startsWith(p) : pathname === p)) ? path.join(ROOT, pathname) : undefined;
    if (file === undefined) return send(res, 404, { error: 'not found' });
    fs.readFile(file || home, (error, data) => {
      if (error) return send(res, 404, { error: 'not found' });
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(file || 'index.html')] || 'application/octet-stream', 'Content-Security-Policy': policy, 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' });
      return res.end(data);
    });
  });
  guard(server, config);
  await serve(server, config.port, 'page');
}

main().catch((error) => { console.error(error); process.exit(1); });
