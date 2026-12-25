// A still field of Gaussian splats drawn in Three.js: a photo scan placed by its entity's own transform
// (docs/engine/SCENE-CONTRACT-V0.md, section 18.6.4). It follows the ratified KHR_gaussian_splatting text for the
// "ellipse" kernel: colour from the first coefficient, opacity * exp(-d*d / 2), cut off at three standard deviations,
// blended back to front by distance from the camera, with no light and no tone mapping.
// The higher colour bands are not drawn; the text allows that, and the view's `notDrawn` list names them.
// Avatars made of splats are drawn by avatar-representations.mjs.

/** The zeroth spherical-harmonic basis value: colour = SH_0 * SH_C0 + 0.5. */
export const SH_C0 = 0.2820947917738781;
const SPLATS_PER_ROW = 512, TEXELS = 4, BUCKETS = 65536;

const VERTEX = /* glsl */ `
uniform highp sampler2D splats;
uniform float decodeDisplay;
attribute float splat;
varying vec2 at;
varying vec4 tint;
vec4 part(int index, int which) {
    return texelFetch(splats, ivec2((index % ${SPLATS_PER_ROW}) * ${TEXELS} + which, index / ${SPLATS_PER_ROW}), 0);
}
vec3 toLinear(vec3 c) {
    return mix(pow((c + 0.055) / 1.055, vec3(2.4)), c / 12.92, vec3(lessThanEqual(c, vec3(0.04045))));
}
void main() {
    int index = int(splat + 0.5);
    vec4 centre = part(index, 0), q = part(index, 1), size = part(index, 2), colour = part(index, 3);
    at = position.xy * 3.0;
    tint = vec4(decodeDisplay > 0.5 ? toLinear(colour.rgb) : colour.rgb, centre.a);
    mat3 turn = mat3(
        1.0 - 2.0 * (q.y * q.y + q.z * q.z), 2.0 * (q.x * q.y + q.w * q.z), 2.0 * (q.x * q.z - q.w * q.y),
        2.0 * (q.x * q.y - q.w * q.z), 1.0 - 2.0 * (q.x * q.x + q.z * q.z), 2.0 * (q.y * q.z + q.w * q.x),
        2.0 * (q.x * q.z + q.w * q.y), 2.0 * (q.y * q.z - q.w * q.x), 1.0 - 2.0 * (q.x * q.x + q.y * q.y));
    mat3 axes = mat3(modelViewMatrix) * turn * mat3(size.x, 0.0, 0.0, 0.0, size.y, 0.0, 0.0, 0.0, size.z);
    vec4 clip = projectionMatrix * modelViewMatrix * vec4(centre.xyz, 1.0);
    if (clip.w <= 0.0 || clip.z < -clip.w) { gl_Position = vec4(0.0, 0.0, 2.0, 1.0); return; }
    // The ellipsoid's outline on the screen: its axes through the slope of the projection at its centre.
    mat4 rows = transpose(projectionMatrix);
    vec3 across = (rows[0].xyz - clip.x / clip.w * rows[3].xyz) / clip.w * axes;
    vec3 up = (rows[1].xyz - clip.y / clip.w * rows[3].xyz) / clip.w * axes;
    float a = sqrt(max(dot(across, across), 1e-20)), b = dot(across, up) / a;
    float c = sqrt(max(dot(up, up) - b * b, 0.0));
    gl_Position = clip + vec4(a * at.x, b * at.x + c * at.y, 0.0, 0.0) * clip.w;
}`;
const FRAGMENT = /* glsl */ `
varying vec2 at;
varying vec4 tint;
void main() {
    float d2 = dot(at, at);
    if (d2 > 9.0) discard;
    gl_FragColor = vec4(tint.rgb, tint.a * exp(-0.5 * d2));
    #include <colorspace_fragment>
    gl_FragColor.rgb *= gl_FragColor.a;
}`;

/** One field's numbers, four texels a splat: place and opacity, rotation, size, colour. */
function pack(asset) {
    const { POSITION, ROTATION, SCALE, OPACITY, SH_0 } = asset.attributes, rows = Math.ceil(asset.count / SPLATS_PER_ROW);
    const data = new Float32Array(rows * SPLATS_PER_ROW * TEXELS * 4), size = asset.scaleSpace === "log" ? Math.exp : (v) => v;
    for (let i = 0; i < asset.count; i++) {
        const to = i * TEXELS * 4;
        for (let k = 0; k < 3; k++) {
            data[to + k] = POSITION[3 * i + k];
            data[to + 8 + k] = size(SCALE[3 * i + k]);
            data[to + 12 + k] = Math.max(0, SH_0[3 * i + k] * SH_C0 + 0.5);
        }
        data[to + 3] = OPACITY[i];
        for (let k = 0; k < 4; k++) data[to + 4 + k] = ROTATION[4 * i + k];
    }
    return { data, rows };
}

/**
 * Builds one field. `own` keeps what must be freed. The caller calls `mesh.userData.sortSplats(camera)` before a draw.
 * @returns {object} a Three mesh
 */
export function buildSplatField(THREE, asset, own = (resource) => resource) {
    const { count } = asset, { POSITION } = asset.attributes, { data, rows } = pack(asset);
    const texture = own(new THREE.DataTexture(data, SPLATS_PER_ROW * TEXELS, rows, THREE.RGBAFormat, THREE.FloatType));
    texture.needsUpdate = true;
    const geometry = own(new THREE.InstancedBufferGeometry());
    geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), 3));
    geometry.setIndex([0, 1, 2, 0, 2, 3]);
    const order = new THREE.InstancedBufferAttribute(Float32Array.from({ length: count }, (_, i) => i), 1);
    order.setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute("splat", order);
    geometry.instanceCount = count;
    const box = new THREE.Box3(), point = new THREE.Vector3();
    let widest = 0;
    for (let i = 0; i < count; i++) {
        box.expandByPoint(point.fromArray(POSITION, 3 * i));
        for (let k = 0; k < 3; k++) widest = Math.max(widest, data[i * TEXELS * 4 + 8 + k]);
    }
    geometry.boundingBox = box.expandByScalar(3 * widest);
    geometry.boundingSphere = box.getBoundingSphere(new THREE.Sphere());
    const material = own(new THREE.ShaderMaterial({
        uniforms: { splats: { value: texture }, decodeDisplay: { value: asset.colorSpace === "srgb_rec709_display" ? 1 : 0 } },
        vertexShader: VERTEX, fragmentShader: FRAGMENT, transparent: true, depthWrite: false, toneMapped: false, side: THREE.DoubleSide,
        blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor,
        blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    }));
    const mesh = new THREE.Mesh(geometry, material);
    // A splat has no surface to point at.
    mesh.raycast = () => {};
    const view = new THREE.Matrix4(), last = new THREE.Matrix4(), far = new Float32Array(count), starts = new Uint32Array(BUCKETS + 1);
    let sorted = false;
    /** Farthest first, by distance from the camera; nothing is done while neither the field nor the camera moves. */
    mesh.userData.sortSplats = (camera) => {
        view.multiplyMatrices(camera.matrixWorldInverse, mesh.matrixWorld);
        if (sorted && view.equals(last)) return false;
        last.copy(view); sorted = true;
        const m = view.elements;
        let low = Infinity, high = -Infinity;
        for (let i = 0; i < count; i++) {
            const x = POSITION[3 * i], y = POSITION[3 * i + 1], z = POSITION[3 * i + 2];
            far[i] = Math.hypot(m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]);
            if (far[i] < low) low = far[i];
            if (far[i] > high) high = far[i];
        }
        const scale = high > low ? (BUCKETS - 1) / (high - low) : 0, bucket = (i) => Math.floor((high - far[i]) * scale);
        starts.fill(0);
        for (let i = 0; i < count; i++) starts[bucket(i) + 1]++;
        for (let b = 0; b < BUCKETS; b++) starts[b + 1] += starts[b];
        for (let i = 0; i < count; i++) order.array[starts[bucket(i)]++] = i;
        order.needsUpdate = true;
        return true;
    };
    return mesh;
}
