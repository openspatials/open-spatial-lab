// KHR_gaussian_splatting, read from the ratified text (KhronosGroup/glTF, extensions/2.0/Khronos/KHR_gaussian_splatting,
// README of 2026-10-13, commit 521a91d491): one point primitive becomes one still `assets.splats` entry
// (docs/engine/SCENE-CONTRACT-V0.md, section 18.6.4). Compressed forms are named in the report and not decoded.
export const SPLAT_EXTENSION = "KHR_gaussian_splatting";

const PREFIX = `${SPLAT_EXTENSION}:`;
const FLOAT = 5126, BYTE = 5120, UBYTE = 5121, SHORT = 5122, USHORT = 5123;
const COLOR_SPACES = ["srgb_rec709_display", "lin_rec709_display"];
/** The number forms the text allows for each attribute: [component type, normalized]. */
const FORMS = {
    [`${PREFIX}ROTATION`]: { type: "VEC4", forms: [[FLOAT, false], [BYTE, true], [SHORT, true]] },
    [`${PREFIX}SCALE`]: { type: "VEC3", forms: [[FLOAT, false], [UBYTE, false], [UBYTE, true], [USHORT, false], [USHORT, true]] },
    [`${PREFIX}OPACITY`]: { type: "SCALAR", forms: [[FLOAT, false], [UBYTE, true], [USHORT, true]] },
};
const FLOAT_VEC3 = { type: "VEC3", forms: [[FLOAT, false]] };
const NAMES = { [FLOAT]: "float", [BYTE]: "byte", [UBYTE]: "unsigned byte", [SHORT]: "short", [USHORT]: "unsigned short" };
const formName = ([component, normalized]) => `${normalized ? "normalized " : ""}${NAMES[component] ?? component}`;
const shName = (degree, k) => `${PREFIX}SH_DEGREE_${degree}_COEF_${k}`;

/** Why a splat primitive cannot be read as splats, or null: `points` says its positions can still be drawn as points. */
export function unreadSplat(json, primitive, extension) {
    if (typeof extension.kernel === "string" && extension.kernel !== "ellipse") return { points: true, reason: `kernel ${JSON.stringify(extension.kernel)} is not read; only "ellipse" is` };
    if (typeof extension.colorSpace === "string" && !COLOR_SPACES.includes(extension.colorSpace)) return { points: true, reason: `color space ${JSON.stringify(extension.colorSpace)} is not read` };
    const packed = Object.keys(extension.extensions ?? {});
    const empty = Object.values(primitive.attributes ?? {}).some((index) => { const a = json.accessors?.[index]; return a && a.bufferView === undefined && !a.sparse; });
    if (packed.length && (empty || !primitive.attributes)) return { points: false, reason: `the splats are compressed with ${packed.join(", ")}, which this importer does not decode; nothing is drawn for them` };
    return null;
}

/**
 * One splat primitive as a Scene asset. Throws, naming the place, when the file breaks the ratified text.
 * @param {{json: object, primitive: object, key: string, floats: Function, raw: Function, keep: Function, report: object}} from
 * @returns {{asset: object, other: object, fallback: number[]}} other: attributes kept but not read; fallback: accessors
 *   the text gives for renderers that draw no splats
 */
export function splatAsset({ json, primitive, key, floats, raw, keep, report }) {
    const extension = primitive.extensions[SPLAT_EXTENSION], at = `${key}/extensions/${SPLAT_EXTENSION}`, given = primitive.attributes ?? {};
    for (const member of ["kernel", "colorSpace"]) if (typeof extension[member] !== "string") throw new TypeError(`${at}/${member}: missing; the extension requires it`);
    if (primitive.mode !== 0) throw new TypeError(`${key}/mode: ${primitive.mode ?? 4}; splats must be points (mode 0)`);
    const accessors = {}, other = {}, fallback = [];
    let count = null;
    const read = (name, { type, forms }) => {
        const index = given[name], path = `${key}/attributes/${name}`;
        if (index === undefined) throw new TypeError(`${path}: missing; the extension requires it`);
        const accessor = json.accessors?.[index];
        if (!accessor) throw new TypeError(`${path}: missing accessor ${index}`);
        const form = [accessor.componentType, accessor.normalized === true];
        if (accessor.type !== type || !forms.some(([c, n]) => c === form[0] && n === form[1])) {
            throw new TypeError(`${path}: ${accessor.type} of ${formName(form)}; the extension allows ${type} of ${forms.map(formName).join(", ")}`);
        }
        const values = floats(index);
        count ??= values.count;
        if (values.count !== count) throw new TypeError(`${path}: count differs from POSITION`);
        for (let i = 0; i < values.array.length; i++) if (!Number.isFinite(values.array[i])) throw new TypeError(`${path}[${Math.floor(i / values.itemSize)}]: ${values.array[i]} is not a finite number`);
        accessors[name] = `accessors/${index}`;
        return values.array;
    };
    const quantized = (json.extensionsUsed ?? []).includes("KHR_mesh_quantization");
    const POSITION = read("POSITION", quantized ? { type: "VEC3", forms: [FLOAT, BYTE, UBYTE, SHORT, USHORT].flatMap((c) => (c === FLOAT ? [[c, false]] : [[c, false], [c, true]])) } : FLOAT_VEC3);
    let ROTATION = read(`${PREFIX}ROTATION`, FORMS[`${PREFIX}ROTATION`]);
    const SCALE = read(`${PREFIX}SCALE`, FORMS[`${PREFIX}SCALE`]);
    const OPACITY = read(`${PREFIX}OPACITY`, FORMS[`${PREFIX}OPACITY`]);
    for (let i = 0; i < SCALE.length; i++) if (SCALE[i] < 0) throw new TypeError(`${key}/attributes/${PREFIX}SCALE[${Math.floor(i / 3)}]: ${SCALE[i]} is negative`);
    for (let i = 0; i < count; i++) if (OPACITY[i] < 0 || OPACITY[i] > 1) throw new TypeError(`${key}/attributes/${PREFIX}OPACITY[${i}]: ${OPACITY[i]} is outside 0 to 1`);

    // Rotations stored as small integers are never exactly of length 1, and some files store longer ones: each is
    // brought to length 1, and the report says how many float ones needed it.
    let uneven = 0;
    const turned = new Float32Array(ROTATION.length), whole = json.accessors[given[`${PREFIX}ROTATION`]].componentType === FLOAT;
    for (let i = 0; i < count; i++) {
        const o = 4 * i, length = Math.hypot(ROTATION[o], ROTATION[o + 1], ROTATION[o + 2], ROTATION[o + 3]);
        if (length === 0) throw new TypeError(`${key}/attributes/${PREFIX}ROTATION[${i}]: a rotation of length 0`);
        const near = whole && Math.abs(length - 1) <= 1e-3;
        if (whole && !near) uneven++;
        for (let k = 0; k < 4; k++) turned[o + k] = near ? ROTATION[o + k] : ROTATION[o + k] / length;
    }
    ROTATION = turned;
    if (uneven) report.diagnostics.push({ path: `${key}/attributes/${PREFIX}ROTATION`, type: "attribute", reason: `${uneven} of ${count} rotations were not of length 1; they were brought to length 1` });

    // The colour bands: band 0 is required; bands 1 to 3 are each complete or absent, and none skips a lower one.
    const attributes = { POSITION, ROTATION, SCALE, OPACITY, SH_0: read(shName(0, 0), FLOAT_VEC3) };
    let highest = 0;
    for (const degree of [1, 2, 3]) {
        const names = Array.from({ length: 2 * degree + 1 }, (_, k) => shName(degree, k)), present = names.filter((name) => given[name] !== undefined);
        if (!present.length) continue;
        if (present.length !== names.length) throw new TypeError(`${key}/attributes/${names.find((name) => given[name] === undefined)}: missing; color band ${degree} must be complete`);
        if (highest !== degree - 1) throw new TypeError(`${key}/attributes/${shName(highest + 1, 0)}: missing; color band ${degree} needs every lower band`);
        highest = degree;
        const band = new Float32Array(3 * names.length * count);
        names.forEach((name, k) => { const values = read(name, FLOAT_VEC3); for (let i = 0; i < count; i++) for (let c = 0; c < 3; c++) band[3 * (names.length * i + k) + c] = values[3 * i + c]; });
        attributes[`SH_${degree}`] = band;
    }

    for (const [name, index] of Object.entries(given)) {
        if (accessors[name]) continue;
        accessors[name] = `accessors/${index}`;
        if (name === "COLOR_0") {
            fallback.push(index);
            report.skipped.push({ path: `${key}/attributes/COLOR_0`, type: "attribute", reason: "the color for renderers that draw no splats; the splats' own color is used" });
            continue;
        }
        keep(`${key}/attributes/${name}`, "attribute", "an attribute the Scene's splats have no place for");
        other[name] = { accessor: `accessors/${index}`, array: raw(index) };
    }
    const { projection = "perspective", sortingMethod = "cameraDistance" } = extension;
    if (projection !== "perspective") keep(`${at}/projection`, "splat projection", `${JSON.stringify(projection)} is not read; the splats are drawn with "perspective"`);
    if (sortingMethod !== "cameraDistance") keep(`${at}/sortingMethod`, "splat order", `${JSON.stringify(sortingMethod)} is not read; the splats are drawn in "cameraDistance" order`);
    if (primitive.material !== undefined) report.skipped.push({ path: `${key}/material`, type: "material", reason: "splats take no material" });
    if (primitive.indices !== undefined) keep(`${key}/indices`, "index list", "every splat is drawn once; the index list is not used");
    return {
        asset: {
            type: "splat", kernel: "ellipse", colorSpace: extension.colorSpace, scaleSpace: "linear", projection: "perspective", sortingMethod: "cameraDistance",
            count, dynamic: false, attributes, binding: { mode: "static" }, source: { path: key, accessors, indices: primitive.indices === undefined ? null : `accessors/${primitive.indices}` },
        },
        other, fallback,
    };
}
