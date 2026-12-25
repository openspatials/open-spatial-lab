// The Filament module's view of a Scene (`scene/0` + `scene-avatar/1` + `scene-layers/1`;
// docs/engine/SCENE-CONTRACT-V0.md sections 5 and 18; FILAMENT-RENDERER-SPEC-V0.md sections 4.3-4.7).
//
// Lowers plain Scene buffers directly into Filament WASM/WebGL2 handles with zero Three.js imports,
// zero format importers, and zero network fetches. Applies all 14 `IN_PLACE` change kinds with
// `worldRebuilds === 0` and answers synchronous world-ray `pick(ray)` via `cpu-bvh-surface`.

import { composeTRS, decomposeTRS, IDENTITY_MAT4, multiplyMat4 } from "../../core/math.mjs";
import {
    readSceneRtcFrame,
    resolveActiveEnvironment,
    resolveActiveNavigation,
    resolveArrivalCamera,
} from "../../scene/scene.mjs";
import {
    buildActiveTriangleIndices,
    buildParametricGeometry,
    buildTriangleBvh,
    computeBillboardWorldMatrix,
    computeBounds,
    computeVertexNormals,
    evaluateDeformedMesh,
    evaluateSkinningPalette,
    normalizePrimitiveTopology,
    pickSceneRay,
} from "./bvh-raycast.mjs";

/**
 * A Scene sky colour for the skybox. The Scene keeps it as linear light. The skybox, and the adapter's own background
 * colours, are the numbers the frame is cleared to, so they are screen (sRGB) values, as the Three.js view writes them.
 */
const screenSky = (linear) => [...linear.map((c) => { const v = Math.max(0, Math.min(1, c)); return v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055; }), 1.0];

const isScene = (value) => value && typeof value === "object" && value.schema === "scene/0" && typeof value.changes === "function";
const where = (entity) => entity.source?.path ?? entity.id;
const refKey = (ref) => `${ref.layer}\u0000${ref.id}`;
const DATA_ONLY = ["camera", "sensor", "joint"];
const MOVER_ONLY = ["skin", "splat", "meaning"];
const MEMBERSHIP = ["entity-added", "entity-removed"];

export const IN_PLACE_CHANGE_KINDS = Object.freeze([
    "entity",
    "geometry",
    "skin-bind",
    "triangle-mask",
    "pose",
    "splat-mask",
    "entity-added",
    "entity-removed",
    "layer-added",
    "layer-removed",
    "layer-visible",
    "image",
    "asset-added",
    "asset-removed",
]);

function sortSkinSlots(meshes) {
    return [...meshes].sort((a, b) => {
        const roleDiff = (a.role === "body" ? 0 : 1) - (b.role === "body" ? 0 : 1);
        if (roleDiff !== 0) return roleDiff;
        const orderDiff = (a.wearOrder ?? 0) - (b.wearOrder ?? 0);
        if (orderDiff !== 0) return orderDiff;
        return a.slotId < b.slotId ? -1 : a.slotId > b.slotId ? 1 : 0;
    });
}

function resolvePrimitiveHiding(hiding, pIdx, geomKey) {
    if (!hiding || typeof hiding !== "object" || Array.isArray(hiding)) return hiding;
    if (hiding.byPrimitive !== undefined) {
        const byPrim = hiding.byPrimitive;
        let selected;
        if (Array.isArray(byPrim)) selected = byPrim[pIdx];
        else if (byPrim && typeof byPrim === "object") {
            if (geomKey && Object.hasOwn(byPrim, geomKey)) selected = byPrim[geomKey];
            else if (Object.hasOwn(byPrim, pIdx)) selected = byPrim[pIdx];
            else if (Object.hasOwn(byPrim, String(pIdx))) selected = byPrim[String(pIdx)];
        }
        if (selected && typeof selected === "object" && selected.hidingMode === undefined) {
            return { ...selected, hidingMode: hiding.hidingMode ?? "triangle-mask" };
        }
        return selected;
    }
    return hiding;
}

const slotSignatureOf = (skin) => JSON.stringify(skin.meshes.map((m) => [m.slotId, m.role, m.wearOrder ?? 0, m.primitives]));

export function createFilamentSceneView(
    adapter,
    scene,
    { createCanvas, targetScene = null, setSkyColor = null, applyInitialCamera = true } = {},
) {
    if (!isScene(scene)) throw new TypeError("Expected a Scene (scene/scene.mjs)");

    const Filament = adapter._filament;
    const engine = adapter._engine;
    const isSecondary = Boolean(targetScene);
    const filamentScene = targetScene || adapter._filamentScene;
    const tcm = engine.getTransformManager();
    const rm = engine.getRenderableManager();
    const lm = engine.getLightManager();
    const em = Filament.EntityManager.get();

    // Trap #1 boot assertion: RenderableManager.setMorphWeights arity check
    if (typeof rm.setMorphWeights !== "function" || rm.setMorphWeights.length < 2 || rm.setMorphWeights.length > 3) {
        throw new Error("Filament WASM arity violation: rm.setMorphWeights must have arity 2..3");
    }

    let disposed = false;
    let arrival = null;
    let activeEnvLayer = null;
    let headlightEntity = null;
    let viewerMatrix = Array.from(IDENTITY_MAT4);
    let activeRtcFrame = readSceneRtcFrame(scene);
    const rtcOffsetForLayer = (layerName, frame = activeRtcFrame) => {
        const off = frame?.layerRtcOffsetsEusM?.[layerName];
        if (!Array.isArray(off) || off.length !== 3 || !off.every((n) => typeof n === "number" && Number.isFinite(n))) {
            return [0, 0, 0];
        }
        return off;
    };
    const shiftPoseByRtc = (layerName, pose) => {
        const off = rtcOffsetForLayer(layerName);
        if (!pose || (off[0] === 0 && off[1] === 0 && off[2] === 0)) return pose;
        const rootMatrix = [...pose.rootMatrix];
        rootMatrix[12] += off[0];
        rootMatrix[13] += off[1];
        rootMatrix[14] += off[2];
        return { ...pose, rootMatrix };
    };

    const notDrawn = [];
    const notDrawnRefSet = new Set();
    const layerRoots = new Map(); // layerName -> { entity, header, loose }
    const entityRecords = new Map(); // refKey -> { ref, layer, entity, renderEntities, lightEntities, ownedVbs, ownedIbs, ownedMis, ownedTexs, pickEntries }
    const bodies = new Map(); // refKey -> body record
    const anchors = new Map(); // refKey -> { entity, target, ownerRef }
    const billboards = new Map(); // refKey -> { entity, ref }
    const dynamicGeometries = new Map(); // `${layer}\0${geomKey}` -> Array<dynEntry>
    const textures = new Map(); // `${layer}\0${texKey}\0${srgb}` -> { tex, sampler, pending, asymmetricWrap }
    const imageTextures = new Map(); // `${layer}\0${imgKey}` -> Set<tex>
    const decodedBitmaps = new Map(); // `${layer}\0${imgKey}` -> Promise<ImageBitmap>
    const assetSources = new Map();

    const shown = () => scene.layers().filter((name) => {
        const header = scene.layer(name);
        return header.visible && header.kind !== "meaning";
    });

    const isMoverLayer = (name) => {
        const header = scene.layer(name);
        if (header.environment?.background || header.environment?.color || header.navigation || header.defaults) return false;
        return scene.find({ layer: name }).every((ref) => {
            const components = scene.get(ref).components ?? {};
            return Boolean(components.skin || components.splat) && Object.keys(components).every((c) => MOVER_ONLY.includes(c));
        });
    };

    const shownMovers = () => shown().filter(isMoverLayer);

    const isLoose = (name) => {
        const header = scene.layer(name);
        return header.source?.format === "application" && !header.environment?.background && !header.environment?.color && !header.navigation && !header.defaults;
    };

    const isManagedInPlace = (name) => {
        const header = scene.layer(name);
        if (header.source?.format === "application") return isLoose(name);
        return adapter.getCapabilities?.()?.features?.layers?.inPlaceLayerToggle?.status !== "unavailable";
    };

    const contentLayers = shown().filter((name) => !isMoverLayer(name));
    const fixedWorldHeaders = contentLayers.filter((name) => !isManagedInPlace(name)).map((name) => scene.layer(name));
    const looseHeaders = new Map(contentLayers.filter(isManagedInPlace).map((name) => [name, scene.layer(name)]));
    let freshLayers = new Set();

    const recordNotDrawn = (entry) => {
        const clean = {
            layer: entry.layer,
            ...(entry.id ? { id: entry.id } : {}),
            key: entry.key,
            reason: entry.reason,
        };
        if (!notDrawn.some((e) => e.layer === clean.layer && e.id === clean.id && e.key === clean.key && e.reason === clean.reason)) {
            notDrawn.push(clean);
        }
        if (clean.id) notDrawnRefSet.add(`${clean.layer}\u0000${clean.id}`);
    };

    const unavailableAvatarCap = (capKeys) => {
        const avatarCaps = adapter.getCapabilities?.()?.features?.avatars;
        if (!avatarCaps) return null;
        for (const capKey of capKeys) {
            if (avatarCaps[capKey]?.status === "unavailable") {
                return { capKey, reason: avatarCaps[capKey].reason || `avatar capability ${capKey} is unavailable` };
            }
        }
        return null;
    };

    const allocateEntity = (parentEntity = null, localMat = IDENTITY_MAT4) => {
        const ent = em.create();
        const inst = tcm.create(ent);
        tcm.setTransform(inst, localMat);
        if (parentEntity) {
            tcm.setParent(inst, tcm.getInstance(parentEntity));
        }
        return ent;
    };

    const freeAllocatedEntity = (ent) => {
        if (!ent) return;
        filamentScene.remove(ent);
        engine.destroyEntity(ent);
        em.destroy(ent);
    };

    const exists = (ref) => {
        try {
            scene.get(ref);
            return true;
        } catch {
            return false;
        }
    };

    const isEntityChainVisible = (ref, seen = new Set()) => {
        const k = refKey(ref);
        if (seen.has(k) || !exists(ref) || notDrawnRefSet.has(k)) return false;
        const header = scene.layer(ref.layer);
        if (!header?.visible || header.kind === "meaning") return false;
        seen.add(k);
        let cur = scene.get(ref);
        if (cur.visible === false) return false;
        while (cur.parent !== null) {
            const pRef = { layer: ref.layer, id: cur.parent };
            if (!exists(pRef)) return false;
            cur = scene.get(pRef);
            if (cur.visible === false) return false;
        }
        if (cur.attach != null) {
            const targetRef = { layer: cur.attach.layer, id: cur.attach.id };
            if (!isEntityChainVisible(targetRef, seen)) return false;
            if (cur.attach.role) {
                const targetBody = bodies.get(refKey(targetRef));
                if (!targetBody || !targetBody.jointWorldByRole?.has(cur.attach.role)) return false;
            }
        }
        return true;
    };

    const resolveAttachWorldMatrix = (attachSpec) => {
        const targetRef = { layer: attachSpec.layer, id: attachSpec.id };
        if (!isEntityChainVisible(targetRef)) return null;
        const offset = rtcOffsetForLayer(targetRef.layer);
        if (attachSpec.role) {
            const targetBody = bodies.get(refKey(targetRef));
            const jointWorld = targetBody?.jointWorldByRole?.get(attachSpec.role);
            return jointWorld ? Array.from(jointWorld) : null;
        }
        const rawMat = scene.worldMatrix(targetRef);
        if (!rawMat) return null;
        if (offset[0] === 0 && offset[1] === 0 && offset[2] === 0) return rawMat;
        const shifted = [...rawMat];
        shifted[12] += offset[0];
        shifted[13] += offset[1];
        shifted[14] += offset[2];
        return shifted;
    };

    const syncAnchor = (anchor) => {
        const mat = resolveAttachWorldMatrix(anchor.target);
        anchor.active = Boolean(mat);
        const inst = tcm.getInstance(anchor.entity);
        if (mat) {
            tcm.setTransform(inst, mat);
        }
        const ownerRec = entityRecords.get(refKey(anchor.ownerRef));
        if (ownerRec) {
            const shouldShow = anchor.active && isEntityChainVisible(anchor.ownerRef);
            for (const rEnt of ownerRec.renderEntities) {
                if (shouldShow) filamentScene.addEntity(rEnt);
                else filamentScene.remove(rEnt);
            }
        }
    };

    const anchorFor = (ref, entity) => {
        if (entity.parent !== null || entity.attach == null || entity.components?.skin || entity.components?.splat) return null;
        const ent = allocateEntity(null, IDENTITY_MAT4);
        const anchor = { entity: ent, target: entity.attach, ownerRef: ref, active: false };
        anchors.set(refKey(ref), anchor);
        syncAnchor(anchor);
        return ent;
    };

    const buildVertexAndIndexBuffers = ({ positions, normals, tangents = null, uvs = null, colors = null, indices, drawMode = 4 }) => {
        const vertexCount = Math.floor(positions.length / 3);
        const computedNormals = normals && normals.length === positions.length
            ? Float32Array.from(normals)
            : drawMode >= 4
                ? computeVertexNormals(positions, indices)
                : new Float32Array(positions.length);

        const orientBuilder = new Filament.SurfaceOrientation$Builder()
            .vertexCount(vertexCount)
            .positions(positions)
            .normals(computedNormals);
        if (tangents) orientBuilder.tangents(tangents);
        const orient = orientBuilder.build();
        const quatTangents = orient.getQuats();
        orient.delete(); // Immediately delete transient Embind wrapper so wasmTempBuffers.live === 0!

        let slotCount = 2;
        const hasUv = Boolean(uvs && uvs.length >= vertexCount * 2);
        const hasCol = Boolean(colors && colors.length >= vertexCount * 3);
        if (hasUv) slotCount = 3;
        if (hasCol) slotCount = 4;

        const vbBuilder = new Filament.VertexBuffer.Builder()
            .vertexCount(vertexCount)
            .bufferCount(slotCount)
            .attribute(Filament.VertexAttribute.POSITION, 0, Filament.VertexBuffer$AttributeType.FLOAT3)
            .attribute(Filament.VertexAttribute.TANGENTS, 1, Filament.VertexBuffer$AttributeType.SHORT4)
            .normalized(Filament.VertexAttribute.TANGENTS, true);

        if (hasUv) {
            vbBuilder.attribute(Filament.VertexAttribute.UV0, 2, Filament.VertexBuffer$AttributeType.FLOAT2);
        }
        if (hasCol) {
            const colComps = Math.round(colors.length / vertexCount);
            vbBuilder.attribute(
                Filament.VertexAttribute.COLOR,
                3,
                colComps === 3 ? Filament.VertexBuffer$AttributeType.FLOAT3 : Filament.VertexBuffer$AttributeType.FLOAT4,
            );
        }

        const vb = vbBuilder.build(engine);
        const posWrap = Filament.Buffer(Float32Array.from(positions));
        vb.setBufferAt(engine, 0, posWrap);
        posWrap.delete();

        const tanWrap = Filament.Buffer(quatTangents);
        vb.setBufferAt(engine, 1, tanWrap);
        tanWrap.delete();

        if (hasUv) {
            const uvWrap = Filament.Buffer(Float32Array.from(uvs));
            vb.setBufferAt(engine, 2, uvWrap);
            uvWrap.delete();
        }
        if (hasCol) {
            const colWrap = Filament.Buffer(Float32Array.from(colors));
            vb.setBufferAt(engine, 3, colWrap);
            colWrap.delete();
        }

        const useU16 = vertexCount <= 65535;
        const ib = new Filament.IndexBuffer.Builder()
            .indexCount(indices.length)
            .bufferType(useU16 ? Filament.IndexBuffer$IndexType.USHORT : Filament.IndexBuffer$IndexType.UINT)
            .build(engine);
        const idxTyped = useU16 ? Uint16Array.from(indices) : Uint32Array.from(indices);
        const idxWrap = Filament.Buffer(idxTyped);
        ib.setBuffer(engine, idxWrap);
        idxWrap.delete();

        return { vb, ib, computedNormals };
    };

    const updateImagesReady = () => {
        if (isSecondary) return;
        const pending = [...textures.values()].filter(Boolean).map((entry) => entry.pending).filter(Boolean);
        adapter._sceneRootHandle.userData.imagesReady = pending.length ? Promise.all(pending).then(() => undefined) : null;
    };

    const decodeStaticImage = (layer, imageKey) => {
        const id = `${layer}\u0000${imageKey}`;
        if (!decodedBitmaps.has(id)) {
            const image = scene.asset(layer, "images", imageKey);
            assetSources.set(`${layer}\u0000images\u0000${imageKey}`, image);
            const gen = adapter._generation;
            const opId = `img-${layer}-${imageKey}-${gen}`;
            if (image.mimeType === "image/ktx2") {
                decodedBitmaps.set(id, Promise.resolve({ ktx2Bytes: image.bytes }));
                return decodedBitmaps.get(id);
            }
            if (typeof createImageBitmap !== "function") {
                const p = Promise.resolve(null);
                decodedBitmaps.set(id, p);
                return p;
            }
            const pending = createImageBitmap(
                new Blob([image.bytes], { type: image.mimeType ?? "image/png" }),
                { premultiplyAlpha: "none", colorSpaceConversion: "none" },
            ).then(
                (bitmap) => {
                    if (disposed || adapter._disposed || gen !== adapter._generation) {
                        bitmap?.close?.();
                        adapter._recordAsyncOp({
                            opId,
                            kind: "image-decode",
                            startedGeneration: gen,
                            settledGeneration: adapter._generation,
                            signalAborted: true,
                            outcome: "discarded",
                            mutatedAdapterState: false,
                            reason: "View or adapter generation superseded before bitmap upload.",
                        });
                        return null;
                    }
                    adapter._recordAsyncOp({
                        opId,
                        kind: "image-decode",
                        startedGeneration: gen,
                        settledGeneration: adapter._generation,
                        signalAborted: false,
                        outcome: "published",
                        mutatedAdapterState: true,
                    });
                    return bitmap;
                },
                (error) => {
                    recordNotDrawn({ layer, key: imageKey, reason: `image not decoded: ${error?.message ?? error}` });
                    return null;
                },
            );
            decodedBitmaps.set(id, pending);
        }
        return decodedBitmaps.get(id);
    };

    const resolveTexture = (layer, textureKey, srgb) => {
        const cacheId = `${layer}\u0000${textureKey}\u0000${Boolean(srgb)}`;
        if (textures.has(cacheId)) return textures.get(cacheId);
        const desc = scene.asset(layer, "textures", textureKey);
        if (!desc?.image) {
            recordNotDrawn({ layer, key: textureKey, reason: "the texture has no image the Scene holds" });
            textures.set(cacheId, null);
            return null;
        }
        const image = scene.asset(layer, "images", desc.image);
        assetSources.set(`${layer}\u0000textures\u0000${textureKey}`, desc);
        const fmt = srgb ? Filament.Texture$InternalFormat.SRGB8_A8 : Filament.Texture$InternalFormat.RGBA8;

        if (image.dynamic) {
            const tex = new Filament.Texture.Builder()
                .width(image.width)
                .height(image.height)
                .levels(1) // Trap #2: dynamic writeImage textures NEVER allocate or generate mipmaps
                .sampler(Filament.Texture$Sampler.SAMPLER_2D)
                .format(fmt)
                .usage(Filament.Texture$Usage.DEFAULT)
                .build(engine);
            const pb = Filament.PixelBuffer(image.pixels, Filament.PixelDataFormat.RGBA, Filament.PixelDataType.UBYTE);
            tex.setImage(engine, 0, pb);
            pb.delete();

            const sampler = new Filament.TextureSampler(
                Filament.MinFilter.LINEAR,
                Filament.MagFilter.LINEAR,
                Filament.WrapMode.CLAMP_TO_EDGE,
            );
            const imgId = `${layer}\u0000${desc.image}`;
            if (!imageTextures.has(imgId)) imageTextures.set(imgId, new Set());
            imageTextures.get(imgId).add(tex);
            const entry = { tex, sampler, pending: null, asymmetricWrap: false };
            textures.set(cacheId, entry);
            return entry;
        }

        const sampSpec = desc.sampler ?? {};
        const minF = sampSpec.minFilter ?? Filament.MinFilter.LINEAR_MIPMAP_LINEAR;
        const magF = sampSpec.magFilter ?? Filament.MagFilter.LINEAR;
        const wrapS = sampSpec.wrapS ?? Filament.WrapMode.REPEAT;
        const wrapT = sampSpec.wrapT ?? Filament.WrapMode.REPEAT;
        // Trap #5: 3-arg symmetric TextureSampler; record diagnostic when wrapS !== wrapT
        const sampler = new Filament.TextureSampler(minF, magF, wrapS);
        const asymmetricWrap = wrapS !== wrapT;

        if (image.mimeType === "image/ktx2") {
            if (image.bytes) {
                const tex = engine.createTextureFromKtx2(image.bytes);
                const entry = { tex, sampler, pending: null, asymmetricWrap };
                textures.set(cacheId, entry);
                return entry;
            }
            if (Array.isArray(image.mipLevels) && image.mipLevels.length > 0 && (image.transcodedFormat === undefined || image.transcodedFormat === "rgba8-unorm")) {
                const m0 = image.mipLevels[0];
                const w = image.width || m0.width || 1;
                const h = image.height || m0.height || 1;
                const bytes = m0.bytes instanceof Uint8Array ? m0.bytes : new Uint8Array(m0.bytes);
                const tex = new Filament.Texture.Builder()
                    .width(w)
                    .height(h)
                    .levels(1)
                    .sampler(Filament.Texture$Sampler.SAMPLER_2D)
                    .format(fmt)
                    .usage(Filament.Texture$Usage.DEFAULT)
                    .build(engine);
                const pb = Filament.PixelBuffer(bytes, Filament.PixelDataFormat.RGBA, Filament.PixelDataType.UBYTE);
                tex.setImage(engine, 0, pb);
                pb.delete();
                const entry = { tex, sampler, pending: null, asymmetricWrap };
                textures.set(cacheId, entry);
                return entry;
            }
            recordNotDrawn({ layer, key: textureKey, reason: `KTX2 texture ${desc.image} (${image.transcodedFormat ?? "unknown"}) has no raw KTX2 bytes or RGBA8 mip0` });
            textures.set(cacheId, null);
            return null;
        }

        const wantMips = minF >= 9984;
        const tex = new Filament.Texture.Builder()
            .width(image.width || 1)
            .height(image.height || 1)
            .levels(wantMips ? 4 : 1)
            .sampler(Filament.Texture$Sampler.SAMPLER_2D)
            .format(fmt)
            .usage(wantMips ? (Filament.Texture$Usage.DEFAULT | Filament.Texture$Usage.GEN_MIPMAPPABLE) : Filament.Texture$Usage.DEFAULT)
            .build(engine);

        const pending = decodeStaticImage(layer, desc.image).then((bitmap) => {
            if (!bitmap || disposed || !textures.has(cacheId) || !adapter._ledger.isLive("textures", tex)) {
                bitmap?.close?.();
                return;
            }
            tex.setImage(engine, 0, bitmap);
            if (wantMips) tex.generateMipmaps(engine);
        });
        const entry = { tex, sampler, pending, asymmetricWrap };
        textures.set(cacheId, entry);
        return entry;
    };

    const createMaterialInstanceFor = (matKey, matDesc, layer, { skinned = false, vertexColors = false, doubleSideOverride = false } = {}) => {
        assetSources.set(`${layer}\u0000materials\u0000${matKey}`, matDesc);
        const alphaMode = matDesc.alphaMode ?? "OPAQUE";

        if (matDesc.model === "unlit") {
            const templateName = alphaMode === "BLEND"
                ? "unlitBlend"
                : alphaMode === "MASK"
                    ? "unlitMasked"
                    : "unlitOpaque";
            const mi = adapter._getBaseMaterial(templateName).createInstance();
            mi.setFloat4Parameter("baseColor", matDesc.baseColorFactor ?? [1, 1, 1, 1]);
            mi.setIntParameter("useVertexColors", vertexColors ? 1 : 0);
            mi.setDoubleSided(Boolean(doubleSideOverride || matDesc.doubleSided));
            if (alphaMode === "MASK") mi.setMaskThreshold(matDesc.alphaCutoff ?? 0.5);
            if (matDesc.baseColorTexture) {
                if ((matDesc.baseColorTexture.texCoord ?? 0) !== 0) {
                    recordNotDrawn({ layer, key: `${matKey}/baseColorTexture`, reason: `uses TEXCOORD_${matDesc.baseColorTexture.texCoord}; only TEXCOORD_0 is drawn` });
                } else {
                    const resolved = resolveTexture(layer, matDesc.baseColorTexture.texture, true);
                    if (resolved) {
                        mi.setTextureParameter("baseColorMap", resolved.tex, resolved.sampler);
                        if (resolved.asymmetricWrap) mi.samplerDiagnostics.push("asymmetric-wrap-collapsed-to-wrapS");
                    }
                }
            }
            return mi;
        }

        if (matDesc.model === "classic") {
            const transparency = Number(matDesc.transparency ?? 0);
            const isBlend = transparency > 0 || alphaMode === "BLEND";
            const templateName = isBlend ? "classicPhongBlend" : "classicPhong";
            const mi = adapter._getBaseMaterial(templateName).createInstance();
            mi.setFloat3Parameter("diffuseColor", matDesc.diffuseColor ?? [0.8, 0.8, 0.8]);
            mi.setFloat3Parameter("specularColor", matDesc.specularColor ?? [0, 0, 0]);
            mi.setFloatParameter("shininess", matDesc.shininess ?? 0.2);
            mi.setFloat3Parameter("emissiveColor", matDesc.emissiveColor ?? [0, 0, 0]);
            mi.setFloatParameter("ambientIntensity", matDesc.ambientIntensity ?? 0.2);
            mi.setFloatParameter("opacity", 1.0 - transparency);
            mi.setDoubleSided(Boolean(doubleSideOverride || matDesc.doubleSided));
            return mi;
        }

        // Standard glTF 2.0 metallic-roughness PBR
        const prefix = skinned ? "skinnedPbr" : "physicallyBased";
        const templateName = alphaMode === "BLEND"
            ? `${prefix}Blend`
            : alphaMode === "MASK"
                ? `${prefix}Masked`
                : prefix;
        const mi = adapter._getBaseMaterial(templateName).createInstance();
        mi.setFloat4Parameter("baseColor", matDesc.baseColorFactor ?? [1, 1, 1, 1]);
        mi.setFloatParameter("metallic", matDesc.metallicFactor ?? 1.0);
        mi.setFloatParameter("roughness", matDesc.roughnessFactor ?? 1.0);
        mi.setFloat3Parameter("emissive", matDesc.emissiveFactor ?? [0, 0, 0]);
        mi.setIntParameter("useVertexColors", vertexColors ? 1 : 0);
        mi.setDoubleSided(Boolean(doubleSideOverride || matDesc.doubleSided));
        if (alphaMode === "MASK") mi.setMaskThreshold(matDesc.alphaCutoff ?? 0.5);

        const pbrSlots = [
            ["baseColorTexture", "baseColorMap", true],
            ["metallicRoughnessTexture", "metallicRoughnessMap", false],
            ["normalTexture", "normalMap", false],
            ["occlusionTexture", "occlusionMap", false],
            ["emissiveTexture", "emissiveMap", true],
        ];
        for (const [slotField, paramName, srgb] of pbrSlots) {
            const ref = matDesc[slotField];
            if (!ref) continue;
            if ((ref.texCoord ?? 0) !== 0) {
                recordNotDrawn({ layer, key: `${matKey}/${slotField}`, reason: `uses TEXCOORD_${ref.texCoord}; only TEXCOORD_0 is drawn` });
                continue;
            }
            const resolved = resolveTexture(layer, ref.texture, srgb);
            if (resolved) {
                mi.setTextureParameter(paramName, resolved.tex, resolved.sampler);
                if (resolved.asymmetricWrap) mi.samplerDiagnostics.push(`${slotField}:asymmetric-wrap-collapsed-to-wrapS`);
            }
        }
        if (matDesc.normalTexture?.scale !== undefined) {
            mi.setFloatParameter("normalScale", matDesc.normalTexture.scale);
        }
        if (matDesc.occlusionTexture?.strength !== undefined) {
            mi.setFloatParameter("aoStrength", matDesc.occlusionTexture.strength);
        }
        return mi;
    };

    const buildTextRenderable = (entity, layer, parentEnt, rec) => {
        const text = entity.components.text;
        if (typeof createCanvas !== "function") throw new Error(`${where(entity)}: authored Text requires a canvas factory`);
        const [horizontal = "BEGIN", vertical = "FIRST"] = text.justify;
        if (horizontal === "FIRST") throw new Error(`${where(entity)}: FIRST horizontal justification is unsupported`);
        const canvas = createCanvas();
        const ctx = canvas?.getContext?.("2d");
        if (!ctx) throw new Error(`${where(entity)}: no 2D text context`);
        const pixels = 64, spacing = pixels, pad = 8, lines = text.string;
        ctx.font = `${pixels}px serif`;
        const widths = lines.map((line) => ctx.measureText(line).width);
        const width = Math.max(1, ...widths);
        const height = Math.max(pixels, lines.length * spacing);
        if (!Number.isFinite(width) || width > 8192 || height > 8192) throw new Error(`${where(entity)}: text texture exceeds supported size`);
        canvas.width = Math.ceil(width + pad * 2);
        canvas.height = Math.ceil(height + pad * 2);
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.font = `${pixels}px serif`;
        ctx.textBaseline = "alphabetic";
        ctx.fillStyle = "white";
        lines.forEach((line, i) => {
            const x = pad + (horizontal === "MIDDLE" ? (width - widths[i]) / 2 : horizontal === "END" ? width - widths[i] : 0);
            ctx.fillText(line, x, pad + pixels * 0.8 + i * spacing);
        });

        const texHandle = adapter.createCanvasTexture(canvas, { linearFilter: true });
        rec.ownedCanvasTexHandles.push(texHandle);
        const scale = text.size / pixels;
        const left = horizontal === "MIDDLE" ? -width / 2 : horizontal === "END" ? -width : 0;
        const top = vertical === "MIDDLE" ? height / 2 : vertical === "END" ? height : vertical === "BEGIN" ? 0 : pixels * 0.8;
        const plane = buildParametricGeometry({
            type: "plane",
            width: canvas.width * scale,
            height: canvas.height * scale,
            offsetX: (left + width / 2) * scale,
            offsetY: (top - height / 2) * scale,
            withTexcoord: false,
        });
        const { vb, ib } = buildVertexAndIndexBuffers({
            positions: plane.positions,
            normals: plane.normals,
            uvs: plane.uvs,
            indices: plane.indices,
            drawMode: 4,
        });
        rec.ownedVbs.push(vb);
        rec.ownedIbs.push(ib);

        const matDesc = scene.asset(layer, "materials", text.material);
        const mi = createMaterialInstanceFor(text.material, matDesc, layer, { doubleSideOverride: true });
        mi.alphaMode = 1;
        mi.setMaskThreshold(0.01);
        const sampler = new Filament.TextureSampler(
            Filament.MinFilter.LINEAR,
            Filament.MagFilter.LINEAR,
            Filament.WrapMode.CLAMP_TO_EDGE,
        );
        mi.setTextureParameter("diffuseMap", texHandle._tex, sampler);
        mi.setTextureParameter("emissiveMap", texHandle._tex, sampler);
        rec.ownedMis.push(mi);

        const rEnt = allocateEntity(parentEnt, IDENTITY_MAT4);
        rec.ownedEntities.push(rEnt);
        rec.renderEntities.push(rEnt);
        const bounds = computeBounds(plane.positions);
        new Filament.RenderableManager.Builder(1)
            .boundingBox(bounds)
            .geometry(0, Filament.RenderableManager$PrimitiveType.TRIANGLES, vb, ib, 0, ib.indexCount)
            .material(0, mi)
            .culling(false)
            .build(engine, rEnt);

        if (isEntityChainVisible(rec.ref)) filamentScene.addEntity(rEnt);

        const bvh = buildTriangleBvh(plane.positions, plane.indices);
        rec.pickEntries.push({
            ref: rec.ref,
            primitive: 0,
            isVisible: () => isEntityChainVisible(rec.ref),
            isNotDrawn: () => notDrawnRefSet.has(refKey(rec.ref)),
            prepareSurface: () => ({
                space: "local",
                worldMatrix: getRenderedEntityWorldMatrix(rec.ref),
                bvh,
                positions: plane.positions,
                uvs: null,
                hasTexcoord0: false,
                geometryType: "mesh",
                doubleSided: true,
            }),
        });
    };

    const getRenderedEntityWorldMatrix = (ref) => {
        const k = refKey(ref);
        if (billboards.has(k)) {
            const bb = billboards.get(k);
            return Array.from(tcm.getWorldTransform(tcm.getInstance(bb.entity)));
        }
        const rec = entityRecords.get(k);
        if (rec?.entity) {
            return Array.from(tcm.getWorldTransform(tcm.getInstance(rec.entity)));
        }
        return scene.worldMatrix(ref);
    };

    const buildMeshRenderables = (entity, layer, parentEnt, rec) => {
        const meshComp = entity.components.mesh;
        meshComp.primitives.forEach((primSpec, primIndex) => {
            const g = scene.asset(layer, "geometries", primSpec.geometry);
            const matDesc = scene.asset(layer, "materials", primSpec.material);

            let positions, normals, tangents = null, uvs = null, colors = null, indices, drawMode = 4;
            let geometryType = g.type;
            let hasTexcoord0 = false;

            if (g.type === "box" || g.type === "sphere" || g.type === "cylinder" || g.type === "cone") {
                const built = buildParametricGeometry(
                    g.type === "box"
                        ? { type: "box", width: g.size[0], height: g.size[1], depth: g.size[2] }
                        : g.type === "sphere"
                            ? { type: "sphere", radius: g.radius, widthSegments: 32, heightSegments: 16 }
                            : g.type === "cylinder"
                                ? { type: "cylinder", radiusTop: g.radius, radiusBottom: g.radius, height: g.height, radialSegments: 32 }
                                : { type: "cone", radius: g.radius ?? g.bottomRadius ?? 0.5, height: g.height, radialSegments: 32 },
                );
                positions = built.positions;
                normals = built.normals;
                uvs = built.uvs;
                indices = built.indices;
                drawMode = 4;
                geometryType = g.type;
                hasTexcoord0 = false; // SCENE-CONTRACT section 15.5: parametric shapes omit UV on pick
            } else if (g.type === "mesh") {
                const mode = g.mode ?? 4;
                if (!Number.isInteger(mode) || mode < 0 || mode > 6) {
                    throw new Error(`${primSpec.geometry}: mode ${mode} is not a mesh mode`);
                }
                positions = Float32Array.from(g.attributes.POSITION);
                const vertexCount = Math.floor(positions.length / 3);
                normals = g.attributes.NORMAL ? Float32Array.from(g.attributes.NORMAL) : null;
                tangents = g.attributes.TANGENT ? Float32Array.from(g.attributes.TANGENT) : null;
                if (g.attributes.TEXCOORD_0) {
                    uvs = Float32Array.from(g.attributes.TEXCOORD_0);
                    hasTexcoord0 = true;
                }
                if (g.attributes.COLOR_0) {
                    colors = Float32Array.from(g.attributes.COLOR_0);
                }
                const normTopo = normalizePrimitiveTopology(g.indices, vertexCount, mode);
                drawMode = normTopo.drawMode;
                indices = normTopo.indices;
                geometryType = "mesh";
            } else {
                throw new Error(`${primSpec.geometry}: geometry type ${g.type} is not drawn`);
            }

            const { vb, ib, computedNormals } = buildVertexAndIndexBuffers({
                positions,
                normals,
                tangents,
                uvs,
                colors,
                indices,
                drawMode,
            });
            rec.ownedVbs.push(vb);
            rec.ownedIbs.push(ib);

            const mi = createMaterialInstanceFor(primSpec.material, matDesc, layer, {
                vertexColors: Boolean(colors),
            });
            rec.ownedMis.push(mi);

            const rEnt = allocateEntity(parentEnt, IDENTITY_MAT4);
            rec.ownedEntities.push(rEnt);
            rec.renderEntities.push(rEnt);

            const bounds = computeBounds(positions);
            const filPrimType = drawMode === 0
                ? Filament.RenderableManager$PrimitiveType.POINTS
                : drawMode === 1
                    ? Filament.RenderableManager$PrimitiveType.LINES
                    : drawMode === 3
                        ? Filament.RenderableManager$PrimitiveType.LINE_STRIP
                        : Filament.RenderableManager$PrimitiveType.TRIANGLES;

            let mtb = null;
            if (Array.isArray(g.morphTargets) && g.morphTargets.length > 0) {
                mtb = new Filament.MorphTargetBuffer.Builder()
                    .vertexCount(Math.floor(positions.length / 3))
                    .count(g.morphTargets.length)
                    .withPositions(true)
                    .withTangents(true)
                    .build(engine);
                g.morphTargets.forEach((mt, tIdx) => {
                    if (mt.POSITION) mtb.setPositionsAt(engine, tIdx, Float32Array.from(mt.POSITION));
                    if (mt.NORMAL) mtb.setTangentsAt(engine, tIdx, Float32Array.from(mt.NORMAL));
                });
                rec.ownedMtbs.push(mtb);
            }

            const rBuilder = new Filament.RenderableManager.Builder(1)
                .boundingBox(bounds)
                .geometry(0, filPrimType, vb, ib, 0, ib.indexCount)
                .material(0, mi)
                .culling(true);
            if (mtb) rBuilder.morphing(mtb);
            rBuilder.build(engine, rEnt);

            const rInst = rm.getInstance(rEnt);
            rm.setDeformMetadata(rInst, { baseNormals: computedNormals });
            if (mtb && g.morphWeights?.length > 0) {
                rm.setMorphWeights(rInst, Float32Array.from(g.morphWeights));
            }

            if (isEntityChainVisible(rec.ref)) filamentScene.addEntity(rEnt);

            const dynState = {
                positions,
                normals: computedNormals,
                uvs,
                indices,
                bvh: drawMode === 4 ? buildTriangleBvh(positions, indices) : null,
                vb,
                rEnt,
                mtb,
                morphTargets: g.morphTargets ?? null,
                morphWeights: g.morphWeights ? Float32Array.from(g.morphWeights) : null,
            };

            if (g.dynamic || mtb) {
                const dynKey = `${layer}\u0000${primSpec.geometry}`;
                const list = dynamicGeometries.get(dynKey) ?? [];
                list.push(dynState);
                dynamicGeometries.set(dynKey, list);
            }

            if (drawMode === 4) {
                rec.pickEntries.push({
                    ref: rec.ref,
                    primitive: primIndex,
                    isVisible: () => isEntityChainVisible(rec.ref),
                    isNotDrawn: () => notDrawnRefSet.has(refKey(rec.ref)),
                    prepareSurface: () => {
                        if (dynState.morphTargets && dynState.morphWeights?.some((w) => Math.abs(w) > 1e-7)) {
                            const def = evaluateDeformedMesh({
                                basePositions: dynState.positions,
                                baseNormals: dynState.normals,
                                morphTargets: dynState.morphTargets,
                                morphWeights: dynState.morphWeights,
                            });
                            return {
                                space: "local",
                                worldMatrix: getRenderedEntityWorldMatrix(rec.ref),
                                bvh: buildTriangleBvh(def.positions, dynState.indices),
                                positions: def.positions,
                                uvs: dynState.uvs,
                                hasTexcoord0,
                                geometryType,
                                doubleSided: Boolean(matDesc.doubleSided || matDesc.model === "classic"),
                            };
                        }
                        return {
                            space: "local",
                            worldMatrix: getRenderedEntityWorldMatrix(rec.ref),
                            bvh: dynState.bvh,
                            positions: dynState.positions,
                            uvs: dynState.uvs,
                            hasTexcoord0,
                            geometryType,
                            doubleSided: Boolean(matDesc.doubleSided || matDesc.model === "classic"),
                        };
                    },
                });
            }
        });
    };

    const buildLightComponent = (entity, parentEnt, rec) => {
        const light = entity.components.light;
        if (light.type === "directional" && entity.parent !== null && light.scope !== "global") {
            throw new Error(`${where(entity)}: subtree-scoped lighting is unsupported`);
        }
        const lEnt = allocateEntity(parentEnt, IDENTITY_MAT4);
        rec.ownedEntities.push(lEnt);
        rec.lightEntities.push(lEnt);

        // Photometric calibration (FILAMENT-RENDERER-SPEC-V0 section 4.4.4):
        // directional lux = intensity * PI; punctual lumens = intensity * 4 * PI
        const filType = light.type === "directional"
            ? Filament.LightManager$Type.DIRECTIONAL
            : light.type === "point"
                ? Filament.LightManager$Type.POINT
                : light.type === "spot"
                    ? Filament.LightManager$Type.FOCUSED_SPOT
                    : null;
        if (filType === null) throw new Error(`${where(entity)}: ${light.type} lights are not drawn`);

        const physicalIntensity = light.type === "directional"
            ? (light.intensity ?? 1) * Math.PI
            : (light.intensity ?? 1) * 4 * Math.PI;

        const builder = new Filament.LightManager.Builder(filType)
            .color(light.color ?? [1, 1, 1])
            .intensity(physicalIntensity)
            .direction(light.direction ?? [0, 0, -1]);
        if (light.range != null) builder.falloff(light.range);
        if (light.type === "spot") {
            const { innerConeAngle = 0, outerConeAngle = Math.PI / 4 } = light.spot ?? {};
            builder.spotLightCone(innerConeAngle, outerConeAngle);
        }
        builder.build(engine, lEnt);

        if (light.ambientIntensity) {
            rec.ambientContribution = [
                (light.color?.[0] ?? 1) * light.ambientIntensity,
                (light.color?.[1] ?? 1) * light.ambientIntensity,
                (light.color?.[2] ?? 1) * light.ambientIntensity,
            ];
        }
        if (isEntityChainVisible(rec.ref)) filamentScene.addEntity(lEnt);
    };

    const buildBody = (ref) => {
        const entity = scene.get(ref);

        // Family C: articulated-splat (truthful unavailable + non-fatal notDrawn in M6 WebGL2 baseline)
        if (entity.components?.splat) {
            const splatComp = entity.components.splat;
            const splatKey = splatComp.asset;
            const denied = unavailableAvatarCap(["articulatedSplat"]);
            if (denied) {
                recordNotDrawn({ layer: ref.layer, id: ref.id, key: splatKey, reason: denied.reason });
                bodies.set(refKey(ref), {
                    ref,
                    kind: "splat-notdrawn",
                    splatKey,
                    freed: false,
                });
                return;
            }
            recordNotDrawn({
                layer: ref.layer,
                id: ref.id,
                key: splatKey,
                reason: "Core Filament WebGL2 has no verified splatRasterizerProof; omitted cleanly.",
            });
            bodies.set(refKey(ref), { ref, kind: "splat-notdrawn", splatKey, freed: false });
            return;
        }

        const skin = entity.components.skin;

        // Legacy avatar-render/1 body bridge
        if (Object.hasOwn(skin, "body")) {
            const bodyKey = skin.body;
            const denied = unavailableAvatarCap(["skinnedMesh"]);
            if (denied) {
                recordNotDrawn({ layer: ref.layer, id: ref.id, key: bodyKey, reason: denied.reason });
                return;
            }
            const asset = scene.asset(ref.layer, "bodies", bodyKey);
            const binding = adapter.bindSkin(asset);
            if (!binding?.supported) {
                recordNotDrawn({ layer: ref.layer, id: ref.id, key: bodyKey, reason: `no body: ${binding?.reason ?? "unsupported"}` });
                return;
            }
            binding._setVisible(entity.visible !== false && scene.layer(ref.layer).visible);
            adapter.setSkinPose(binding, shiftPoseByRtc(ref.layer, skin.pose));
            bodies.set(refKey(ref), {
                ref,
                kind: "legacy-skin",
                bodyKey,
                asset,
                binding,
                jointWorldByRole: binding._jointWorldByRole,
                pickEntries: binding._pickEntries || [],
                freed: false,
            });
            return;
        }

        // Modular v0.8 Family A (`skinned-mesh`) & Family B (`procedural-mesh`)
        const reqCaps = ["skinnedMesh"];
        if (skin.meshes.length > 1 || skin.meshes.some((m) => m.hiding)) reqCaps.push("multiMeshSkeleton");
        if (skin.representation === "procedural-mesh") reqCaps.push("proceduralGeometry");
        const denied = unavailableAvatarCap(reqCaps);
        if (denied) {
            recordNotDrawn({ layer: ref.layer, id: ref.id, key: skin.skeleton, reason: denied.reason });
            return;
        }

        try {
            const skelAsset = scene.asset(ref.layer, "skeletons", skin.skeleton);
            const skeletonState = {
                jointIds: [...skelAsset.jointIds],
                parentJointIds: [...skelAsset.parentJointIds],
                bindLocalMatrices: skelAsset.bindLocalMatrices.map((m) => [...m]),
                inverseBindMatrices: skelAsset.inverseBindMatrices.map((m) => [...m]),
                roleMap: skelAsset.roleMap ? { ...skelAsset.roleMap } : {},
            };

            const holderEnt = allocateEntity(null, skin.pose?.rootMatrix ?? IDENTITY_MAT4);
            const sb = new Filament.SkinningBuffer.Builder()
                .boneCount(skeletonState.jointIds.length)
                .build(engine);

            const ownedEntities = [holderEnt];
            const renderEntities = [];
            const ownedVbs = [];
            const ownedIbs = [];
            const ownedMis = [];
            const ownedMtbs = [];
            const slotRecords = new Map();
            const dynGeomEntries = new Map();
            const pickEntries = [];
            const jointWorldByRole = new Map();

            let lastPalette = new Float32Array(skeletonState.jointIds.length * 16);
            let lastRootMatrix = Array.from(IDENTITY_MAT4);

            for (const slot of sortSkinSlots(skin.meshes)) {
                const slotPrims = [];
                slot.primitives.forEach((primSpec, pIdx) => {
                    const g = scene.asset(ref.layer, "geometries", primSpec.geometry);
                    const matDesc = scene.asset(ref.layer, "materials", primSpec.material);
                    if (g?.type !== "mesh" || !g.attributes?.POSITION) {
                        throw new TypeError(`Invalid avatar mesh geometry ${primSpec.geometry}`);
                    }
                    const basePositions = Float32Array.from(g.attributes.POSITION);
                    const vertexCount = Math.floor(basePositions.length / 3);
                    const baseNormals = g.attributes.NORMAL ? Float32Array.from(g.attributes.NORMAL) : null;
                    const uvs = g.attributes.TEXCOORD_0 ? Float32Array.from(g.attributes.TEXCOORD_0) : null;
                    const hasTexcoord0 = Boolean(uvs);
                    const colors = g.attributes.COLOR_0 ? Float32Array.from(g.attributes.COLOR_0) : null;
                    const joints0 = g.attributes.JOINTS_0 ? Uint16Array.from(g.attributes.JOINTS_0) : null;
                    const weights0 = g.attributes.WEIGHTS_0 ? Float32Array.from(g.attributes.WEIGHTS_0) : null;

                    const baseIndices = g.indices
                        ? Uint32Array.from(g.indices)
                        : Uint32Array.from({ length: vertexCount }, (_, k) => k);
                    const primHiding = resolvePrimitiveHiding(slot.hiding, pIdx, primSpec.geometry);
                    const activeIndices = buildActiveTriangleIndices(baseIndices, primHiding);

                    const { vb, ib, computedNormals } = buildVertexAndIndexBuffers({
                        positions: basePositions,
                        normals: baseNormals,
                        uvs,
                        colors,
                        indices: activeIndices,
                        drawMode: 4,
                    });
                    ownedVbs.push(vb);
                    ownedIbs.push(ib);

                    let mtb = null;
                    if (Array.isArray(g.morphTargets) && g.morphTargets.length > 0) {
                        mtb = new Filament.MorphTargetBuffer.Builder()
                            .vertexCount(vertexCount)
                            .count(g.morphTargets.length)
                            .withPositions(true)
                            .withTangents(true)
                            .build(engine);
                        g.morphTargets.forEach((mt, tIdx) => {
                            if (mt.POSITION) mtb.setPositionsAt(engine, tIdx, Float32Array.from(mt.POSITION));
                            if (mt.NORMAL) mtb.setTangentsAt(engine, tIdx, Float32Array.from(mt.NORMAL));
                        });
                        ownedMtbs.push(mtb);
                    }

                    const mi = createMaterialInstanceFor(primSpec.material, matDesc, ref.layer, {
                        skinned: Boolean(joints0 && weights0),
                        vertexColors: Boolean(colors),
                    });
                    ownedMis.push(mi);

                    const rEnt = allocateEntity(holderEnt, IDENTITY_MAT4);
                    ownedEntities.push(rEnt);
                    renderEntities.push(rEnt);

                    const bounds = computeBounds(basePositions);
                    const rBuilder = new Filament.RenderableManager.Builder(1)
                        .boundingBox(bounds)
                        .geometry(0, Filament.RenderableManager$PrimitiveType.TRIANGLES, vb, ib, 0, activeIndices.length)
                        .material(0, mi)
                        .culling(false);
                    if (joints0 && weights0) rBuilder.skinning(sb, skeletonState.jointIds.length);
                    if (mtb) rBuilder.morphing(mtb);
                    rBuilder.build(engine, rEnt);

                    const rInst = rm.getInstance(rEnt);
                    rm.setDeformMetadata(rInst, {
                        baseNormals: computedNormals,
                        joints0,
                        weights0,
                    });
                    if (mtb && g.morphWeights?.length > 0) {
                        rm.setMorphWeights(rInst, Float32Array.from(g.morphWeights));
                    }

                    if (entity.visible !== false && scene.layer(ref.layer).visible) {
                        filamentScene.addEntity(rEnt);
                    }

                    const primRecord = {
                        pIdx,
                        geomKey: primSpec.geometry,
                        basePositions,
                        baseNormals: computedNormals,
                        uvs,
                        hasTexcoord0,
                        joints0,
                        weights0,
                        baseIndices,
                        activeIndices,
                        vb,
                        ib,
                        rEnt,
                        mtb,
                        morphTargets: g.morphTargets ?? null,
                        morphWeights: g.morphWeights ? Float32Array.from(g.morphWeights) : null,
                        doubleSided: Boolean(matDesc.doubleSided),
                    };
                    slotPrims.push(primRecord);

                    const dList = dynGeomEntries.get(primSpec.geometry) ?? [];
                    dList.push(primRecord);
                    dynGeomEntries.set(primSpec.geometry, dList);

                    pickEntries.push({
                        ref,
                        primitive: pIdx,
                        isVisible: () => isEntityChainVisible(ref) && primRecord.activeIndices.length >= 3,
                        isNotDrawn: () => notDrawnRefSet.has(refKey(ref)),
                        prepareSurface: () => {
                            const deformed = evaluateDeformedMesh({
                                basePositions: primRecord.basePositions,
                                baseNormals: primRecord.baseNormals,
                                morphTargets: primRecord.morphTargets,
                                morphWeights: primRecord.morphWeights,
                                joints0: primRecord.joints0,
                                weights0: primRecord.weights0,
                                paletteF32: lastPalette,
                                rootMatrix: lastRootMatrix,
                            });
                            return {
                                space: "world",
                                bvh: buildTriangleBvh(deformed.positions, primRecord.activeIndices),
                                positions: deformed.positions,
                                uvs: primRecord.uvs,
                                hasTexcoord0: primRecord.hasTexcoord0,
                                geometryType: "mesh",
                                doubleSided: true,
                            };
                        },
                    });
                });
                slotRecords.set(slot.slotId, slotPrims);
            }

            const applyPose = (pose) => {
                const { rootMatrix, holderGlobals, paletteF32 } = evaluateSkinningPalette(skeletonState, shiftPoseByRtc(ref.layer, pose));
                lastPalette = paletteF32;
                lastRootMatrix = rootMatrix;
                tcm.setTransform(tcm.getInstance(holderEnt), rootMatrix);
                sb.setBonesFromMatrices(engine, paletteF32, 0);

                jointWorldByRole.clear();
                const idxById = new Map(skeletonState.jointIds.map((id, idx) => [id, idx]));
                for (const [role, jId] of Object.entries(skeletonState.roleMap)) {
                    const jIdx = idxById.get(jId);
                    if (jIdx !== undefined && holderGlobals[jIdx]) {
                        jointWorldByRole.set(role, multiplyMat4(rootMatrix, holderGlobals[jIdx]));
                    }
                }
            };

            applyPose(skin.pose);

            bodies.set(refKey(ref), {
                ref,
                kind: "modular-skin",
                skeletonKey: skin.skeleton,
                slotSignature: slotSignatureOf(skin),
                skeletonState,
                holderEnt,
                sb,
                ownedEntities,
                renderEntities,
                ownedVbs,
                ownedIbs,
                ownedMis,
                ownedMtbs,
                slotRecords,
                dynGeomEntries,
                pickEntries,
                jointWorldByRole,
                applyPose,
                getDeformedWorldVertices(slotId = null) {
                    const targetSlot = slotId ? slotRecords.get(slotId)?.[0] : [...slotRecords.values()][0]?.[0];
                    if (!targetSlot) return null;
                    return evaluateDeformedMesh({
                        basePositions: targetSlot.basePositions,
                        baseNormals: targetSlot.baseNormals,
                        morphTargets: targetSlot.morphTargets,
                        morphWeights: targetSlot.morphWeights,
                        joints0: targetSlot.joints0,
                        weights0: targetSlot.weights0,
                        paletteF32: lastPalette,
                        rootMatrix: lastRootMatrix,
                    }).positions;
                },
                freed: false,
            });
        } catch (error) {
            recordNotDrawn({ layer: ref.layer, id: ref.id, key: skin.skeleton, reason: error?.message ?? String(error) });
        }
    };

    const freeBody = (body) => {
        if (!body || body.freed) return;
        body.freed = true;
        bodies.delete(refKey(body.ref));
        if (body.kind === "splat-notdrawn") return;
        if (body.kind === "legacy-skin") {
            adapter.disposeSkin(body.binding);
            return;
        }
        for (const rEnt of body.renderEntities) filamentScene.remove(rEnt);
        for (const ent of [...body.ownedEntities].reverse()) freeAllocatedEntity(ent);
        for (const mi of body.ownedMis) engine.destroyMaterialInstance(mi);
        for (const ib of body.ownedIbs) engine.destroyIndexBuffer(ib);
        for (const vb of body.ownedVbs) engine.destroyVertexBuffer(vb);
        for (const mtb of body.ownedMtbs) engine.destroyMorphTargetBuffer(mtb);
        if (body.sb) engine.destroySkinningBuffer(body.sb);
    };

    const buildEntity = (ref, asParent = false) => {
        const entity = scene.get(ref);
        const components = entity.components ?? {};
        const layer = ref.layer;
        if (components.camera?.arrival && !arrival) arrival = ref;
        if (components.skin || components.splat) {
            buildBody(ref);
            return;
        }
        if (DATA_ONLY.some((name) => components[name]) && !components.mesh && !components.text && !components.light && !asParent) {
            return;
        }

        const parentRec = entity.parent !== null ? entityRecords.get(refKey({ layer, id: entity.parent })) : null;
        const parentEnt = parentRec?.entity || anchorFor(ref, entity) || layerRoots.get(layer)?.entity || null;
        const localMat = composeTRS(entity.transform.translation, entity.transform.rotation, entity.transform.scale);
        const ownEnt = allocateEntity(parentEnt, localMat);

        const rec = {
            ref,
            layer,
            entity: ownEnt,
            ownedEntities: [ownEnt],
            renderEntities: [],
            lightEntities: [],
            ownedVbs: [],
            ownedIbs: [],
            ownedMis: [],
            ownedMtbs: [],
            ownedCanvasTexHandles: [],
            pickEntries: [],
            ambientContribution: null,
        };
        entityRecords.set(refKey(ref), rec);

        if (components.light) buildLightComponent(entity, ownEnt, rec);
        if (components.text) buildTextRenderable(entity, layer, ownEnt, rec);
        else if (components.mesh) buildMeshRenderables(entity, layer, ownEnt, rec);

        // No `id` here: the entity itself, its mesh and what hangs from it are drawn; only these splats are not.
        for (const name of components.splatField?.splats ?? []) {
            recordNotDrawn({ layer, key: name, reason: "still Gaussian splats are not drawn by the Filament view" });
        }

        if (components.billboard) {
            billboards.set(refKey(ref), { entity: ownEnt, ref });
        }
    };

    const freeEntity = (entityKeyStr) => {
        const body = bodies.get(entityKeyStr);
        if (body) freeBody(body);

        const anchor = anchors.get(entityKeyStr);
        if (anchor) {
            freeAllocatedEntity(anchor.entity);
            anchors.delete(entityKeyStr);
        }

        billboards.delete(entityKeyStr);
        const rec = entityRecords.get(entityKeyStr);
        if (!rec) return;
        entityRecords.delete(entityKeyStr);

        for (const rEnt of rec.renderEntities) filamentScene.remove(rEnt);
        for (const lEnt of rec.lightEntities) filamentScene.remove(lEnt);
        for (const ent of [...rec.ownedEntities].reverse()) freeAllocatedEntity(ent);
        for (const mi of rec.ownedMis) engine.destroyMaterialInstance(mi);
        for (const ib of rec.ownedIbs) engine.destroyIndexBuffer(ib);
        for (const mtb of rec.ownedMtbs) engine.destroyMorphTargetBuffer(mtb);
        for (const vb of rec.ownedVbs) {
            for (const list of dynamicGeometries.values()) {
                for (let idx = list.length - 1; idx >= 0; idx--) {
                    if (list[idx].vb === vb) list.splice(idx, 1);
                }
            }
            engine.destroyVertexBuffer(vb);
        }
        for (const h of rec.ownedCanvasTexHandles) h.dispose();
    };

    const buildLayer = (layerName) => {
        const header = scene.layer(layerName);
        tcm.openLocalTransformTransaction();
        try {
            const offset = rtcOffsetForLayer(layerName);
            const tr = header.placement.translation;
            const lMat = composeTRS([tr[0] + offset[0], tr[1] + offset[1], tr[2] + offset[2]], header.placement.rotation, header.placement.scale);
            const rootEnt = allocateEntity(null, lMat);
            layerRoots.set(layerName, { entity: rootEnt, header });
            const refs = scene.find({ layer: layerName });
            const parents = new Set(refs.map((r) => scene.get(r).parent).filter((id) => id !== null));
            for (const r of refs) buildEntity(r, parents.has(r.id));
        } finally {
            tcm.commitLocalTransformTransaction();
        }
        return header;
    };

    const dropLayer = (layerName) => {
        for (const [eKey, rec] of [...entityRecords]) {
            if (rec.layer === layerName) freeEntity(eKey);
        }
        for (const body of [...bodies.values()]) {
            if (body.ref.layer === layerName) freeBody(body);
        }
        for (const [ndIdx, nd] of [...notDrawn.entries()].reverse()) {
            if (nd.layer === layerName) {
                if (nd.id) notDrawnRefSet.delete(`${nd.layer}\u0000${nd.id}`);
                notDrawn.splice(ndIdx, 1);
            }
        }
        const prefix = `${layerName}\u0000`;
        for (const [cKey, entry] of [...textures]) {
            if (!cKey.startsWith(prefix)) continue;
            textures.delete(cKey);
            if (entry?.tex && adapter._ledger.isLive("textures", entry.tex)) {
                engine.destroyTexture(entry.tex);
            }
        }
        for (const [dKey, pending] of [...decodedBitmaps]) {
            if (!dKey.startsWith(prefix)) continue;
            decodedBitmaps.delete(dKey);
            pending.then((bmp) => bmp?.close?.(), () => {});
        }
        for (const [imgKey] of [...imageTextures]) if (imgKey.startsWith(prefix)) imageTextures.delete(imgKey);
        for (const [srcKey] of [...assetSources]) if (srcKey.startsWith(prefix)) assetSources.delete(srcKey);
        for (const [dynKey] of [...dynamicGeometries]) if (dynKey.startsWith(prefix)) dynamicGeometries.delete(dynKey);

        const lr = layerRoots.get(layerName);
        if (lr) {
            freeAllocatedEntity(lr.entity);
            layerRoots.delete(layerName);
        }
        looseHeaders.delete(layerName);
        const idx = contentLayers.indexOf(layerName);
        if (idx >= 0) contentLayers.splice(idx, 1);
    };

    const syncEnvironmentAndHeadlight = () => {
        const resolvedEnv = resolveActiveEnvironment(scene);
        activeEnvLayer = resolvedEnv?.layer ?? null;
        const env = resolvedEnv?.environment ?? null;

        if (env?.background?.skyColor) {
            if (setSkyColor) setSkyColor(screenSky(env.background.skyColor));
            else adapter._setSceneSkyColor(screenSky(env.background.skyColor));
        } else if (setSkyColor) {
            setSkyColor(null);
        } else {
            adapter._setSceneSkyColor(null);
        }

        let ambient = [0, 0, 0];
        if (env?.color) {
            const mul = env.intensity ?? 1;
            ambient = [env.color[0] * mul, env.color[1] * mul, env.color[2] * mul];
        }
        for (const rec of entityRecords.values()) {
            if (rec.ambientContribution && isEntityChainVisible(rec.ref)) {
                ambient[0] += rec.ambientContribution[0];
                ambient[1] += rec.ambientContribution[1];
                ambient[2] += rec.ambientContribution[2];
            }
        }
        filamentScene._ambientRgb = ambient;
        if (!isSecondary) {
            adapter._sceneRootHandle.userData.activeEnvironmentLayer = activeEnvLayer;
        }

        const resolvedNav = resolveActiveNavigation(scene);
        if (!isSecondary) {
            adapter._sceneRootHandle.userData.activeNavigationLayer = resolvedNav?.layer ?? null;
        }
        const wantHeadlight = Boolean(resolvedNav?.navigation?.headlight);
        if (wantHeadlight && !headlightEntity) {
            headlightEntity = allocateEntity(null, IDENTITY_MAT4);
            new Filament.LightManager.Builder(Filament.LightManager$Type.DIRECTIONAL)
                .color([1, 1, 1])
                .intensity(Math.PI)
                .direction([0, 0, -1])
                .build(engine, headlightEntity);
            filamentScene.addEntity(headlightEntity);
        } else if (!wantHeadlight && headlightEntity) {
            freeAllocatedEntity(headlightEntity);
            headlightEntity = null;
        }
    };

    const updateEntityStateInPlace = (ref) => {
        const entity = scene.get(ref);
        const visible = isEntityChainVisible(ref);
        const body = bodies.get(refKey(ref));
        if (body) {
            if (body.kind === "modular-skin") {
                for (const rEnt of body.renderEntities) {
                    if (visible) filamentScene.addEntity(rEnt);
                    else filamentScene.remove(rEnt);
                }
            } else if (body.kind === "legacy-skin") {
                body.binding._setVisible(visible);
            }
        }
        const rec = entityRecords.get(refKey(ref));
        if (!rec) return;
        const localMat = composeTRS(entity.transform.translation, entity.transform.rotation, entity.transform.scale);
        tcm.setTransform(tcm.getInstance(rec.entity), localMat);
        for (const rEnt of rec.renderEntities) {
            if (visible) filamentScene.addEntity(rEnt);
            else filamentScene.remove(rEnt);
        }
        for (const lEnt of rec.lightEntities) {
            if (visible) filamentScene.addEntity(lEnt);
            else filamentScene.remove(lEnt);
        }
    };

    const updateDynamicGeometryInPlace = (geometryKeyStr, writtenAttrs) => {
        const [layer, gName] = geometryKeyStr.split("\u0000");
        let g;
        try { g = scene.asset(layer, "geometries", gName); } catch { return; }

        const updateRecord = (entry) => {
            if (writtenAttrs.has("POSITION") || writtenAttrs.has("NORMAL")) {
                entry.positions = Float32Array.from(g.attributes.POSITION);
                entry.normals = g.attributes.NORMAL
                    ? Float32Array.from(g.attributes.NORMAL)
                    : computeVertexNormals(entry.positions, entry.indices ?? entry.activeIndices);
                const orient = new Filament.SurfaceOrientation$Builder()
                    .vertexCount(Math.floor(entry.positions.length / 3))
                    .positions(entry.positions)
                    .normals(entry.normals)
                    .build();
                const quats = orient.getQuats();
                orient.delete();

                const posWrap = Filament.Buffer(entry.positions);
                entry.vb.setBufferAt(engine, 0, posWrap);
                posWrap.delete();

                const tanWrap = Filament.Buffer(quats);
                entry.vb.setBufferAt(engine, 1, tanWrap);
                tanWrap.delete();

                const rInst = rm.getInstance(entry.rEnt);
                rm.setAxisAlignedBoundingBox(rInst, computeBounds(entry.positions));
                if (entry.bvh) entry.bvh = buildTriangleBvh(entry.positions, entry.indices);
            }
            if (writtenAttrs.has("MORPH_WEIGHTS") && entry.mtb && g.morphWeights?.length > 0) {
                entry.morphWeights = Float32Array.from(g.morphWeights);
                rm.setMorphWeights(rm.getInstance(entry.rEnt), entry.morphWeights);
            }
        };

        for (const entry of dynamicGeometries.get(geometryKeyStr) ?? []) updateRecord(entry);
        for (const body of bodies.values()) {
            if (body.ref.layer !== layer || body.kind !== "modular-skin") continue;
            for (const primRec of body.dynGeomEntries.get(gName) ?? []) {
                if (writtenAttrs.has("POSITION") || writtenAttrs.has("NORMAL")) {
                    primRec.basePositions = Float32Array.from(g.attributes.POSITION);
                    primRec.baseNormals = g.attributes.NORMAL
                        ? Float32Array.from(g.attributes.NORMAL)
                        : computeVertexNormals(primRec.basePositions, primRec.baseIndices);
                    const orient = new Filament.SurfaceOrientation$Builder()
                        .vertexCount(Math.floor(primRec.basePositions.length / 3))
                        .positions(primRec.basePositions)
                        .normals(primRec.baseNormals)
                        .build();
                    const quats = orient.getQuats();
                    orient.delete();

                    const posWrap = Filament.Buffer(primRec.basePositions);
                    primRec.vb.setBufferAt(engine, 0, posWrap);
                    posWrap.delete();

                    const tanWrap = Filament.Buffer(quats);
                    primRec.vb.setBufferAt(engine, 1, tanWrap);
                    tanWrap.delete();

                    const rInst = rm.getInstance(primRec.rEnt);
                    rm.setAxisAlignedBoundingBox(rInst, computeBounds(primRec.basePositions));
                    rm.setDeformMetadata(rInst, {
                        baseNormals: primRec.baseNormals,
                        joints0: primRec.joints0,
                        weights0: primRec.weights0,
                    });
                }
                if (writtenAttrs.has("MORPH_WEIGHTS") && primRec.mtb && g.morphWeights?.length > 0) {
                    primRec.morphWeights = Float32Array.from(g.morphWeights);
                    rm.setMorphWeights(rm.getInstance(primRec.rEnt), primRec.morphWeights);
                }
            }
        }
    };

    const updateTriangleMaskInPlace = (ref) => {
        const body = bodies.get(refKey(ref));
        if (!body || body.kind !== "modular-skin") return;
        const skin = scene.get(ref).components.skin;
        for (const slot of skin.meshes) {
            const primRecords = body.slotRecords.get(slot.slotId) ?? [];
            for (const primRec of primRecords) {
                const primHiding = resolvePrimitiveHiding(slot.hiding, primRec.pIdx, primRec.geomKey);
                const nextActive = buildActiveTriangleIndices(primRec.baseIndices, primHiding);
                primRec.activeIndices = nextActive;
                // Rebuild or resize IndexBuffer if count grew, else update in place
                if (nextActive.length > primRec.ib.indexCount) {
                    const oldIb = primRec.ib;
                    const useU16 = Math.floor(primRec.basePositions.length / 3) <= 65535;
                    const nextIb = new Filament.IndexBuffer.Builder()
                        .indexCount(Math.max(3, nextActive.length))
                        .bufferType(useU16 ? Filament.IndexBuffer$IndexType.USHORT : Filament.IndexBuffer$IndexType.UINT)
                        .build(engine);
                    const idxIdx = body.ownedIbs.indexOf(oldIb);
                    if (idxIdx >= 0) body.ownedIbs[idxIdx] = nextIb;
                    else body.ownedIbs.push(nextIb);
                    primRec.ib = nextIb;
                    engine.destroyIndexBuffer(oldIb);
                }
                if (nextActive.length > 0) {
                    const typed = primRec.ib.bufferType === Filament.IndexBuffer$IndexType.USHORT
                        ? Uint16Array.from(nextActive)
                        : Uint32Array.from(nextActive);
                    const wrap = Filament.Buffer(typed);
                    primRec.ib.setBuffer(engine, wrap);
                    wrap.delete();
                }
                rm.setGeometryAt(
                    rm.getInstance(primRec.rEnt),
                    0,
                    Filament.RenderableManager$PrimitiveType.TRIANGLES,
                    primRec.vb,
                    primRec.ib,
                    0,
                    nextActive.length,
                );
            }
        }
    };

    const updateSkinBindInPlace = (skeletonKeyStr) => {
        const [layer, skelName] = skeletonKeyStr.split("\u0000");
        let skelAsset;
        try { skelAsset = scene.asset(layer, "skeletons", skelName); } catch { return; }
        for (const body of bodies.values()) {
            if (body.ref.layer !== layer || body.skeletonKey !== skelName || body.kind !== "modular-skin") continue;
            body.skeletonState.bindLocalMatrices = skelAsset.bindLocalMatrices.map((m) => [...m]);
            body.skeletonState.inverseBindMatrices = skelAsset.inverseBindMatrices.map((m) => [...m]);
            body.applyPose(scene.get(body.ref).components.skin.pose);
        }
    };

    const updatePoseInPlace = (ref) => {
        const body = bodies.get(refKey(ref));
        if (!body) return;
        if (body.kind === "splat-notdrawn") return;
        if (body.kind === "modular-skin") {
            body.applyPose(scene.get(ref).components.skin.pose);
            return;
        }
        if (body.kind === "legacy-skin") {
            adapter.setSkinPose(body.binding, shiftPoseByRtc(ref.layer, scene.get(ref).components.skin.pose));
        }
    };

    const updatePixelsInPlace = (imageKeyStr) => {
        const [layer, imgName] = imageKeyStr.split("\u0000");
        const image = scene.asset(layer, "images", imgName);
        for (const tex of imageTextures.get(imageKeyStr) ?? []) {
            const pb = Filament.PixelBuffer(image.pixels, Filament.PixelDataFormat.RGBA, Filament.PixelDataType.UBYTE);
            tex.setImage(engine, 0, pb);
            pb.delete();
        }
    };

    const forgetAssetInPlace = ({ layer, id }, kind) => {
        assetSources.delete(`${layer}\u0000${kind}\u0000${id}`);
        if (kind === "textures") {
            const prefix = `${layer}\u0000${id}\u0000`;
            for (const [cKey, entry] of [...textures]) {
                if (!cKey.startsWith(prefix)) continue;
                textures.delete(cKey);
                if (entry?.tex && adapter._ledger.isLive("textures", entry.tex)) {
                    engine.destroyTexture(entry.tex);
                }
                for (const set of imageTextures.values()) set.delete(entry?.tex);
            }
        } else if (kind === "images") {
            const imgId = `${layer}\u0000${id}`;
            decodedBitmaps.get(imgId)?.then((bmp) => bmp?.close?.(), () => {});
            decodedBitmaps.delete(imgId);
            imageTextures.delete(imgId);
        }
    };

    const reconcile = () => {
        const world = shown().filter((name) => !isMoverLayer(name));
        const fixed = world.filter((name) => !isManagedInPlace(name));
        if (fixed.length !== fixedWorldHeaders.length || fixed.some((name, i) => scene.layer(name) !== fixedWorldHeaders[i])) {
            return false;
        }

        freshLayers = new Set();
        for (const [name, header] of [...looseHeaders]) {
            if (!world.includes(name) || scene.layer(name) !== header) dropLayer(name);
        }
        for (const name of world) {
            if (!isManagedInPlace(name) || looseHeaders.has(name)) continue;
            for (const body of [...bodies.values()]) if (body.ref.layer === name) freeBody(body);
            buildLayer(name);
            contentLayers.push(name);
            looseHeaders.set(name, scene.layer(name));
            freshLayers.add(name);
        }

        const wanted = new Map();
        for (const name of shownMovers()) {
            for (const r of scene.find({ component: "skin", layer: name })) wanted.set(refKey(r), r);
            for (const r of scene.find({ component: "splat", layer: name })) wanted.set(refKey(r), r);
        }
        for (const body of [...bodies.values()]) {
            if (contentLayers.includes(body.ref.layer)) continue;
            const r = wanted.get(refKey(body.ref));
            const ent = r && scene.get(r);
            const keep = Boolean(
                ent && (
                    (body.kind === "splat-notdrawn" && ent.components?.splat?.asset === body.splatKey) ||
                    (body.kind === "legacy-skin" && ent.components?.skin?.body === body.bodyKey) ||
                    (body.kind === "modular-skin" && ent.components?.skin?.skeleton === body.skeletonKey && slotSignatureOf(ent.components.skin) === body.slotSignature)
                ),
            );
            if (!keep) {
                if (body.kind === "splat-notdrawn") {
                    for (let i = notDrawn.length - 1; i >= 0; i--) {
                        if (notDrawn[i].layer === body.ref.layer && notDrawn[i].id === body.ref.id) {
                            notDrawn.splice(i, 1);
                        }
                    }
                    notDrawnRefSet.delete(refKey(body.ref));
                }
                freeBody(body);
            }
        }
        for (const r of wanted.values()) {
            if (bodies.has(refKey(r))) {
                updateEntityStateInPlace(r);
                updatePoseInPlace(r);
            } else {
                buildBody(r);
            }
        }
        syncEnvironmentAndHeadlight();
        return true;
    };

    const alignBillboards = (camModelMatrix) => {
        if (camModelMatrix?.length === 16) viewerMatrix = Array.from(camModelMatrix);
        if (headlightEntity) {
            tcm.setTransform(tcm.getInstance(headlightEntity), viewerMatrix);
        }
        for (const anchor of anchors.values()) syncAnchor(anchor);

        for (const { entity: bbEnt, ref } of billboards.values()) {
            if (!exists(ref)) continue;
            const entData = scene.get(ref);
            const axis = entData.components?.billboard?.axis ?? null;
            let parentWorld = IDENTITY_MAT4;
            if (entData.parent !== null) {
                parentWorld = getRenderedEntityWorldMatrix({ layer: ref.layer, id: entData.parent });
            } else if (entData.attach != null) {
                parentWorld = resolveAttachWorldMatrix(entData.attach) ?? IDENTITY_MAT4;
            } else {
                const lr = layerRoots.get(ref.layer);
                if (lr) parentWorld = Array.from(tcm.getWorldTransform(tcm.getInstance(lr.entity)));
            }
            const orientedWorld = computeBillboardWorldMatrix(entData.transform, parentWorld, axis, viewerMatrix);
            // Write local matrix relative to parent so tcm.getWorldTransform(bbEnt) equals orientedWorld
            const parentInv = composeInverseOrIdentity(parentWorld);
            const localMat = multiplyMat4(parentInv, orientedWorld);
            tcm.setTransform(tcm.getInstance(bbEnt), localMat);
        }
    };

    function composeInverseOrIdentity(m) {
        const a00 = m[0], a01 = m[1], a02 = m[2], a03 = m[3];
        const a10 = m[4], a11 = m[5], a12 = m[6], a13 = m[7];
        const a20 = m[8], a21 = m[9], a22 = m[10], a23 = m[11];
        const a30 = m[12], a31 = m[13], a32 = m[14], a33 = m[15];
        const b00 = a00 * a11 - a01 * a10, b01 = a00 * a12 - a02 * a10, b02 = a00 * a13 - a03 * a10;
        const b03 = a01 * a12 - a02 * a11, b04 = a01 * a13 - a03 * a11, b05 = a02 * a13 - a03 * a12;
        const b06 = a20 * a31 - a21 * a30, b07 = a20 * a32 - a22 * a30, b08 = a20 * a33 - a23 * a30;
        const b09 = a21 * a32 - a22 * a31, b10 = a21 * a33 - a23 * a31, b11 = a22 * a33 - a23 * a32;
        let det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
        if (Math.abs(det) < 1e-18) return Array.from(IDENTITY_MAT4);
        det = 1 / det;
        return [
            (a11 * b11 - a12 * b10 + a13 * b09) * det, (a02 * b10 - a01 * b11 - a03 * b09) * det, (a31 * b05 - a32 * b04 + a33 * b03) * det, (a22 * b04 - a21 * b05 - a23 * b03) * det,
            (a12 * b08 - a10 * b11 - a13 * b07) * det, (a00 * b11 - a02 * b08 + a03 * b07) * det, (a32 * b02 - a30 * b05 - a33 * b01) * det, (a20 * b05 - a22 * b02 + a23 * b01) * det,
            (a10 * b10 - a11 * b08 + a13 * b06) * det, (a01 * b08 - a00 * b10 - a03 * b06) * det, (a30 * b04 - a31 * b02 + a33 * b00) * det, (a21 * b02 - a20 * b04 - a23 * b00) * det,
            (a11 * b07 - a10 * b09 - a12 * b06) * det, (a00 * b09 - a01 * b07 + a02 * b06) * det, (a31 * b01 - a30 * b03 - a32 * b00) * det, (a20 * b03 - a21 * b01 + a22 * b00) * det,
        ];
    }

    const dispose = () => {
        if (disposed) return false;
        disposed = true;
        if (headlightEntity) {
            freeAllocatedEntity(headlightEntity);
            headlightEntity = null;
        }
        for (const name of [...layerRoots.keys()]) dropLayer(name);
        for (const body of [...bodies.values()]) freeBody(body);
        for (const [, anchor] of [...anchors]) freeAllocatedEntity(anchor.entity);
        anchors.clear();
        for (const [, entry] of [...textures]) {
            if (entry?.tex && adapter._ledger.isLive("textures", entry.tex)) {
                engine.destroyTexture(entry.tex);
            }
        }
        textures.clear();
        for (const pending of decodedBitmaps.values()) {
            pending.then((bmp) => bmp?.close?.(), () => {});
        }
        decodedBitmaps.clear();
        imageTextures.clear();
        dynamicGeometries.clear();
        assetSources.clear();
        billboards.clear();
        return true;
    };

    const syncRtcTransforms = (nextRtcFrame = activeRtcFrame) => {
        activeRtcFrame = nextRtcFrame ?? null;
        for (const [layerName, lr] of layerRoots.entries()) {
            const off = rtcOffsetForLayer(layerName, activeRtcFrame);
            const tr = lr.header.placement.translation;
            const lMat = composeTRS([tr[0] + off[0], tr[1] + off[1], tr[2] + off[2]], lr.header.placement.rotation, lr.header.placement.scale);
            tcm.setTransform(tcm.getInstance(lr.entity), lMat);
        }
        for (const body of bodies.values()) {
            if (!body.freed && exists(body.ref)) updatePoseInPlace(body.ref);
        }
        if (activeRtcFrame?.cameraRelActiveOriginEusM) {
            const camPos = activeRtcFrame.cameraRelActiveOriginEusM;
            const camQuat = activeRtcFrame.cameraQuaternion ?? [0, 0, 0, 1];
            viewerMatrix = composeTRS(camPos, camQuat, [1, 1, 1]);
            adapter.setCameraRig?.({ position: camPos, quaternion: camQuat });
        }
    };

    // Initial realization
    try {
        for (const layerName of contentLayers) buildLayer(layerName);
        reconcile();

        if (applyInitialCamera) {
            const resolvedArrival = resolveArrivalCamera(scene);
            const arrivalRef = resolvedArrival?.ref ?? arrival;
            const fallback = resolvedArrival?.source === "defaults" ? resolvedArrival.camera : null;
            const lens = arrivalRef ? scene.get(arrivalRef).components.camera : fallback;
            let camPos = [0, 1.6, 4];
            let camQuat = [0, 0, 0, 1];
            let worldScale = 1;
            if (arrivalRef) {
                const dec = decomposeTRS(scene.worldMatrix(arrivalRef));
                camPos = dec.translation;
                camQuat = dec.quaternion;
                worldScale = (Math.abs(dec.scale[0]) + Math.abs(dec.scale[1]) + Math.abs(dec.scale[2])) / 3;
            } else if (fallback) {
                camPos = [...fallback.position];
                camQuat = [...(fallback.rotation ?? [0, 0, 0, 1])];
            }
            const farChosen = lens ? lens.zfar == null : true;
            const near = (lens?.znear ?? 0.1) * (lens ? worldScale : 1);
            const far = farChosen ? 1000 : lens.zfar * worldScale;
            const fovDeg = ((lens?.yfov ?? Math.PI / 4) * 180) / Math.PI;
            adapter._applyInitialViewCamera({
                fovDeg,
                near,
                far,
                farChosen,
                worldScale,
                from: arrivalRef ? "entity" : fallback ? "defaults" : "none",
                position: camPos,
                quaternion: camQuat,
            });
        }

        syncEnvironmentAndHeadlight();
        if (activeRtcFrame) {
            syncRtcTransforms(activeRtcFrame);
            alignBillboards(viewerMatrix);
        }
        updateImagesReady();
        if (!isSecondary) {
            adapter._sceneRootHandle.userData.notDrawn = notDrawn;
        }
    } catch (error) {
        try { dispose(); } catch { /* ignore secondary rollback error */ }
        throw error;
    }

    const filamentCallDescription = (kind) => {
        switch (kind) {
            case "entity": return "tcm.setTransform(inst, localMat) + filamentScene visibility toggle";
            case "geometry": return "vb.setBufferAt(engine, 0..1) + SurfaceOrientation + rm.setMorphWeights(inst, Float32Array)";
            case "skin-bind": return "skeletonState.updateBindAndInverseBind + sb.setBonesFromMatrices(engine, palette, 0)";
            case "triangle-mask": return "activeIb.setBuffer(engine, activeIndices) + rm.setGeometryAt(inst, 0, TRIANGLES, vb, activeIb, 0, count)";
            case "pose": return "tcm.setTransform(holderInst, pose.rootMatrix) + sb.setBonesFromMatrices(engine, palette, 0)";
            case "splat-mask": return "notDrawn splat metadata tracked in O(1) without fixed-world rebuild";
            case "entity-added": return "EntityManager.create + TransformManager/RenderableManager/LightManager build";
            case "entity-removed": return "filamentScene.remove + destroyMaterialInstance/Buffer/Entity 1x";
            case "layer-added": return "TransformManager layer root + buildLayer in place";
            case "layer-removed": return "dropLayer 1x WASM/GL disposal";
            case "layer-visible": return "reconcile layer visibility in place";
            case "image": return "tex.setImage(engine, 0, Filament.PixelBuffer(pixels, RGBA, UBYTE))";
            case "asset-added": return "lazy layer asset registration in place";
            case "asset-removed": return "forgetAssetInPlace 1x texture/image disposal";
            default: return kind;
        }
    };

    const allPickables = () => {
        const list = [];
        for (const rec of entityRecords.values()) list.push(...rec.pickEntries);
        for (const body of bodies.values()) {
            if (body.pickEntries) list.push(...body.pickEntries);
        }
        return list;
    };

    return {
        scene,
        notDrawn,
        drawnEntityRefs() {
            const refs = new Set();
            for (const rec of entityRecords.values()) {
                if ((rec.renderEntities.length > 0 || rec.lightEntities.length > 0) && isEntityChainVisible(rec.ref)) {
                    refs.add(`${rec.ref.layer}/${rec.ref.id}`);
                }
            }
            for (const body of bodies.values()) {
                if (body.kind !== "splat-notdrawn" && isEntityChainVisible(body.ref)) {
                    refs.add(`${body.ref.layer}/${body.ref.id}`);
                }
            }
            return [...refs].sort();
        },
        getEntityWorldMatrix(layer, id) {
            return getRenderedEntityWorldMatrix({ layer, id });
        },
        getBodyRecord(layer, id) {
            return bodies.get(`${layer}\u0000${id}`) ?? null;
        },
        alignBillboards,
        pick(ray) {
            alignBillboards(Array.from(adapter._mainCamera.getModelMatrix()));
            return pickSceneRay(ray, allPickables());
        },
        apply(changes) {
            if (disposed) throw new Error("Filament scene view disposed");
            if (changes.some((c) => !IN_PLACE_CHANGE_KINDS.includes(c.kind))) return false;

            freshLayers = new Set();
            if (changes.some((c) => c.kind.startsWith("layer-") || MEMBERSHIP.includes(c.kind)) && !reconcile()) {
                return false;
            }

            const shownSet = new Set(shown());
            const transforms = new Map();
            const geoms = new Map();
            const skinBinds = new Set();
            const poses = new Map();
            const triMasks = new Map();
            const touched = new Map();
            const imgs = new Set();
            const removedAssets = [];

            for (const change of changes) {
                adapter._recordInPlaceSync({
                    revision: scene.revision,
                    changeKind: change.kind,
                    ...(change.ref?.layer && change.ref?.id ? { ref: { layer: change.ref.layer, id: change.ref.id } } : {}),
                    component: change.component ?? null,
                    filamentCall: filamentCallDescription(change.kind),
                    appliedInPlace: true,
                    worldRebuilt: false,
                });

                if (change.kind === "pose") { poses.set(refKey(change.ref), change.ref); continue; }
                if (change.kind === "triangle-mask") { triMasks.set(refKey(change.ref), change.ref); continue; }
                if (change.kind === "splat-mask") { continue; }
                if (change.kind === "skin-bind") { if (shownSet.has(change.ref.layer)) skinBinds.add(refKey(change.ref)); continue; }
                if (change.kind === "geometry") {
                    if (shownSet.has(change.ref.layer)) {
                        const gKey = refKey(change.ref);
                        const attrs = geoms.get(gKey) ?? new Set();
                        attrs.add(change.component ?? "POSITION");
                        geoms.set(gKey, attrs);
                    }
                    continue;
                }
                if (change.kind === "asset-removed") { removedAssets.push(change); continue; }
                if (change.kind === "asset-added") { continue; }
                if (change.kind === "entity" && shownSet.has(change.ref.layer) && bodies.has(refKey(change.ref))) {
                    transforms.set(refKey(change.ref), change.ref);
                    continue;
                }
                if (!contentLayers.includes(change.ref.layer)) continue;
                if (MEMBERSHIP.includes(change.kind)) {
                    if (!freshLayers.has(change.ref.layer)) touched.set(refKey(change.ref), change.ref);
                } else if (change.kind === "entity") {
                    transforms.set(refKey(change.ref), change.ref);
                } else if (change.kind === "image") {
                    imgs.add(refKey(change.ref));
                }
            }

            tcm.openLocalTransformTransaction();
            try {
                for (const c of removedAssets) forgetAssetInPlace(c.ref, c.component);
                for (const [eKey, r] of touched) {
                    freeEntity(eKey);
                    if (exists(r)) {
                        const parentId = scene.get(r).parent;
                        if (parentId !== null) {
                            const pRef = { layer: r.layer, id: parentId };
                            if (!entityRecords.has(refKey(pRef)) && exists(pRef)) buildEntity(pRef, true);
                        }
                        buildEntity(r);
                    }
                }
                for (const r of transforms.values()) updateEntityStateInPlace(r);
                for (const [gKey, attrs] of geoms) updateDynamicGeometryInPlace(gKey, attrs);
                for (const skelKey of skinBinds) updateSkinBindInPlace(skelKey);
                for (const r of poses.values()) updatePoseInPlace(r);
                for (const r of triMasks.values()) updateTriangleMaskInPlace(r);
                for (const imgId of imgs) updatePixelsInPlace(imgId);
                syncEnvironmentAndHeadlight();
                const latestRtc = readSceneRtcFrame(scene);
                if (latestRtc) syncRtcTransforms(latestRtc);
                alignBillboards(viewerMatrix);
            } finally {
                tcm.commitLocalTransformTransaction();
            }

            updateImagesReady();
            return true;
        },
        applyRtcFrame(nextRtcFrame = readSceneRtcFrame(scene)) {
            if (disposed) throw new Error("Filament scene view disposed");
            tcm.openLocalTransformTransaction();
            try {
                syncRtcTransforms(nextRtcFrame);
                syncEnvironmentAndHeadlight();
                alignBillboards(viewerMatrix);
            } finally {
                tcm.commitLocalTransformTransaction();
            }
            const updatedLayers = new Set(layerRoots.keys());
            for (const body of bodies.values()) {
                if (!body.freed) updatedLayers.add(body.ref.layer);
            }
            return Object.freeze({
                frameCommitMode: "atomic-single-frame",
                vertexBuffersRebuilt: 0,
                updatedLayers: [...updatedLayers],
            });
        },
        refresh() {
            if (disposed) throw new Error("Filament scene view disposed");
            if (!reconcile()) return false;
            const currentAsset = (srcKey) => {
                const [l, k, n] = srcKey.split("\u0000");
                try { return scene.asset(l, k, n); } catch { return null; }
            };
            if ([...assetSources].some(([srcKey, prev]) => currentAsset(srcKey) !== prev)) {
                return false;
            }
            tcm.openLocalTransformTransaction();
            try {
                for (const layerName of contentLayers) {
                    const present = new Set(scene.find({ layer: layerName }).map(refKey));
                    for (const [eKey, rec] of [...entityRecords]) {
                        if (rec.layer === layerName && !present.has(eKey)) freeEntity(eKey);
                    }
                    for (const r of scene.find({ layer: layerName })) {
                        if (!entityRecords.has(refKey(r)) && !bodies.has(refKey(r))) buildEntity(r);
                    }
                }
                for (const layerName of contentLayers) {
                    for (const r of scene.find({ layer: layerName })) updateEntityStateInPlace(r);
                }
                for (const gKey of dynamicGeometries.keys()) {
                    const [l, n] = gKey.split("\u0000");
                    let g;
                    try { g = scene.asset(l, "geometries", n); } catch { continue; }
                    const attrs = new Set(["POSITION"]);
                    if (g.attributes.NORMAL) attrs.add("NORMAL");
                    if (g.morphWeights) attrs.add("MORPH_WEIGHTS");
                    updateDynamicGeometryInPlace(gKey, attrs);
                }
                for (const body of bodies.values()) {
                    updateEntityStateInPlace(body.ref);
                    if (body.kind === "modular-skin") updateTriangleMaskInPlace(body.ref);
                    updatePoseInPlace(body.ref);
                }
                for (const imgId of imageTextures.keys()) updatePixelsInPlace(imgId);
                syncEnvironmentAndHeadlight();
                const latestRtc = readSceneRtcFrame(scene);
                if (latestRtc) syncRtcTransforms(latestRtc);
                alignBillboards(viewerMatrix);
            } finally {
                tcm.commitLocalTransformTransaction();
            }
            updateImagesReady();
            return true;
        },
        dispose,
    };
}
