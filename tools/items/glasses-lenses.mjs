// Gives the airport glasses' lenses their own primitive and a clear, tinted material, in place, in
// web/assets/actionforge/items/airport/glasses.glb. Safe to run again: it first joins every primitive of the mesh back
// into one triangle list, then splits it the same way, so a second run writes the same bytes.
//
//   node tools/items/glasses-lenses.mjs [--check] [file.glb]
//     --check   write nothing; print what it would do and whether the file already has it
//
// The lenses are found from the geometry, not from the texture: the mesh falls into connected pieces (triangles that share
// a vertex position); a lens is a piece other than the largest (the frame) that is a thin pane facing forward: its depth
// (z) is under 6 mm and its triangles' normals point along z (mean |nz| above 0.9). The glasses have exactly two.
// The frame keeps material 0. The lenses get material "lens": alphaMode BLEND, baseColorFactor LENS_COLOR (blue-grey,
// a quarter opaque), no texture (the model's texture is plain white over the lenses), not metallic, smooth.
// Only the mesh's index data, its primitives and the materials change; positions, normals, UVs and the texture stay.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CODE = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const args = process.argv.slice(2);
const CHECK = args.includes("--check");
const FILE = resolve(args.find((a) => !a.startsWith("--")) ?? join(CODE, "web/assets/actionforge/items/airport/glasses.glb"));
export const LENS_COLOR = [0.6, 0.7, 0.8, 0.25];
export const LENS_MATERIAL = { name: "lens", pbrMetallicRoughness: { baseColorFactor: LENS_COLOR, metallicFactor: 0, roughnessFactor: 0.1 }, alphaMode: "BLEND" };
const THIN_M = 0.006, FACING = 0.9;

export function readGlb(bytes) {
  if (bytes.readUInt32LE(0) !== 0x46546c67) throw new Error("not a GLB");
  const jsonLength = bytes.readUInt32LE(12);
  const json = JSON.parse(bytes.subarray(20, 20 + jsonLength).toString("utf8"));
  const binStart = 20 + jsonLength;
  const bin = binStart < bytes.length ? bytes.subarray(binStart + 8, binStart + 8 + bytes.readUInt32LE(binStart)) : Buffer.alloc(0);
  return { json, bin };
}

export function writeGlb(json, bin) {
  const pad = (buf, fill) => (buf.length % 4 ? Buffer.concat([buf, Buffer.alloc(4 - (buf.length % 4), fill)]) : buf);
  const j = pad(Buffer.from(JSON.stringify(json), "utf8"), 0x20), b = pad(bin, 0);
  const head = Buffer.alloc(12); head.writeUInt32LE(0x46546c67, 0); head.writeUInt32LE(2, 4); head.writeUInt32LE(12 + 8 + j.length + 8 + b.length, 8);
  const chunk = (len, type) => { const c = Buffer.alloc(8); c.writeUInt32LE(len, 0); c.writeUInt32LE(type, 4); return c; };
  return Buffer.concat([head, chunk(j.length, 0x4e4f534a), j, chunk(b.length, 0x004e4942), b]);
}

const COMPONENTS = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
const ARRAYS = { 5121: Uint8Array, 5123: Uint16Array, 5125: Uint32Array, 5126: Float32Array };
export function readAccessor(json, bin, index) {
  const a = json.accessors[index], view = json.bufferViews[a.bufferView], T = ARRAYS[a.componentType], n = COMPONENTS[a.type];
  if (view.byteStride && view.byteStride !== n * T.BYTES_PER_ELEMENT) throw new Error(`accessor ${index}: interleaved data is not handled`);
  const start = (view.byteOffset ?? 0) + (a.byteOffset ?? 0);
  return new T(bin.buffer.slice(bin.byteOffset + start, bin.byteOffset + start + a.count * n * T.BYTES_PER_ELEMENT));
}

/** The connected pieces of a triangle list: [{ tris: [t...], min, max, facing }], largest first. */
export function pieces(P, N, tris) {
  const weld = new Map(), rep = new Int32Array(P.length / 3);
  for (let i = 0; i < rep.length; i++) { const k = `${P[i * 3].toFixed(5)},${P[i * 3 + 1].toFixed(5)},${P[i * 3 + 2].toFixed(5)}`; if (!weld.has(k)) weld.set(k, i); rep[i] = weld.get(k); }
  const parent = Int32Array.from({ length: rep.length }, (_, i) => i);
  const root = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
  for (const [a, b, c] of tris) { const r = root(rep[a]); parent[root(rep[b])] = r; parent[root(rep[c])] = r; }
  const out = new Map();
  tris.forEach((t, k) => {
    const r = root(rep[t[0]]);
    const p = out.get(r) ?? { tris: [], min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity], facing: 0 };
    p.tris.push(k);
    for (const i of t) for (let d = 0; d < 3; d++) { p.min[d] = Math.min(p.min[d], P[i * 3 + d]); p.max[d] = Math.max(p.max[d], P[i * 3 + d]); }
    p.facing += t.reduce((s, i) => s + Math.abs(N[i * 3 + 2]), 0) / 3;
    out.set(r, p);
  });
  return [...out.values()].map((p) => ({ ...p, facing: p.facing / p.tris.length })).sort((a, b) => b.tris.length - a.tris.length);
}

export const isLens = (piece, i) => i > 0 && piece.max[2] - piece.min[2] < THIN_M && piece.facing > FACING;

export function splitLenses(bytes) {
  const { json, bin } = readGlb(bytes);
  if (json.meshes?.length !== 1) throw new Error(`expected one mesh, found ${json.meshes?.length}`);
  const mesh = json.meshes[0], first = mesh.primitives[0];
  for (const p of mesh.primitives) {
    if ((p.mode ?? 4) !== 4) throw new Error("only triangle lists are handled");
    if (JSON.stringify(p.attributes) !== JSON.stringify(first.attributes)) throw new Error("the primitives do not share their attributes");
  }
  // Join every primitive's triangles back into one list (a second run starts from what the first wrote).
  const tris = [];
  for (const p of mesh.primitives) { const I = readAccessor(json, bin, p.indices); for (let t = 0; t < I.length; t += 3) tris.push([I[t], I[t + 1], I[t + 2]]); }
  const P = readAccessor(json, bin, first.attributes.POSITION), N = readAccessor(json, bin, first.attributes.NORMAL);
  const all = pieces(P, N, tris);
  const lenses = all.filter(isLens);
  if (lenses.length !== 2) throw new Error(`expected two lenses, found ${lenses.length} (pieces: ${all.map((p) => p.tris.length).join(", ")})`);
  const lensTris = new Set(lenses.flatMap((p) => p.tris));
  const frameIdx = [], lensIdx = [];
  tris.forEach((t, k) => (lensTris.has(k) ? lensIdx : frameIdx).push(...t));
  // Rebuild the binary buffer: every buffer view except the mesh's old index views, then the two new index views.
  const oldIndexViews = new Set(mesh.primitives.map((p) => json.accessors[p.indices].bufferView));
  const keptAccessors = json.accessors.map((a, i) => ({ a, i })).filter(({ i }) => !mesh.primitives.some((p) => p.indices === i));
  const views = [], parts = []; let offset = 0;
  const addView = (data, extra) => { const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength); views.push({ buffer: 0, byteOffset: offset, byteLength: buf.length, ...extra }); parts.push(buf); offset += buf.length; const padN = (4 - (offset % 4)) % 4; if (padN) { parts.push(Buffer.alloc(padN)); offset += padN; } return views.length - 1; };
  const viewMap = new Map();
  json.bufferViews.forEach((v, i) => {
    if (oldIndexViews.has(i)) return;
    const { byteOffset = 0, byteLength, ...rest } = v; delete rest.buffer;
    viewMap.set(i, addView(bin.subarray(byteOffset, byteOffset + byteLength), rest));
  });
  const accessors = keptAccessors.map(({ a }) => ({ ...a, bufferView: viewMap.get(a.bufferView) }));
  const accMap = new Map(keptAccessors.map(({ i }, k) => [i, k]));
  const T = P.length / 3 > 65535 ? Uint32Array : Uint16Array, ct = T === Uint32Array ? 5125 : 5123;
  const indexAccessor = (list) => { const data = T.from(list); const view = addView(data, { target: 34963 }); accessors.push({ bufferView: view, componentType: ct, count: list.length, type: "SCALAR" }); return accessors.length - 1; };
  const frameAcc = indexAccessor(frameIdx), lensAcc = indexAccessor(lensIdx);
  const remapAttrs = (attrs) => Object.fromEntries(Object.entries(attrs).map(([k, v]) => [k, accMap.get(v)]));
  const materials = (json.materials ?? []).filter((m) => m.name !== LENS_MATERIAL.name);
  const frameMaterial = first.material ?? 0;
  materials.push(LENS_MATERIAL);
  for (const img of json.images ?? []) if (img.bufferView != null) img.bufferView = viewMap.get(img.bufferView);
  const out = { ...json, accessors, bufferViews: views, buffers: [{ byteLength: offset }], materials,
    meshes: [{ ...mesh, primitives: [
      { attributes: remapAttrs(first.attributes), indices: frameAcc, material: frameMaterial, mode: 4 },
      { attributes: remapAttrs(first.attributes), indices: lensAcc, material: materials.length - 1, mode: 4 },
    ] }] };
  const centre = (p) => p.min.map((v, d) => +(((v + p.max[d]) / 2).toFixed(4)));
  return { bytes: writeGlb(out, Buffer.concat(parts)), report: { pieces: all.length, frameTriangles: frameIdx.length / 3, lensTriangles: lensIdx.length / 3, lenses: lenses.map((p) => ({ triangles: p.tris.length, centre: centre(p), min: p.min.map((v) => +v.toFixed(4)), max: p.max.map((v) => +v.toFixed(4)) })) } };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const before = readFileSync(FILE);
  const { bytes, report } = splitLenses(before);
  const same = Buffer.compare(before, bytes) === 0;
  console.log(JSON.stringify({ file: FILE, ...report, bytesBefore: before.length, bytesAfter: bytes.length, alreadyDone: same }, null, 1));
  if (bytes.length > 50 * 1024 * 1024) throw new Error("over 50 MB");
  if (!CHECK && !same) { writeFileSync(FILE, bytes); console.log("wrote", FILE); }
}
