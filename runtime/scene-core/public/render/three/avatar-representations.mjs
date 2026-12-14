// Modular avatar representations for the Three.js scene view (docs/engine/SCENE-CONTRACT-V0.md, section 18, scene-avatar/1):
// 1. Family A ("skinned-mesh"): shared THREE.Skeleton across body and boned garments sorted deterministically,
//    non-destructive BufferGeometry.setIndex views from triangleVisibilityMask / activeIndices, and holder attachments.
// 2. Family B ("procedural-mesh"): in-place POSITION, explicit NORMAL, MORPH_WEIGHTS and writeSkinBind updates.
// 3. Family C ("articulated-splat"): KHR_gaussian_splatting ellipse rendering with "joint-weights", "rigid-proxies"
//    and "cage-deform" articulation, camera-distance depth sorting, splatVisibilityMask culling and 1x GPU disposal.
import { multiplyMat4 } from "../../core/math.mjs";

const finiteMat4 = (values) => values?.length === 16 && Array.from(values).every(Number.isFinite);
const requireAvatar = (ok, message) => { if (!ok) throw new TypeError(`Scene avatar: ${message}`); };

const SPLAT_VERTEX_SHADER = `
attribute float aOpacity;
varying vec2 vQuadCoord;
varying vec3 vColor;
varying float vOpacity;
void main() {
    vQuadCoord = position.xy;
#ifdef USE_INSTANCING_COLOR
    vColor = instanceColor;
#else
    vColor = vec3(1.0);
#endif
    vOpacity = aOpacity;
    vec4 mvPosition = vec4(position, 1.0);
#ifdef USE_INSTANCING
    mvPosition = instanceMatrix * mvPosition;
#endif
    mvPosition = modelViewMatrix * mvPosition;
    gl_Position = projectionMatrix * mvPosition;
}
`;

const SPLAT_FRAGMENT_SHADER = `
varying vec2 vQuadCoord;
varying vec3 vColor;
varying float vOpacity;
void main() {
    float r2 = dot(vQuadCoord, vQuadCoord);
    if (r2 > 1.0) discard;
    float alpha = vOpacity * exp(-2.2 * r2);
    if (alpha < 0.002) discard;
    gl_FragColor = vec4(vColor, alpha);
}
`;

const SLOTS = [
    ["baseColorTexture", "map", true],
    ["metallicRoughnessTexture", "metalnessMap", false],
    ["metallicRoughnessTexture", "roughnessMap", false],
    ["normalTexture", "normalMap", false],
    ["occlusionTexture", "aoMap", false],
    ["emissiveTexture", "emissiveMap", true],
];

function srgbToLinear(c) {
    const clamped = Math.min(1, Math.max(0, c));
    return clamped <= 0.04045 ? clamped / 12.92 : ((clamped + 0.055) / 1.055) ** 2.4;
}

function sortSkinSlots(meshes) {
    return [...meshes].sort((a, b) => {
        const roleDiff = (a.role === "body" ? 0 : 1) - (b.role === "body" ? 0 : 1);
        if (roleDiff !== 0) return roleDiff;
        const orderDiff = (a.wearOrder ?? 0) - (b.wearOrder ?? 0);
        if (orderDiff !== 0) return orderDiff;
        return a.slotId < b.slotId ? -1 : a.slotId > b.slotId ? 1 : 0;
    });
}

function buildAvatarMaterial(THREE, materialKey, description, resolveTexture, { vertexColors = false, flat = false } = {}) {
    if (description.model === "unlit") {
        const [r, g, b, a] = description.baseColorFactor;
        const mat = new THREE.MeshBasicMaterial({
            color: new THREE.Color().setRGB(r, g, b, THREE.LinearSRGBColorSpace),
            opacity: a,
            side: description.doubleSided ? THREE.DoubleSide : THREE.FrontSide,
            transparent: description.alphaMode === "BLEND",
            vertexColors,
            toneMapped: false,
            fog: false,
        });
        if (description.alphaMode === "BLEND") mat.depthWrite = false;
        if (description.alphaMode === "MASK") mat.alphaTest = description.alphaCutoff ?? 0.5;
        if (description.baseColorTexture && resolveTexture) {
            const tex = resolveTexture(description.baseColorTexture.texture, true);
            if (tex) mat.map = tex;
        }
        mat.name = materialKey;
        return mat;
    }
    if (description.model === "classic") {
        const mat = new THREE.MeshPhongMaterial({
            color: new THREE.Color().fromArray(description.diffuseColor),
            emissive: new THREE.Color().fromArray(description.emissiveColor ?? [0, 0, 0]),
            specular: new THREE.Color().fromArray(description.specularColor ?? [0, 0, 0]),
            shininess: (description.shininess ?? 0) * 128,
            side: description.doubleSided ? THREE.DoubleSide : THREE.FrontSide,
        });
        mat.name = materialKey;
        return mat;
    }
    requireAvatar(description.model === "pbr", `unsupported avatar material model ${JSON.stringify(description.model)}`);
    const [r, g, b, a] = description.baseColorFactor ?? [1, 1, 1, 1];
    const emissive = description.emissiveFactor ?? [0, 0, 0];
    const mat = new THREE.MeshStandardMaterial({
        color: new THREE.Color().setRGB(r, g, b, THREE.LinearSRGBColorSpace),
        opacity: a,
        metalness: description.metallicFactor ?? 0,
        roughness: description.roughnessFactor ?? 1,
        emissive: new THREE.Color().setRGB(emissive[0], emissive[1], emissive[2], THREE.LinearSRGBColorSpace),
        side: description.doubleSided ? THREE.DoubleSide : THREE.FrontSide,
        transparent: description.alphaMode === "BLEND",
        vertexColors,
        flatShading: flat,
    });
    if (description.alphaMode === "BLEND") mat.depthWrite = false;
    if (description.alphaMode === "MASK") mat.alphaTest = description.alphaCutoff ?? 0.5;
    if (resolveTexture) {
        for (const [slot, prop, srgb] of SLOTS) {
            const ref = description[slot];
            if (!ref || (ref.texCoord ?? 0) !== 0) continue;
            const tex = resolveTexture(ref.texture, srgb);
            if (tex) mat[prop] = tex;
        }
    }
    if (mat.normalMap) mat.normalScale.set(description.normalTexture.scale ?? 1, -(description.normalTexture.scale ?? 1));
    if (mat.aoMap) mat.aoMapIntensity = description.occlusionTexture.strength ?? 1;
    mat.name = materialKey;
    return mat;
}

function resolvePrimitiveHiding(hiding, pIndex, geomKey) {
    if (!hiding || typeof hiding !== "object" || Array.isArray(hiding)) return hiding;
    if (hiding.byPrimitive !== undefined) {
        const byPrim = hiding.byPrimitive;
        let selected;
        if (Array.isArray(byPrim)) selected = byPrim[pIndex];
        else if (byPrim && typeof byPrim === "object") {
            if (geomKey && Object.hasOwn(byPrim, geomKey)) selected = byPrim[geomKey];
            else if (Object.hasOwn(byPrim, pIndex)) selected = byPrim[pIndex];
            else if (Object.hasOwn(byPrim, String(pIndex))) selected = byPrim[String(pIndex)];
        }
        if (selected && typeof selected === "object" && selected.hidingMode === undefined) {
            return { ...selected, hidingMode: hiding.hidingMode ?? "triangle-mask" };
        }
        return selected;
    }
    return hiding;
}

function activeIndexArrayFor(IndexArray, baseIndices, hiding) {
    if (!hiding || hiding.hidingMode !== "triangle-mask") return baseIndices;
    if (Array.isArray(hiding.activeIndices) || ArrayBuffer.isView(hiding.activeIndices)) {
        return IndexArray.from(hiding.activeIndices);
    }
    const mask = hiding.triangleVisibilityMask;
    if (!mask) return baseIndices;
    const triCount = Math.floor(baseIndices.length / 3);
    const out = [];
    for (let t = 0; t < triCount; t++) {
        if (mask[t] === 1) out.push(baseIndices[3 * t], baseIndices[3 * t + 1], baseIndices[3 * t + 2]);
    }
    return IndexArray.from(out);
}

/** Builds a modular `skinned-mesh` or `procedural-mesh` avatar sharing one `THREE.Skeleton`. */
export function bindModularSkin(THREE, { skin, skeletonAsset, getGeometry, getMaterial, resolveTexture }) {
    requireAvatar(skeletonAsset?.type === "skeleton", "missing skeleton asset");
    const { jointIds, parentJointIds, bindLocalMatrices, inverseBindMatrices } = skeletonAsset;
    requireAvatar(Array.isArray(jointIds) && jointIds.length > 0 && parentJointIds?.length === jointIds.length, "invalid skeleton joints");
    requireAvatar(bindLocalMatrices?.length === jointIds.length && bindLocalMatrices.every(finiteMat4), "invalid bindLocalMatrices");
    requireAvatar(inverseBindMatrices?.length === jointIds.length && inverseBindMatrices.every(finiteMat4), "invalid inverseBindMatrices");

    const root = new THREE.Group();
    root.name = "modular-avatar";
    root.matrixAutoUpdate = false;

    const jointIndex = new Map(jointIds.map((id, i) => [id, i]));
    const bones = jointIds.map((id, i) => {
        const bone = new THREE.Bone();
        bone.name = id;
        bone.matrixAutoUpdate = false;
        bone.matrix.fromArray(bindLocalMatrices[i]);
        bone.userData.bindLocalMatrix = [...bindLocalMatrices[i]];
        return bone;
    });
    bones.forEach((bone, i) => (parentJointIds[i] == null ? root : bones[jointIndex.get(parentJointIds[i])]).add(bone));

    const owned = new Set();
    const skeleton = new THREE.Skeleton(bones, inverseBindMatrices.map((m) => new THREE.Matrix4().fromArray(m)));
    owned.add(skeleton);

    const slots = new Map();
    const meshes = [];
    const dynamicGeometries = new Map();
    const attachments = new Map();

    const dispose = () => {
        if (binding.disposed) return false;
        binding.disposed = true;
        root.removeFromParent();
        for (const resource of owned) resource.dispose();
        owned.clear();
        return true;
    };

    const binding = {
        supported: true,
        modular: true,
        root,
        bones,
        skeleton,
        jointIds: [...jointIds],
        parentJointIds: [...parentJointIds],
        slots,
        meshes,
        dynamicGeometries,
        attachments,
        disposed: false,
        dispose,
    };

    try {
        for (const slot of sortSkinSlots(skin.meshes)) {
            const slotPrimitives = [];
            for (let pIndex = 0; pIndex < slot.primitives.length; pIndex++) {
                const { geometry: geomKey, material: matKey } = slot.primitives[pIndex];
                const g = getGeometry(geomKey);
                const matDesc = getMaterial(matKey);
                requireAvatar(g?.type === "mesh" && g.attributes?.POSITION?.length >= 3, `invalid mesh geometry ${geomKey}`);

                const geometry = new THREE.BufferGeometry();
                owned.add(geometry);
                const { POSITION, NORMAL, TEXCOORD_0, COLOR_0, JOINTS_0, WEIGHTS_0 } = g.attributes;
                const vertexCount = POSITION.length / 3;
                geometry.setAttribute("position", new THREE.Float32BufferAttribute(Float32Array.from(POSITION), 3));
                if (NORMAL) geometry.setAttribute("normal", new THREE.Float32BufferAttribute(Float32Array.from(NORMAL), 3));
                if (TEXCOORD_0) {
                    geometry.setAttribute("uv", new THREE.Float32BufferAttribute(Float32Array.from(TEXCOORD_0), 2));
                    geometry.userData.texcoord = true;
                }
                if (COLOR_0) geometry.setAttribute("color", new THREE.Float32BufferAttribute(Float32Array.from(COLOR_0), COLOR_0.length / vertexCount));

                const hasSkinWeights = Boolean(JOINTS_0 && WEIGHTS_0);
                if (hasSkinWeights) {
                    const JointsBuffer = Array.from(JOINTS_0).some((idx) => idx > 65535) ? THREE.Uint32BufferAttribute : THREE.Uint16BufferAttribute;
                    const JointsTyped = JointsBuffer === THREE.Uint32BufferAttribute ? Uint32Array : Uint16Array;
                    geometry.setAttribute("skinIndex", new JointsBuffer(JointsTyped.from(JOINTS_0), 4));
                    geometry.setAttribute("skinWeight", new THREE.Float32BufferAttribute(Float32Array.from(WEIGHTS_0), 4));
                }

                const IndexArray = vertexCount > 65535 ? Uint32Array : Uint16Array;
                const baseIndices = g.indices ? IndexArray.from(g.indices) : IndexArray.from({ length: vertexCount }, (_, k) => k);
                const primHiding = resolvePrimitiveHiding(slot.hiding, pIndex, geomKey);
                const activeIndices = activeIndexArrayFor(IndexArray, baseIndices, primHiding);
                geometry.setIndex(new THREE.BufferAttribute(activeIndices, 1));
                geometry.setDrawRange(0, activeIndices.length);

                if (Array.isArray(g.morphTargets) && g.morphTargets.length > 0) {
                    geometry.morphTargetsRelative = true;
                    geometry.morphAttributes.position = g.morphTargets.map((mt) => new THREE.Float32BufferAttribute(Float32Array.from(mt.POSITION), 3));
                    if (g.morphTargets.some((mt) => mt.NORMAL)) {
                        geometry.morphAttributes.normal = g.morphTargets.map((mt) => new THREE.Float32BufferAttribute(
                            mt.NORMAL ? Float32Array.from(mt.NORMAL) : new Float32Array(POSITION.length),
                            3,
                        ));
                    }
                }

                if (!NORMAL) geometry.computeVertexNormals();
                geometry.computeBoundingBox();
                geometry.computeBoundingSphere();

                const material = buildAvatarMaterial(THREE, matKey, matDesc, resolveTexture, { vertexColors: Boolean(COLOR_0), flat: !NORMAL });
                owned.add(material);

                const mesh = hasSkinWeights ? new THREE.SkinnedMesh(geometry, material) : new THREE.Mesh(geometry, material);
                mesh.name = slot.primitives.length === 1 ? slot.slotId : `${slot.slotId}:${pIndex}`;
                mesh.matrixAutoUpdate = false;
                mesh.matrix.identity();
                mesh.frustumCulled = false;
                mesh.userData.slotId = slot.slotId;
                mesh.userData.role = slot.role;
                mesh.userData.wearOrder = slot.wearOrder ?? 0;
                mesh.userData.primitive = pIndex;
                if (hasSkinWeights) mesh.bind(skeleton, new THREE.Matrix4());
                if (Array.isArray(g.morphTargets) && g.morphTargets.length > 0) {
                    mesh.updateMorphTargets();
                    g.morphTargets.forEach((mt, idx) => {
                        mesh.morphTargetDictionary[mt.name] = idx;
                        mesh.morphTargetInfluences[idx] = g.morphWeights?.[idx] ?? 0;
                    });
                }

                root.add(mesh);
                meshes.push(mesh);
                slotPrimitives.push({ geometry, mesh, IndexArray, baseIndices, pIndex, geometryKey: geomKey });

                if (g.dynamic) {
                    const list = dynamicGeometries.get(geomKey) ?? [];
                    list.push({ geometry, mesh });
                    dynamicGeometries.set(geomKey, list);
                }
            }
            slots.set(slot.slotId, slotPrimitives);
        }
        root.updateMatrixWorld(true);
        return binding;
    } catch (error) {
        dispose();
        throw error;
    }
}

/** Applies a completed pose (`completed-pose/1` or `avatar-render/1`) and holder-relative attachments in place. */
export function setModularSkinPose(THREE, binding, pose) {
    if (binding.disposed) throw new Error("Modular avatar binding is disposed");
    const count = binding.bones.length;
    requireAvatar(finiteMat4(pose?.rootMatrix) && pose.jointLocalMatrices?.length === count && pose.jointLocalMatrices.every(finiteMat4), "completed pose requires finite root and joint matrices");
    requireAvatar(pose.jointIds?.length === count && pose.jointIds.every((id, i) => id === binding.jointIds[i]), "completed pose jointIds mismatch");
    requireAvatar(Array.isArray(pose.attachments), "completed pose requires attachments array");

    binding.root.matrix.fromArray(pose.rootMatrix);
    if (binding.root.parent) {
        binding.root.parent.updateWorldMatrix(true, false);
        binding.root.matrix.premultiply(binding.root.parent.matrixWorld.clone().invert());
    }
    binding.bones.forEach((bone, i) => bone.matrix.fromArray(pose.jointLocalMatrices[i]));

    for (const group of binding.attachments.values()) group.visible = false;
    for (const att of pose.attachments) {
        requireAvatar(typeof att?.itemId === "string" && att.itemId.length > 0 && finiteMat4(att.itemMatrix) && finiteMat4(att.parentMatrix), `invalid attachment ${att?.itemId}`);
        let anchor = binding.attachments.get(att.itemId);
        if (!anchor) {
            anchor = new THREE.Group();
            anchor.name = `attachment:${att.itemId}`;
            anchor.matrixAutoUpdate = false;
            binding.root.add(anchor);
            binding.attachments.set(att.itemId, anchor);
        }
        anchor.matrix.fromArray(att.itemMatrix);
        anchor.visible = true;
        anchor.userData.attachment = {
            itemId: att.itemId,
            attachmentPoint: att.attachmentPoint ?? null,
            parentMatrix: [...att.parentMatrix],
        };
    }

    binding.root.updateMatrixWorld(true);
    binding.skeleton.update();
    return true;
}

/** Updates non-destructive `BufferGeometry.setIndex` views from `skin.meshes[*].hiding` without mutating Scene assets. */
export function applyModularTriangleMasks(THREE, binding, skin) {
    if (binding.disposed) return false;
    for (const slot of skin.meshes) {
        const primitives = binding.slots.get(slot.slotId);
        if (!primitives) continue;
        for (let i = 0; i < primitives.length; i++) {
            const entry = primitives[i];
            const primHiding = resolvePrimitiveHiding(slot.hiding, entry.pIndex ?? i, entry.geometryKey);
            const activeIndices = activeIndexArrayFor(entry.IndexArray, entry.baseIndices, primHiding);
            entry.geometry.setIndex(new THREE.BufferAttribute(activeIndices, 1));
            entry.geometry.setDrawRange(0, activeIndices.length);
        }
    }
    return true;
}

/** Updates live `Bone` bind metadata and `Skeleton.boneInverses` in place on `scene.writeSkinBind`. */
export function applyModularSkinBind(binding, skeletonAsset) {
    if (binding.disposed) return false;
    requireAvatar(skeletonAsset?.bindLocalMatrices?.length === binding.bones.length && skeletonAsset.inverseBindMatrices?.length === binding.bones.length, "skeleton bind matrix count mismatch");
    binding.bones.forEach((bone, i) => {
        bone.userData.bindLocalMatrix = [...skeletonAsset.bindLocalMatrices[i]];
        bone.matrix.fromArray(skeletonAsset.bindLocalMatrices[i]);
    });
    skeletonAsset.inverseBindMatrices.forEach((m, i) => binding.skeleton.boneInverses[i].fromArray(m));
    return true;
}

/** Updates dynamic `POSITION`, explicit `NORMAL` and `MORPH_WEIGHTS` in place on modular avatar meshes. */
export function applyModularGeometryUpdate(THREE, entries, geometryAsset, writtenAttrs) {
    for (const { geometry, mesh } of entries) {
        if (writtenAttrs.has("POSITION")) {
            const pos = geometryAsset.attributes.POSITION;
            const attr = geometry.attributes.position;
            requireAvatar(attr && pos.length === attr.array.length, "procedural mesh vertex count changed");
            attr.array.set(pos);
            attr.needsUpdate = true;
        }
        if (writtenAttrs.has("NORMAL")) {
            const norm = geometryAsset.attributes.NORMAL;
            if (geometry.attributes.normal && geometry.attributes.normal.array.length === norm.length) {
                geometry.attributes.normal.array.set(norm);
                geometry.attributes.normal.needsUpdate = true;
            } else {
                geometry.setAttribute("normal", new THREE.Float32BufferAttribute(Float32Array.from(norm), 3));
            }
        } else if (writtenAttrs.has("POSITION")) {
            geometry.computeVertexNormals();
        }
        if (writtenAttrs.has("POSITION")) {
            geometry.computeBoundingBox();
            geometry.computeBoundingSphere();
        }
        if (writtenAttrs.has("MORPH_WEIGHTS") && Array.isArray(mesh.morphTargetInfluences) && geometryAsset.morphWeights) {
            for (let i = 0; i < mesh.morphTargetInfluences.length && i < geometryAsset.morphWeights.length; i++) {
                mesh.morphTargetInfluences[i] = geometryAsset.morphWeights[i];
            }
        }
    }
}

function quatToColumns(qx, qy, qz, qw) {
    const len = Math.hypot(qx, qy, qz, qw) || 1;
    const x = qx / len, y = qy / len, z = qz / len, w = qw / len;
    const x2 = x + x, y2 = y + y, z2 = z + z;
    const xx = x * x2, xy = x * y2, xz = x * z2;
    const yy = y * y2, yz = y * z2, zz = z * z2;
    const wx = w * x2, wy = w * y2, wz = w * z2;
    return [
        1 - (yy + zz), xy + wz, xz - wy,
        xy - wz, 1 - (xx + zz), yz + wx,
        xz + wy, yz - wx, 1 - (xx + yy),
    ];
}

function invertMat3(m) {
    const [m00, m10, m20, m01, m11, m21, m02, m12, m22] = m;
    const b00 = m11 * m22 - m21 * m12;
    const b10 = m20 * m12 - m10 * m22;
    const b20 = m10 * m21 - m20 * m11;
    const det = m00 * b00 + m01 * b10 + m02 * b20;
    const invDet = det ? 1 / det : 1;
    return [
        b00 * invDet,
        b10 * invDet,
        b20 * invDet,
        (m21 * m02 - m01 * m22) * invDet,
        (m00 * m22 - m20 * m02) * invDet,
        (m20 * m01 - m00 * m21) * invDet,
        (m01 * m12 - m11 * m02) * invDet,
        (m10 * m02 - m00 * m12) * invDet,
        (m00 * m11 - m10 * m01) * invDet,
    ];
}

function mulMat3(a, b) {
    return [
        a[0] * b[0] + a[3] * b[1] + a[6] * b[2],
        a[1] * b[0] + a[4] * b[1] + a[7] * b[2],
        a[2] * b[0] + a[5] * b[1] + a[8] * b[2],
        a[0] * b[3] + a[3] * b[4] + a[6] * b[5],
        a[1] * b[3] + a[4] * b[4] + a[7] * b[5],
        a[2] * b[3] + a[5] * b[4] + a[8] * b[5],
        a[0] * b[6] + a[3] * b[7] + a[6] * b[8],
        a[1] * b[6] + a[4] * b[7] + a[7] * b[8],
        a[2] * b[6] + a[5] * b[7] + a[8] * b[8],
    ];
}

function orientSplatQuadsToCamera(splatBinding, camera) {
    if (splatBinding.disposed || !camera?.matrixWorld) return;
    const cam = camera.matrixWorld.elements;
    const camX = cam[12], camY = cam[13], camZ = cam[14];
    const camUpX = cam[4], camUpY = cam[5], camUpZ = cam[6];
    const camBackX = cam[8], camBackY = cam[9], camBackZ = cam[10];
    const {
        totalCount, worldPositions, worldAxes, linearColors, effectiveOpacities,
        visibleMask, drawOrder, instancedMesh, opacityAttribute,
    } = splatBinding;

    const visibleIndices = [];
    for (let s = 0; s < totalCount; s++) {
        if (visibleMask[s]) visibleIndices.push(s);
    }
    if (splatBinding.sortingMethod === "cameraDistance") {
        visibleIndices.sort((a, b) => {
            const ax = worldPositions[3 * a] - camX, ay = worldPositions[3 * a + 1] - camY, az = worldPositions[3 * a + 2] - camZ;
            const bx = worldPositions[3 * b] - camX, by = worldPositions[3 * b + 1] - camY, bz = worldPositions[3 * b + 2] - camZ;
            return (bx * bx + by * by + bz * bz) - (ax * ax + ay * ay + az * az);
        });
    }

    const activeCount = visibleIndices.length;
    splatBinding.activeCount = activeCount;
    instancedMesh.count = activeCount;
    const out = instancedMesh.instanceMatrix.array;
    const colorOut = instancedMesh.instanceColor.array;
    const opacityOut = opacityAttribute.array;

    for (let slot = 0; slot < activeCount; slot++) {
        const s = visibleIndices[slot];
        drawOrder[slot] = s;
        const o16 = 16 * slot, o3 = 3 * s, o9 = 9 * s, c3 = 3 * slot;
        const wx = worldPositions[o3], wy = worldPositions[o3 + 1], wz = worldPositions[o3 + 2];

        let nx = camX - wx, ny = camY - wy, nz = camZ - wz;
        let nLen = Math.hypot(nx, ny, nz);
        if (nLen > 1e-8) { nx /= nLen; ny /= nLen; nz /= nLen; }
        else {
            nLen = Math.hypot(camBackX, camBackY, camBackZ) || 1;
            nx = camBackX / nLen; ny = camBackY / nLen; nz = camBackZ / nLen;
        }
        let tx = camUpY * nz - camUpZ * ny, ty = camUpZ * nx - camUpX * nz, tz = camUpX * ny - camUpY * nx;
        let tLen = Math.hypot(tx, ty, tz);
        if (tLen <= 1e-6) {
            const refX = Math.abs(nx) < 0.9 ? 1 : 0, refY = Math.abs(nx) < 0.9 ? 0 : 1;
            tx = refY * nz; ty = -refX * nz; tz = refX * ny - refY * nx;
            tLen = Math.hypot(tx, ty, tz) || 1;
        }
        tx /= tLen; ty /= tLen; tz /= tLen;
        const ux = ny * tz - nz * ty, uy = nz * tx - nx * tz, uz = nx * ty - ny * tx;

        const a0x = worldAxes[o9], a0y = worldAxes[o9 + 1], a0z = worldAxes[o9 + 2];
        const a1x = worldAxes[o9 + 3], a1y = worldAxes[o9 + 4], a1z = worldAxes[o9 + 5];
        const a2x = worldAxes[o9 + 6], a2y = worldAxes[o9 + 7], a2z = worldAxes[o9 + 8];

        const p0x = a0x * tx + a0y * ty + a0z * tz, p0y = a0x * ux + a0y * uy + a0z * uz;
        const p1x = a1x * tx + a1y * ty + a1z * tz, p1y = a1x * ux + a1y * uy + a1z * uz;
        const p2x = a2x * tx + a2y * ty + a2z * tz, p2y = a2x * ux + a2y * uy + a2z * uz;

        const cxx = p0x * p0x + p1x * p1x + p2x * p2x;
        const cxy = p0x * p0y + p1x * p1y + p2x * p2y;
        const cyy = p0y * p0y + p1y * p1y + p2y * p2y;
        const mid = 0.5 * (cxx + cyy), disc = Math.hypot(0.5 * (cxx - cyy), cxy);
        const major = Math.sqrt(Math.max(1e-12, mid + disc));
        const minor = Math.sqrt(Math.max(1e-12, mid - disc));
        const theta = 0.5 * Math.atan2(2 * cxy, cxx - cyy);
        const ct = Math.cos(theta), st = Math.sin(theta);

        const e1x = ct * tx + st * ux, e1y = ct * ty + st * uy, e1z = ct * tz + st * uz;
        const e2x = -st * tx + ct * ux, e2y = -st * ty + ct * uy, e2z = -st * tz + ct * uz;

        out[o16] = e1x * major; out[o16 + 1] = e1y * major; out[o16 + 2] = e1z * major; out[o16 + 3] = 0;
        out[o16 + 4] = e2x * minor; out[o16 + 5] = e2y * minor; out[o16 + 6] = e2z * minor; out[o16 + 7] = 0;
        out[o16 + 8] = nx * minor; out[o16 + 9] = ny * minor; out[o16 + 10] = nz * minor; out[o16 + 11] = 0;
        out[o16 + 12] = wx; out[o16 + 13] = wy; out[o16 + 14] = wz; out[o16 + 15] = 1;

        colorOut[c3] = linearColors[o3];
        colorOut[c3 + 1] = linearColors[o3 + 1];
        colorOut[c3 + 2] = linearColors[o3 + 2];
        opacityOut[slot] = effectiveOpacities[s];
    }
    for (let slot = activeCount; slot < totalCount; slot++) {
        out.fill(0, 16 * slot, 16 * slot + 16);
        out[16 * slot + 15] = 1;
        opacityOut[slot] = 0;
    }
    instancedMesh.instanceMatrix.needsUpdate = true;
    instancedMesh.instanceColor.needsUpdate = true;
    opacityAttribute.needsUpdate = true;
}

/** Builds a Three.js instanced Gaussian splat binding for an `assets.splats` entry (`scene-avatar/1`). */
export function bindSplatAvatar(THREE, { splatAsset, skeletonAsset = null, cageGeometryAsset = null }) {
    requireAvatar(splatAsset?.type === "splat" && splatAsset.kernel === "ellipse", "unsupported splat asset");
    const count = splatAsset.count;
    requireAvatar(Number.isSafeInteger(count) && count >= 1, "invalid splat count");

    const linearColors = new Float32Array(3 * count);
    const sh0 = splatAsset.attributes.SH_0;
    const isSrgb = splatAsset.colorSpace === "srgb_rec709_display";
    for (let i = 0; i < 3 * count; i++) {
        linearColors[i] = isSrgb ? srgbToLinear(sh0[i]) : Math.min(1, Math.max(0, sh0[i]));
    }

    const linearScales = new Float32Array(3 * count);
    const rawScale = splatAsset.attributes.SCALE;
    const isLog = splatAsset.scaleSpace === "log";
    for (let i = 0; i < 3 * count; i++) {
        linearScales[i] = isLog ? Math.exp(rawScale[i]) : rawScale[i];
    }

    const root = new THREE.Group();
    root.name = "splat-avatar";
    root.matrixAutoUpdate = false;

    const quadGeometry = new THREE.PlaneGeometry(2, 2);
    const opacityAttribute = new THREE.InstancedBufferAttribute(new Float32Array(count), 1);
    quadGeometry.setAttribute("aOpacity", opacityAttribute);

    const material = new THREE.ShaderMaterial({
        vertexShader: SPLAT_VERTEX_SHADER,
        fragmentShader: SPLAT_FRAGMENT_SHADER,
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
    });

    const instancedMesh = new THREE.InstancedMesh(quadGeometry, material, count);
    instancedMesh.name = "gaussian-splats";
    instancedMesh.frustumCulled = false;
    instancedMesh.matrixAutoUpdate = false;
    instancedMesh.userData.isGaussianSplatAvatar = true;
    instancedMesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(linearColors), 3);
    root.add(instancedMesh);

    const splatBinding = {
        supported: true,
        splat: true,
        mode: splatAsset.binding.mode,
        sortingMethod: splatAsset.sortingMethod ?? "cameraDistance",
        root,
        instancedMesh,
        quadGeometry,
        material,
        opacityAttribute,
        totalCount: count,
        activeCount: count,
        linearColors,
        linearScales,
        restCagePositions: cageGeometryAsset ? Float32Array.from(cageGeometryAsset.attributes.POSITION) : null,
        skeletonJointIds: skeletonAsset ? [...skeletonAsset.jointIds] : null,
        worldPositions: new Float32Array(3 * count),
        worldAxes: new Float32Array(9 * count),
        effectiveOpacities: new Float32Array(count),
        visibleMask: new Uint8Array(count),
        drawOrder: new Int32Array(count),
        disposed: false,
        dispose() {
            if (splatBinding.disposed) return false;
            splatBinding.disposed = true;
            root.removeFromParent();
            instancedMesh.dispose();
            quadGeometry.dispose();
            material.dispose();
            return true;
        },
    };
    instancedMesh.userData.splatState = splatBinding;
    instancedMesh.onBeforeRender = (_renderer, _scene, camera) => orientSplatQuadsToCamera(splatBinding, camera);
    return splatBinding;
}

function writeSplatWorldTransform(splatBinding, splatAsset, s, m16) {
    const { POSITION, ROTATION } = splatAsset.attributes;
    const { linearScales, worldPositions, worldAxes } = splatBinding;
    const o3 = 3 * s, o4 = 4 * s, o9 = 9 * s;
    const px = POSITION[o3], py = POSITION[o3 + 1], pz = POSITION[o3 + 2];
    worldPositions[o3] = m16[0] * px + m16[4] * py + m16[8] * pz + m16[12];
    worldPositions[o3 + 1] = m16[1] * px + m16[5] * py + m16[9] * pz + m16[13];
    worldPositions[o3 + 2] = m16[2] * px + m16[6] * py + m16[10] * pz + m16[14];

    const rot = quatToColumns(ROTATION[o4], ROTATION[o4 + 1], ROTATION[o4 + 2], ROTATION[o4 + 3]);
    const sx = linearScales[o3], sy = linearScales[o3 + 1], sz = linearScales[o3 + 2];
    const c0x = rot[0] * sx, c0y = rot[1] * sx, c0z = rot[2] * sx;
    const c1x = rot[3] * sy, c1y = rot[4] * sy, c1z = rot[5] * sy;
    const c2x = rot[6] * sz, c2y = rot[7] * sz, c2z = rot[8] * sz;

    worldAxes[o9] = m16[0] * c0x + m16[4] * c0y + m16[8] * c0z;
    worldAxes[o9 + 1] = m16[1] * c0x + m16[5] * c0y + m16[9] * c0z;
    worldAxes[o9 + 2] = m16[2] * c0x + m16[6] * c0y + m16[10] * c0z;
    worldAxes[o9 + 3] = m16[0] * c1x + m16[4] * c1y + m16[8] * c1z;
    worldAxes[o9 + 4] = m16[1] * c1x + m16[5] * c1y + m16[9] * c1z;
    worldAxes[o9 + 5] = m16[2] * c1x + m16[6] * c1y + m16[10] * c1z;
    worldAxes[o9 + 6] = m16[0] * c2x + m16[4] * c2y + m16[8] * c2z;
    worldAxes[o9 + 7] = m16[1] * c2x + m16[5] * c2y + m16[9] * c2z;
    worldAxes[o9 + 8] = m16[2] * c2x + m16[6] * c2y + m16[10] * c2z;
}

/** Evaluates articulated splat transforms (`joint-weights`, `rigid-proxies`, `cage-deform`) and `splatVisibilityMask` in place. */
export function setSplatAvatarPose(splatBinding, { splatAsset, splatComponent, skeletonAsset = null, cageGeometryAsset = null }) {
    if (splatBinding.disposed) throw new Error("Splat avatar binding is disposed");
    const pose = splatComponent?.pose;
    requireAvatar(finiteMat4(pose?.rootMatrix), "splat completed pose requires finite rootMatrix");

    if (splatBinding.root.parent) {
        splatBinding.root.parent.updateWorldMatrix(true, false);
        splatBinding.root.matrix.copy(splatBinding.root.parent.matrixWorld).invert();
    } else {
        splatBinding.root.matrix.identity();
    }
    splatBinding.root.updateMatrixWorld(true);

    const count = splatBinding.totalCount;
    const { visibleMask, effectiveOpacities } = splatBinding;
    const rawOpacities = splatAsset.attributes.OPACITY;
    const mask = splatComponent.hiding?.splatVisibilityMask;
    for (let s = 0; s < count; s++) {
        const vis = mask ? (mask[s] ? 1 : 0) : 1;
        visibleMask[s] = vis;
        effectiveOpacities[s] = rawOpacities[s] * vis;
    }

    const binding = splatAsset.binding;
    if (binding.mode === "joint-weights") {
        requireAvatar(skeletonAsset?.type === "skeleton", "joint-weights splat requires skeletonAsset");
        const jointCount = skeletonAsset.jointIds.length;
        requireAvatar(pose.jointLocalMatrices?.length === jointCount && pose.jointLocalMatrices.every(finiteMat4), "joint-weights splat requires finite jointLocalMatrices");
        const jointIndex = new Map(skeletonAsset.jointIds.map((id, i) => [id, i]));
        const worldJoints = new Array(jointCount);
        const computeWorld = (j) => {
            if (worldJoints[j]) return worldJoints[j];
            const parentId = skeletonAsset.parentJointIds[j];
            const parentMatrix = parentId == null ? pose.rootMatrix : computeWorld(jointIndex.get(parentId));
            worldJoints[j] = multiplyMat4(parentMatrix, pose.jointLocalMatrices[j]);
            return worldJoints[j];
        };
        const palette = new Array(jointCount);
        for (let j = 0; j < jointCount; j++) {
            palette[j] = multiplyMat4(computeWorld(j), skeletonAsset.inverseBindMatrices[j]);
        }
        const { JOINTS_0, WEIGHTS_0 } = binding;
        const blended = new Float64Array(16);
        for (let s = 0; s < count; s++) {
            const o4 = 4 * s;
            const sum = (WEIGHTS_0[o4] + WEIGHTS_0[o4 + 1] + WEIGHTS_0[o4 + 2] + WEIGHTS_0[o4 + 3]) || 1;
            blended.fill(0);
            for (let k = 0; k < 4; k++) {
                const wk = WEIGHTS_0[o4 + k] / sum;
                if (!wk) continue;
                const m = palette[JOINTS_0[o4 + k]];
                for (let e = 0; e < 16; e++) blended[e] += wk * m[e];
            }
            writeSplatWorldTransform(splatBinding, splatAsset, s, blended);
        }
    } else if (binding.mode === "rigid-proxies") {
        const { proxyIds, PROXY_INDEX, proxyRestInverseMatrices } = binding;
        const proxyTransforms = pose.proxyTransforms ?? {};
        const proxyMatrices = proxyIds.map((pid, p) => {
            const entry = proxyTransforms[pid];
            requireAvatar(entry && finiteMat4(entry.localOrHolderMatrix), `missing proxyTransform ${pid}`);
            const worldProxy = multiplyMat4(pose.rootMatrix, entry.localOrHolderMatrix);
            return proxyRestInverseMatrices ? multiplyMat4(worldProxy, proxyRestInverseMatrices[p]) : worldProxy;
        });
        for (let s = 0; s < count; s++) {
            writeSplatWorldTransform(splatBinding, splatAsset, s, proxyMatrices[PROXY_INDEX[s]]);
        }
    } else if (binding.mode === "cage-deform") {
        requireAvatar(cageGeometryAsset?.type === "mesh" && splatBinding.restCagePositions, "cage-deform splat requires cage mesh");
        const restPos = splatBinding.restCagePositions;
        const curPos = cageGeometryAsset.attributes.POSITION;
        requireAvatar(curPos.length === restPos.length, "cage vertex count changed");
        const K = binding.weightsPerSplat;
        const { CAGE_INDICES, CAGE_WEIGHTS } = binding;
        const { POSITION } = splatAsset.attributes;
        const rootM = pose.rootMatrix;
        const root3 = [rootM[0], rootM[1], rootM[2], rootM[4], rootM[5], rootM[6], rootM[8], rootM[9], rootM[10]];
        const eps = 1e-6;
        const m16 = new Float64Array(16);
        m16[15] = 1;

        for (let s = 0; s < count; s++) {
            const base = K * s;
            let wSum = 0;
            for (let k = 0; k < K; k++) wSum += CAGE_WEIGHTS[base + k];
            wSum = wSum || 1;

            let r0x = 0, r0y = 0, r0z = 0, c0x = 0, c0y = 0, c0z = 0;
            for (let k = 0; k < K; k++) {
                const wk = CAGE_WEIGHTS[base + k] / wSum;
                const v = 3 * CAGE_INDICES[base + k];
                r0x += wk * restPos[v]; r0y += wk * restPos[v + 1]; r0z += wk * restPos[v + 2];
                c0x += wk * curPos[v]; c0y += wk * curPos[v + 1]; c0z += wk * curPos[v + 2];
            }

            const P = [eps, 0, 0, 0, eps, 0, 0, 0, eps];
            const Q = [eps, 0, 0, 0, eps, 0, 0, 0, eps];
            for (let k = 0; k < K; k++) {
                const wk = CAGE_WEIGHTS[base + k] / wSum;
                const v = 3 * CAGE_INDICES[base + k];
                const dx0 = restPos[v] - r0x, dy0 = restPos[v + 1] - r0y, dz0 = restPos[v + 2] - r0z;
                const dxt = curPos[v] - c0x, dyt = curPos[v + 1] - c0y, dzt = curPos[v + 2] - c0z;
                P[0] += wk * dxt * dx0; P[1] += wk * dyt * dx0; P[2] += wk * dzt * dx0;
                P[3] += wk * dxt * dy0; P[4] += wk * dyt * dy0; P[5] += wk * dzt * dy0;
                P[6] += wk * dxt * dz0; P[7] += wk * dyt * dz0; P[8] += wk * dzt * dz0;
                Q[0] += wk * dx0 * dx0; Q[1] += wk * dy0 * dx0; Q[2] += wk * dz0 * dx0;
                Q[3] += wk * dx0 * dy0; Q[4] += wk * dy0 * dy0; Q[5] += wk * dz0 * dy0;
                Q[6] += wk * dx0 * dz0; Q[7] += wk * dy0 * dz0; Q[8] += wk * dz0 * dz0;
            }
            const J = mulMat3(P, invertMat3(Q));
            const L = mulMat3(root3, J);
            const o3 = 3 * s;
            const relX = POSITION[o3] - r0x, relY = POSITION[o3 + 1] - r0y, relZ = POSITION[o3 + 2] - r0z;
            const hx = c0x + J[0] * relX + J[3] * relY + J[6] * relZ;
            const hy = c0y + J[1] * relX + J[4] * relY + J[7] * relZ;
            const hz = c0z + J[2] * relX + J[5] * relY + J[8] * relZ;

            // Encode world transform for splat s so writeSplatWorldTransform maps POSITION[s] to rootM * h and rotates by L:
            const wx = rootM[0] * hx + rootM[4] * hy + rootM[8] * hz + rootM[12];
            const wy = rootM[1] * hx + rootM[5] * hy + rootM[9] * hz + rootM[13];
            const wz = rootM[2] * hx + rootM[6] * hy + rootM[10] * hz + rootM[14];
            m16[0] = L[0]; m16[1] = L[1]; m16[2] = L[2]; m16[3] = 0;
            m16[4] = L[3]; m16[5] = L[4]; m16[6] = L[5]; m16[7] = 0;
            m16[8] = L[6]; m16[9] = L[7]; m16[10] = L[8]; m16[11] = 0;
            m16[12] = wx - (L[0] * POSITION[o3] + L[3] * POSITION[o3 + 1] + L[6] * POSITION[o3 + 2]);
            m16[13] = wy - (L[1] * POSITION[o3] + L[4] * POSITION[o3 + 1] + L[7] * POSITION[o3 + 2]);
            m16[14] = wz - (L[2] * POSITION[o3] + L[5] * POSITION[o3 + 1] + L[8] * POSITION[o3 + 2]);
            writeSplatWorldTransform(splatBinding, splatAsset, s, m16);
        }
    } else {
        throw new TypeError(`Unsupported splat binding mode ${JSON.stringify(binding.mode)}`);
    }

    // Populate active visible instances in canonical order before camera-specific billboarding/depth sort.
    const { worldPositions, worldAxes, linearColors, instancedMesh, opacityAttribute, drawOrder } = splatBinding;
    const out = instancedMesh.instanceMatrix.array;
    const colorOut = instancedMesh.instanceColor.array;
    const opacityOut = opacityAttribute.array;
    let activeCount = 0;
    for (let s = 0; s < count; s++) {
        if (!visibleMask[s]) continue;
        drawOrder[activeCount] = s;
        const o16 = 16 * activeCount, o3 = 3 * s, o9 = 9 * s, c3 = 3 * activeCount;
        out[o16] = worldAxes[o9]; out[o16 + 1] = worldAxes[o9 + 1]; out[o16 + 2] = worldAxes[o9 + 2]; out[o16 + 3] = 0;
        out[o16 + 4] = worldAxes[o9 + 3]; out[o16 + 5] = worldAxes[o9 + 4]; out[o16 + 6] = worldAxes[o9 + 5]; out[o16 + 7] = 0;
        out[o16 + 8] = worldAxes[o9 + 6]; out[o16 + 9] = worldAxes[o9 + 7]; out[o16 + 10] = worldAxes[o9 + 8]; out[o16 + 11] = 0;
        out[o16 + 12] = worldPositions[o3]; out[o16 + 13] = worldPositions[o3 + 1]; out[o16 + 14] = worldPositions[o3 + 2]; out[o16 + 15] = 1;
        colorOut[c3] = linearColors[o3]; colorOut[c3 + 1] = linearColors[o3 + 1]; colorOut[c3 + 2] = linearColors[o3 + 2];
        opacityOut[activeCount] = effectiveOpacities[s];
        activeCount += 1;
    }
    for (let slot = activeCount; slot < count; slot++) {
        out.fill(0, 16 * slot, 16 * slot + 16);
        out[16 * slot + 15] = 1;
        opacityOut[slot] = 0;
    }
    splatBinding.activeCount = activeCount;
    instancedMesh.count = activeCount;
    instancedMesh.instanceMatrix.needsUpdate = true;
    instancedMesh.instanceColor.needsUpdate = true;
    opacityAttribute.needsUpdate = true;
    return true;
}
