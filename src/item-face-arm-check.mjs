// Item measures against the item's model. Every item of the item catalogs (osl-avatars-items/1: the Lab's items and the
// airport items) states measures by hand; each one that the item's GLB can give is taken from the GLB here and compared:
// more than 2 mm apart fails. A wrong hand-written number (the glasses' arm spread was the hinge's half-width, not the
// arms') is caught here instead of on a head.
//   size_m                    the model's box size times its unit (scale_m_per_unit, else scale)
//   face.arm.inner_half_m     the least half-width between the temple arms' inner faces over the back half of the tested
//                             length (arm.z), behind the hinge's bend; every vertex there is an arm's
//   face.arm.y                the arms' height band: lowest and highest arm vertex over that back half
//   face.arm.z[1]             the back end of the tested length: the model's rearmost point
//   face.frame                each band [x_from, x_to, y_low, y_high, rear_z]: over the frame (in front of arm.z[0]) at
//                             x_from <= |x| <= x_to, the lowest and highest point and the rearmost point
//   lens centres              face.attach_point (the point the face rule puts at the eye) across and up, against the middle
//                             of the two lenses (the model's two thin forward-facing panes, as tools/items/glasses-lenses.mjs
//                             finds them)
//   attach_point (head item)  the model's bottom centre (holds.mjs fitWorn: "the item's attach point (its bottom centre)")
// Besides the measures, no triangle of an item file may run against its own surface direction (its corners' normals): glTF
// says that the front of a triangle is the side on which its corners run counter-clockwise, and a reader that goes by it
// lights a wrong-way item from inside, so it looks black. Every item file under web/assets is looked at, also one that no
// catalog names. Not looked at: web/vendor/avatar-evaluator-v1, a copy of the Avatars release that no Lab page loads.
// Not taken from a model, and said so in the output: a face item's arm.z[0] (where the tested length starts is a choice),
// held items' grip and contact points (chosen on the model, not marked in it), and a back item's attach_point.
// Standalone hand-maintained web/assets/equip-catalog.json is retired (replaced by SHARED_CATALOG_ITEMS from assets.json).
// Each measure kind has one planted fault.
//   node src/item-face-arm-check.mjs [--list]      --list: print every measure, stated and taken from the model
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { nodeChecks } from "../tools/behavior/node-checks.mjs";
import { readGlb, readAccessor, pieces, isLens } from "../tools/items/glasses-lenses.mjs";
import { SHARED_CATALOG_ITEMS } from "../web/shared-catalog-items.mjs";

const WEB = new URL("../web/", import.meta.url);
const CATALOGS = ["assets/actionforge/items/items.json", "assets/actionforge/items/airport/items.json"];
const RETIRED_MENU = "assets/equip-catalog.json";
const TOLERANCE_M = 0.002;
const LIST = process.argv.includes("--list");

function adjust(items) {
  return items; // the catalogs as read
}

const readJson = (path) => JSON.parse(readFileSync(new URL(path, WEB), "utf8"));
const items = adjust(CATALOGS.flatMap((path) => readJson(path).items.map((item) => ({ ...item, catalog: path }))));

// The model's points in its scene's frame, and its triangles: { P: Float32Array (x, y, z...), tris: [[a, b, c]...], N }.
function model(item) {
  const url = new URL(item.file, new URL(item.catalog, WEB));
  const { json, bin } = readGlb(readFileSync(url));
  const P = [], N = [], tris = [];
  const mul = (a, b) => { const o = new Array(16).fill(0); for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k]; return o; };
  const local = (n) => {
    if (n.matrix) return n.matrix;
    const [x, y, z, w] = n.rotation ?? [0, 0, 0, 1], [sx, sy, sz] = n.scale ?? [1, 1, 1], [tx, ty, tz] = n.translation ?? [0, 0, 0];
    return [(1 - 2 * (y * y + z * z)) * sx, 2 * (x * y + z * w) * sx, 2 * (x * z - y * w) * sx, 0,
      2 * (x * y - z * w) * sy, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z + x * w) * sy, 0,
      2 * (x * z + y * w) * sz, 2 * (y * z - x * w) * sz, (1 - 2 * (x * x + y * y)) * sz, 0, tx, ty, tz, 1];
  };
  const walk = (index, parent) => {
    const node = json.nodes[index], m = mul(parent, local(node));
    for (const prim of node.mesh != null ? json.meshes[node.mesh].primitives : []) {
      const pos = readAccessor(json, bin, prim.attributes.POSITION), nor = prim.attributes.NORMAL != null ? readAccessor(json, bin, prim.attributes.NORMAL) : null;
      const base = P.length / 3;
      for (let i = 0; i < pos.length; i += 3) {
        const [x, y, z] = [pos[i], pos[i + 1], pos[i + 2]];
        P.push(m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]);
        if (nor) { const [a, b, c] = [nor[i], nor[i + 1], nor[i + 2]]; const v = [m[0] * a + m[4] * b + m[8] * c, m[1] * a + m[5] * b + m[9] * c, m[2] * a + m[6] * b + m[10] * c]; const l = Math.hypot(...v) || 1; N.push(v[0] / l, v[1] / l, v[2] / l); } else N.push(0, 0, 0);
      }
      const idx = prim.indices != null ? readAccessor(json, bin, prim.indices) : Array.from({ length: pos.length / 3 }, (_, i) => i);
      for (let t = 0; t < idx.length; t += 3) tris.push([base + idx[t], base + idx[t + 1], base + idx[t + 2]]);
    }
    for (const child of node.children ?? []) walk(child, m);
  };
  for (const root of json.scenes[json.scene ?? 0].nodes) walk(root, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  return { P: Float32Array.from(P), N: Float32Array.from(N), tris };
}

const points = (P, keep = () => true) => { const out = []; for (let i = 0; i < P.length; i += 3) if (keep(P[i], P[i + 1], P[i + 2])) out.push([P[i], P[i + 1], P[i + 2]]); return out; };
const box = (pts) => pts.reduce((b, p) => ({ min: b.min.map((v, d) => Math.min(v, p[d])), max: b.max.map((v, d) => Math.max(v, p[d])) }), { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] });
const unit = (item) => item.scale_m_per_unit ?? item.scale ?? 1;
const r4 = (v) => Math.round(v * 1e4) / 1e4;

// Every measure: { item, kind, name, stated, model } in metres, or { item, kind, name, why } when the model cannot give it.
const measures = [];
const add = (item, kind, name, stated, taken) => measures.push({ item: item.id, kind, name, stated: r4(stated), model: r4(taken) });
const cannot = (item, kind, name, why) => measures.push({ item: item.id, kind, name, why });
for (const item of items) {
  const m = model(item), u = unit(item), all = box(points(m.P)), place = item.placement ?? {};
  if (item.size_m) ["x", "y", "z"].forEach((axis, d) => add(item, "size", `size_m ${axis}`, item.size_m[d], (all.max[d] - all.min[d]) * u));
  if (place.rule === "face") {
    const face = place.face, arm = face.arm, mid = (arm.z[0] + arm.z[1]) / 2;
    const back = points(m.P, (x, y, z) => z <= mid);
    const spread = Math.min(...[1, -1].map((s) => Math.min(...back.filter((p) => p[0] * s > 0).map((p) => Math.abs(p[0])))));
    add(item, "arm-spread", "face.arm.inner_half_m", arm.inner_half_m * u, spread * u);
    const band = box(back);
    add(item, "arm-band", "face.arm.y low", arm.y[0] * u, band.min[1] * u);
    add(item, "arm-band", "face.arm.y high", arm.y[1] * u, band.max[1] * u);
    add(item, "arm-length", "face.arm.z back", arm.z[1] * u, all.min[2] * u);
    cannot(item, "arm-length", "face.arm.z front", "where the tested length starts is a choice, not a shape");
    const front = points(m.P, (x, y, z) => z > arm.z[0]);
    face.frame.forEach(([x0, x1, y0, y1, rear], k) => {
      const inBand = front.filter((p) => Math.abs(p[0]) >= x0 - 1e-6 && Math.abs(p[0]) <= x1 + 1e-6), b = box(inBand);
      add(item, "frame", `face.frame[${k}] y_low`, y0 * u, b.min[1] * u);
      add(item, "frame", `face.frame[${k}] y_high`, y1 * u, b.max[1] * u);
      add(item, "frame", `face.frame[${k}] rear_z`, rear * u, b.min[2] * u);
    });
    const lenses = pieces(m.P, m.N, m.tris).filter(isLens);
    if (lenses.length !== 2) cannot(item, "lens-centre", "lens centres", `the model has ${lenses.length} lens panes, not 2`);
    else {
      const centres = lenses.map((p) => p.min.map((v, d) => (v + p.max[d]) / 2)), at = place.attach_point ?? [0, 0, 0];
      add(item, "lens-centre", "attach_point x (middle of the lenses)", at[0] * u, ((centres[0][0] + centres[1][0]) / 2) * u);
      add(item, "lens-centre", "attach_point y (middle of the lenses)", at[1] * u, ((centres[0][1] + centres[1][1]) / 2) * u);
    }
  } else if (place.anchor === "chest") {
    if (Number.isFinite(place.chest?.rear_z_m)) add(item, "chest-rear", "placement.chest.rear_z_m (model back z)", place.chest.rear_z_m * u, all.min[2] * u);
    else cannot(item, "chest-rear", "placement.chest.rear_z_m", "no rear_z_m stated on chest item");
  } else if (item.mode === "worn" && place.anchor !== "back" && place.attach_point) {
    const at = place.attach_point;
    add(item, "attach-point", "attach_point x (bottom centre)", at[0] * u, ((all.min[0] + all.max[0]) / 2) * u);
    add(item, "attach-point", "attach_point y (bottom centre)", at[1] * u, all.min[1] * u);
    add(item, "attach-point", "attach_point z (bottom centre)", at[2] * u, ((all.min[2] + all.max[2]) / 2) * u);
  } else if (place.anchor === "back") cannot(item, "attach-point", "attach_point", "a back item's attach point is its back panel's chosen point; no rule fixes it on the model");
  if (item.mode === "held") cannot(item, "grip", "grip_point, contacts", "a grip or contact point is chosen on the model, not marked in it");
}
const retiredMenuExists = existsSync(new URL(RETIRED_MENU, WEB));

const off = (m) => Math.abs(m.stated - m.model);
if (LIST) for (const m of measures) console.log(m.why ? `  ${m.item}  ${m.name}: not from the model: ${m.why}` : `  ${m.item}  ${m.name}: stated ${m.stated} m, model ${m.model} m, ${(off(m) * 1000).toFixed(1)} mm${off(m) > TOLERANCE_M ? "  OVER" : ""}`);

// Every item file: those of the catalogs, and every other model beside them.
const itemFiles = new Map(items.map((item) => [new URL(item.file, new URL(item.catalog, WEB)).pathname, item]));
for (const [folder, isItem] of [["assets/", /^equip-.*\.glb$/], ["assets/actionforge/items/", /\.glb$/]]) {
  for (const name of readdirSync(new URL(folder, WEB), { recursive: folder.endsWith("items/") }).map(String)) {
    const url = new URL(folder + name, WEB);
    if (isItem.test(name) && !itemFiles.has(url.pathname)) itemFiles.set(url.pathname, { id: name, file: name, catalog: folder });
  }
}
/** How many of a model's triangles run against their corners' normals, of those that have an area. */
function wrongWay({ P, N, tris }) {
  const at = (A, i) => [A[i * 3], A[i * 3 + 1], A[i * 3 + 2]];
  return tris.filter(([a, b, c]) => {
    const [p, q, r] = [at(P, a), at(P, b), at(P, c)], u = q.map((v, d) => v - p[d]), v = r.map((w, d) => w - p[d]);
    const front = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    return Math.hypot(...front) > 1e-14 && front.reduce((sum, w, d) => sum + w * (N[a * 3 + d] + N[b * 3 + d] + N[c * 3 + d]), 0) < 0;
  }).length;
}

const { check, finish } = nodeChecks("item-measures");
await check("front-side", "No triangle of any item file runs against its own surface direction", () => {
  const wrong = [];
  for (const [path, item] of itemFiles) {
    const m = model(item), name = path.split("/").at(-1);
    if (m.N.length !== m.P.length || !m.tris.length) wrong.push(`${name}: has corners without a surface direction`);
    else if (wrongWay(m)) wrong.push(`${name}: ${wrongWay(m)} of ${m.tris.length} triangles run the wrong way`);
  }
  if (itemFiles.size < items.length || wrong.length) throw new Error(wrong.join("; ") || "an item file was not found");
});
const KINDS = {
  size: "Every item's size_m is its model's box size within 2 mm",
  "arm-spread": "A face item's arm spread (face.arm.inner_half_m) is its arms' inner half-width behind the hinge within 2 mm",
  "arm-band": "A face item's arm band (face.arm.y) is its arms' height within 2 mm",
  "arm-length": "A face item's tested length ends (face.arm.z back) at its model's back within 2 mm",
  frame: "A face item's frame bands (face.frame) are its frame's height and rear surface within 2 mm",
  "lens-centre": "A face item's eye point (attach_point) is the middle of its two lenses within 2 mm",
  "attach-point": "A head item's attach point is its model's bottom centre within 2 mm",
  "chest-rear": "A chest item's rear plane (placement.chest.rear_z_m) matches its model's rearmost z within 2 mm",
};
for (const [kind, says] of Object.entries(KINDS)) {
  await check(kind, says, () => {
    const taken = measures.filter((m) => m.kind === kind && !m.why);
    if (!taken.length) throw new Error(`no ${kind} measure was taken from a model`);
    const wrong = taken.filter((m) => off(m) > TOLERANCE_M);
    if (wrong.length) throw new Error(wrong.map((m) => `${m.item} ${m.name}: stated ${m.stated} m, the model gives ${m.model} m (${(off(m) * 1000).toFixed(1)} mm apart)`).join("; "));
  });
}
await check("retired-menu", "Standalone hand-maintained equip-catalog.json is retired and SHARED_CATALOG_ITEMS covers all catalog models", () => {
  if (retiredMenuExists) throw new Error(`retired file still exists: web/${RETIRED_MENU}`);
  if (SHARED_CATALOG_ITEMS.length < items.length) {
    throw new Error(`SHARED_CATALOG_ITEMS has ${SHARED_CATALOG_ITEMS.length} entries, fewer than ${items.length} catalog items`);
  }
});
console.log(`${measures.filter((m) => !m.why).length} measures taken from ${new Set(measures.filter((m) => !m.why).map((m) => m.item)).size} models; ${measures.filter((m) => m.why).length} stated values not taken from a model (--list names them)`);

const plant = (statement, name, wrong) => ({ statement, name, expect: new RegExp(wrong.expect), edits: [{ file: "src/item-face-arm-check.mjs", find: "  return items; // the catalogs as read", replace: `  ${wrong.code}\n  return items;` }] });
const glasses = "items.find((i) => i.id === \"glasses\")";
await finish({
  checkFile: "src/item-face-arm-check.mjs",
  faults: [
    plant("size", "the backpack's size_m 5 mm too deep", { code: "items.find((i) => i.id === \"backpack\").size_m[2] += 0.005;", expect: "backpack size_m z" }),
    plant("arm-spread", "the glasses' arm spread written as the hinge's half-width (0.0608)", { code: `${glasses}.placement.face.arm.inner_half_m = 0.0608;`, expect: "glasses face.arm.inner_half_m: stated 0.0608" }),
    plant("arm-band", "the glasses' arm band 4 mm too high at the top", { code: `${glasses}.placement.face.arm.y[1] += 0.004;`, expect: "glasses face.arm.y high" }),
    plant("arm-length", "the glasses' tested length ending 10 mm short", { code: `${glasses}.placement.face.arm.z[1] += 0.01;`, expect: "glasses face.arm.z back" }),
    plant("frame", "one frame band's rear surface 4 mm too far back", { code: `${glasses}.placement.face.frame[3][4] -= 0.004;`, expect: "glasses face.frame\\[3\\] rear_z" }),
    plant("lens-centre", "the glasses' eye point 4 mm above the lenses", { code: `${glasses}.placement.attach_point = [0, 0.004, 0];`, expect: "glasses attach_point y" }),
    plant("attach-point", "the crown's attach point 0.1 units off its bottom centre", { code: "items.find((i) => i.id === \"crown\").placement.attach_point = [0.1, 0.6, 0];", expect: "crown attach_point x" }),
    plant("chest-rear", "the name badge's rear_z_m 4 mm too far forward", { code: "items.find((i) => i.id === \"name_badge\").placement.chest.rear_z_m += 0.004;", expect: "name_badge placement.chest.rear_z_m" }),
    { statement: "front-side", name: "one triangle of the crown turned round", expect: /equip-crown\.glb: 1 of 176 triangles run the wrong way/, edits: [{ file: "src/item-face-arm-check.mjs", find: "  return { P: Float32Array.from(P), N: Float32Array.from(N), tris };", replace: "  if (item.id === \"crown\") tris[7].reverse();\n  return { P: Float32Array.from(P), N: Float32Array.from(N), tris };" }] },
    { statement: "retired-menu", name: "retired equip-catalog.json treated as still present", expect: /retired file still exists/, edits: [{ file: "src/item-face-arm-check.mjs", find: "const retiredMenuExists = existsSync(new URL(RETIRED_MENU, WEB));", replace: "const retiredMenuExists = true;" }] },
  ],
});
