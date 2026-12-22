#!/usr/bin/env node
// Deterministic offline bundler for @universal-manifest/core -> runtime/um-core/public/.
// Produces a single-file isomorphic ESM bundle with zero node: imports, zero fetch() calls,
// and zero symlinks, backed by upstream @noble/{curves,hashes,ciphers,post-quantum}.
//
// Usage:
//   node tools/sync-um-vendor.mjs --upstream <path-to-universalmanifest-repo> [--esbuild <path>]
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUT_DIR = join(ROOT, "runtime", "um-core", "public");
const LICENSES_DIR = join(ROOT, "licenses");

function argValue(flag) {
  const index = process.argv.indexOf(flag);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : null;
}

const upstreamArg = argValue("--upstream") || process.env.UM_UPSTREAM_REPO;
if (!upstreamArg) {
  console.error("Usage: node tools/sync-um-vendor.mjs --upstream <path-to-universalmanifest-repo>");
  process.exit(1);
}
const UPSTREAM = resolve(upstreamArg);
const PKG_DIR = join(UPSTREAM, "packages", "universal-manifest");
const DIST_DIR = join(PKG_DIR, "dist");
const ESBUILD_PATH = resolve(argValue("--esbuild") || join(UPSTREAM, "site", "node_modules", "esbuild", "lib", "main.js"));

if (!existsSync(join(DIST_DIR, "index.js"))) {
  throw new Error(`Missing upstream dist/index.js under ${DIST_DIR}`);
}
if (!existsSync(ESBUILD_PATH)) {
  throw new Error(`Missing local esbuild at ${ESBUILD_PATH}`);
}

const esbuild = await import(pathToFileURL(ESBUILD_PATH).href);

const BUFFER_SHIM_SOURCE = `
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder("utf-8", { fatal: false });
const B64_STD = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const B64_DEC = new Int16Array(128).fill(-1);
for (let i = 0; i < 64; i++) {
  B64_DEC[B64_STD.charCodeAt(i)] = i;
  B64_DEC[B64_URL.charCodeAt(i)] = i;
}

function encodeBase64(bytes, urlSafe) {
  const alphabet = urlSafe ? B64_URL : B64_STD;
  let out = "";
  const len = bytes.length;
  for (let i = 0; i < len; i += 3) {
    const a = bytes[i];
    const b = i + 1 < len ? bytes[i + 1] : 0;
    const c = i + 2 < len ? bytes[i + 2] : 0;
    const n = (a << 16) | (b << 8) | c;
    out += alphabet[(n >> 18) & 63];
    out += alphabet[(n >> 12) & 63];
    out += i + 1 < len ? alphabet[(n >> 6) & 63] : (urlSafe ? "" : "=");
    out += i + 2 < len ? alphabet[n & 63] : (urlSafe ? "" : "=");
  }
  return out;
}

function decodeBase64(str) {
  const vals = [];
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code === 61) break; // '='
    if (code < 128 && B64_DEC[code] >= 0) vals.push(B64_DEC[code]);
  }
  const out = [];
  for (let i = 0; i + 1 < vals.length; i += 4) {
    const v0 = vals[i];
    const v1 = vals[i + 1];
    out.push(((v0 << 2) | (v1 >> 4)) & 0xff);
    if (i + 2 < vals.length) {
      const v2 = vals[i + 2];
      out.push((((v1 & 0x0f) << 4) | (v2 >> 2)) & 0xff);
      if (i + 3 < vals.length) {
        const v3 = vals[i + 3];
        out.push((((v2 & 0x03) << 6) | v3) & 0xff);
      }
    }
  }
  return new Uint8Array(out);
}

function decodeHex(str) {
  const clean = str.length % 2 === 0 ? str : str.slice(0, str.length - 1);
  const out = new Uint8Array(clean.length / 2);
  let written = 0;
  for (let i = 0; i < clean.length; i += 2) {
    const hi = parseInt(clean[i], 16);
    const lo = parseInt(clean[i + 1], 16);
    if (Number.isNaN(hi) || Number.isNaN(lo)) break;
    out[written++] = (hi << 4) | lo;
  }
  return written === out.length ? out : out.subarray(0, written);
}

function encodeHex(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, "0");
  return out;
}

function stringToBytes(str, encoding = "utf8") {
  const enc = String(encoding || "utf8").toLowerCase();
  if (enc === "utf8" || enc === "utf-8") return TEXT_ENCODER.encode(str);
  if (enc === "hex") return decodeHex(str);
  if (enc === "base64" || enc === "base64url") return decodeBase64(str);
  if (enc === "latin1" || enc === "binary" || enc === "ascii") {
    const out = new Uint8Array(str.length);
    for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & (enc === "ascii" ? 0x7f : 0xff);
    return out;
  }
  return TEXT_ENCODER.encode(str);
}

export class Buffer extends Uint8Array {
  static isBuffer(value) {
    return value instanceof Uint8Array;
  }
  static from(value, encodingOrOffset, length) {
    if (typeof value === "string") {
      const bytes = stringToBytes(value, typeof encodingOrOffset === "string" ? encodingOrOffset : "utf8");
      const out = new Buffer(bytes.length);
      out.set(bytes);
      return out;
    }
    if (value instanceof ArrayBuffer) {
      const off = typeof encodingOrOffset === "number" ? encodingOrOffset : 0;
      const len = typeof length === "number" ? length : value.byteLength - off;
      return new Buffer(value, off, len);
    }
    if (ArrayBuffer.isView(value)) {
      const src = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      const out = new Buffer(src.length);
      out.set(src);
      return out;
    }
    if (Array.isArray(value) || (value && typeof value[Symbol.iterator] === "function")) {
      const arr = Array.from(value);
      const out = new Buffer(arr.length);
      for (let i = 0; i < arr.length; i++) out[i] = arr[i] & 0xff;
      return out;
    }
    throw new TypeError("Buffer.from: unsupported input");
  }
  static alloc(size, fill = 0, encoding = "utf8") {
    const out = new Buffer(size >>> 0);
    if (fill !== 0 && out.length > 0) {
      if (typeof fill === "number") out.fill(fill & 0xff);
      else {
        const pattern = typeof fill === "string" ? stringToBytes(fill, encoding) : Buffer.from(fill);
        if (pattern.length > 0) {
          for (let i = 0; i < out.length; i++) out[i] = pattern[i % pattern.length];
        }
      }
    }
    return out;
  }
  static allocUnsafe(size) {
    return new Buffer(size >>> 0);
  }
  static byteLength(value, encoding = "utf8") {
    if (typeof value === "string") return stringToBytes(value, encoding).length;
    if (ArrayBuffer.isView(value)) return value.byteLength;
    if (value instanceof ArrayBuffer) return value.byteLength;
    return 0;
  }
  static concat(list, totalLength) {
    const parts = list.map((item) => (item instanceof Uint8Array ? item : Buffer.from(item)));
    const len = typeof totalLength === "number" ? totalLength : parts.reduce((acc, p) => acc + p.length, 0);
    const out = new Buffer(len);
    let offset = 0;
    for (const part of parts) {
      if (offset >= len) break;
      const slice = offset + part.length > len ? part.subarray(0, len - offset) : part;
      out.set(slice, offset);
      offset += slice.length;
    }
    return out;
  }
  static compare(a, b) {
    const ba = a instanceof Uint8Array ? a : Buffer.from(a);
    const bb = b instanceof Uint8Array ? b : Buffer.from(b);
    const min = Math.min(ba.length, bb.length);
    for (let i = 0; i < min; i++) {
      if (ba[i] !== bb[i]) return ba[i] < bb[i] ? -1 : 1;
    }
    return ba.length === bb.length ? 0 : (ba.length < bb.length ? -1 : 1);
  }
  equals(other) {
    return Buffer.compare(this, other) === 0;
  }
  compare(other) {
    return Buffer.compare(this, other);
  }
  subarray(start, end) {
    const sub = Uint8Array.prototype.subarray.call(this, start, end);
    return new Buffer(sub.buffer, sub.byteOffset, sub.byteLength);
  }
  slice(start, end) {
    return this.subarray(start, end);
  }
  copy(target, targetStart = 0, sourceStart = 0, sourceEnd = this.length) {
    const slice = this.subarray(sourceStart, sourceEnd);
    target.set(slice, targetStart);
    return slice.length;
  }
  readBigUInt64BE(offset = 0) {
    return new DataView(this.buffer, this.byteOffset, this.byteLength).getBigUint64(offset, false);
  }
  toString(encoding = "utf8", start = 0, end = this.length) {
    const view = start === 0 && end === this.length ? this : Uint8Array.prototype.subarray.call(this, start, end);
    const enc = String(encoding || "utf8").toLowerCase();
    if (enc === "utf8" || enc === "utf-8") return TEXT_DECODER.decode(view);
    if (enc === "hex") return encodeHex(view);
    if (enc === "base64") return encodeBase64(view, false);
    if (enc === "base64url") return encodeBase64(view, true);
    if (enc === "latin1" || enc === "binary" || enc === "ascii") {
      let out = "";
      for (let i = 0; i < view.length; i++) out += String.fromCharCode(view[i]);
      return out;
    }
    return TEXT_DECODER.decode(view);
  }
  writeBigUInt64BE(value, offset = 0) {
    const dv = new DataView(this.buffer, this.byteOffset, this.byteLength);
    dv.setBigUint64(offset, BigInt(value), false);
    return offset + 8;
  }
  readUInt32BE(offset = 0) {
    return new DataView(this.buffer, this.byteOffset, this.byteLength).getUint32(offset, false);
  }
  readUInt32LE(offset = 0) {
    return new DataView(this.buffer, this.byteOffset, this.byteLength).getUint32(offset, true);
  }
  writeUInt32BE(value, offset = 0) {
    new DataView(this.buffer, this.byteOffset, this.byteLength).setUint32(offset, value >>> 0, false);
    return offset + 4;
  }
  readUInt16BE(offset = 0) {
    return new DataView(this.buffer, this.byteOffset, this.byteLength).getUint16(offset, false);
  }
  writeUInt16BE(value, offset = 0) {
    new DataView(this.buffer, this.byteOffset, this.byteLength).setUint16(offset, value & 0xffff, false);
    return offset + 2;
  }
}
`;

const CRYPTO_SHIM_SOURCE = `
import { sha256, sha384, sha512 } from "@noble/hashes/sha2.js";
import { hmac } from "@noble/hashes/hmac.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { p256 } from "@noble/curves/nist.js";
import { gcm } from "@noble/ciphers/aes.js";

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const P256_SPKI_PREFIX = Buffer.from("3059301306072a8648ce3d020106082a8648ce3d030107034200", "hex");
const P256_COMPRESSED_SPKI_PREFIX = Buffer.from("3039301306072a8648ce3d020106082a8648ce3d030107032200", "hex");
const P384_SPKI_PREFIX = Buffer.from("3076301006072a8648ce3d020106052b81040022036200", "hex");
const OID_EC_PUBLIC_KEY = Buffer.from("06072a8648ce3d0201", "hex");
const OID_PRIME256V1 = Buffer.from("06082a8648ce3d030107", "hex");
const OID_ED25519 = Buffer.from("06032b6570", "hex");

function toBytes(input, encoding = "utf8") {
  if (typeof input === "string") return Buffer.from(input, encoding);
  if (input instanceof Uint8Array) return input;
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  throw new TypeError("Expected string or byte view");
}

function readTlv(der, at) {
  if (at + 2 > der.length) throw new Error("truncated DER");
  const tag = der[at];
  let len = der[at + 1];
  let start = at + 2;
  if (len & 0x80) {
    const count = len & 0x7f;
    if (count === 0 || count > 3 || start + count > der.length) throw new Error("unsupported DER length");
    len = 0;
    for (let i = 0; i < count; i++) len = (len << 8) | der[start + i];
    start += count;
    if (len < 0x80) throw new Error("non-minimal DER length");
  }
  if (start + len > der.length) throw new Error("truncated DER");
  return { tag, start, end: start + len };
}

function hashFnFor(alg) {
  const name = String(alg || "").toLowerCase().replace(/-/g, "");
  if (name === "sha256") return sha256;
  if (name === "sha384") return sha384;
  if (name === "sha512") return sha512;
  throw new Error("Unsupported hash algorithm: " + alg);
}

export function createHash(algorithm) {
  const hasher = hashFnFor(algorithm).create();
  return {
    update(data, encoding = "utf8") {
      hasher.update(toBytes(data, encoding));
      return this;
    },
    digest(encoding) {
      const out = Buffer.from(hasher.digest());
      return encoding ? out.toString(encoding) : out;
    },
  };
}

export function createHmac(algorithm, key) {
  const mac = hmac.create(hashFnFor(algorithm), toBytes(key));
  return {
    update(data, encoding = "utf8") {
      mac.update(toBytes(data, encoding));
      return this;
    },
    digest(encoding) {
      const out = Buffer.from(mac.digest());
      return encoding ? out.toString(encoding) : out;
    },
  };
}

export function randomBytes(size) {
  const out = Buffer.alloc(size);
  globalThis.crypto.getRandomValues(out);
  return out;
}

export function timingSafeEqual(a, b) {
  const ab = toBytes(a);
  const bb = toBytes(b);
  if (ab.length !== bb.length) {
    throw new RangeError("Input buffers must have the same byte length");
  }
  let diff = 0;
  for (let i = 0; i < ab.length; i++) diff |= ab[i] ^ bb[i];
  return diff === 0;
}

function concatUint8(chunks) {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

export function createCipheriv(algorithm, key, iv) {
  const alg = String(algorithm || "").toLowerCase();
  if (alg !== "aes-256-gcm") throw new Error("Unsupported cipher algorithm: " + algorithm);
  const keyBytes = new Uint8Array(toBytes(key));
  const ivBytes = new Uint8Array(toBytes(iv));
  if (keyBytes.length !== 32) throw new RangeError("Invalid AES-256-GCM key length");
  if (ivBytes.length < 1) throw new RangeError("Invalid AES-256-GCM IV length");
  let aadBytes;
  let authTag = null;
  let finalized = false;
  const chunks = [];
  return {
    setAAD(aad) {
      if (finalized) throw new Error("Cannot setAAD after final()");
      aadBytes = new Uint8Array(toBytes(aad));
      return this;
    },
    update(data, inputEncoding = "utf8") {
      if (finalized) throw new Error("Cipher already finalized");
      chunks.push(new Uint8Array(toBytes(data, inputEncoding)));
      return Buffer.alloc(0);
    },
    final() {
      if (finalized) throw new Error("Cipher already finalized");
      finalized = true;
      const plaintext = concatUint8(chunks);
      const sealed = gcm(keyBytes, ivBytes, aadBytes).encrypt(plaintext);
      const ct = sealed.subarray(0, sealed.length - 16);
      authTag = sealed.subarray(sealed.length - 16);
      return Buffer.from(ct);
    },
    getAuthTag() {
      if (!finalized || !authTag) throw new Error("getAuthTag called before final()");
      return Buffer.from(authTag);
    },
  };
}

export function createDecipheriv(algorithm, key, iv) {
  const alg = String(algorithm || "").toLowerCase();
  if (alg !== "aes-256-gcm") throw new Error("Unsupported decipher algorithm: " + algorithm);
  const keyBytes = new Uint8Array(toBytes(key));
  const ivBytes = new Uint8Array(toBytes(iv));
  if (keyBytes.length !== 32) throw new RangeError("Invalid AES-256-GCM key length");
  if (ivBytes.length < 1) throw new RangeError("Invalid AES-256-GCM IV length");
  let aadBytes;
  let authTag = null;
  let finalized = false;
  const chunks = [];
  return {
    setAAD(aad) {
      if (finalized) throw new Error("Cannot setAAD after final()");
      aadBytes = new Uint8Array(toBytes(aad));
      return this;
    },
    setAuthTag(tag) {
      if (finalized) throw new Error("Cannot setAuthTag after final()");
      authTag = new Uint8Array(toBytes(tag));
      return this;
    },
    update(data, inputEncoding = "utf8") {
      if (finalized) throw new Error("Decipher already finalized");
      chunks.push(new Uint8Array(toBytes(data, inputEncoding)));
      return Buffer.alloc(0);
    },
    final() {
      if (finalized) throw new Error("Decipher already finalized");
      if (!authTag || authTag.length !== 16) throw new Error("Invalid or missing GCM auth tag");
      finalized = true;
      const ct = concatUint8(chunks);
      const combined = new Uint8Array(ct.length + authTag.length);
      combined.set(ct, 0);
      combined.set(authTag, ct.length);
      const opened = gcm(keyBytes, ivBytes, aadBytes).decrypt(combined);
      return Buffer.from(opened);
    },
  };
}

class ShimKeyObject {
  constructor({ type, asymmetricKeyType, asymmetricKeyDetails, rawPublicKey, rawPrivateKey, spkiDer }) {
    this.type = type;
    this.asymmetricKeyType = asymmetricKeyType;
    this.asymmetricKeyDetails = asymmetricKeyDetails;
    this._rawPublicKey = rawPublicKey;
    this._rawPrivateKey = rawPrivateKey;
    this._spkiDer = spkiDer;
  }
  export(opts = {}) {
    if (opts.format === "der" && opts.type === "spki") {
      if (!this._spkiDer) throw new Error("SPKI DER unavailable");
      return Buffer.from(this._spkiDer);
    }
    if (opts.format === "jwk") {
      if (this.asymmetricKeyType === "ed25519") {
        return { kty: "OKP", crv: "Ed25519", x: Buffer.from(this._rawPublicKey).toString("base64url") };
      }
      if (this.asymmetricKeyType === "ec" && this.asymmetricKeyDetails?.namedCurve === "prime256v1") {
        return {
          kty: "EC",
          crv: "P-256",
          x: Buffer.from(this._rawPublicKey.subarray(1, 33)).toString("base64url"),
          y: Buffer.from(this._rawPublicKey.subarray(33, 65)).toString("base64url"),
        };
      }
      throw new Error("Unsupported JWK export for key type: " + this.asymmetricKeyType);
    }
    throw new Error("Unsupported export options");
  }
}

function parseSpkiDer(derBytes) {
  const spki = Buffer.from(derBytes);
  if (spki.length === ED25519_SPKI_PREFIX.length + 32 && spki.subarray(0, ED25519_SPKI_PREFIX.length).equals(ED25519_SPKI_PREFIX)) {
    const raw = spki.subarray(ED25519_SPKI_PREFIX.length);
    return new ShimKeyObject({ type: "public", asymmetricKeyType: "ed25519", asymmetricKeyDetails: {}, rawPublicKey: raw, spkiDer: spki });
  }
  if (spki.length === P256_SPKI_PREFIX.length + 65 && spki.subarray(0, P256_SPKI_PREFIX.length).equals(P256_SPKI_PREFIX)) {
    const raw = spki.subarray(P256_SPKI_PREFIX.length);
    if (raw[0] !== 4) throw new Error("P-256 SPKI point must be uncompressed");
    const point = p256.Point.fromBytes(raw);
    point.assertValidity();
    return new ShimKeyObject({
      type: "public",
      asymmetricKeyType: "ec",
      asymmetricKeyDetails: { namedCurve: "prime256v1" },
      rawPublicKey: raw,
      spkiDer: spki,
    });
  }
  if (spki.length === P256_COMPRESSED_SPKI_PREFIX.length + 33 && spki.subarray(0, P256_COMPRESSED_SPKI_PREFIX.length).equals(P256_COMPRESSED_SPKI_PREFIX)) {
    const compressed = spki.subarray(P256_COMPRESSED_SPKI_PREFIX.length);
    const point = p256.Point.fromBytes(compressed);
    point.assertValidity();
    const uncompressed = point.toBytes(false);
    return new ShimKeyObject({
      type: "public",
      asymmetricKeyType: "ec",
      asymmetricKeyDetails: { namedCurve: "prime256v1" },
      rawPublicKey: uncompressed,
      spkiDer: Buffer.concat([P256_SPKI_PREFIX, uncompressed]),
    });
  }
  if (spki.length === P384_SPKI_PREFIX.length + 97 && spki.subarray(0, P384_SPKI_PREFIX.length).equals(P384_SPKI_PREFIX)) {
    return new ShimKeyObject({
      type: "public",
      asymmetricKeyType: "ec",
      asymmetricKeyDetails: { namedCurve: "secp384r1" },
      rawPublicKey: spki.subarray(P384_SPKI_PREFIX.length),
      spkiDer: spki,
    });
  }
  // Minimal structural check for other valid SPKI DERs (e.g. RSA/other OIDs in negative suite tests)
  const outer = readTlv(spki, 0);
  if (outer.tag !== 0x30 || outer.end !== spki.length) throw new Error("Invalid SPKI DER");
  const algSeq = readTlv(spki, outer.start);
  if (algSeq.tag !== 0x30) throw new Error("Invalid SPKI algorithm");
  const bitStr = readTlv(spki, algSeq.end);
  if (bitStr.tag !== 0x03 || bitStr.end !== outer.end || bitStr.end - bitStr.start < 2 || spki[bitStr.start] !== 0) {
    throw new Error("Invalid SPKI bitstring");
  }
  return new ShimKeyObject({ type: "public", asymmetricKeyType: "unknown", asymmetricKeyDetails: {}, rawPublicKey: spki.subarray(bitStr.start + 1, bitStr.end), spkiDer: spki });
}

function parseJwkPublic(jwk) {
  if (!jwk || typeof jwk !== "object") throw new Error("Invalid JWK");
  if (jwk.kty === "OKP" && jwk.crv === "Ed25519") {
    const x = Buffer.from(String(jwk.x || ""), "base64url");
    if (x.length !== 32) throw new Error("Invalid Ed25519 JWK x");
    return new ShimKeyObject({
      type: "public",
      asymmetricKeyType: "ed25519",
      asymmetricKeyDetails: {},
      rawPublicKey: x,
      spkiDer: Buffer.concat([ED25519_SPKI_PREFIX, x]),
    });
  }
  if (jwk.kty === "EC" && jwk.crv === "P-256") {
    const x = Buffer.from(String(jwk.x || ""), "base64url");
    const y = Buffer.from(String(jwk.y || ""), "base64url");
    if (x.length !== 32 || y.length !== 32) throw new Error("Invalid P-256 JWK coordinates");
    const raw = Buffer.concat([Buffer.from([0x04]), x, y]);
    const point = p256.Point.fromBytes(raw);
    point.assertValidity();
    return new ShimKeyObject({
      type: "public",
      asymmetricKeyType: "ec",
      asymmetricKeyDetails: { namedCurve: "prime256v1" },
      rawPublicKey: raw,
      spkiDer: Buffer.concat([P256_SPKI_PREFIX, raw]),
    });
  }
  throw new Error("Unsupported JWK type/curve");
}

export function createPublicKey(input) {
  if (input instanceof ShimKeyObject) {
    if (input.type === "public") return input;
    return new ShimKeyObject({
      type: "public",
      asymmetricKeyType: input.asymmetricKeyType,
      asymmetricKeyDetails: input.asymmetricKeyDetails,
      rawPublicKey: input._rawPublicKey,
      spkiDer: input._spkiDer,
    });
  }
  if (input && typeof input === "object") {
    if (input.format === "jwk") return parseJwkPublic(input.key);
    if (input.format === "der" && input.type === "spki") return parseSpkiDer(input.key);
    if (input.key instanceof Uint8Array) return parseSpkiDer(input.key);
  }
  throw new Error("Unsupported createPublicKey input");
}

export function createPrivateKey(input) {
  if (!input || typeof input !== "object" || input.format !== "der" || input.type !== "pkcs8") {
    throw new Error("Unsupported createPrivateKey input");
  }
  const der = Buffer.from(input.key);
  // Ed25519 PKCS#8
  if (der.length === ED25519_PKCS8_PREFIX.length + 32 && der.subarray(0, ED25519_PKCS8_PREFIX.length).equals(ED25519_PKCS8_PREFIX)) {
    const seed = der.subarray(ED25519_PKCS8_PREFIX.length);
    const pub = Buffer.from(ed25519.getPublicKey(seed));
    return new ShimKeyObject({
      type: "private",
      asymmetricKeyType: "ed25519",
      asymmetricKeyDetails: {},
      rawPrivateKey: seed,
      rawPublicKey: pub,
      spkiDer: Buffer.concat([ED25519_SPKI_PREFIX, pub]),
    });
  }
  // General PKCS#8 DER parse for Ed25519 (with optional pubkey) or P-256
  const outer = readTlv(der, 0);
  if (outer.tag !== 0x30 || outer.end !== der.length) throw new Error("Invalid PKCS#8 SEQUENCE");
  const ver = readTlv(der, outer.start);
  if (ver.tag !== 0x02) throw new Error("Invalid PKCS#8 version");
  const algSeq = readTlv(der, ver.end);
  if (algSeq.tag !== 0x30) throw new Error("Invalid PKCS#8 algorithm");
  const oid1 = readTlv(der, algSeq.start);
  const algOidBytes = der.subarray(algSeq.start, oid1.end);
  const privOctet = readTlv(der, algSeq.end);
  if (privOctet.tag !== 0x04) throw new Error("Invalid PKCS#8 privateKey octet string");
  const inner = der.subarray(privOctet.start, privOctet.end);

  if (algOidBytes.equals(OID_ED25519)) {
    const seedTlv = readTlv(inner, 0);
    if (seedTlv.tag !== 0x04 || seedTlv.end - seedTlv.start !== 32) throw new Error("Invalid Ed25519 seed");
    const seed = inner.subarray(seedTlv.start, seedTlv.end);
    const pub = Buffer.from(ed25519.getPublicKey(seed));
    return new ShimKeyObject({
      type: "private",
      asymmetricKeyType: "ed25519",
      asymmetricKeyDetails: {},
      rawPrivateKey: seed,
      rawPublicKey: pub,
      spkiDer: Buffer.concat([ED25519_SPKI_PREFIX, pub]),
    });
  }

  if (algOidBytes.equals(OID_EC_PUBLIC_KEY)) {
    const oid2 = readTlv(der, oid1.end);
    const curveOidBytes = der.subarray(oid1.end, oid2.end);
    if (!curveOidBytes.equals(OID_PRIME256V1)) throw new Error("Unsupported EC curve in PKCS#8");
    const ecSeq = readTlv(inner, 0);
    if (ecSeq.tag !== 0x30) throw new Error("Invalid ECPrivateKey SEQUENCE");
    const ecVer = readTlv(inner, ecSeq.start);
    const ecPriv = readTlv(inner, ecVer.end);
    if (ecPriv.tag !== 0x04 || ecPriv.end - ecPriv.start !== 32) throw new Error("Invalid P-256 private scalar");
    const scalar = inner.subarray(ecPriv.start, ecPriv.end);
    const pub = Buffer.from(p256.getPublicKey(scalar, false));
    return new ShimKeyObject({
      type: "private",
      asymmetricKeyType: "ec",
      asymmetricKeyDetails: { namedCurve: "prime256v1" },
      rawPrivateKey: scalar,
      rawPublicKey: pub,
      spkiDer: Buffer.concat([P256_SPKI_PREFIX, pub]),
    });
  }
  throw new Error("Unsupported PKCS#8 private key algorithm");
}

function unwrapKeyArg(keyOrOpts) {
  if (keyOrOpts instanceof ShimKeyObject) return { key: keyOrOpts, dsaEncoding: "der" };
  if (keyOrOpts && typeof keyOrOpts === "object" && keyOrOpts.key) {
    const k = keyOrOpts.key instanceof ShimKeyObject ? keyOrOpts.key : createPublicKey(keyOrOpts);
    return { key: k, dsaEncoding: keyOrOpts.dsaEncoding || "der" };
  }
  throw new Error("Invalid key argument");
}

export function sign(algorithm, data, keyOrOpts) {
  const { key, dsaEncoding } = unwrapKeyArg(keyOrOpts);
  const bytes = toBytes(data);
  if (key.asymmetricKeyType === "ed25519") {
    return Buffer.from(ed25519.sign(bytes, key._rawPrivateKey));
  }
  if (key.asymmetricKeyType === "ec" && key.asymmetricKeyDetails?.namedCurve === "prime256v1") {
    const format = dsaEncoding === "ieee-p1363" ? "compact" : "der";
    return Buffer.from(p256.sign(bytes, key._rawPrivateKey, { prehash: true, format, lowS: false }));
  }
  throw new Error("Unsupported sign key type: " + key.asymmetricKeyType);
}

export function verify(algorithm, data, keyOrOpts, signature) {
  try {
    const { key, dsaEncoding } = unwrapKeyArg(keyOrOpts);
    const bytes = toBytes(data);
    const sig = toBytes(signature);
    if (key.asymmetricKeyType === "ed25519") {
      if (sig.length !== 64) return false;
      return ed25519.verify(sig, bytes, key._rawPublicKey);
    }
    if (key.asymmetricKeyType === "ec" && key.asymmetricKeyDetails?.namedCurve === "prime256v1") {
      const format = dsaEncoding === "ieee-p1363" ? "compact" : "der";
      if (format === "compact" && sig.length !== 64) return false;
      return p256.verify(sig, bytes, key._rawPublicKey, { prehash: true, format, lowS: false });
    }
    return false;
  } catch {
    return false;
  }
}

export const ECDH = {
  convertKey(key, curve) {
    if (curve !== "prime256v1") throw new Error("Unsupported curve: " + curve);
    const bytes = toBytes(key);
    const point = p256.Point.fromBytes(bytes);
    point.assertValidity();
    return Buffer.from(point.toBytes(false));
  },
};

export default { createHash, createHmac, randomBytes, timingSafeEqual, createCipheriv, createDecipheriv, createPublicKey, createPrivateKey, sign, verify, ECDH };
`;

const ENTRY_SOURCE = `
export * from "./dist/index.js";
export { inspectUniversalManifestVersion } from "./dist/unified-evaluator.js";
export { CONTEXT_BYTES_V06, CONTEXT_SHA256_V06, assertTrustedContextsV06, assertTrustedContextsUnder } from "./dist/context-v06.js";
export { CONTEXT_BYTES_V07, CONTEXT_SHA256_V07, UM_V07_NAMESPACE, assertTrustedContextsV07 } from "./dist/context-v07.js";
export { verifyPostQuantumSignatureV06, verifyMlDsa65PureV06, mlDsa65KeyFromSpki, UM_ML_DSA_CONTEXT } from "./dist/ml-dsa-v06.js";
export { canonicalEd25519Point, verifyEd25519V05 } from "./dist/ed25519-v05.js";
export { exchangeFrameBodyV06, pinsForSubjectV06, profileSignatureVerifiesV06 } from "./dist/pinned-v06.js";
export { DETERMINISTIC_ML_DSA_65_V07 } from "./dist/pinned-v07.js";
export {
  answerWithoutFrameHashV06,
  catalogReserveTestDrawV07,
  drawProvenanceV06,
  holderRunScriptV06,
  holderRunSeedV06,
  holderStepClockV06,
  holderStepMessageV06,
  normalizedPresentationV06,
  readBackupEntryV07,
  runBundleHolderV07,
  runHolderScriptV06,
  runRestoreDrillV07,
  runRotatingHolderV07,
  seededStepSourceV06,
  storedObjectProbeV07,
  testHintWindowV07,
  testPairwiseSecretV07,
  testWindowRidV07,
  transcriptSha256V06,
} from "./dist/holder-test-mode.js";

import { ed25519 } from "@noble/curves/ed25519.js";
import { p256 } from "@noble/curves/nist.js";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { sha256 as nobleSha256, sha384 as nobleSha384, sha512 as nobleSha512 } from "@noble/hashes/sha2.js";
import { hmac as nobleHmac } from "@noble/hashes/hmac.js";

export const ED25519_SPKI_PREFIX = new Uint8Array([0x30,0x2a,0x30,0x05,0x06,0x03,0x2b,0x65,0x70,0x03,0x21,0x00]);
export const ED25519_PKCS8_PREFIX = new Uint8Array([0x30,0x2e,0x02,0x01,0x00,0x30,0x05,0x06,0x03,0x2b,0x65,0x70,0x04,0x22,0x04,0x20]);
export const P256_SPKI_PREFIX = new Uint8Array([0x30,0x59,0x30,0x13,0x06,0x07,0x2a,0x86,0x48,0xce,0x3d,0x02,0x01,0x06,0x08,0x2a,0x86,0x48,0xce,0x3d,0x03,0x01,0x07,0x03,0x42,0x00]);
export const P256_PKCS8_PREFIX = new Uint8Array([0x30,0x41,0x02,0x01,0x00,0x30,0x13,0x06,0x07,0x2a,0x86,0x48,0xce,0x3d,0x02,0x01,0x06,0x08,0x2a,0x86,0x48,0xce,0x3d,0x03,0x01,0x07,0x04,0x27,0x30,0x25,0x02,0x01,0x01,0x04,0x20]);
export const ML_DSA_65_SPKI_PREFIX = new Uint8Array([0x30,0x82,0x07,0xb2,0x30,0x0b,0x06,0x09,0x60,0x86,0x48,0x01,0x65,0x03,0x04,0x03,0x12,0x03,0x82,0x07,0xa1,0x00]);

export function concatBytes(...arrays) {
  const total = arrays.reduce((sum, a) => sum + a.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) { out.set(a, offset); offset += a.length; }
  return out;
}

export function sha256Bytes(input) {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  return nobleSha256(bytes);
}

export function sha384Bytes(input) {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  return nobleSha384(bytes);
}

export function sha512Bytes(input) {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  return nobleSha512(bytes);
}

export function hmacSha256Bytes(key, input) {
  const k = typeof key === "string" ? new TextEncoder().encode(key) : key;
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  return nobleHmac(nobleSha256, k, bytes);
}

export function randomBytes(length) {
  const out = new Uint8Array(length);
  globalThis.crypto.getRandomValues(out);
  return out;
}

export function bytesToBase64(bytes) { return Buffer.from(bytes).toString("base64"); }
export function base64ToBytes(text) { return new Uint8Array(Buffer.from(text, "base64")); }
export function bytesToBase64Url(bytes) { return Buffer.from(bytes).toString("base64url"); }
export function base64UrlToBytes(text) { return new Uint8Array(Buffer.from(text, "base64url")); }
export function bytesToHex(bytes) { return Buffer.from(bytes).toString("hex"); }
export function hexToBytes(text) { return new Uint8Array(Buffer.from(text, "hex")); }

export function encodeSpkiEd25519(rawPublicKey) { return concatBytes(ED25519_SPKI_PREFIX, rawPublicKey); }
export function encodePkcs8Ed25519(seed) { return concatBytes(ED25519_PKCS8_PREFIX, seed); }
export function encodeSpkiP256(uncompressed65) { return concatBytes(P256_SPKI_PREFIX, uncompressed65); }
export function encodePkcs8P256(scalar32) { return concatBytes(P256_PKCS8_PREFIX, scalar32); }
export function encodeSpkiMlDsa65(rawPublicKey1952) { return concatBytes(ML_DSA_65_SPKI_PREFIX, rawPublicKey1952); }

export function generateEd25519KeyPair(seed) {
  const s = seed instanceof Uint8Array ? seed : randomBytes(32);
  const publicKey = ed25519.getPublicKey(s);
  const spki = encodeSpkiEd25519(publicKey);
  const pkcs8 = encodePkcs8Ed25519(s);
  return { algorithm: "Ed25519", seed: s, publicKey, spki, pkcs8, publicKeySpkiB64: bytesToBase64(spki) };
}

export function generateEs256KeyPair(scalar) {
  const s = scalar instanceof Uint8Array ? scalar : p256.utils.randomSecretKey();
  const publicKey = p256.getPublicKey(s, false);
  const spki = encodeSpkiP256(publicKey);
  const pkcs8 = encodePkcs8P256(s);
  return { algorithm: "ES256", secretKey: s, publicKey, spki, pkcs8, publicKeySpkiB64: bytesToBase64(spki) };
}

export function generateMlDsa65KeyPair(seed) {
  const s = seed instanceof Uint8Array ? seed : randomBytes(32);
  const pair = ml_dsa65.keygen(s);
  const spki = encodeSpkiMlDsa65(pair.publicKey);
  return { algorithm: "ML-DSA-65", seed: s, secretKey: pair.secretKey, publicKey: pair.publicKey, spki, publicKeySpkiB64: bytesToBase64(spki) };
}

export function signEd25519Raw(message, seed) {
  const bytes = typeof message === "string" ? new TextEncoder().encode(message) : message;
  return ed25519.sign(bytes, seed);
}

export function signEs256Raw(message, scalar) {
  const bytes = typeof message === "string" ? new TextEncoder().encode(message) : message;
  return p256.sign(bytes, scalar, { prehash: true, format: "compact", lowS: false });
}

export function verifyEs256Raw(message, sig64, uncompressed65) {
  const bytes = typeof message === "string" ? new TextEncoder().encode(message) : message;
  if (!(sig64 instanceof Uint8Array) || sig64.length !== 64) return false;
  try {
    return p256.verify(sig64, bytes, uncompressed65, { prehash: true, format: "compact", lowS: false });
  } catch {
    return false;
  }
}

export function signMlDsa65Pure(message, secretKey) {
  const bytes = typeof message === "string" ? new TextEncoder().encode(message) : message;
  return ml_dsa65.sign(bytes, secretKey, { context: new Uint8Array(0) });
}

export { ed25519 as nobleEd25519, p256 as nobleP256, ml_dsa65 as nobleMlDsa65 };
export { registerHolderBoundBbsReceiver } from "@universalmanifest/um-holder-bound-bbs";
`;

mkdirSync(OUT_DIR, { recursive: true });
mkdirSync(LICENSES_DIR, { recursive: true });

const tempShimPath = join(OUT_DIR, ".tmp-buffer-shim.mjs");
writeFileSync(tempShimPath, BUFFER_SHIM_SOURCE, "utf8");

try {
  const plugin = {
    name: "um-isomorphic-shims",
    setup(build) {
      build.onResolve({ filter: /^node:crypto$|^crypto$/ }, () => ({
        path: "virtual:um-crypto-shim",
        namespace: "um-shim",
      }));
      build.onLoad({ filter: /^virtual:um-crypto-shim$/, namespace: "um-shim" }, () => ({
        contents: CRYPTO_SHIM_SOURCE,
        resolveDir: PKG_DIR,
        loader: "js",
      }));
      // claim-profiles-v06.ts lazily imports @universalmanifest/um-holder-bound-bbs only when BBS
      // proof verification is invoked; stub it in the browser bundle so zero Node builtins enter.
      build.onResolve({ filter: /^@universalmanifest\/um-holder-bound-bbs$/ }, () => ({
        path: "virtual:um-bbs-stub",
        namespace: "um-shim",
      }));
      build.onLoad({ filter: /^virtual:um-bbs-stub$/, namespace: "um-shim" }, () => ({
        contents: `let _bbsReceiver = null;
let _bbsReceiverV07 = null;
let _rootBbsVerifierV07 = null;
export function registerHolderBoundBbsReceiver(fnOrHooks) {
  if (typeof fnOrHooks === "function") {
    _bbsReceiver = fnOrHooks;
    _bbsReceiverV07 = null;
    _rootBbsVerifierV07 = null;
  } else if (fnOrHooks && typeof fnOrHooks === "object") {
    _bbsReceiver = typeof fnOrHooks.receiveHolderBoundBbs === "function" ? fnOrHooks.receiveHolderBoundBbs : null;
    _bbsReceiverV07 = typeof fnOrHooks.receiveHolderBoundBbsV07 === "function" ? fnOrHooks.receiveHolderBoundBbsV07 : null;
    _rootBbsVerifierV07 = typeof fnOrHooks.verifyRootBbsDerivedV07 === "function" ? fnOrHooks.verifyRootBbsDerivedV07 : null;
  } else {
    _bbsReceiver = null;
    _bbsReceiverV07 = null;
    _rootBbsVerifierV07 = null;
  }
}
export async function receiveHolderBoundBbs(...args) {
  if (_bbsReceiver) return _bbsReceiver(...args);
  return { ok: false, outcome: "refused", code: "BBS_UNAVAILABLE_IN_BROWSER_BUNDLE", reason: "um:reason:trust:claim-profile-refused" };
}
export async function receiveHolderBoundBbsV07(...args) {
  if (_bbsReceiverV07) return _bbsReceiverV07(...args);
  return { ok: false, outcome: "refused", code: "BBS_UNAVAILABLE_IN_BROWSER_BUNDLE", reason: "um:reason:trust:claim-profile-refused" };
}
export async function verifyRootBbsDerivedV07(...args) {
  if (_rootBbsVerifierV07) return _rootBbsVerifierV07(...args);
  return { ok: false, code: "BBS_UNAVAILABLE_IN_BROWSER_BUNDLE", reason: "um:reason:crypto:unsupported-profile", message: "BBS root proof verifier unavailable in browser bundle" };
}`,
        loader: "js",
      }));
    },
  };

  const result = await esbuild.build({
    absWorkingDir: PKG_DIR,
    stdin: {
      contents: ENTRY_SOURCE,
      resolveDir: PKG_DIR,
      sourcefile: "um-vendor-entry.mjs",
      loader: "js",
    },
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: ["es2022"],
    mainFields: ["module", "main"],
    minify: false,
    legalComments: "none",
    inject: [tempShimPath],
    plugins: [plugin],
    write: false,
  });

  // Strip esbuild module-path banner comments and normalize injected shim key so no host
  // path leaks into the vendored artifact and trace-check stays clean.
  const bundleOutput = result.outputFiles[0].text
    .replace(/^\/\/ (?:\.\.\/|\/|dist\/|node_modules\/|um-shim:|.*tmp-buffer-shim).*$/gm, "")
    .replace(/"[^"]*\.tmp-buffer-shim\.mjs"/g, '"virtual:um-buffer-shim.mjs"')
    .replace(/\bWO-[A-Z]{2,}-\d{8}-\d+\b/g, "upstream-change")
    .replace(/\n{3,}/g, "\n\n");
  const header = [
    "// Universal Manifest v0.6.0 / v0.7.0 isomorphic ESM vendor bundle (@universal-manifest/core).",
    "// Generated offline by tools/sync-um-vendor.mjs; see BUNDLE-PROVENANCE.json and licenses/.",
    "// SPDX-License-Identifier: Apache-2.0 AND MIT",
    "",
  ].join("\n");
  writeFileSync(join(OUT_DIR, "universal-manifest.mjs"), header + bundleOutput, "utf8");
} finally {
  rmSync(tempShimPath, { force: true });
}

// Copy normative v0.7 / v0.6 schemas and pinned JSON-LD context byte-for-byte.
copyFileSync(join(UPSTREAM, "spec", "v0.7", "schema.json"), join(OUT_DIR, "schema-v07.json"));
copyFileSync(join(UPSTREAM, "spec", "v0.6", "schema.json"), join(OUT_DIR, "schema-v06.json"));
copyFileSync(join(UPSTREAM, "spec", "v0.7", "schema.jsonld"), join(OUT_DIR, "context-v07.jsonld"));

// Copy upstream license texts into licenses/.
copyFileSync(join(UPSTREAM, "LICENSE"), join(LICENSES_DIR, "UNIVERSAL-MANIFEST-APACHE-2.0.txt"));
copyFileSync(join(PKG_DIR, "node_modules", "@noble", "curves", "LICENSE"), join(LICENSES_DIR, "NOBLE-MIT.txt"));

// Verify context SHA-256 pin and zero node: imports in generated bundle.
const sha256File = (filePath) => createHash("sha256").update(readFileSync(filePath)).digest("hex");
const bundleText = readFileSync(join(OUT_DIR, "universal-manifest.mjs"), "utf8");
if (/\bfrom\s*["']node:|\brequire\s*\(\s*["']node:/.test(bundleText)) {
  throw new Error("Generated universal-manifest.mjs still contains a node: import");
}
if (/\bfetch\s*\(\s*["']https?:\/\//.test(bundleText)) {
  throw new Error("Generated universal-manifest.mjs contains an external HTTP fetch literal");
}

const contextSha = sha256File(join(OUT_DIR, "context-v07.jsonld"));
if (contextSha !== "67091f7f1db101b9007a91991c8ae973664db05604f74f94d2e3caa5492718bf") {
  throw new Error(`Unexpected context-v07.jsonld SHA-256: ${contextSha}`);
}

let upstreamCommit = "unknown";
try {
  upstreamCommit = execFileSync("git", ["-C", UPSTREAM, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
} catch {
  upstreamCommit = "unavailable";
}

const pkgMeta = JSON.parse(readFileSync(join(PKG_DIR, "package.json"), "utf8"));
const trackedFiles = [
  "universal-manifest.mjs",
  "schema-v07.json",
  "schema-v06.json",
  "context-v07.jsonld",
];
const filesDigest = Object.fromEntries(
  trackedFiles.map((name) => {
    const abs = join(OUT_DIR, name);
    return [name, { bytes: readFileSync(abs).length, sha256: sha256File(abs) }];
  })
);

const provenance = {
  bundleName: "@universal-manifest/core",
  specVersions: ["0.6", "0.7"],
  upstreamPackage: pkgMeta.name,
  upstreamPackageVersion: pkgMeta.version,
  upstreamCommitSha: upstreamCommit,
  contextSha256V06V07: contextSha,
  builtAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
  licenses: [
    { name: "Universal Manifest", spdx: "Apache-2.0", file: "licenses/UNIVERSAL-MANIFEST-APACHE-2.0.txt" },
    { name: "@noble/{curves,hashes,ciphers,post-quantum}", spdx: "MIT", file: "licenses/NOBLE-MIT.txt" },
  ],
  files: filesDigest,
};

writeFileSync(join(OUT_DIR, "BUNDLE-PROVENANCE.json"), JSON.stringify(provenance, null, 2) + "\n", "utf8");
console.log(JSON.stringify({ status: "OK", outDir: "runtime/um-core/public", provenance }, null, 2));
