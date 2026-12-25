'use strict';

/*
 * The visitor's own copy of their avatar, and one address of it per world.
 *
 * An avatar at one fixed address would name its visitor in every world. So each world gets an address made for it: the
 * avatar's number and the time the address ends, sealed with a key only this process has. Two addresses of one avatar
 * share nothing but this host, and nothing is stored. The file behind them is the same, byte for byte.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const FILES = Object.freeze({ ada: 'game-ty', bob: 'adam' });
const NAMES = Object.keys(FILES);
const LIVES_MS = 60 * 60 * 1000;
const fileOf = (name) => path.join(__dirname, '..', '..', 'web', 'assets', 'actionforge', 'characters', FILES[name], FILES[name] + '.glb');

/** `base` is this host's address, ending in "/". */
function createShelf(base, { now = Date.now, lives = LIVES_MS } = {}) {
  const key = crypto.randomBytes(32);

  function address(name) {
    if (!NAMES.includes(name)) throw Object.assign(new Error('no such avatar'), { status: 404 });
    const iv = crypto.randomBytes(12);
    const plain = Buffer.alloc(9);
    plain.writeUInt8(NAMES.indexOf(name), 0);
    plain.writeDoubleBE(now() + lives, 1);
    const seal = crypto.createCipheriv('aes-256-gcm', key, iv);
    const sealed = Buffer.concat([iv, seal.update(plain), seal.final(), seal.getAuthTag()]);
    return new URL('avatar/' + sealed.toString('base64url') + '.glb', base).href;
  }

  /** The avatar an address leads to, or null for an address that is not ours or has ended. */
  function named(part) {
    const m = /^([A-Za-z0-9_-]{50})\.glb$/.exec(part);
    if (!m) return null;
    const bytes = Buffer.from(m[1], 'base64url');
    try {
      const open = crypto.createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
      open.setAuthTag(bytes.subarray(21));
      const plain = Buffer.concat([open.update(bytes.subarray(12, 21)), open.final()]);
      return plain.readDoubleBE(1) > now() ? NAMES[plain.readUInt8(0)] : null;
    } catch (error) { return null; }
  }

  function serve(part, res) {
    const name = named(part);
    res.setHeader('Access-Control-Allow-Origin', '*');
    if (!name) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'model/gltf-binary', 'Content-Length': fs.statSync(fileOf(name)).size, 'Cache-Control': 'no-store' });
    return fs.createReadStream(fileOf(name)).pipe(res);
  }

  return { address, named, serve };
}

module.exports = { createShelf };
