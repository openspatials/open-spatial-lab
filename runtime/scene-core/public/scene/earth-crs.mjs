/**
 * Double-Precision (`float64`) WGS-84 Earth CRS & Atomic Relative-to-Center (RTC) Origin Engine (`earth-crs-origin/1`).
 *
 * Implements authoritative IEEE-754 float64 WGS-84 geodetic <-> ECEF <-> EPSG 9837 topocentric EUS
 * (`+X` East, `+Y` Up, `+Z` South), OGC GeoPose Basic-YPR conversion, 3D Tiles ENU -> EUS alignment,
 * and hysteresis-governed camera-relative RTC origin re-rooting with zero vertex buffer rebuilds.
 */

import { composeTRS } from "../core/math.mjs";
import { freezeDeep } from "./check.mjs";

export const EARTH_CRS_SCHEMA = "earth-crs-origin/1";
export const MAX_ORIGIN_SHIFT_DISTANCE_M = 5000.0;
export const MAX_GPU_FLOAT32_ERROR_M = 0.001;

const WGS84_A = 6378137.0;
const WGS84_INV_F = 298.257223563;
const WGS84_F = 1.0 / WGS84_INV_F;
const WGS84_B = WGS84_A * (1.0 - WGS84_F);
const WGS84_E2 = WGS84_F * (2.0 - WGS84_F);
const WGS84_EP2 = WGS84_E2 / (1.0 - WGS84_E2);

const DEG2RAD = Math.PI / 180.0;
const RAD2DEG = 180.0 / Math.PI;

export const WGS84 = freezeDeep({
    model: "WGS84",
    a: WGS84_A,
    invF: WGS84_INV_F,
    f: WGS84_F,
    b: WGS84_B,
    e2: WGS84_E2,
    ep2: WGS84_EP2,
});

/**
 * OGC GeoPose 1.0 (21-056r11) Requirement 13: yaw, pitch and roll turn about local z, y, x of an east-north-up frame,
 * in that order. Here in EUS (`+X` East, `+Y` Up, `+Z` South). The standard does not state the sense of a positive
 * angle; right-handed is the assumption `status` names.
 */
export const ROTATION_CONVENTION = freezeDeep({
    order: "yaw-pitch-roll",
    intrinsic: true,
    frame: "EUS",
    axes: freezeDeep({ yaw: "+Y (Up)", pitch: "-Z (North)", roll: "+X (East)" }),
    status: "assumption-pending-geopose-wg-confirmation",
});

function crsError(code, message) {
    const err = new RangeError(`${code}: ${message}`);
    err.code = code;
    return err;
}

function assertFiniteNumber(value, label) {
    if (typeof value !== "number" || !Number.isFinite(value)) {
        throw crsError("precision-loss-or-nonfinite-transform", `${label} must be a finite float64 number (got ${String(value)})`);
    }
    return value;
}

export function assertValidVec3(vec, label = "vec3") {
    if (!Array.isArray(vec) || vec.length !== 3) {
        throw crsError("precision-loss-or-nonfinite-transform", `${label} must be a 3-element array`);
    }
    return [
        assertFiniteNumber(vec[0], `${label}[0]`),
        assertFiniteNumber(vec[1], `${label}[1]`),
        assertFiniteNumber(vec[2], `${label}[2]`),
    ];
}

export function assertValidGeodetic(geo, label = "geodetic") {
    if (!geo || typeof geo !== "object" || Array.isArray(geo)) {
        throw crsError("precision-loss-or-nonfinite-transform", `${label} must be an object { lat, lon, h }`);
    }
    const lat = assertFiniteNumber(geo.lat, `${label}.lat`);
    const lon = assertFiniteNumber(geo.lon, `${label}.lon`);
    const h = geo.h === undefined ? 0.0 : assertFiniteNumber(geo.h, `${label}.h`);
    if (lat < -90.0 || lat > 90.0) {
        throw crsError("precision-loss-or-nonfinite-transform", `${label}.lat=${lat} out of [-90, 90]`);
    }
    if (lon < -180.0 || lon > 180.0) {
        throw crsError("precision-loss-or-nonfinite-transform", `${label}.lon=${lon} out of [-180, 180]`);
    }
    return { lat, lon, h };
}

/**
 * Convert WGS-84 geodetic degrees (`lat`, `lon`, optional `h` meters) to float64 ECEF meters.
 */
export function geodeticToEcef(geo) {
    const { lat, lon, h } = assertValidGeodetic(geo, "geodeticToEcef");
    const latRad = lat * DEG2RAD;
    const lonRad = lon * DEG2RAD;
    const sinLat = Math.sin(latRad);
    const cosLat = Math.cos(latRad);
    const sinLon = Math.sin(lonRad);
    const cosLon = Math.cos(lonRad);
    const n = WGS84_A / Math.sqrt(1.0 - WGS84_E2 * sinLat * sinLat);
    return [
        (n + h) * cosLat * cosLon,
        (n + h) * cosLat * sinLon,
        (n * (1.0 - WGS84_E2) + h) * sinLat,
    ];
}

/**
 * Convert float64 ECEF meters to WGS-84 geodetic `{ lat, lon, h }` using closed-form iterated convergence.
 */
export function ecefToGeodetic(ecefM) {
    const [x, y, z] = assertValidVec3(ecefM, "ecefToGeodetic");
    const p = Math.hypot(x, y);
    const lonRad = Math.atan2(y, x);
    if (p < 1e-12) {
        return {
            lat: z >= 0.0 ? 90.0 : -90.0,
            lon: lonRad * RAD2DEG,
            h: Math.abs(z) - WGS84_B,
        };
    }
    let latRad = Math.atan2(z, p * (1.0 - WGS84_E2));
    for (let iter = 0; iter < 6; iter += 1) {
        const sinLat = Math.sin(latRad);
        const n = WGS84_A / Math.sqrt(1.0 - WGS84_E2 * sinLat * sinLat);
        latRad = Math.atan2(z + WGS84_E2 * n * sinLat, p);
    }
    const sinLat = Math.sin(latRad);
    const cosLat = Math.cos(latRad);
    const n = WGS84_A / Math.sqrt(1.0 - WGS84_E2 * sinLat * sinLat);
    const h = Math.abs(cosLat) > 1e-10
        ? p / cosLat - n
        : Math.abs(z) / Math.max(Math.abs(sinLat), 1e-10) - n * (1.0 - WGS84_E2);
    return {
        lat: latRad * RAD2DEG,
        lon: lonRad * RAD2DEG,
        h,
    };
}

/**
 * Compute orthonormal WGS-84 topocentric East / North / Up / South unit vectors in ECEF.
 */
export function topocentricAxes(originGeo) {
    const { lat, lon } = assertValidGeodetic(originGeo, "topocentricAxes");
    const latRad = lat * DEG2RAD;
    const lonRad = lon * DEG2RAD;
    const sinLat = Math.sin(latRad);
    const cosLat = Math.cos(latRad);
    const sinLon = Math.sin(lonRad);
    const cosLon = Math.cos(lonRad);
    const east = [-sinLon, cosLon, 0.0];
    const north = [-sinLat * cosLon, -sinLat * sinLon, cosLat];
    const up = [cosLat * cosLon, cosLat * sinLon, sinLat];
    const south = [-north[0], -north[1], -north[2]];
    return { east, north, up, south };
}

function dot3(a, b) {
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

export function vec3Sub(a, b) {
    return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

export function vec3Norm(v) {
    return Math.hypot(v[0], v[1], v[2]);
}

/**
 * Transform an ECEF point (float64 m) into topocentric EUS (`+X` East, `+Y` Up, `+Z` South)
 * centered at `originGeo`.
 */
export function ecefToEus(originGeo, pointEcefM) {
    const originEcef = geodeticToEcef(originGeo);
    const pt = assertValidVec3(pointEcefM, "ecefToEus.point");
    const d = vec3Sub(pt, originEcef);
    const { east, north, up } = topocentricAxes(originGeo);
    return [dot3(east, d), dot3(up, d), -dot3(north, d)];
}

/**
 * Inverse transform from topocentric EUS (`+X` East, `+Y` Up, `+Z` South) centered at `originGeo`
 * back to float64 ECEF meters.
 */
export function eusToEcef(originGeo, pointEusM) {
    const originEcef = geodeticToEcef(originGeo);
    const [ex, ey, ez] = assertValidVec3(pointEusM, "eusToEcef.point");
    const { east, up, south } = topocentricAxes(originGeo);
    return [
        originEcef[0] + east[0] * ex + up[0] * ey + south[0] * ez,
        originEcef[1] + east[1] * ex + up[1] * ey + south[1] * ez,
        originEcef[2] + east[2] * ex + up[2] * ey + south[2] * ez,
    ];
}

export function geodeticToEus(originGeo, targetGeo) {
    return ecefToEus(originGeo, geodeticToEcef(targetGeo));
}

/**
 * Convert an ENU (`+X` East, `+Y` North, `+Z` Up) vector (e.g. 3D Tiles) into EUS (`+X` East, `+Y` Up, `+Z` South).
 */
export function enuToEusVec3(enu) {
    const [e, n, u] = assertValidVec3(enu, "enuToEusVec3");
    return [e, u, -n];
}

export function eusToEnuVec3(eus) {
    const [x, y, z] = assertValidVec3(eus, "eusToEnuVec3");
    return [x, -z, y];
}

function mulQuat(a, b) {
    return [
        a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
        a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
        a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
        a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
    ];
}

function axisAngleQuat(axis, rad) {
    const half = 0.5 * rad;
    const s = Math.sin(half);
    return [axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(half)];
}

/**
 * Convert OGC GeoPose Basic-YPR degrees (`{ yaw, pitch, roll }`) into unit quaternion `[x, y, z, w]`
 * in topocentric EUS using `ROTATION_CONVENTION`.
 */
export function yprDegToQuaternion(angles) {
    if (!angles || typeof angles !== "object") {
        throw crsError("precision-loss-or-nonfinite-transform", "GeoPose angles { yaw, pitch, roll } required");
    }
    const yaw = assertFiniteNumber(angles.yaw ?? 0, "angles.yaw") * DEG2RAD;
    const pitch = assertFiniteNumber(angles.pitch ?? 0, "angles.pitch") * DEG2RAD;
    const roll = assertFiniteNumber(angles.roll ?? 0, "angles.roll") * DEG2RAD;
    const qYaw = axisAngleQuat([0, 1, 0], yaw);
    const qPitch = axisAngleQuat([0, 0, -1], pitch);
    const qRoll = axisAngleQuat([1, 0, 0], roll);
    const q = mulQuat(mulQuat(qYaw, qPitch), qRoll);
    const norm = Math.hypot(q[0], q[1], q[2], q[3]) || 1.0;
    return [q[0] / norm, q[1] / norm, q[2] / norm, q[3] / norm];
}

/** A GeoPose quaternion turns an east-north-up frame (Requirement 15); this is the same turn in EUS. */
function enuQuaternionToEus([x, y, z, w]) {
    return [...enuToEusVec3([x, y, z]), w];
}

/**
 * Read and validate an OGC GeoPose Basic-YPR or Basic-Quaternion record into geodetic + unit quaternion.
 */
export function readGeoPose(geoPose) {
    if (!geoPose || typeof geoPose !== "object" || Array.isArray(geoPose)) {
        throw crsError("precision-loss-or-nonfinite-transform", "GeoPose must be an object");
    }
    const position = assertValidGeodetic(geoPose.position, "geoPose.position");
    let rotationQuaternion;
    if (geoPose.angles != null) {
        rotationQuaternion = yprDegToQuaternion(geoPose.angles);
    } else if (geoPose.quaternion != null) {
        const q = geoPose.quaternion;
        if (typeof q !== "object" || Array.isArray(q)) {
            throw crsError("precision-loss-or-nonfinite-transform", "GeoPose quaternion must be an object { x, y, z, w }");
        }
        const vals = ["x", "y", "z", "w"].map((k) => assertFiniteNumber(q[k], `geoPose.quaternion.${k}`));
        const norm = Math.hypot(vals[0], vals[1], vals[2], vals[3]);
        if (norm < 1e-12) {
            throw crsError("precision-loss-or-nonfinite-transform", "GeoPose quaternion has zero norm");
        }
        rotationQuaternion = enuQuaternionToEus(vals.map((v) => v / norm));
    } else {
        rotationQuaternion = [0.0, 0.0, 0.0, 1.0];
    }
    return freezeDeep({
        position,
        ecefM: geodeticToEcef(position),
        rotationQuaternion,
        rotationConvention: ROTATION_CONVENTION,
    });
}

/**
 * Resolve an OGC GeoPose into a topocentric EUS transform relative to `originGeo`.
 */
export function frameFromGeoPose(originGeo, geoPose) {
    const parsed = readGeoPose(geoPose);
    const translation = ecefToEus(originGeo, parsed.ecefM);
    const matrix = composeTRS(translation, parsed.rotationQuaternion, [1, 1, 1]);
    return freezeDeep({
        translation,
        rotation: parsed.rotationQuaternion,
        scale: [1, 1, 1],
        matrix,
        ecefM: parsed.ecefM,
        rotationConvention: ROTATION_CONVENTION,
    });
}

/**
 * Measure worst-axis / Euclidean single-precision GPU quantization error (meters) for an EUS coordinate.
 * Keeps IEEE-754 float64 math strictly untouched by truncating only an ephemeral shadow copy.
 */
export function measureGpuFloat32ErrorM(pointEusM) {
    const [x, y, z] = assertValidVec3(pointEusM, "measureGpuFloat32ErrorM");
    const scratch = new DataView(new ArrayBuffer(4));
    const round32 = (v) => {
        scratch.setFloat32(0, v, true);
        return scratch.getFloat32(0, true);
    };
    return Math.hypot(round32(x) - x, round32(y) - y, round32(z) - z);
}

function checkEllipsoid(crs) {
    if (!crs || typeof crs !== "object") return "crs descriptor required";
    if (crs.authoritativePrecision !== "float64") {
        return `authoritativePrecision must be 'float64' (got ${JSON.stringify(crs.authoritativePrecision)})`;
    }
    if (crs.canonicalLocalFrame !== "EUS-right-handed-Y-up") {
        return `canonicalLocalFrame must be 'EUS-right-handed-Y-up' (got ${JSON.stringify(crs.canonicalLocalFrame)})`;
    }
    if (crs.datum !== "WGS-84" || crs.epsgMethod !== 9837) {
        return `datum must be 'WGS-84' and epsgMethod=9837`;
    }
    if (Math.abs(Number(crs.semiMajorAxisM) - WGS84_A) > 1e-3 || Math.abs(Number(crs.inverseFlattening) - WGS84_INV_F) > 1e-6) {
        return `WGS84 ellipsoid mismatch (a=${crs.semiMajorAxisM}, invF=${crs.inverseFlattening})`;
    }
    if (crs.rotationConvention?.status !== ROTATION_CONVENTION.status) {
        return `rotationConvention.status must match ${JSON.stringify(ROTATION_CONVENTION.status)}`;
    }
    return null;
}

/**
 * Validate an `earth-crs-origin/1` document offline against all precision, math, and RTC hysteresis rules.
 */
export function evaluateEarthCrsOrigin(doc) {
    const violations = [];
    const pushErr = (code, message) => violations.push({ code, message });

    if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
        pushErr("precision-loss-or-nonfinite-transform", "earth-crs-origin/1 record must be a plain object");
        return freezeDeep({ ok: false, violations, code: "precision-loss-or-nonfinite-transform" });
    }
    if (doc.schema !== EARTH_CRS_SCHEMA) {
        pushErr("invalid-schema", `schema must be ${JSON.stringify(EARTH_CRS_SCHEMA)}`);
    }

    const crsIssue = checkEllipsoid(doc.crs);
    if (crsIssue) pushErr("precision-loss-or-nonfinite-transform", crsIssue);

    const policy = doc.renderOriginPolicy ?? {};
    let shiftM = Number(policy.originShiftDistanceM);
    if (!Number.isFinite(shiftM) || shiftM <= 0 || shiftM > MAX_ORIGIN_SHIFT_DISTANCE_M) {
        pushErr("precision-loss-or-nonfinite-transform", `originShiftDistanceM=${policy.originShiftDistanceM} must be in (0, ${MAX_ORIGIN_SHIFT_DISTANCE_M}]`);
        shiftM = 1000.0;
    }
    const hystM = Number(policy.hysteresisMarginM);
    if (!Number.isFinite(hystM) || hystM < 0) {
        pushErr("precision-loss-or-nonfinite-transform", `hysteresisMarginM=${policy.hysteresisMarginM} must be finite >= 0`);
    }
    const maxAllowedErrM = Number(policy.maxGpuFloat32ErrorM ?? MAX_GPU_FLOAT32_ERROR_M);
    if (!Number.isFinite(maxAllowedErrM) || maxAllowedErrM <= 0 || maxAllowedErrM > MAX_GPU_FLOAT32_ERROR_M) {
        pushErr("precision-loss-or-nonfinite-transform", `maxGpuFloat32ErrorM=${policy.maxGpuFloat32ErrorM} must be in (0, ${MAX_GPU_FLOAT32_ERROR_M}]`);
    }
    if (policy.atomicRtcCommit !== true || policy.preserveSiblingLayerInPlace !== true) {
        pushErr("unrerooted-origin-jitter", "atomicRtcCommit and preserveSiblingLayerInPlace must be true");
    }

    for (const anchor of doc.earthAnchors ?? []) {
        try {
            const geo = assertValidGeodetic(anchor.geoPose?.position, `earthAnchor(${anchor.layerName}).geoPose.position`);
            const ecef = assertValidVec3(anchor.ecefM, `earthAnchor(${anchor.layerName}).ecefM`);
            assertValidVec3(anchor.rtcCenterEcefM, `earthAnchor(${anchor.layerName}).rtcCenterEcefM`);
            const expectedEcef = geodeticToEcef(geo);
            const disc = vec3Norm(vec3Sub(expectedEcef, ecef));
            if (disc > 0.05) {
                pushErr("precision-loss-or-nonfinite-transform", `anchor ${anchor.layerName} ecefM disagrees with WGS84 by ${disc.toFixed(6)} m`);
            }
        } catch (err) {
            pushErr(err.code ?? "precision-loss-or-nonfinite-transform", err.message);
        }
    }

    const ev = doc.rerootEvent;
    if (!ev || typeof ev !== "object") {
        pushErr("precision-loss-or-nonfinite-transform", "rerootEvent required");
    } else {
        if (ev.nonFiniteTransformDetected !== false) {
            pushErr("precision-loss-or-nonfinite-transform", "nonFiniteTransformDetected must be false");
        }
        if (ev.frameCommitMode !== "atomic-single-frame") {
            pushErr("unrerooted-origin-jitter", `frameCommitMode=${JSON.stringify(ev.frameCommitMode)} must be 'atomic-single-frame'`);
        }
        try {
            const camGeo = assertValidGeodetic(ev.cameraWorldGeo, "rerootEvent.cameraWorldGeo");
            const camEcef = assertValidVec3(ev.cameraWorldEcefM, "rerootEvent.cameraWorldEcefM");
            const prevEcef = assertValidVec3(ev.previousOriginEcefM, "rerootEvent.previousOriginEcefM");
            const activeGeo = assertValidGeodetic(ev.activeOriginGeo, "rerootEvent.activeOriginGeo");
            const activeEcef = assertValidVec3(ev.activeOriginEcefM, "rerootEvent.activeOriginEcefM");
            assertValidVec3(ev.cameraRelativeActiveOriginEusM, "rerootEvent.cameraRelativeActiveOriginEusM");

            const camDisc = vec3Norm(vec3Sub(geodeticToEcef(camGeo), camEcef));
            const actDisc = vec3Norm(vec3Sub(geodeticToEcef(activeGeo), activeEcef));
            if (camDisc > 0.05 || actDisc > 0.05) {
                pushErr("precision-loss-or-nonfinite-transform", "cameraWorldEcefM or activeOriginEcefM disagrees with WGS84");
            }
            const distFromPrev = vec3Norm(vec3Sub(camEcef, prevEcef));
            const threshold = shiftM + (Number.isFinite(hystM) ? hystM : 0);
            if (distFromPrev > threshold && !ev.rerootTriggered) {
                pushErr("unrerooted-origin-jitter", `camera moved ${distFromPrev.toFixed(2)} m > ${shiftM} m without triggering re-root`);
            }
        } catch (err) {
            pushErr(err.code ?? "precision-loss-or-nonfinite-transform", err.message);
        }

        for (const layerRec of ev.layerRtcOffsets ?? []) {
            try {
                assertValidVec3(layerRec.rtcOffsetEusM, `${layerRec.layerName}.rtcOffsetEusM`);
                const localV = assertValidVec3(layerRec.sampleLocalVertexM, `${layerRec.layerName}.sampleLocalVertexM`);
                if (layerRec.vertexBuffersRebuilt !== 0) {
                    pushErr("unrerooted-origin-jitter", `layer ${layerRec.layerName} rebuilt ${layerRec.vertexBuffersRebuilt} vertex buffers (must be 0)`);
                }
                const errM = Number(layerRec.gpuFloat32MaxErrorM);
                if (!Number.isFinite(errM) || errM > maxAllowedErrM) {
                    pushErr("unrerooted-origin-jitter", `layer ${layerRec.layerName} gpuFloat32MaxErrorM=${layerRec.gpuFloat32MaxErrorM} > ${maxAllowedErrM}`);
                }
                if (measureGpuFloat32ErrorM(localV) > maxAllowedErrM) {
                    pushErr("unrerooted-origin-jitter", `layer ${layerRec.layerName} sampleLocalVertexM exceeds ${maxAllowedErrM} m`);
                }
            } catch (err) {
                pushErr(err.code ?? "precision-loss-or-nonfinite-transform", err.message);
            }
        }
    }

    const hintCode = doc.decision?.refusalCode;
    const code = (hintCode && violations.some((v) => v.code === hintCode))
        ? hintCode
        : (violations[0]?.code ?? null);

    return freezeDeep({
        ok: violations.length === 0 && doc.decision?.status === "valid",
        code,
        violations,
    });
}

/**
 * Stateful double-precision Earth CRS + hysteresis RTC origin manager.
 * Tracks camera displacement in float64 ECEF and computes per-layer EUS RTC offsets atomically
 * without modifying source vertex buffers.
 */
export function createEarthCrsOriginManager({
    initialOriginGeo = { lat: 47.6062, lon: -122.3321, h: 0 },
    originShiftDistanceM = 1000.0,
    hysteresisMarginM = 100.0,
    maxGpuFloat32ErrorM = MAX_GPU_FLOAT32_ERROR_M,
} = {}) {
    const originShiftM = assertFiniteNumber(originShiftDistanceM, "originShiftDistanceM");
    if (originShiftM <= 0 || originShiftM > MAX_ORIGIN_SHIFT_DISTANCE_M) {
        throw crsError("precision-loss-or-nonfinite-transform", `originShiftDistanceM=${originShiftM} must be in (0, ${MAX_ORIGIN_SHIFT_DISTANCE_M}]`);
    }
    const hystM = assertFiniteNumber(hysteresisMarginM, "hysteresisMarginM");
    if (hystM < 0) {
        throw crsError("precision-loss-or-nonfinite-transform", "hysteresisMarginM must be >= 0");
    }
    const maxErrM = assertFiniteNumber(maxGpuFloat32ErrorM, "maxGpuFloat32ErrorM");
    if (maxErrM <= 0 || maxErrM > MAX_GPU_FLOAT32_ERROR_M) {
        throw crsError("precision-loss-or-nonfinite-transform", `maxGpuFloat32ErrorM=${maxErrM} must be in (0, ${MAX_GPU_FLOAT32_ERROR_M}]`);
    }

    let activeOriginGeo = assertValidGeodetic(initialOriginGeo, "initialOriginGeo");
    let activeOriginEcefM = geodeticToEcef(activeOriginGeo);
    let cameraGeo = { ...activeOriginGeo };
    let cameraEcefM = [...activeOriginEcefM];
    const layerAnchors = new Map();
    const rerootHistory = [];

    function registerLayerAnchor(layerName, anchorGeoOrEcef) {
        if (typeof layerName !== "string" || !layerName.trim()) {
            throw new TypeError("registerLayerAnchor: layerName required");
        }
        const isVec = Array.isArray(anchorGeoOrEcef);
        const ecefM = isVec ? assertValidVec3(anchorGeoOrEcef, `layer.${layerName}`) : geodeticToEcef(anchorGeoOrEcef);
        const geodetic = isVec ? ecefToGeodetic(ecefM) : assertValidGeodetic(anchorGeoOrEcef, `layer.${layerName}`);
        layerAnchors.set(layerName, { ecefM, geodetic });
        return getLayerRtcOffsetsEus();
    }

    function unregisterLayerAnchor(layerName) {
        layerAnchors.delete(layerName);
    }

    function getLayerRtcOffsetsEus() {
        const out = {};
        for (const [layerName, anchor] of layerAnchors.entries()) {
            out[layerName] = ecefToEus(activeOriginGeo, anchor.ecefM);
        }
        return freezeDeep(out);
    }

    function updateCamera(targetGeoOrEcef, { forceReroot = false, sampleLocalVertexM = [1, 1, 1] } = {}) {
        const isVec = Array.isArray(targetGeoOrEcef);
        const nextCamEcef = isVec ? assertValidVec3(targetGeoOrEcef, "camera") : geodeticToEcef(targetGeoOrEcef);
        const nextCamGeo = isVec ? ecefToGeodetic(nextCamEcef) : assertValidGeodetic(targetGeoOrEcef, "camera");
        const sampleLocal = assertValidVec3(sampleLocalVertexM, "sampleLocalVertexM");

        const displacementFromOriginM = vec3Norm(vec3Sub(nextCamEcef, activeOriginEcefM));
        const thresholdWithHysteresisM = originShiftM + hystM;
        const shouldReroot = forceReroot || displacementFromOriginM > thresholdWithHysteresisM;

        const previousOriginEcefM = [...activeOriginEcefM];
        const previousOriginGeo = { ...activeOriginGeo };

        if (shouldReroot) {
            activeOriginGeo = { ...nextCamGeo };
            activeOriginEcefM = [...nextCamEcef];
        }
        cameraGeo = { ...nextCamGeo };
        cameraEcefM = [...nextCamEcef];

        const cameraRelActiveOriginEusM = ecefToEus(activeOriginGeo, cameraEcefM);
        const cameraPlusLocalEusM = [
            cameraRelActiveOriginEusM[0] + sampleLocal[0],
            cameraRelActiveOriginEusM[1] + sampleLocal[1],
            cameraRelActiveOriginEusM[2] + sampleLocal[2],
        ];
        const gpuFloat32MaxErrorM = measureGpuFloat32ErrorM(cameraPlusLocalEusM);
        const layerRtcOffsetsEusM = getLayerRtcOffsetsEus();

        const rerootEvent = freezeDeep({
            rerootTriggered: shouldReroot,
            triggerDistanceM: displacementFromOriginM,
            thresholdWithHysteresisM,
            previousOriginGeo,
            previousOriginEcefM,
            activeOriginGeo: { ...activeOriginGeo },
            activeOriginEcefM: [...activeOriginEcefM],
            frameCommitMode: "atomic-single-frame",
            preserveSiblingLayerInPlace: true,
            vertexBuffersRebuilt: 0,
            rebuiltBufferCount: 0,
            gpuFloat32MaxErrorM,
            maxAllowedGpuFloat32ErrorM: maxErrM,
            layerRtcOffsetsEusM,
            cameraRelActiveOriginEusM,
        });
        if (shouldReroot) rerootHistory.push(rerootEvent);
        return rerootEvent;
    }

    function snapshot() {
        return freezeDeep({
            schema: EARTH_CRS_SCHEMA,
            crs: {
                model: "WGS84",
                authoritativePrecision: "float64",
                axisFrame: "EUS",
                ellipsoid: { a: WGS84_A, invF: WGS84_INV_F },
                rotationConvention: ROTATION_CONVENTION,
            },
            originShiftDistanceM: originShiftM,
            hysteresisMarginM: hystM,
            activeOriginGeodetic: activeOriginGeo,
            activeOriginEcefM,
            cameraState: {
                geodetic: cameraGeo,
                ecefM: cameraEcefM,
                relativeToActiveOriginEusM: ecefToEus(activeOriginGeo, cameraEcefM),
            },
            layerRtcOffsetsEusM: getLayerRtcOffsetsEus(),
            rerootCount: rerootHistory.length,
        });
    }

    return freezeDeep({
        registerLayerAnchor,
        unregisterLayerAnchor,
        getLayerRtcOffsetsEus,
        updateCamera,
        snapshot,
        history: () => freezeDeep([...rerootHistory]),
    });
}
