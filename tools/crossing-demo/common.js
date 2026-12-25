'use strict';

/* What the four processes of the crossing demo share: reading their settings, JSON answers, cross-origin rules and limits. */

const { createLimits } = require('./limits');

/** The settings of a process, from CROSSING_CONFIG in its environment (JSON), so no secret is written to a file. */
function settings() {
  const raw = process.env.CROSSING_CONFIG;
  if (!raw) throw new Error('CROSSING_CONFIG is not set: start the demo with node tools/crossing-demo/start.js');
  delete process.env.CROSSING_CONFIG;
  return JSON.parse(raw);
}

/** Allow the listed origins to read an answer. True when the request comes from one of them, or from no page at all. */
function crossOrigin(req, res, origins) {
  const origin = req.headers.origin;
  res.setHeader('Vary', 'Origin');
  if (!origin) return true;
  if (!origins.includes(origin)) return false;
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  return true;
}

function send(res, status, value) {
  const body = value === undefined ? '' : JSON.stringify(value);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
  res.end(body);
}

/** A small JSON body, or an error with a status. */
async function readJson(req) {
  let text = '';
  for await (const chunk of req) {
    text += chunk;
    if (text.length > 16384) throw Object.assign(new Error('the body is too large'), { status: 413 });
  }
  let body = null;
  try { body = JSON.parse(text || '{}'); } catch (e) { body = null; }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw Object.assign(new Error('the body is not a JSON object'), { status: 400 });
  return body;
}

/**
 * Refuse what is over the limits before a server's own listeners see it (limits.js). `pages` may read the refusal.
 * Returns the limits, which also say who is asking.
 */
function guard(server, { limits: settings, proxied, pages }) {
  const limits = createLimits(settings, { proxied });
  const { emit } = server;
  server.emit = function guarded(type, req, res) {
    if (type === 'request' && !limits.request(req)) {
      crossOrigin(req, res, pages);
      res.setHeader('Retry-After', '10');
      return send(res, 429, { error: 'too many requests; wait a few seconds and try again' });
    }
    if (type === 'upgrade' && !(limits.request(req) && limits.stream(req, res))) return res.destroy();
    return emit.apply(this, arguments);
  };
  server.requestTimeout = 30000;
  server.headersTimeout = 15000;
  return limits;
}

/** Listen on the loopback address, tell the parent, and stop on a signal. */
async function serve(server, port, name, close) {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  const stop = async () => {
    setTimeout(() => process.exit(0), 1500).unref();
    if (server.closeAllConnections) server.closeAllConnections();
    if (close) await close();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  process.on('disconnect', stop);
  if (process.send) process.send({ ready: name, port, pid: process.pid });
}

module.exports = { settings, crossOrigin, send, readJson, guard, serve };
