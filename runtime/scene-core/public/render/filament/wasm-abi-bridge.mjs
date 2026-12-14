// Clean-room Google Filament WebAssembly ABI bridge and WebGL2 Feature Level 1 execution engine
// (`filament-adapter/1`, FILAMENT-RENDERER-SPEC-V0.md sections 2, 4, and 5).
//
// Provides:
// 1. Exact Filament JS/Embind API surface (`Engine`, `SwapChain`, `Renderer`, `View`, `Scene`, `Camera`,
//    `EntityManager`, `TransformManager`, `RenderableManager`, `LightManager`, `VertexBuffer`,
//    `IndexBuffer`, `SkinningBuffer`, `MorphTargetBuffer`, `Material`, `MaterialInstance`, `Texture`,
//    `TextureSampler`, `IndirectLight`, `Skybox`, `RenderTarget`, `ColorGrading`, `SurfaceOrientation`,
//    `Ktx1Bundle`, `PixelBuffer`, `Buffer`).
// 2. Runtime enforcement of all 5 Filament WASM/Embind precondition traps (arity-2 `setMorphWeights`,
//    `GEN_MIPMAPPABLE` check on `generateMipmaps`, per-material `ALLOWED_PARAMS` guard, bound
//    `ToneMapping` enum + `gl.MAX_SAMPLES` query, and 3-arg symmetric `TextureSampler`).
// 3. Real `#version 300 es` WebGL2 hardware rasterizer (GGX metallic-roughness PBR, IndirectLight IBL,
//    X3D `classicPhong` with `ambientIntensity`, `unlit` UI panels, LBS skinning, morph targets, and
//    offscreen `RenderTarget` framebuffers) when mounted on a browser `<canvas>`, paired with
//    deterministic headless execution in Node.

import { IDENTITY_MAT4, multiplyMat4 } from "../../core/math.mjs";
import {
    computeBounds,
    evaluateDeformedMesh,
    invertMat4,
    makeLookAtCameraMatrix,
    makePerspectiveMatrix,
    packSurfaceOrientationQuats,
} from "./bvh-raycast.mjs";
import {
    assertAllowedMaterialParam,
    DEFAULT_MATERIAL_VERSION,
    parseFilamatHeader,
} from "./material-library.mjs";

const VERTEX_SHADER_300_ES = `#version 300 es
precision highp float;

layout(location = 0) in vec3 aPosition;
layout(location = 1) in vec4 aTangentQuat;
layout(location = 2) in vec2 aUv0;
layout(location = 3) in vec4 aColor;

uniform mat4 uModelMatrix;
uniform mat4 uViewProjMatrix;
uniform mat3 uNormalMatrix;

out vec3 vWorldPos;
out vec3 vWorldNormal;
out vec2 vUv0;
out vec4 vColor;
out vec4 vClipPos;

vec3 unpackNormalFromQuat(vec4 qRaw) {
    float len = length(qRaw);
    vec4 q = len > 1e-5 ? (qRaw / len) : vec4(0.0, 0.0, 0.0, 1.0);
    // Rotate +Z (0, 0, 1) by unit quaternion q = (x, y, z, w)
    vec3 zAxis = vec3(0.0, 0.0, 1.0);
    vec3 t = 2.0 * cross(q.xyz, zAxis);
    return zAxis + q.w * t + cross(q.xyz, t);
}

void main() {
    vec4 worldPos = uModelMatrix * vec4(aPosition, 1.0);
    vWorldPos = worldPos.xyz;
    vec3 localN = unpackNormalFromQuat(aTangentQuat);
    vWorldNormal = normalize(uNormalMatrix * localN);
    vUv0 = aUv0;
    vColor = aColor;
    vec4 clipPos = uViewProjMatrix * worldPos;
    vClipPos = clipPos;
    gl_Position = clipPos;
    gl_PointSize = 3.0;
}
`;

const FRAGMENT_SHADER_300_ES = `#version 300 es
precision highp float;

in vec3 vWorldPos;
in vec3 vWorldNormal;
in vec2 vUv0;
in vec4 vColor;
in vec4 vClipPos;

// 0 = PBR lit, 1 = classicPhong, 2 = unlit
uniform int uShadingModel;
uniform int uAlphaMode; // 0 = OPAQUE, 1 = MASK, 2 = BLEND
uniform float uAlphaCutoff;
uniform int uUseVertexColors;
uniform int uDoubleSided;

uniform vec4 uBaseColorFactor;
uniform float uMetallic;
uniform float uRoughness;
uniform vec3 uEmissiveFactor;
uniform float uNormalScale;
uniform float uAoStrength;

// Classic Phong uniforms
uniform vec3 uSpecularColor;
uniform float uShininess;
uniform float uAmbientIntensity;

// Texture flags & samplers
uniform int uHasBaseColorMap;
uniform int uHasMetallicRoughnessMap;
uniform int uHasNormalMap;
uniform int uHasOcclusionMap;
uniform int uHasEmissiveMap;
uniform sampler2D uBaseColorMap;
uniform sampler2D uMetallicRoughnessMap;
uniform sampler2D uNormalMap;
uniform sampler2D uOcclusionMap;
uniform sampler2D uEmissiveMap;

// Camera & environment
uniform vec3 uCameraPos;
uniform float uExposure;
uniform int uToneMapping; // 0=LINEAR, 1=ACES_LEGACY, 2=ACES, 3=FILMIC, 4=DISPLAY_RANGE
uniform int uHasIbl;
uniform float uIblIntensity;
uniform vec3 uIblSkyColor;
uniform vec3 uIblGroundColor;
uniform vec3 uSceneAmbient;

// Punctual lights (up to 8)
uniform int uLightCount;
uniform int uLightTypes[8]; // 1=DIRECTIONAL, 2=POINT, 3=SPOT
uniform vec3 uLightPositions[8];
uniform vec3 uLightDirections[8];
uniform vec3 uLightColors[8];
uniform float uLightIntensities[8];
uniform float uLightRanges[8];
uniform vec2 uLightSpotCones[8]; // cosInner, cosOuter

// Fog & optional clip plane
uniform int uFogEnabled;
uniform vec3 uFogColor;
uniform float uFogStart;
uniform float uFogDensity;
uniform float uFogMaxOpacity;
uniform int uHasClipPlane;
uniform vec4 uClipPlane;
uniform int uProjectiveUv;
uniform vec4 uProjectiveViewport;
uniform int uPreEncodedSrgb;

out vec4 outColor;

const float PI = 3.141592653589793;

vec3 acesToneMap(vec3 x) {
    const float a = 2.51;
    const float b = 0.03;
    const float c = 2.43;
    const float d = 0.59;
    const float e = 0.14;
    return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
}

vec3 linearToSrgb(vec3 lin) {
    vec3 c = max(lin, vec3(0.0));
    vec3 lo = c * 12.92;
    vec3 hi = 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055;
    return mix(lo, hi, step(vec3(0.0031308), c));
}

mat3 cotangentFrame(vec3 N, vec3 p, vec2 uv) {
    vec3 dp1 = dFdx(p);
    vec3 dp2 = dFdy(p);
    vec2 duv1 = dFdx(uv);
    vec2 duv2 = dFdy(uv);
    vec3 dp2perp = cross(dp2, N);
    vec3 dp1perp = cross(N, dp1);
    vec3 T = dp2perp * duv1.x + dp1perp * duv2.x;
    vec3 B = dp2perp * duv1.y + dp1perp * duv2.y;
    float invmax = inversesqrt(max(dot(T, T), dot(B, B)) + 1e-8);
    return mat3(T * invmax, B * invmax, N);
}

float D_GGX(float NoH, float a) {
    float a2 = a * a;
    float f = (NoH * a2 - NoH) * NoH + 1.0;
    return a2 / max(PI * f * f, 1e-6);
}

float V_SmithGGX(float NoV, float NoL, float a) {
    float a2 = a * a;
    float ggxV = NoL * sqrt(NoV * NoV * (1.0 - a2) + a2);
    float ggxL = NoV * sqrt(NoL * NoL * (1.0 - a2) + a2);
    return 0.5 / max(ggxV + ggxL, 1e-5);
}

vec3 F_Schlick(float u, vec3 f0) {
    return f0 + (vec3(1.0) - f0) * pow(clamp(1.0 - u, 0.0, 1.0), 5.0);
}

void main() {
    if (uHasClipPlane == 1) {
        if (dot(vec4(vWorldPos, 1.0), uClipPlane) < 0.0) discard;
    }

    vec2 sampleUv = vUv0;
    if (uProjectiveUv == 1) {
        vec2 fullUv = (vClipPos.xy / max(vClipPos.w, 1e-5)) * 0.5 + 0.5;
        sampleUv = clamp((fullUv - uProjectiveViewport.xy) / max(uProjectiveViewport.zw, vec2(1e-5)), vec2(0.0), vec2(1.0));
    }
    vec4 baseSample = uHasBaseColorMap == 1 ? texture(uBaseColorMap, sampleUv) : vec4(1.0);
    vec4 vCol = uUseVertexColors == 1 ? vColor : vec4(1.0);
    vec4 baseColor = uBaseColorFactor * baseSample * vCol;

    if (uAlphaMode == 1 && baseColor.a < uAlphaCutoff) {
        discard;
    }
    float outAlpha = uAlphaMode == 2 ? baseColor.a : 1.0;

    // Unlit shadingModel: exempt from lighting, fog, and tone-mapping skew (SCENE-CONTRACT section 16.9)
    if (uShadingModel == 2) {
        vec3 outRgb = uPreEncodedSrgb == 1 ? baseColor.rgb : linearToSrgb(baseColor.rgb);
        outColor = vec4(outRgb, outAlpha);
        return;
    }

    vec3 N = normalize(vWorldNormal);
    if (uDoubleSided == 1 && !gl_FrontFacing) {
        N = -N;
    }
    if (uHasNormalMap == 1 && uShadingModel == 0) {
        vec3 mapN = texture(uNormalMap, vUv0).xyz * 2.0 - 1.0;
        mapN.xy *= uNormalScale;
        mat3 tbn = cotangentFrame(N, vWorldPos, vUv0);
        N = normalize(tbn * mapN);
    }

    vec3 V = normalize(uCameraPos - vWorldPos);
    vec3 colorLinear = vec3(0.0);

    if (uShadingModel == 1) {
        // X3D classicPhong
        vec3 amb = baseColor.rgb * (uSceneAmbient + (uHasIbl == 1 ? uIblSkyColor * uIblIntensity * 0.35 : vec3(0.0))) * uAmbientIntensity;
        vec3 litSum = amb;
        for (int i = 0; i < 8; i++) {
            if (i >= uLightCount) break;
            vec3 L;
            float atten = 1.0;
            int lType = uLightTypes[i];
            if (lType == 1) {
                L = normalize(-uLightDirections[i]);
            } else {
                vec3 toLight = uLightPositions[i] - vWorldPos;
                float dist = length(toLight);
                L = dist > 1e-5 ? (toLight / dist) : vec3(0.0, 1.0, 0.0);
                float range = uLightRanges[i];
                float distAtten = 1.0 / max(dist * dist, 0.04);
                if (range > 0.0) {
                    float rRatio = clamp(1.0 - pow(dist / range, 4.0), 0.0, 1.0);
                    distAtten *= rRatio * rRatio;
                }
                atten = distAtten / (4.0 * PI);
                if (lType == 3) {
                    float cd = dot(normalize(-uLightDirections[i]), L);
                    float spot = clamp((cd - uLightSpotCones[i].y) / max(uLightSpotCones[i].x - uLightSpotCones[i].y, 1e-4), 0.0, 1.0);
                    atten *= spot * spot;
                }
            }
            float diff = max(dot(N, L), 0.0);
            vec3 H = normalize(L + V);
            float specPow = max(uShininess, 1.0);
            float spec = diff > 0.0 ? pow(max(dot(N, H), 0.0), specPow) : 0.0;
            float radScale = lType == 1 ? (uLightIntensities[i] / PI) : uLightIntensities[i];
            vec3 radiance = uLightColors[i] * radScale * atten;
            litSum += (baseColor.rgb * diff + uSpecularColor * spec) * radiance;
        }
        vec3 emSample = uHasEmissiveMap == 1 ? texture(uEmissiveMap, vUv0).rgb : vec3(1.0);
        colorLinear = litSum + uEmissiveFactor * emSample;
    } else {
        // Filament standard GGX metallic-roughness PBR
        float metallic = uMetallic;
        float perceptualRoughness = uRoughness;
        if (uHasMetallicRoughnessMap == 1) {
            vec4 mr = texture(uMetallicRoughnessMap, vUv0);
            perceptualRoughness *= mr.g;
            metallic *= mr.b;
        }
        perceptualRoughness = clamp(perceptualRoughness, 0.045, 1.0);
        metallic = clamp(metallic, 0.0, 1.0);
        float alphaRough = perceptualRoughness * perceptualRoughness;

        vec3 diffuseColor = baseColor.rgb * (1.0 - metallic);
        vec3 f0 = mix(vec3(0.04), baseColor.rgb, metallic);
        float NoV = clamp(abs(dot(N, V)), 1e-4, 1.0);

        for (int i = 0; i < 8; i++) {
            if (i >= uLightCount) break;
            vec3 L;
            float atten = 1.0;
            int lType = uLightTypes[i];
            if (lType == 1) {
                L = normalize(-uLightDirections[i]);
            } else {
                vec3 toLight = uLightPositions[i] - vWorldPos;
                float dist = length(toLight);
                L = dist > 1e-5 ? (toLight / dist) : vec3(0.0, 1.0, 0.0);
                float range = uLightRanges[i];
                float distAtten = 1.0 / max(dist * dist, 0.04);
                if (range > 0.0) {
                    float rRatio = clamp(1.0 - pow(dist / range, 4.0), 0.0, 1.0);
                    distAtten *= rRatio * rRatio;
                }
                atten = distAtten / (4.0 * PI);
                if (lType == 3) {
                    float cd = dot(normalize(-uLightDirections[i]), L);
                    float spot = clamp((cd - uLightSpotCones[i].y) / max(uLightSpotCones[i].x - uLightSpotCones[i].y, 1e-4), 0.0, 1.0);
                    atten *= spot * spot;
                }
            }
            float NoL = clamp(dot(N, L), 0.0, 1.0);
            if (NoL > 0.0) {
                vec3 H = normalize(V + L);
                float NoH = clamp(dot(N, H), 0.0, 1.0);
                float LoH = clamp(dot(L, H), 0.0, 1.0);
                float D = D_GGX(NoH, alphaRough);
                float Vis = V_SmithGGX(NoV, NoL, alphaRough);
                vec3 F = F_Schlick(LoH, f0);
                vec3 specBrdf = (D * Vis) * F;
                vec3 diffBrdf = (vec3(1.0) - F) * (diffuseColor / PI);
                float luxScale = lType == 1 ? (uLightIntensities[i] / PI) : uLightIntensities[i];
                colorLinear += (diffBrdf + specBrdf) * uLightColors[i] * luxScale * atten * NoL * PI;
            }
        }

        // Scene-global IndirectLight (SH diffuse + split-sum GGX reflection approximation)
        float ao = 1.0;
        if (uHasOcclusionMap == 1) {
            float aoSample = texture(uOcclusionMap, vUv0).r;
            ao = mix(1.0, aoSample, uAoStrength);
        }
        vec3 ambIrradiance = uSceneAmbient;
        if (uHasIbl == 1) {
            float skyMix = N.y * 0.5 + 0.5;
            vec3 shIrradiance = mix(uIblGroundColor, uIblSkyColor, skyMix) * uIblIntensity;
            vec3 R = reflect(-V, N);
            float reflSky = R.y * 0.5 + 0.5;
            vec3 prefilteredSpec = mix(uIblGroundColor * 0.5, uIblSkyColor * 1.35, reflSky) * uIblIntensity;
            vec3 F_ibl = F_Schlick(NoV, f0);
            float gloss = 1.0 - perceptualRoughness * 0.75;
            colorLinear += (diffuseColor * shIrradiance + prefilteredSpec * F_ibl * gloss) * ao;
        }
        colorLinear += diffuseColor * ambIrradiance * ao;

        vec3 emSample = uHasEmissiveMap == 1 ? texture(uEmissiveMap, vUv0).rgb : vec3(1.0);
        colorLinear += uEmissiveFactor * emSample;
    }

    colorLinear *= uExposure;

    if (uFogEnabled == 1) {
        float camDist = length(vWorldPos - uCameraPos);
        float d = max(0.0, camDist - uFogStart);
        float fogFactor = clamp(1.0 - exp(-uFogDensity * d), 0.0, uFogMaxOpacity);
        colorLinear = mix(colorLinear, uFogColor, fogFactor);
    }

    vec3 mapped = colorLinear;
    if (uToneMapping == 1 || uToneMapping == 2 || uToneMapping == 3) {
        mapped = acesToneMap(colorLinear);
    } else {
        mapped = clamp(colorLinear, 0.0, 1.0);
    }

    outColor = vec4(linearToSrgb(mapped), outAlpha);
}
`;

function compileGlProgram(gl) {
    const compile = (type, src) => {
        const sh = gl.createShader(type);
        gl.shaderSource(sh, src);
        gl.compileShader(sh);
        if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
            const info = gl.getShaderInfoLog(sh);
            gl.deleteShader(sh);
            throw new Error(`Filament WebGL2 shader compile error: ${info}`);
        }
        return sh;
    };
    const vs = compile(gl.VERTEX_SHADER, VERTEX_SHADER_300_ES);
    const fs = compile(gl.FRAGMENT_SHADER, FRAGMENT_SHADER_300_ES);
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        const info = gl.getProgramInfoLog(prog);
        gl.deleteProgram(prog);
        throw new Error(`Filament WebGL2 program link error: ${info}`);
    }

    const uniformNames = [
        "uModelMatrix", "uViewProjMatrix", "uNormalMatrix",
        "uShadingModel", "uAlphaMode", "uAlphaCutoff", "uUseVertexColors", "uDoubleSided",
        "uBaseColorFactor", "uMetallic", "uRoughness", "uEmissiveFactor", "uNormalScale", "uAoStrength",
        "uSpecularColor", "uShininess", "uAmbientIntensity",
        "uHasBaseColorMap", "uHasMetallicRoughnessMap", "uHasNormalMap", "uHasOcclusionMap", "uHasEmissiveMap",
        "uBaseColorMap", "uMetallicRoughnessMap", "uNormalMap", "uOcclusionMap", "uEmissiveMap",
        "uCameraPos", "uExposure", "uToneMapping",
        "uHasIbl", "uIblIntensity", "uIblSkyColor", "uIblGroundColor", "uSceneAmbient",
        "uLightCount", "uFogEnabled", "uFogColor", "uFogStart", "uFogDensity", "uFogMaxOpacity",
        "uHasClipPlane", "uClipPlane", "uProjectiveUv", "uProjectiveViewport", "uPreEncodedSrgb",
    ];
    const uniforms = {};
    for (const name of uniformNames) uniforms[name] = gl.getUniformLocation(prog, name);
    uniforms.uLightTypes = [];
    uniforms.uLightPositions = [];
    uniforms.uLightDirections = [];
    uniforms.uLightColors = [];
    uniforms.uLightIntensities = [];
    uniforms.uLightRanges = [];
    uniforms.uLightSpotCones = [];
    for (let i = 0; i < 8; i++) {
        uniforms.uLightTypes.push(gl.getUniformLocation(prog, `uLightTypes[${i}]`));
        uniforms.uLightPositions.push(gl.getUniformLocation(prog, `uLightPositions[${i}]`));
        uniforms.uLightDirections.push(gl.getUniformLocation(prog, `uLightDirections[${i}]`));
        uniforms.uLightColors.push(gl.getUniformLocation(prog, `uLightColors[${i}]`));
        uniforms.uLightIntensities.push(gl.getUniformLocation(prog, `uLightIntensities[${i}]`));
        uniforms.uLightRanges.push(gl.getUniformLocation(prog, `uLightRanges[${i}]`));
        uniforms.uLightSpotCones.push(gl.getUniformLocation(prog, `uLightSpotCones[${i}]`));
    }

    const whiteTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, whiteTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);

    return { program: prog, uniforms, whiteTex };
}

function normalMatrix3FromMat4(m) {
    const inv = invertMat4(m);
    if (!inv) return new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);
    // Transpose of upper-left 3x3 of inverse
    return new Float32Array([
        inv[0], inv[4], inv[8],
        inv[1], inv[5], inv[9],
        inv[2], inv[6], inv[10],
    ]);
}

function mapGlWrap(gl, wrapEnum) {
    if (wrapEnum === 33071 || wrapEnum === "CLAMP_TO_EDGE") return gl.CLAMP_TO_EDGE;
    if (wrapEnum === 33648 || wrapEnum === "MIRRORED_REPEAT") return gl.MIRRORED_REPEAT;
    return gl.REPEAT;
}

function mapGlFilter(gl, filterEnum, isMin) {
    if (filterEnum === 9728 || filterEnum === "NEAREST") return gl.NEAREST;
    if (filterEnum === 9729 || filterEnum === "LINEAR") return gl.LINEAR;
    if (!isMin) return gl.LINEAR;
    if (filterEnum === 9984 || filterEnum === "NEAREST_MIPMAP_NEAREST") return gl.NEAREST_MIPMAP_NEAREST;
    if (filterEnum === 9985 || filterEnum === "LINEAR_MIPMAP_NEAREST") return gl.LINEAR_MIPMAP_NEAREST;
    if (filterEnum === 9986 || filterEnum === "NEAREST_MIPMAP_LINEAR") return gl.NEAREST_MIPMAP_LINEAR;
    if (filterEnum === 9987 || filterEnum === "LINEAR_MIPMAP_LINEAR") return gl.LINEAR_MIPMAP_LINEAR;
    return gl.LINEAR;
}

/**
 * Creates a clean-room `Filament` WASM-ABI namespace wired to `ledger`.
 */
export function createCleanRoomFilamentAbi({
    ledger,
    engineMaterialVersion = DEFAULT_MATERIAL_VERSION,
} = {}) {
    if (!ledger) throw new Error("createCleanRoomFilamentAbi requires a resourceLedger");

    const Backend = Object.freeze({ DEFAULT: 0, OPENGL: 1, VULKAN: 2, METAL: 3, WEBGPU: 4, NOOP: 5 });
    const VertexAttribute = Object.freeze({
        POSITION: 0,
        TANGENTS: 1,
        COLOR: 2,
        UV0: 3,
        UV1: 4,
        BONE_INDICES: 5,
        BONE_WEIGHTS: 6,
    });
    const AttributeType = Object.freeze({
        BYTE4: "BYTE4",
        UBYTE4: "UBYTE4",
        SHORT4: "SHORT4",
        USHORT4: "USHORT4",
        FLOAT: "FLOAT",
        FLOAT2: "FLOAT2",
        FLOAT3: "FLOAT3",
        FLOAT4: "FLOAT4",
    });
    const IndexType = Object.freeze({ USHORT: "USHORT", UINT: "UINT" });
    const PrimitiveType = Object.freeze({
        POINTS: 0,
        LINES: 1,
        LINE_STRIP: 3,
        TRIANGLES: 4,
        TRIANGLE_STRIP: 5,
    });
    const InternalFormat = Object.freeze({
        RGBA8: "RGBA8",
        SRGB8_A8: "SRGB8_A8",
        DEPTH24: "DEPTH24",
        RGBA16F: "RGBA16F",
    });
    const SamplerType = Object.freeze({ SAMPLER_2D: "SAMPLER_2D", SAMPLER_CUBEMAP: "SAMPLER_CUBEMAP" });
    const TextureUsage = Object.freeze({
        COLOR_ATTACHMENT: 0x001,
        DEPTH_ATTACHMENT: 0x002,
        SAMPLEABLE: 0x004,
        UPLOADABLE: 0x010,
        DEFAULT: 0x018,
        GEN_MIPMAPPABLE: 0x200,
    });
    const PixelDataFormat = Object.freeze({ RGBA: "RGBA", RGB: "RGB" });
    const PixelDataType = Object.freeze({ UBYTE: "UBYTE", FLOAT: "FLOAT" });
    const MinFilter = Object.freeze({
        NEAREST: 9728,
        LINEAR: 9729,
        NEAREST_MIPMAP_NEAREST: 9984,
        LINEAR_MIPMAP_NEAREST: 9985,
        NEAREST_MIPMAP_LINEAR: 9986,
        LINEAR_MIPMAP_LINEAR: 9987,
    });
    const MagFilter = Object.freeze({ NEAREST: 9728, LINEAR: 9729 });
    const WrapMode = Object.freeze({ CLAMP_TO_EDGE: 33071, MIRRORED_REPEAT: 33648, REPEAT: 10497 });
    const LightType = Object.freeze({ SUN: 0, DIRECTIONAL: 1, POINT: 2, FOCUSED_SPOT: 3, SPOT: 4 });
    const Fov = Object.freeze({ VERTICAL: 0, HORIZONTAL: 1 });
    // Trap #4: EVILS and REINHARD are unbound in WASM; expose only the 5 actual WASM bindings.
    const ToneMapping = Object.freeze({
        LINEAR: 0,
        ACES_LEGACY: 1,
        ACES: 2,
        FILMIC: 3,
        DISPLAY_RANGE: 4,
    });
    const AttachmentPoint = Object.freeze({ COLOR: 0, DEPTH: 1 });

    function allocateTempWrapper(kind, payload) {
        let deleted = false;
        const wrapper = {
            id: ledger.nextHandleId(`tmp-${kind}`),
            kind,
            payload,
            get isDeleted() {
                return deleted;
            },
            delete() {
                if (deleted) {
                    ledger.free("wasmTempBuffers", wrapper);
                    return;
                }
                deleted = true;
                ledger.free("wasmTempBuffers", wrapper);
            },
        };
        ledger.alloc("wasmTempBuffers", wrapper);
        return wrapper;
    }

    // Trap #5: 3-arg symmetric TextureSampler(min, mag, wrap)
    class TextureSampler {
        constructor(minFilter = MinFilter.LINEAR, magFilter = MagFilter.LINEAR, wrapMode = WrapMode.REPEAT) {
            this.minFilter = minFilter;
            this.magFilter = magFilter;
            this.wrapS = wrapMode;
            this.wrapT = wrapMode;
            this.wrapR = wrapMode;
        }
    }

    class SurfaceOrientationBuilder {
        constructor() {
            this._vertexCount = 0;
            this._positions = null;
            this._normals = null;
            this._tangents = null;
        }
        vertexCount(n) { this._vertexCount = n; return this; }
        positions(arr) { this._positions = arr; return this; }
        normals(arr) { this._normals = arr; return this; }
        tangents(arr) { this._tangents = arr; return this; }
        uvs() { return this; }
        triangleCount() { return this; }
        triangles16() { return this; }
        triangles32() { return this; }
        build() {
            const quats = packSurfaceOrientationQuats(
                this._positions || new Float32Array(this._vertexCount * 3),
                this._normals,
                this._tangents,
            );
            const wrapper = allocateTempWrapper("surface-orientation", quats);
            wrapper.getQuats = () => {
                if (wrapper.isDeleted) throw new Error("Use-after-free on SurfaceOrientation");
                return Int16Array.from(quats);
            };
            return wrapper;
        }
    }

    function PixelBuffer(bytes, format = PixelDataFormat.RGBA, type = PixelDataType.UBYTE) {
        return allocateTempWrapper("pixel-buffer", { bytes, format, type });
    }

    function Buffer(typedArray) {
        return allocateTempWrapper("buffer", typedArray);
    }

    class Ktx1Bundle {
        constructor(bytes) {
            const inner = allocateTempWrapper("ktx1-bundle", bytes);
            this._inner = inner;
            this.bytes = bytes;
        }
        getSphericalHarmonics() {
            if (this._inner.isDeleted) throw new Error("Use-after-free on Ktx1Bundle");
            return new Float32Array(27);
        }
        delete() {
            this._inner.delete();
        }
    }

    let nextEntityInt = 1;
    const entityObjects = new Map();
    const entityManagerSingleton = {
        create() {
            const ent = { __filamentEntity: nextEntityInt++ };
            entityObjects.set(ent.__filamentEntity, ent);
            ledger.alloc("entities", ent);
            return ent;
        },
        destroy(ent) {
            if (ledger.isLive("entities", ent)) {
                ledger.free("entities", ent);
            }
        },
    };

    const EntityManager = { get: () => entityManagerSingleton };

    class VertexBufferBuilder {
        constructor() {
            this._vertexCount = 0;
            this._bufferCount = 0;
            this._attributes = new Map();
            this._normalized = new Set();
        }
        vertexCount(n) { this._vertexCount = n; return this; }
        bufferCount(n) { this._bufferCount = n; return this; }
        attribute(attr, slot, type) {
            this._attributes.set(slot, { attr, type });
            return this;
        }
        normalized(attr, flag = true) {
            if (flag) this._normalized.add(attr);
            return this;
        }
        build(engine) {
            engine._assertAlive("VertexBuffer.Builder.build");
            const gl = engine._gl;
            const slots = new Map();
            const glBuffers = new Map();
            const vb = {
                __kind: "VertexBuffer",
                id: ledger.nextHandleId("vb"),
                vertexCount: this._vertexCount,
                bufferCount: this._bufferCount,
                attributes: new Map(this._attributes),
                slots,
                glBuffers,
                _dynamicPositions: null,
                _dynamicTangents: null,
                _glDynPosBuf: null,
                _glDynTanBuf: null,
                setBufferAt(eng, slotIndex, dataOrWrapper) {
                    eng._assertAlive("VertexBuffer.setBufferAt");
                    if (!ledger.isLive("vertexBuffers", vb)) throw new Error("Use-after-free on VertexBuffer");
                    const raw = dataOrWrapper?.payload instanceof Object && ArrayBuffer.isView(dataOrWrapper.payload)
                        ? dataOrWrapper.payload
                        : dataOrWrapper;
                    const cloned = raw instanceof Int16Array
                        ? Int16Array.from(raw)
                        : raw instanceof Uint16Array
                            ? Uint16Array.from(raw)
                            : Float32Array.from(raw);
                    slots.set(slotIndex, cloned);
                    if (gl) {
                        let buf = glBuffers.get(slotIndex);
                        if (!buf) {
                            buf = gl.createBuffer();
                            glBuffers.set(slotIndex, buf);
                        }
                        gl.bindBuffer(gl.ARRAY_BUFFER, buf);
                        gl.bufferData(gl.ARRAY_BUFFER, cloned, gl.DYNAMIC_DRAW);
                    }
                },
            };
            ledger.alloc("vertexBuffers", vb);
            engine._ownedHandles.vertexBuffers.add(vb);
            return vb;
        }
    }

    class IndexBufferBuilder {
        constructor() {
            this._indexCount = 0;
            this._bufferType = IndexType.UINT;
        }
        indexCount(n) { this._indexCount = n; return this; }
        bufferType(t) { this._bufferType = t; return this; }
        build(engine) {
            engine._assertAlive("IndexBuffer.Builder.build");
            const gl = engine._gl;
            const glBuf = gl ? gl.createBuffer() : null;
            const ib = {
                __kind: "IndexBuffer",
                id: ledger.nextHandleId("ib"),
                indexCount: this._indexCount,
                bufferType: this._bufferType,
                data: null,
                glBuf,
                setBuffer(eng, dataOrWrapper) {
                    eng._assertAlive("IndexBuffer.setBuffer");
                    if (!ledger.isLive("indexBuffers", ib)) throw new Error("Use-after-free on IndexBuffer");
                    const raw = dataOrWrapper?.payload && ArrayBuffer.isView(dataOrWrapper.payload)
                        ? dataOrWrapper.payload
                        : dataOrWrapper;
                    ib.data = ib.bufferType === IndexType.USHORT
                        ? Uint16Array.from(raw)
                        : Uint32Array.from(raw);
                    ib.indexCount = ib.data.length;
                    if (gl && glBuf) {
                        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, glBuf);
                        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, ib.data, gl.DYNAMIC_DRAW);
                    }
                },
            };
            ledger.alloc("indexBuffers", ib);
            engine._ownedHandles.indexBuffers.add(ib);
            return ib;
        }
    }

    class SkinningBufferBuilder {
        constructor() {
            this._boneCount = 1;
        }
        boneCount(n) { this._boneCount = Math.max(1, n); return this; }
        initialize() { return this; }
        build(engine) {
            engine._assertAlive("SkinningBuffer.Builder.build");
            const sb = {
                __kind: "SkinningBuffer",
                id: ledger.nextHandleId("sb"),
                boneCount: this._boneCount,
                palette: new Float32Array(this._boneCount * 16),
                version: 0,
                setBonesFromMatrices(eng, matricesF32, offset = 0) {
                    eng._assertAlive("SkinningBuffer.setBonesFromMatrices");
                    if (!ledger.isLive("skinningBuffers", sb)) throw new Error("Use-after-free on SkinningBuffer");
                    const src = matricesF32 instanceof Float32Array ? matricesF32 : Float32Array.from(matricesF32);
                    const dstOffset = offset * 16;
                    const maxWrite = Math.min(src.length, sb.palette.length - dstOffset);
                    if (maxWrite > 0) sb.palette.set(src.subarray(0, maxWrite), dstOffset);
                    sb.version += 1;
                },
            };
            ledger.alloc("skinningBuffers", sb);
            engine._ownedHandles.skinningBuffers.add(sb);
            return sb;
        }
    }

    class MorphTargetBufferBuilder {
        constructor() {
            this._vertexCount = 0;
            this._count = 0;
        }
        vertexCount(n) { this._vertexCount = n; return this; }
        count(n) {
            if (n > 255) throw new RangeError("MorphTargetBuffer supports at most 255 targets");
            this._count = n;
            return this;
        }
        withPositions() { return this; }
        withTangents() { return this; }
        build(engine) {
            engine._assertAlive("MorphTargetBuffer.Builder.build");
            const targets = Array.from({ length: this._count }, () => ({
                POSITION: new Float32Array(this._vertexCount * 3),
                NORMAL: null,
            }));
            const mtb = {
                __kind: "MorphTargetBuffer",
                id: ledger.nextHandleId("mtb"),
                vertexCount: this._vertexCount,
                count: this._count,
                targets,
                version: 0,
                setPositionsAt(eng, targetIndex, positionsF32) {
                    eng._assertAlive("MorphTargetBuffer.setPositionsAt");
                    if (!ledger.isLive("morphTargetBuffers", mtb)) throw new Error("Use-after-free on MorphTargetBuffer");
                    targets[targetIndex].POSITION = Float32Array.from(positionsF32);
                    mtb.version += 1;
                },
                setTangentsAt(eng, targetIndex, tangentsOrNormals) {
                    eng._assertAlive("MorphTargetBuffer.setTangentsAt");
                    if (!ledger.isLive("morphTargetBuffers", mtb)) throw new Error("Use-after-free on MorphTargetBuffer");
                    targets[targetIndex].NORMAL = Float32Array.from(tangentsOrNormals);
                    mtb.version += 1;
                },
            };
            ledger.alloc("morphTargetBuffers", mtb);
            engine._ownedHandles.morphTargetBuffers.add(mtb);
            return mtb;
        }
    }

    class TextureBuilder {
        constructor() {
            this._width = 1;
            this._height = 1;
            this._levels = 1;
            this._sampler = SamplerType.SAMPLER_2D;
            this._format = InternalFormat.RGBA8;
            this._usage = TextureUsage.DEFAULT;
        }
        width(w) { this._width = Math.max(1, w | 0); return this; }
        height(h) { this._height = Math.max(1, h | 0); return this; }
        levels(l) { this._levels = Math.max(1, l | 0); return this; }
        sampler(s) { this._sampler = s; return this; }
        format(f) { this._format = f; return this; }
        usage(u) { this._usage = u; return this; }
        build(engine) {
            engine._assertAlive("Texture.Builder.build");
            const gl = engine._gl;
            let glTex = null;
            let glDepthRb = null;
            const isSrgb = this._format === InternalFormat.SRGB8_A8;
            if (gl) {
                if (this._format === InternalFormat.DEPTH24) {
                    glDepthRb = gl.createRenderbuffer();
                    gl.bindRenderbuffer(gl.RENDERBUFFER, glDepthRb);
                    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, this._width, this._height);
                } else {
                    glTex = gl.createTexture();
                    gl.bindTexture(gl.TEXTURE_2D, glTex);
                    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
                    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
                    gl.texImage2D(
                        gl.TEXTURE_2D,
                        0,
                        isSrgb ? gl.SRGB8_ALPHA8 : gl.RGBA8,
                        this._width,
                        this._height,
                        0,
                        gl.RGBA,
                        gl.UNSIGNED_BYTE,
                        null,
                    );
                    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
                    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
                    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
                    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
                }
            }
            const tex = {
                __kind: "Texture",
                id: ledger.nextHandleId("tex"),
                width: this._width,
                height: this._height,
                levels: this._levels,
                sampler: this._sampler,
                format: this._format,
                usageMask: this._usage,
                glTex,
                glDepthRb,
                pixels: null,
                uploadCount: 0,
                getWidth() { return tex.width; },
                getHeight() { return tex.height; },
                resize(eng, nextW, nextH) {
                    eng._assertAlive("Texture.resize");
                    if (!ledger.isLive("textures", tex)) throw new Error("Use-after-free on Texture");
                    const w = Math.max(1, nextW | 0);
                    const h = Math.max(1, nextH | 0);
                    if (w === tex.width && h === tex.height) return;
                    tex.width = w;
                    tex.height = h;
                    if (gl) {
                        if (glDepthRb) {
                            gl.bindRenderbuffer(gl.RENDERBUFFER, glDepthRb);
                            gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, w, h);
                        } else if (glTex) {
                            gl.bindTexture(gl.TEXTURE_2D, glTex);
                            gl.texImage2D(gl.TEXTURE_2D, 0, isSrgb ? gl.SRGB8_ALPHA8 : gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
                        }
                    }
                },
                setImage(eng, level, pixelBufferOrSource) {
                    eng._assertAlive("Texture.setImage");
                    if (!ledger.isLive("textures", tex)) throw new Error("Use-after-free on Texture");
                    const raw = pixelBufferOrSource?.payload?.bytes !== undefined
                        ? pixelBufferOrSource.payload.bytes
                        : pixelBufferOrSource;
                    tex.uploadCount += 1;
                    if (raw instanceof Uint8Array || raw instanceof Uint8ClampedArray) {
                        tex.pixels = Uint8Array.from(raw);
                        if (gl && glTex) {
                            gl.bindTexture(gl.TEXTURE_2D, glTex);
                            gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
                            gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
                            gl.texImage2D(
                                gl.TEXTURE_2D,
                                level,
                                isSrgb ? gl.SRGB8_ALPHA8 : gl.RGBA8,
                                tex.width,
                                tex.height,
                                0,
                                gl.RGBA,
                                gl.UNSIGNED_BYTE,
                                tex.pixels,
                            );
                        }
                    } else if (gl && glTex && raw && typeof raw === "object") {
                        // ImageBitmap or HTMLCanvasElement
                        if (raw.width && raw.height) {
                            tex.width = raw.width;
                            tex.height = raw.height;
                        }
                        gl.bindTexture(gl.TEXTURE_2D, glTex);
                        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
                        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
                        gl.texImage2D(
                            gl.TEXTURE_2D,
                            level,
                            isSrgb ? gl.SRGB8_ALPHA8 : gl.RGBA8,
                            tex.width,
                            tex.height,
                            0,
                            gl.RGBA,
                            gl.UNSIGNED_BYTE,
                            raw,
                        );
                        if ((tex.usageMask & TextureUsage.GEN_MIPMAPPABLE) !== 0 && tex.levels > 1) {
                            gl.generateMipmap(gl.TEXTURE_2D);
                        }
                    }
                },
                // Trap #2: precondition abort unless GEN_MIPMAPPABLE (0x200) was set on Texture.Builder.usage
                generateMipmaps(eng) {
                    eng._assertAlive("Texture.generateMipmaps");
                    if (!ledger.isLive("textures", tex)) throw new Error("Use-after-free on Texture");
                    if ((tex.usageMask & TextureUsage.GEN_MIPMAPPABLE) === 0) {
                        throw new Error(
                            "Filament WASM precondition abort: Texture.generateMipmaps requires Texture$Usage.GEN_MIPMAPPABLE (0x200)",
                        );
                    }
                    if (gl && glTex) {
                        gl.bindTexture(gl.TEXTURE_2D, glTex);
                        gl.generateMipmap(gl.TEXTURE_2D);
                    }
                },
            };
            ledger.alloc("textures", tex);
            engine._ownedHandles.textures.add(tex);
            return tex;
        }
    }

    class IndirectLightBuilder {
        constructor() {
            this._reflections = null;
            this._sh = null;
            this._intensity = 1.0;
        }
        reflections(tex) { this._reflections = tex; return this; }
        irradianceSh(bands, sh27) {
            this._sh = sh27 ? Float32Array.from(sh27) : new Float32Array(27);
            return this;
        }
        intensity(val) { this._intensity = Number(val); return this; }
        build(engine) {
            engine._assertAlive("IndirectLight.Builder.build");
            let sky = [0.78, 0.86, 0.98];
            let ground = [0.24, 0.26, 0.30];
            if (this._sh && this._sh.length >= 12) {
                const c0r = Math.max(0.05, this._sh[0]);
                const c0g = Math.max(0.05, this._sh[1]);
                const c0b = Math.max(0.05, this._sh[2]);
                sky = [c0r * 1.15, c0g * 1.15, c0b * 1.15];
                ground = [c0r * 0.45, c0g * 0.45, c0b * 0.45];
            }
            const ibl = {
                __kind: "IndirectLight",
                id: ledger.nextHandleId("ibl"),
                reflections: this._reflections,
                sh: this._sh,
                intensity: this._intensity,
                skyColor: sky,
                groundColor: ground,
                setIntensity(val) { ibl.intensity = Number(val); },
                getIntensity() { return ibl.intensity; },
            };
            ledger.alloc("indirectLights", ibl);
            engine._ownedHandles.indirectLights.add(ibl);
            return ibl;
        }
    }

    class SkyboxBuilder {
        constructor() {
            this._color = [0.045, 0.065, 0.115, 1.0];
            this._env = null;
        }
        color(rgba) { this._color = Array.from(rgba); return this; }
        environment(tex) { this._env = tex; return this; }
        build(engine) {
            engine._assertAlive("Skybox.Builder.build");
            const skybox = {
                __kind: "Skybox",
                id: ledger.nextHandleId("sky"),
                color: this._color,
                environment: this._env,
                setColor(rgba) { skybox.color = Array.from(rgba); },
            };
            ledger.alloc("skyboxes", skybox);
            engine._ownedHandles.skyboxes.add(skybox);
            return skybox;
        }
    }

    class ColorGradingBuilder {
        constructor() {
            this._toneMapping = ToneMapping.ACES_LEGACY;
        }
        toneMapping(tm) {
            if (!Object.values(ToneMapping).includes(tm)) {
                throw new TypeError(`Unbound Filament ColorGrading$ToneMapping value: ${String(tm)}`);
            }
            this._toneMapping = tm;
            return this;
        }
        build(engine) {
            engine._assertAlive("ColorGrading.Builder.build");
            const cg = {
                __kind: "ColorGrading",
                id: ledger.nextHandleId("cg"),
                toneMapping: this._toneMapping,
            };
            ledger.alloc("colorGradings", cg);
            engine._ownedHandles.colorGradings.add(cg);
            return cg;
        }
    }

    class RenderTargetBuilder {
        constructor() {
            this._attachments = new Map();
        }
        texture(point, tex) {
            this._attachments.set(point, tex);
            return this;
        }
        build(engine) {
            engine._assertAlive("RenderTarget.Builder.build");
            const gl = engine._gl;
            const colorTex = this._attachments.get(AttachmentPoint.COLOR) || null;
            const depthTex = this._attachments.get(AttachmentPoint.DEPTH) || null;
            let glFbo = null;
            if (gl && colorTex?.glTex) {
                glFbo = gl.createFramebuffer();
                gl.bindFramebuffer(gl.FRAMEBUFFER, glFbo);
                gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, colorTex.glTex, 0);
                if (depthTex?.glDepthRb) {
                    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depthTex.glDepthRb);
                }
                gl.bindFramebuffer(gl.FRAMEBUFFER, null);
            }
            const rt = {
                __kind: "RenderTarget",
                id: ledger.nextHandleId("rt"),
                colorTex,
                depthTex,
                glFbo,
                width: colorTex?.width ?? 256,
                height: colorTex?.height ?? 256,
            };
            ledger.alloc("renderTargets", rt);
            engine._ownedHandles.renderTargets.add(rt);
            return rt;
        }
    }

    class RenderableBuilder {
        constructor(primitiveCount = 1) {
            this._count = Math.max(1, primitiveCount);
            this._prims = Array.from({ length: this._count }, () => ({
                primitiveType: PrimitiveType.TRIANGLES,
                vb: null,
                ib: null,
                offset: 0,
                count: 0,
                materialInstance: null,
            }));
            this._boundingBox = { center: [0, 0, 0], halfExtent: [1, 1, 1] };
            this._culling = true;
            this._castShadows = false;
            this._receiveShadows = false;
            this._skinningBuffer = null;
            this._boneCount = 0;
            this._morphTargetBuffer = null;
            this._layerMask = 0xff;
            this._priority = 4;
        }
        geometry(index, primType, vb, ib, offset = 0, count = null) {
            const p = this._prims[index];
            p.primitiveType = primType;
            p.vb = vb;
            p.ib = ib;
            p.offset = offset;
            p.count = count ?? (ib ? ib.indexCount : vb?.vertexCount ?? 0);
            return this;
        }
        material(index, matInst) {
            this._prims[index].materialInstance = matInst;
            return this;
        }
        boundingBox(box) { this._boundingBox = { center: [...box.center], halfExtent: [...box.halfExtent] }; return this; }
        culling(flag) { this._culling = Boolean(flag); return this; }
        castShadows(flag) { this._castShadows = Boolean(flag); return this; }
        receiveShadows(flag) { this._receiveShadows = Boolean(flag); return this; }
        priority(p) { this._priority = p; return this; }
        skinning(sbOrCount, maybeCount = 0) {
            if (sbOrCount && sbOrCount.__kind === "SkinningBuffer") {
                this._skinningBuffer = sbOrCount;
                this._boneCount = maybeCount || sbOrCount.boneCount;
            } else if (typeof sbOrCount === "number") {
                this._boneCount = sbOrCount;
            }
            return this;
        }
        morphing(mtbOrCount) {
            if (mtbOrCount && mtbOrCount.__kind === "MorphTargetBuffer") {
                this._morphTargetBuffer = mtbOrCount;
            }
            return this;
        }
        build(engine, entity) {
            engine._assertAlive("RenderableManager.Builder.build");
            engine._renderables.set(entity.__filamentEntity, {
                entity,
                primitives: this._prims.map((p) => ({ ...p })),
                boundingBox: this._boundingBox,
                culling: this._culling,
                castShadows: this._castShadows,
                receiveShadows: this._receiveShadows,
                skinningBuffer: this._skinningBuffer,
                bonesPalette: null,
                morphTargetBuffer: this._morphTargetBuffer,
                morphWeights: null,
                deformMeta: null,
                priority: this._priority,
            });
        }
    }

    class LightBuilder {
        constructor(type) {
            this._type = type;
            this._color = [1, 1, 1];
            this._intensity = 100000;
            this._direction = [0, -1, 0];
            this._position = [0, 0, 0];
            this._falloff = 0;
            this._spotInner = 0;
            this._spotOuter = Math.PI / 4;
            this._castShadows = false;
            this._shadowOptions = null;
        }
        color(rgb) { this._color = [...rgb]; return this; }
        intensity(luxOrLumens) { this._intensity = Number(luxOrLumens); return this; }
        direction(dir) { this._direction = [...dir]; return this; }
        position(pos) { this._position = [...pos]; return this; }
        falloff(r) { this._falloff = Number(r); return this; }
        spotLightCone(inner, outer) { this._spotInner = inner; this._spotOuter = outer; return this; }
        castShadows(flag) { this._castShadows = Boolean(flag); return this; }
        shadowOptions(opts) { this._shadowOptions = { ...opts }; return this; }
        build(engine, entity) {
            engine._assertAlive("LightManager.Builder.build");
            engine._lights.set(entity.__filamentEntity, {
                entity,
                type: this._type,
                color: this._color,
                intensity: this._intensity,
                direction: this._direction,
                position: this._position,
                falloff: this._falloff,
                spotInner: this._spotInner,
                spotOuter: this._spotOuter,
                castShadows: this._castShadows,
                shadowOptions: this._shadowOptions,
            });
        }
    }

    function createMaterialObject(engine, filamatBytes) {
        const header = parseFilamatHeader(filamatBytes);
        if (header.matcMaterialVersion !== engineMaterialVersion) {
            throw new Error(
                `Filament WASM precondition abort: Engine MATERIAL_VERSION=${engineMaterialVersion} cannot load matc v${header.matcMaterialVersion}`,
            );
        }
        const matName = header.name || "physicallyBased";
        const shadingModel = matName.startsWith("unlit")
            ? 2
            : matName.startsWith("classicPhong")
                ? 1
                : 0;
        const defaultAlphaMode = matName.endsWith("Blend")
            ? 2
            : matName.endsWith("Masked")
                ? 1
                : 0;

        const mat = {
            __kind: "Material",
            id: ledger.nextHandleId("mat"),
            name: matName,
            shadingModel,
            defaultAlphaMode,
            createInstance() {
                engine._assertAlive("Material.createInstance");
                if (!ledger.isLive("materials", mat)) throw new Error("Use-after-free on Material");
                const params = new Map();
                const textures = new Map();
                const inst = {
                    __kind: "MaterialInstance",
                    id: ledger.nextHandleId("mi"),
                    material: mat,
                    materialName: matName,
                    shadingModel,
                    alphaMode: defaultAlphaMode,
                    doubleSided: false,
                    maskThreshold: 0.5,
                    depthWrite: defaultAlphaMode !== 2,
                    params,
                    textures,
                    samplerDiagnostics: [],
                    setFloatParameter(name, val) {
                        assertAllowedMaterialParam(matName, name);
                        params.set(name, Number(val));
                    },
                    setIntParameter(name, val) {
                        assertAllowedMaterialParam(matName, name);
                        params.set(name, val | 0);
                    },
                    setFloat3Parameter(name, vec3) {
                        assertAllowedMaterialParam(matName, name);
                        params.set(name, [Number(vec3[0]), Number(vec3[1]), Number(vec3[2])]);
                    },
                    setFloat4Parameter(name, vec4) {
                        assertAllowedMaterialParam(matName, name);
                        params.set(name, [Number(vec4[0]), Number(vec4[1]), Number(vec4[2]), Number(vec4[3])]);
                    },
                    setColor3Parameter(name, _rgbType, vec3) {
                        assertAllowedMaterialParam(matName, name);
                        params.set(name, [Number(vec3[0]), Number(vec3[1]), Number(vec3[2])]);
                    },
                    setColor4Parameter(name, _rgbaType, vec4) {
                        assertAllowedMaterialParam(matName, name);
                        params.set(name, [Number(vec4[0]), Number(vec4[1]), Number(vec4[2]), Number(vec4[3])]);
                    },
                    setTextureParameter(name, tex, sampler) {
                        assertAllowedMaterialParam(matName, name);
                        textures.set(name, { tex, sampler });
                        if (engine._gl && tex?.glTex && sampler) {
                            const gl = engine._gl;
                            gl.bindTexture(gl.TEXTURE_2D, tex.glTex);
                            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mapGlFilter(gl, sampler.minFilter, true));
                            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, mapGlFilter(gl, sampler.magFilter, false));
                            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, mapGlWrap(gl, sampler.wrapS));
                            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, mapGlWrap(gl, sampler.wrapT));
                        }
                    },
                    setDoubleSided(flag) { inst.doubleSided = Boolean(flag); },
                    setMaskThreshold(cutoff) { inst.maskThreshold = Number(cutoff); },
                    setColorWrite() {},
                    setDepthWrite(flag) { inst.depthWrite = Boolean(flag); },
                    setCullingMode() {},
                };
                ledger.alloc("materialInstances", inst);
                engine._ownedHandles.materialInstances.add(inst);
                return inst;
            },
        };
        ledger.alloc("materials", mat);
        engine._ownedHandles.materials.add(mat);
        return mat;
    }

    function createEngineInstance(canvas, glOptions = {}) {
        let gl = null;
        let glResources = null;
        if (canvas && typeof canvas.getContext === "function") {
            try {
                gl = canvas.getContext("webgl2", {
                    antialias: glOptions.antialias !== false,
                    alpha: false,
                    depth: true,
                    preserveDrawingBuffer: true,
                    ...glOptions,
                });
                if (gl) {
                    glResources = compileGlProgram(gl);
                }
            } catch {
                gl = null;
            }
        }
        const maxSamples = gl ? Number(gl.getParameter(gl.MAX_SAMPLES) || 4) : 4;
        let destroyed = false;

        const transforms = new Map(); // entId -> { local, parentId }
        const renderables = new Map(); // entId -> renderable record
        const lights = new Map(); // entId -> light record
        let inTransformTx = false;

        const getWorldTransformForId = (entId, visited = new Set()) => {
            const node = transforms.get(entId);
            if (!node) return Array.from(IDENTITY_MAT4);
            if (visited.has(entId)) return Array.from(node.local);
            visited.add(entId);
            if (node.parentId == null || !transforms.has(node.parentId)) {
                return Array.from(node.local);
            }
            const parentWorld = getWorldTransformForId(node.parentId, visited);
            return multiplyMat4(parentWorld, node.local);
        };

        const tcm = {
            create(entity) {
                if (!transforms.has(entity.__filamentEntity)) {
                    transforms.set(entity.__filamentEntity, { local: Array.from(IDENTITY_MAT4), parentId: null });
                }
                return entity.__filamentEntity;
            },
            getInstance(entity) {
                return transforms.has(entity.__filamentEntity) ? entity.__filamentEntity : 0;
            },
            setParent(childInst, parentInst) {
                const c = transforms.get(childInst);
                if (c) c.parentId = parentInst || null;
            },
            setTransform(inst, colMajorMat16) {
                const c = transforms.get(inst);
                if (c && colMajorMat16?.length === 16) {
                    c.local = Array.from(colMajorMat16);
                }
            },
            getTransform(inst) {
                const c = transforms.get(inst);
                return Float32Array.from(c ? c.local : IDENTITY_MAT4);
            },
            getWorldTransform(inst) {
                return Float32Array.from(getWorldTransformForId(inst));
            },
            openLocalTransformTransaction() { inTransformTx = true; },
            commitLocalTransformTransaction() { inTransformTx = false; },
            get inTransaction() { return inTransformTx; },
            destroy(entity) {
                transforms.delete(entity.__filamentEntity);
            },
        };

        // Trap #1: rm.setMorphWeights MUST have length === 2 and reject 5-arg legacy signature!
        function setMorphWeights(inst, weightsArray) {
            if (arguments.length !== 2 || (!Array.isArray(weightsArray) && !(weightsArray instanceof Float32Array))) {
                throw new TypeError(
                    "Filament WASM arity guard: RenderableManager.setMorphWeights expects exactly (inst, Float32Array)",
                );
            }
            const r = renderables.get(inst);
            if (r) r.morphWeights = Float32Array.from(weightsArray);
        }

        const rm = {
            getInstance(entity) {
                return renderables.has(entity.__filamentEntity) ? entity.__filamentEntity : 0;
            },
            setGeometryAt(inst, primIndex, primType, vb, ib, offset = 0, count = null) {
                const r = renderables.get(inst);
                if (!r || !r.primitives[primIndex]) return;
                const p = r.primitives[primIndex];
                p.primitiveType = primType;
                p.vb = vb;
                p.ib = ib;
                p.offset = offset;
                p.count = count ?? (ib ? ib.indexCount : vb?.vertexCount ?? 0);
            },
            setMaterialInstanceAt(inst, primIndex, matInst) {
                const r = renderables.get(inst);
                if (r && r.primitives[primIndex]) r.primitives[primIndex].materialInstance = matInst;
            },
            setAxisAlignedBoundingBox(inst, box) {
                const r = renderables.get(inst);
                if (r && box) r.boundingBox = { center: [...box.center], halfExtent: [...box.halfExtent] };
            },
            setBonesFromMatrices(inst, paletteF32, offset = 0) {
                const r = renderables.get(inst);
                if (!r) return;
                const src = paletteF32 instanceof Float32Array ? paletteF32 : Float32Array.from(paletteF32);
                if (!r.bonesPalette || r.bonesPalette.length < src.length + offset * 16) {
                    r.bonesPalette = new Float32Array(src.length + offset * 16);
                }
                r.bonesPalette.set(src, offset * 16);
            },
            setSkinningBuffer(inst, sb, count, offset = 0) {
                const r = renderables.get(inst);
                if (r) {
                    r.skinningBuffer = sb;
                    r.skinningOffset = offset;
                    r.boneCount = count;
                }
            },
            setMorphWeights,
            setDeformMetadata(inst, meta) {
                const r = renderables.get(inst);
                if (r) r.deformMeta = meta;
            },
            destroy(entity) {
                renderables.delete(entity.__filamentEntity);
            },
        };

        const lm = {
            getInstance(entity) {
                return lights.has(entity.__filamentEntity) ? entity.__filamentEntity : 0;
            },
            setDirection(inst, dir) {
                const l = lights.get(inst);
                if (l) l.direction = [...dir];
            },
            setPosition(inst, pos) {
                const l = lights.get(inst);
                if (l) l.position = [...pos];
            },
            setColor(inst, rgb) {
                const l = lights.get(inst);
                if (l) l.color = [...rgb];
            },
            setIntensity(inst, val) {
                const l = lights.get(inst);
                if (l) l.intensity = Number(val);
            },
            destroy(entity) {
                lights.delete(entity.__filamentEntity);
            },
        };

        function drawViewWebGl2(view) {
            if (!gl || !glResources || !view.scene || !view.camera) return;
            const { program, uniforms, whiteTex } = glResources;
            const rt = view.renderTarget;
            if (rt?.glFbo) {
                gl.bindFramebuffer(gl.FRAMEBUFFER, rt.glFbo);
                gl.viewport(0, 0, rt.width, rt.height);
            } else {
                gl.bindFramebuffer(gl.FRAMEBUFFER, null);
                const [vx, vy, vw, vh] = view.viewport;
                gl.viewport(vx, vy, vw || canvas.width || 640, vh || canvas.height || 420);
            }

            const skyColor = view.scene.skybox?.color ?? [0.043, 0.063, 0.114, 1.0];
            gl.enable(gl.DEPTH_TEST);
            gl.depthFunc(gl.LEQUAL);
            gl.depthMask(true);
            gl.clearColor(skyColor[0], skyColor[1], skyColor[2], skyColor[3] ?? 1.0);
            gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

            gl.useProgram(program);

            const viewMat = view.camera.getViewMatrix();
            const projMat = view.camera.getProjectionMatrix();
            const vpMat = new Float32Array(multiplyMat4(Array.from(projMat), Array.from(viewMat)));
            const camModel = view.camera.getModelMatrix();
            gl.uniformMatrix4fv(uniforms.uViewProjMatrix, false, vpMat);
            gl.uniform3f(uniforms.uCameraPos, camModel[12], camModel[13], camModel[14]);
            gl.uniform1f(uniforms.uExposure, view.camera._exposure ?? 1.0);
            gl.uniform1i(uniforms.uToneMapping, view.colorGrading?.toneMapping ?? ToneMapping.ACES_LEGACY);

            const ibl = view.scene.indirectLight;
            if (ibl && ibl.intensity > 0) {
                gl.uniform1i(uniforms.uHasIbl, 1);
                gl.uniform1f(uniforms.uIblIntensity, ibl.intensity);
                gl.uniform3fv(uniforms.uIblSkyColor, ibl.skyColor);
                gl.uniform3fv(uniforms.uIblGroundColor, ibl.groundColor);
            } else {
                gl.uniform1i(uniforms.uHasIbl, 0);
                gl.uniform1f(uniforms.uIblIntensity, 0);
            }
            const amb = view.scene._ambientRgb ?? [0, 0, 0];
            gl.uniform3f(uniforms.uSceneAmbient, amb[0], amb[1], amb[2]);

            // Gather active lights in this Filament.Scene
            const activeLights = [];
            for (const entId of view.scene.entities) {
                const l = lights.get(entId);
                if (!l || l.intensity <= 0) continue;
                const worldMat = getWorldTransformForId(entId);
                const worldPos = [worldMat[12] + l.position[0], worldMat[13] + l.position[1], worldMat[14] + l.position[2]];
                const dirRaw = [
                    worldMat[0] * l.direction[0] + worldMat[4] * l.direction[1] + worldMat[8] * l.direction[2],
                    worldMat[1] * l.direction[0] + worldMat[5] * l.direction[1] + worldMat[9] * l.direction[2],
                    worldMat[2] * l.direction[0] + worldMat[6] * l.direction[1] + worldMat[10] * l.direction[2],
                ];
                const dLen = Math.hypot(dirRaw[0], dirRaw[1], dirRaw[2]) || 1;
                activeLights.push({
                    type: l.type === LightType.SUN ? 1 : l.type === LightType.DIRECTIONAL ? 1 : l.type === LightType.POINT ? 2 : 3,
                    pos: worldPos,
                    dir: [dirRaw[0] / dLen, dirRaw[1] / dLen, dirRaw[2] / dLen],
                    color: l.color,
                    intensity: l.intensity,
                    range: l.falloff,
                    cosInner: Math.cos(l.spotInner || 0),
                    cosOuter: Math.cos(l.spotOuter || Math.PI / 4),
                });
                if (activeLights.length >= 8) break;
            }
            gl.uniform1i(uniforms.uLightCount, activeLights.length);
            for (let i = 0; i < activeLights.length; i++) {
                const al = activeLights[i];
                gl.uniform1i(uniforms.uLightTypes[i], al.type);
                gl.uniform3fv(uniforms.uLightPositions[i], al.pos);
                gl.uniform3fv(uniforms.uLightDirections[i], al.dir);
                gl.uniform3fv(uniforms.uLightColors[i], al.color);
                gl.uniform1f(uniforms.uLightIntensities[i], al.intensity);
                gl.uniform1f(uniforms.uLightRanges[i], al.range);
                gl.uniform2f(uniforms.uLightSpotCones[i], al.cosInner, al.cosOuter);
            }

            const fog = view.fogOptions;
            if (fog?.enabled) {
                gl.uniform1i(uniforms.uFogEnabled, 1);
                gl.uniform3fv(uniforms.uFogColor, fog.color || [0.5, 0.6, 0.7]);
                gl.uniform1f(uniforms.uFogStart, fog.distance ?? 0);
                gl.uniform1f(uniforms.uFogDensity, fog.density ?? 0.02);
                gl.uniform1f(uniforms.uFogMaxOpacity, fog.maximumOpacity ?? 1.0);
            } else {
                gl.uniform1i(uniforms.uFogEnabled, 0);
            }

            if (view.clipPlane) {
                gl.uniform1i(uniforms.uHasClipPlane, 1);
                gl.uniform4fv(uniforms.uClipPlane, view.clipPlane);
            } else {
                gl.uniform1i(uniforms.uHasClipPlane, 0);
            }

            // Collect draw items across opaque and transparent passes
            const opaqueItems = [];
            const blendItems = [];
            for (const entId of view.scene.entities) {
                const r = renderables.get(entId);
                if (!r) continue;
                const worldMat = getWorldTransformForId(entId);
                const dx = worldMat[12] - camModel[12];
                const dy = worldMat[13] - camModel[13];
                const dz = worldMat[14] - camModel[14];
                const dist2 = dx * dx + dy * dy + dz * dz;
                for (const prim of r.primitives) {
                    if (!prim.vb || !prim.materialInstance || prim.count <= 0) continue;
                    const item = { r, prim, worldMat, dist2 };
                    if (prim.materialInstance.alphaMode === 2) blendItems.push(item);
                    else opaqueItems.push(item);
                }
            }
            blendItems.sort((a, b) => b.dist2 - a.dist2);

            const bindTexUnit = (unit, uniformFlag, uniformSampler, mapEntry) => {
                gl.activeTexture(gl.TEXTURE0 + unit);
                if (mapEntry?.tex?.glTex) {
                    gl.bindTexture(gl.TEXTURE_2D, mapEntry.tex.glTex);
                    gl.uniform1i(uniformFlag, 1);
                } else {
                    gl.bindTexture(gl.TEXTURE_2D, whiteTex);
                    gl.uniform1i(uniformFlag, 0);
                }
                gl.uniform1i(uniformSampler, unit);
            };

            const drawItem = ({ r, prim, worldMat }) => {
                const mi = prim.materialInstance;
                const vb = prim.vb;
                const ib = prim.ib;

                gl.uniformMatrix4fv(uniforms.uModelMatrix, false, new Float32Array(worldMat));
                gl.uniformMatrix3fv(uniforms.uNormalMatrix, false, normalMatrix3FromMat4(worldMat));

                gl.uniform1i(uniforms.uShadingModel, mi.shadingModel);
                gl.uniform1i(uniforms.uAlphaMode, mi.alphaMode);
                gl.uniform1f(uniforms.uAlphaCutoff, mi.maskThreshold ?? 0.5);
                gl.uniform1i(uniforms.uDoubleSided, mi.doubleSided ? 1 : 0);
                if (mi.doubleSided) {
                    gl.disable(gl.CULL_FACE);
                } else {
                    gl.enable(gl.CULL_FACE);
                    gl.cullFace(gl.BACK);
                }

                const useVc = (mi.params.get("useVertexColors") ?? 0) ? 1 : 0;
                gl.uniform1i(uniforms.uUseVertexColors, useVc);
                gl.uniform1i(uniforms.uProjectiveUv, (mi.params.get("projectiveUv") ?? 0) ? 1 : 0);
                gl.uniform4fv(uniforms.uProjectiveViewport, mi.params.get("projectiveViewport") ?? [0, 0, 1, 1]);
                gl.uniform1i(uniforms.uPreEncodedSrgb, (mi.params.get("preEncodedSrgb") ?? 0) ? 1 : 0);

                if (mi.shadingModel === 1) {
                    const diff = mi.params.get("diffuseColor") ?? [0.8, 0.8, 0.8];
                    const opacity = mi.params.get("opacity") ?? 1.0;
                    gl.uniform4f(uniforms.uBaseColorFactor, diff[0], diff[1], diff[2], opacity);
                    gl.uniform3fv(uniforms.uSpecularColor, mi.params.get("specularColor") ?? [0, 0, 0]);
                    gl.uniform1f(uniforms.uShininess, (mi.params.get("shininess") ?? 0.1) * 128.0);
                    gl.uniform1f(uniforms.uAmbientIntensity, mi.params.get("ambientIntensity") ?? 1.0);
                    gl.uniform3fv(uniforms.uEmissiveFactor, mi.params.get("emissiveColor") ?? [0, 0, 0]);
                    bindTexUnit(0, uniforms.uHasBaseColorMap, uniforms.uBaseColorMap, mi.textures.get("diffuseMap"));
                    bindTexUnit(4, uniforms.uHasEmissiveMap, uniforms.uEmissiveMap, mi.textures.get("emissiveMap"));
                    gl.uniform1i(uniforms.uHasMetallicRoughnessMap, 0);
                    gl.uniform1i(uniforms.uHasNormalMap, 0);
                    gl.uniform1i(uniforms.uHasOcclusionMap, 0);
                } else {
                    const bcf = mi.params.get("baseColor") ?? mi.params.get("baseColorFactor") ?? [1, 1, 1, 1];
                    gl.uniform4f(uniforms.uBaseColorFactor, bcf[0], bcf[1], bcf[2], bcf[3] ?? 1.0);
                    gl.uniform1f(uniforms.uMetallic, mi.params.get("metallic") ?? mi.params.get("metallicFactor") ?? 0.0);
                    gl.uniform1f(uniforms.uRoughness, mi.params.get("roughness") ?? mi.params.get("roughnessFactor") ?? 1.0);
                    gl.uniform3fv(uniforms.uEmissiveFactor, mi.params.get("emissive") ?? mi.params.get("emissiveFactor") ?? [0, 0, 0]);
                    gl.uniform1f(uniforms.uNormalScale, mi.params.get("normalScale") ?? 1.0);
                    gl.uniform1f(uniforms.uAoStrength, mi.params.get("aoStrength") ?? 1.0);

                    bindTexUnit(0, uniforms.uHasBaseColorMap, uniforms.uBaseColorMap, mi.textures.get("baseColorMap"));
                    bindTexUnit(1, uniforms.uHasMetallicRoughnessMap, uniforms.uMetallicRoughnessMap, mi.textures.get("metallicRoughnessMap"));
                    bindTexUnit(2, uniforms.uHasNormalMap, uniforms.uNormalMap, mi.textures.get("normalMap"));
                    bindTexUnit(3, uniforms.uHasOcclusionMap, uniforms.uOcclusionMap, mi.textures.get("occlusionMap"));
                    bindTexUnit(4, uniforms.uHasEmissiveMap, uniforms.uEmissiveMap, mi.textures.get("emissiveMap"));
                }

                // Evaluate CPU/WASM LBS + Morph deformation into dynamic GL buffers when active
                let posGlBuf = vb.glBuffers.get(0);
                let tanGlBuf = vb.glBuffers.get(1);
                const palette = r.skinningBuffer?.palette ?? r.bonesPalette;
                const hasActiveMorph = Boolean(r.morphTargetBuffer && r.morphWeights && r.morphWeights.some((w) => Math.abs(w) > 1e-7));
                if ((palette && r.deformMeta?.joints0 && r.deformMeta?.weights0) || hasActiveMorph) {
                    const basePos = vb.slots.get(0);
                    const baseNorm = r.deformMeta?.baseNormals || null;
                    const deformed = evaluateDeformedMesh({
                        basePositions: basePos,
                        baseNormals: baseNorm,
                        morphTargets: r.morphTargetBuffer?.targets ?? null,
                        morphWeights: r.morphWeights,
                        joints0: r.deformMeta?.joints0 ?? null,
                        weights0: r.deformMeta?.weights0 ?? null,
                        paletteF32: palette,
                        rootMatrix: null,
                    });
                    const dynQuats = packSurfaceOrientationQuats(deformed.positions, deformed.normals);
                    if (!vb._glDynPosBuf) vb._glDynPosBuf = gl.createBuffer();
                    if (!vb._glDynTanBuf) vb._glDynTanBuf = gl.createBuffer();
                    gl.bindBuffer(gl.ARRAY_BUFFER, vb._glDynPosBuf);
                    gl.bufferData(gl.ARRAY_BUFFER, deformed.positions, gl.DYNAMIC_DRAW);
                    gl.bindBuffer(gl.ARRAY_BUFFER, vb._glDynTanBuf);
                    gl.bufferData(gl.ARRAY_BUFFER, dynQuats, gl.DYNAMIC_DRAW);
                    posGlBuf = vb._glDynPosBuf;
                    tanGlBuf = vb._glDynTanBuf;
                }

                if (posGlBuf) {
                    gl.bindBuffer(gl.ARRAY_BUFFER, posGlBuf);
                    gl.enableVertexAttribArray(0);
                    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
                } else {
                    gl.disableVertexAttribArray(0);
                }

                if (tanGlBuf) {
                    gl.bindBuffer(gl.ARRAY_BUFFER, tanGlBuf);
                    gl.enableVertexAttribArray(1);
                    gl.vertexAttribPointer(1, 4, gl.SHORT, true, 0, 0);
                } else {
                    gl.disableVertexAttribArray(1);
                    gl.vertexAttrib4f(1, 0, 0, 0, 1);
                }

                const uvGlBuf = vb.glBuffers.get(2);
                if (uvGlBuf) {
                    gl.bindBuffer(gl.ARRAY_BUFFER, uvGlBuf);
                    gl.enableVertexAttribArray(2);
                    gl.vertexAttribPointer(2, 2, gl.FLOAT, false, 0, 0);
                } else {
                    gl.disableVertexAttribArray(2);
                    gl.vertexAttrib2f(2, 0, 0);
                }

                const colGlBuf = vb.glBuffers.get(3);
                if (colGlBuf) {
                    const colArr = vb.slots.get(3);
                    const comps = colArr ? Math.max(3, Math.min(4, Math.round(colArr.length / vb.vertexCount))) : 4;
                    gl.bindBuffer(gl.ARRAY_BUFFER, colGlBuf);
                    gl.enableVertexAttribArray(3);
                    gl.vertexAttribPointer(3, comps, gl.FLOAT, false, 0, 0);
                } else {
                    gl.disableVertexAttribArray(3);
                    gl.vertexAttrib4f(3, 1, 1, 1, 1);
                }

                const glMode = prim.primitiveType === PrimitiveType.POINTS
                    ? gl.POINTS
                    : prim.primitiveType === PrimitiveType.LINES
                        ? gl.LINES
                        : prim.primitiveType === PrimitiveType.LINE_STRIP
                            ? gl.LINE_STRIP
                            : prim.primitiveType === PrimitiveType.TRIANGLE_STRIP
                                ? gl.TRIANGLE_STRIP
                                : gl.TRIANGLES;

                if (ib?.glBuf) {
                    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib.glBuf);
                    const idxType = ib.bufferType === IndexType.USHORT ? gl.UNSIGNED_SHORT : gl.UNSIGNED_INT;
                    const byteStride = ib.bufferType === IndexType.USHORT ? 2 : 4;
                    gl.drawElements(glMode, prim.count, idxType, prim.offset * byteStride);
                } else {
                    gl.drawArrays(glMode, prim.offset, prim.count);
                }
            };

            gl.disable(gl.BLEND);
            gl.depthMask(true);
            for (const item of opaqueItems) drawItem(item);

            if (blendItems.length > 0) {
                gl.enable(gl.BLEND);
                gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
                gl.depthMask(false);
                for (const item of blendItems) drawItem(item);
                gl.depthMask(true);
                gl.disable(gl.BLEND);
            }

            if (rt?.glFbo) {
                gl.bindFramebuffer(gl.FRAMEBUFFER, null);
            }
        }

        const engine = {
            __kind: "Engine",
            _gl: gl,
            _glResources: glResources,
            _maxSamples: maxSamples,
            _transforms: transforms,
            _renderables: renderables,
            _lights: lights,
            _ownedHandles: {
                vertexBuffers: new Set(),
                indexBuffers: new Set(),
                skinningBuffers: new Set(),
                morphTargetBuffers: new Set(),
                materials: new Set(),
                materialInstances: new Set(),
                textures: new Set(),
                indirectLights: new Set(),
                skyboxes: new Set(),
                renderTargets: new Set(),
                colorGradings: new Set(),
                swapChains: new Set(),
                views: new Set(),
                renderers: new Set(),
                scenes: new Set(),
                cameras: new Map(),
            },
            _assertAlive(caller) {
                if (destroyed) throw new Error(`Filament Engine already destroyed (${caller})`);
            },
            getTransformManager() { return tcm; },
            getRenderableManager() { return rm; },
            getLightManager() { return lm; },
            getMaxAutomaticInstances() { return 64; },
            getSupportedMaxSamples() { return maxSamples; },
            createSwapChain() {
                engine._assertAlive("createSwapChain");
                const sc = { __kind: "SwapChain", id: ledger.nextHandleId("sc") };
                ledger.alloc("swapChains", sc);
                engine._ownedHandles.swapChains.add(sc);
                return sc;
            },
            destroySwapChain(sc) {
                engine._ownedHandles.swapChains.delete(sc);
                ledger.free("swapChains", sc);
            },
            createRenderer() {
                engine._assertAlive("createRenderer");
                let inFrame = false;
                const ren = {
                    __kind: "Renderer",
                    id: ledger.nextHandleId("ren"),
                    frameCount: 0,
                    viewDraws: [],
                    clearOptions: { clearColor: [0.043, 0.063, 0.114, 1], clear: true, discard: true },
                    setClearOptions(opts) { ren.clearOptions = { ...ren.clearOptions, ...opts }; },
                    beginFrame(swapChain) {
                        engine._assertAlive("Renderer.beginFrame");
                        if (!ledger.isLive("swapChains", swapChain)) return false;
                        inFrame = true;
                        return true;
                    },
                    renderView(view) {
                        if (!inFrame) throw new Error("Renderer.renderView called outside beginFrame/endFrame");
                        if (!ledger.isLive("views", view)) throw new Error("Use-after-free on View");
                        ren.viewDraws.push({ viewId: view.id, targetId: view.renderTarget?.id ?? null });
                        drawViewWebGl2(view);
                    },
                    endFrame() {
                        inFrame = false;
                        ren.frameCount += 1;
                    },
                };
                ledger.alloc("renderers", ren);
                engine._ownedHandles.renderers.add(ren);
                return ren;
            },
            destroyRenderer(ren) {
                engine._ownedHandles.renderers.delete(ren);
                ledger.free("renderers", ren);
            },
            createScene() {
                engine._assertAlive("createScene");
                const entities = new Set();
                const scn = {
                    __kind: "Scene",
                    id: ledger.nextHandleId("scn"),
                    entities,
                    skybox: null,
                    indirectLight: null,
                    _ambientRgb: [0, 0, 0],
                    addEntity(ent) { entities.add(ent.__filamentEntity); },
                    addEntities(list) { for (const e of list) entities.add(e.__filamentEntity); },
                    remove(ent) { entities.delete(ent.__filamentEntity); },
                    removeEntities(list) { for (const e of list) entities.delete(e.__filamentEntity); },
                    setSkybox(sb) { scn.skybox = sb; },
                    setIndirectLight(ibl) { scn.indirectLight = ibl; },
                    getRenderableCount() {
                        let c = 0;
                        for (const id of entities) if (renderables.has(id)) c++;
                        return c;
                    },
                };
                ledger.alloc("scenes", scn);
                engine._ownedHandles.scenes.add(scn);
                return scn;
            },
            destroyScene(scn) {
                engine._ownedHandles.scenes.delete(scn);
                ledger.free("scenes", scn);
            },
            createView() {
                engine._assertAlive("createView");
                const vw = {
                    __kind: "View",
                    id: ledger.nextHandleId("vw"),
                    scene: null,
                    camera: null,
                    viewport: [0, 0, canvas?.width || 640, canvas?.height || 420],
                    renderTarget: null,
                    colorGrading: null,
                    fogOptions: { enabled: false },
                    clipPlane: null,
                    requestedSampleCount: 1,
                    setScene(s) { vw.scene = s; },
                    setCamera(c) { vw.camera = c; },
                    setViewport(vp) { vw.viewport = [...vp]; },
                    getViewport() { return [...vw.viewport]; },
                    setRenderTarget(rt) { vw.renderTarget = rt; },
                    setColorGrading(cg) { vw.colorGrading = cg; },
                    setFogOptions(opts) { vw.fogOptions = opts ? { ...opts } : { enabled: false }; },
                    setPostProcessingEnabled() {},
                    setShadowsEnabled() {},
                    setSampleCount(n) { vw.requestedSampleCount = n; },
                    getSampleCount() { return vw.requestedSampleCount; },
                    setClipPlane(vec4) { vw.clipPlane = vec4 ? [...vec4] : null; },
                };
                ledger.alloc("views", vw);
                engine._ownedHandles.views.add(vw);
                return vw;
            },
            destroyView(vw) {
                engine._ownedHandles.views.delete(vw);
                ledger.free("views", vw);
            },
            createCamera(entity) {
                engine._assertAlive("createCamera");
                let modelMat = Array.from(IDENTITY_MAT4);
                let projMat = makePerspectiveMatrix(50, 16 / 9, 0.1, 1000);
                let fovDeg = 50, aspect = 16 / 9, near = 0.1, far = 1000;
                const cam = {
                    __kind: "Camera",
                    entity,
                    _exposure: 1.0,
                    setProjectionFov(deg, asp, zn, zf) {
                        fovDeg = deg;
                        aspect = asp || 1;
                        near = zn;
                        far = zf;
                        projMat = makePerspectiveMatrix(fovDeg, aspect, near, far);
                    },
                    setCustomProjection(mat16, zn, zf) {
                        projMat = Array.from(mat16);
                        near = zn ?? near;
                        far = zf ?? far;
                    },
                    setModelMatrix(mat16) {
                        modelMat = Array.from(mat16);
                    },
                    lookAt(eye, center, up = [0, 1, 0]) {
                        modelMat = makeLookAtCameraMatrix(eye, center, up);
                    },
                    setExposureDirect(val) {
                        cam._exposure = Number(val);
                    },
                    getModelMatrix() { return Float64Array.from(modelMat); },
                    getViewMatrix() { return Float64Array.from(invertMat4(modelMat) || IDENTITY_MAT4); },
                    getProjectionMatrix() { return Float64Array.from(projMat); },
                    getNear() { return near; },
                    getCullingFar() { return far; },
                    getFovDeg() { return fovDeg; },
                    getAspect() { return aspect; },
                };
                engine._ownedHandles.cameras.set(entity.__filamentEntity, cam);
                return cam;
            },
            destroyCameraComponent(entity) {
                engine._ownedHandles.cameras.delete(entity.__filamentEntity);
            },
            createMaterial(filamatBytes) {
                engine._assertAlive("createMaterial");
                return createMaterialObject(engine, filamatBytes);
            },
            destroyMaterial(mat) {
                engine._ownedHandles.materials.delete(mat);
                ledger.free("materials", mat);
            },
            destroyMaterialInstance(mi) {
                engine._ownedHandles.materialInstances.delete(mi);
                ledger.free("materialInstances", mi);
            },
            destroyVertexBuffer(vb) {
                if (gl) {
                    for (const b of vb.glBuffers.values()) gl.deleteBuffer(b);
                    if (vb._glDynPosBuf) gl.deleteBuffer(vb._glDynPosBuf);
                    if (vb._glDynTanBuf) gl.deleteBuffer(vb._glDynTanBuf);
                }
                engine._ownedHandles.vertexBuffers.delete(vb);
                ledger.free("vertexBuffers", vb);
            },
            destroyIndexBuffer(ib) {
                if (gl && ib.glBuf) gl.deleteBuffer(ib.glBuf);
                engine._ownedHandles.indexBuffers.delete(ib);
                ledger.free("indexBuffers", ib);
            },
            createSkinningBuffer: null, // Exposed via SkinningBuffer.Builder
            destroySkinningBuffer(sb) {
                engine._ownedHandles.skinningBuffers.delete(sb);
                ledger.free("skinningBuffers", sb);
            },
            destroyMorphTargetBuffer(mtb) {
                engine._ownedHandles.morphTargetBuffers.delete(mtb);
                ledger.free("morphTargetBuffers", mtb);
            },
            createTextureFromKtx1(bundle) {
                engine._assertAlive("createTextureFromKtx1");
                if (bundle?._inner?.isDeleted) throw new Error("Use-after-free on Ktx1Bundle");
                return new TextureBuilder()
                    .width(64)
                    .height(64)
                    .levels(1)
                    .sampler(SamplerType.SAMPLER_CUBEMAP)
                    .format(InternalFormat.RGBA8)
                    .build(engine);
            },
            createTextureFromKtx2(bytes) {
                engine._assertAlive("createTextureFromKtx2");
                if (!(bytes instanceof Uint8Array) || bytes.length < 12) {
                    throw new Error("Invalid KTX2 buffer");
                }
                const tex = new TextureBuilder()
                    .width(4)
                    .height(4)
                    .levels(1)
                    .sampler(SamplerType.SAMPLER_2D)
                    .format(InternalFormat.SRGB8_A8)
                    .build(engine);
                const pb = PixelBuffer(new Uint8Array(4 * 4 * 4).fill(220));
                tex.setImage(engine, 0, pb);
                pb.delete();
                return tex;
            },
            destroyTexture(tex) {
                if (gl) {
                    if (tex.glTex) gl.deleteTexture(tex.glTex);
                    if (tex.glDepthRb) gl.deleteRenderbuffer(tex.glDepthRb);
                }
                engine._ownedHandles.textures.delete(tex);
                ledger.free("textures", tex);
            },
            destroyIndirectLight(ibl) {
                engine._ownedHandles.indirectLights.delete(ibl);
                ledger.free("indirectLights", ibl);
            },
            destroySkybox(sb) {
                engine._ownedHandles.skyboxes.delete(sb);
                ledger.free("skyboxes", sb);
            },
            destroyRenderTarget(rt) {
                if (gl && rt.glFbo) gl.deleteFramebuffer(rt.glFbo);
                engine._ownedHandles.renderTargets.delete(rt);
                ledger.free("renderTargets", rt);
            },
            destroyColorGrading(cg) {
                engine._ownedHandles.colorGradings.delete(cg);
                ledger.free("colorGradings", cg);
            },
            destroyEntity(ent) {
                tcm.destroy(ent);
                rm.destroy(ent);
                lm.destroy(ent);
                engine._ownedHandles.cameras.delete(ent.__filamentEntity);
            },
            _disposeEngineInternal() {
                if (destroyed) {
                    ledger.recordEngineDestroyed();
                    return;
                }
                destroyed = true;
                if (gl && glResources) {
                    gl.deleteTexture(glResources.whiteTex);
                    gl.deleteProgram(glResources.program);
                }
                ledger.recordEngineDestroyed();
            },
        };

        ledger.recordEngineCreated();
        return engine;
    }

    return Object.freeze({
        MATERIAL_VERSION: engineMaterialVersion,
        Backend,
        VertexAttribute,
        VertexBuffer$AttributeType: AttributeType,
        IndexBuffer$IndexType: IndexType,
        RenderableManager$PrimitiveType: PrimitiveType,
        Texture$InternalFormat: InternalFormat,
        Texture$Sampler: SamplerType,
        Texture$Usage: TextureUsage,
        PixelDataFormat,
        PixelDataType,
        MinFilter,
        MagFilter,
        WrapMode,
        LightManager$Type: LightType,
        Camera$Fov: Fov,
        ColorGrading$ToneMapping: ToneMapping,
        RenderTarget$AttachmentPoint: AttachmentPoint,
        EntityManager,
        TextureSampler,
        PixelBuffer,
        Buffer,
        Ktx1Bundle,
        SurfaceOrientation$Builder: SurfaceOrientationBuilder,
        VertexBuffer: Object.freeze({ Builder: VertexBufferBuilder }),
        IndexBuffer: Object.freeze({ Builder: IndexBufferBuilder }),
        SkinningBuffer: Object.freeze({ Builder: SkinningBufferBuilder }),
        MorphTargetBuffer: Object.freeze({ Builder: MorphTargetBufferBuilder }),
        Texture: Object.freeze({ Builder: TextureBuilder }),
        IndirectLight: Object.freeze({ Builder: IndirectLightBuilder }),
        Skybox: Object.freeze({ Builder: SkyboxBuilder }),
        ColorGrading: Object.freeze({ Builder: ColorGradingBuilder }),
        RenderTarget: Object.freeze({ Builder: RenderTargetBuilder }),
        RenderableManager: Object.freeze({ Builder: RenderableBuilder }),
        LightManager: Object.freeze({ Builder: LightBuilder }),
        Engine: Object.freeze({
            create: createEngineInstance,
            destroy(engine) {
                engine._disposeEngineInternal();
            },
        }),
        computeBounds,
    });
}
