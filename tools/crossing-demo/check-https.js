'use strict';

/*
 * The whole of check.js over HTTPS, as the demo would run in public: five host names behind one proxy, each forwarded to
 * its own port.
 *
 *   node tools/crossing-demo/check-https.js [the same options as check.js]
 *
 * The names end in .localhost, which leads to this machine only, and the certificate is made for this run and deleted.
 * It needs openssl, and a system that finds .localhost names (Linux with systemd-resolved does; macOS may not).
 */

const crypto = require('crypto');
const fs = require('fs');
const https = require('https');
const http = require('http');
const net = require('net');
const path = require('path');
const { execFileSync, spawn } = require('child_process');
const { makeTempDir } = require('../arch-i1/lib');

const args = process.argv.slice(2);
const PORT = args.includes('--port') ? Number(args[args.indexOf('--port') + 1]) : 17940;
const PROXY = PORT + 8;
const NAMES = ['page.localhost', 'world-a.localhost', 'world-b.localhost', 'agent.localhost', 'world-c.localhost'];

function certificate() {
  const dir = makeTempDir('https');
  const [key, cert] = ['proxy.key', 'proxy.crt'].map((name) => path.join(dir, name));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1', '-subj', '/CN=the crossing demo check', '-addext', 'subjectAltName=' + NAMES.map((n) => 'DNS:' + n).join(','), '-keyout', key, '-out', cert], { stdio: 'ignore' });
  const pem = fs.readFileSync(cert);
  const spki = new crypto.X509Certificate(pem).publicKey.export({ type: 'spki', format: 'der' });
  return { key: fs.readFileSync(key), cert: pem, file: cert, pin: crypto.createHash('sha256').update(spki).digest('base64') };
}

const portOf = (req) => { const n = NAMES.indexOf(String(req.headers.host).split(':')[0]); return n < 0 ? null : PORT + n; };
const forwarded = (req) => ({ ...req.headers, 'x-forwarded-for': [req.headers['x-forwarded-for'], req.socket.remoteAddress].filter(Boolean).join(', '), 'x-forwarded-proto': 'https' });
const seen = new Map(NAMES.map((name) => [name, { requests: 0, streams: 0 }]));
const count = (req, what) => { seen.get(String(req.headers.host).split(':')[0])[what] += 1; };

function proxy({ key, cert }) {
  const server = https.createServer({ key, cert }, (req, res) => {
    const port = portOf(req);
    if (!port) { res.writeHead(421); return res.end(); }
    count(req, 'requests');
    const onward = http.request({ host: '127.0.0.1', port, method: req.method, path: req.url, headers: forwarded(req) }, (answer) => { res.writeHead(answer.statusCode, answer.headers); answer.pipe(res); });
    onward.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    return req.pipe(onward);
  });
  server.on('upgrade', (req, socket, head) => {
    const port = portOf(req);
    if (!port) return socket.destroy();
    count(req, 'streams');
    const onward = net.connect(port, '127.0.0.1', () => {
      onward.write([`${req.method} ${req.url} HTTP/1.1`, ...Object.entries(forwarded(req)).map(([k, v]) => `${k}: ${v}`), '', ''].join('\r\n'));
      onward.write(head);
      socket.pipe(onward).pipe(socket);
    });
    for (const [one, other] of [[socket, onward], [onward, socket]]) { one.on('error', () => other.destroy()); one.on('close', () => other.destroy()); }
  });
  return server;
}

async function main() {
  const made = certificate();
  const servers = [];
  for (const host of ['127.0.0.1', '::1']) {
    const server = proxy(made);
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(PROXY, host, resolve); });
    servers.push(server);
  }
  const addresses = NAMES.map((name) => `https://${name}:${PROXY}/`);
  console.log('Over HTTPS: ' + addresses.join(' '));
  const child = spawn(process.execPath, [path.join(__dirname, 'check.js'), ...args], { stdio: 'inherit', env: { ...process.env, CROSSING_PUBLIC: addresses.join(' '), CROSSING_CERTIFICATE: made.pin, NODE_EXTRA_CA_CERTS: made.file } });
  const code = await new Promise((resolve) => { child.once('exit', resolve); });
  console.log('Through the proxy: ' + [...seen].map(([name, n]) => `${name} ${n.requests} requests, ${n.streams} streams`).join('; '));
  for (const server of servers) { server.closeAllConnections(); server.close(); }
  process.exit(code === null ? 1 : code);
}

main().catch((error) => { console.error(error); process.exit(1); });
