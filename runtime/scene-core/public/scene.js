/**
 * scene.js — Lane 1 visual verifier.
 *
 * Primary path: a Three.js FALLBACK verifier (room + continuity avatar + portal
 * ring/threshold) with phase-driven departure/arrival visuals.
 *
 * Resilient degrade: if a WebGL context cannot be created (e.g. a headless CI
 * environment without a GPU), the scene transparently degrades to a Canvas2D
 * top-down depiction that renders the SAME four visual states. This keeps the
 * acceptance evidence (source-before / target-before / source-departure /
 * target-arrival) capturable everywhere, and — critically — the UI STATE
 * MACHINE never depends on a GL context.
 *
 * HARD LABEL either way: this is the FALLBACK verifier, NOT first-party
 * TeleportXR browser rendering. The renderer kind (webgl|canvas2d) is exposed
 * as `scene.rendererKind` and surfaced in the UI + evidence.
 */

import { HANDOFF_PHASES } from "./frontend-contract.js";
import { mountCanonicalWorldContent } from "./canonical-world-content.js";
import { ThreeRenderAdapter } from "./render-adapter/three-render-adapter.mjs";
import { createScene } from "./scene/scene.mjs";

export class Scene {
  constructor(mount, role, world, options = {}) {
    this.mount = mount;
    this.role = role;
    this.world = world;
    this.phase = role === "source" ? HANDOFF_PHASES.IDLE : HANDOFF_PHASES.WAITING;
    this.avatar = role === "source"
      ? { position: (world.avatar && world.avatar.spawn_position) || [0, 0, 3.2], rotation_y: 0 }
      : null;
    this._t0 = (typeof performance !== "undefined" ? performance.now() : Date.now());
    this.rendererKind = "none";

    let impl = null;
    const isNeutralAdapter =
      !options.canvasOnly &&
      options.renderAdapter &&
      !options.renderAdapter.raw &&
      typeof options.renderAdapter.attachScene === "function";
    try {
      impl = options.canvasOnly
        ? new Canvas2DScene(mount, role, world, options)
        : isNeutralAdapter
          ? new NeutralAdapterScene(mount, role, world, options)
          : new WebGLScene(mount, role, world, options);
      this.rendererKind = options.canvasOnly ? "canvas2d" : "webgl";
    } catch (err) {
      console.warn(`[scene-runtime] WebGL unavailable, degrading to canvas2d fallback: ${err.message}`);
      impl = new Canvas2DScene(mount, role, world, options);
      this.rendererKind = "canvas2d";
    }
    this._impl = impl;
    this.engineScene = impl.engineScene || null;
    this._impl.setPhase(this.phase);
    this._impl.setAvatar(this.avatar);
  }
  setPhase(phase) { this.phase = phase; this._impl.setPhase(phase); }
  setAvatar(avatar) { this.avatar = avatar; this._impl.setAvatar(avatar); }
  resize() { this._impl.resize && this._impl.resize(); }
  renderFrame(timestamp) { this._impl._loop(timestamp); }
  dispose() { this._impl.dispose && this._impl.dispose(); }
}

/* --------------------------- WebGL implementation --------------------------- */
class WebGLScene {
  constructor(mount, role, world, options = {}) {
    // dynamic-ish import already done at module load; but throwing before we
    // touch three keeps construction cheap. We import three lazily via a getter.
    const THREE = WebGLScene._three;
    if (!THREE) throw new Error("three not loaded");

    this.mount = mount;
    this.role = role;
    this.world = world;
    this.THREE = THREE;
    this.roomColor = new THREE.Color(world.color || "#3aa0ff");

    const w = mount.clientWidth || 640;
    const h = mount.clientHeight || 420;

    // WebGLRenderer throws if no context — that's our degrade trigger.
    this.renderAdapter = options.renderAdapter || new ThreeRenderAdapter(THREE);
    if (!options.renderAdapter) this.renderAdapter.mount(mount, { antialias: true, alpha: true, preserveDrawingBuffer: true, frameLoop: false, width: w, height: h });
    this.renderer = this.renderAdapter.renderer;
    this.scene = this.renderAdapter.sceneRoot;
    this.camera = this.renderAdapter.camera;
    this.sceneDescription = options.sceneDescription;
    this.externalFrame = options.frameLoop === false;
    this.camera.position.set(0, 6.2, 8.4);
    this.camera.lookAt(0, 0, 0);
    this._buildRoom();
    this._buildPortal();
    this._buildAvatar();

    this.phase = role === "source" ? HANDOFF_PHASES.IDLE : HANDOFF_PHASES.WAITING;
    this._t0 = performance.now();
    this._loop = this._loop.bind(this);
    if (!this.externalFrame) this._raf = requestAnimationFrame(this._loop);
    this._onResize = () => this.resize();
    window.addEventListener("resize", this._onResize);
  }

  _buildRoom() {
    this.canonicalContent = mountCanonicalWorldContent(
      this.scene,
      this.THREE,
      this.world,
      { includeDebugGrid: true, sceneDescription: this.sceneDescription },
    );
  }
  _buildPortal() {
    const T = this.THREE;
    const isSource = this.role === "source";
    const pos = isSource ? [2.8, 0, -2.8] : [0, 0, 3.6];
    this.portalGroup = new T.Group();
    this.portalGroup.position.set(pos[0], 0.02, pos[2]);
    this.portalRingMat = new T.MeshStandardMaterial({
      color: isSource ? 0x66e0ff : 0xffc266, emissive: isSource ? 0x1b6f8a : 0x8a5a1b,
      emissiveIntensity: 0.6, roughness: 0.4, metalness: 0.3 });
    const ring = new T.Mesh(new T.TorusGeometry(1.15, 0.12, 16, 48), this.portalRingMat);
    ring.rotation.x = -Math.PI / 2; ring.position.y = 1.15; this.portalGroup.add(ring);
    this.portalDiscMat = new T.MeshBasicMaterial({ color: isSource ? 0x2bd4ff : 0xffb14d, transparent: true, opacity: 0.18, side: T.DoubleSide });
    const disc = new T.Mesh(new T.CircleGeometry(1.05, 40), this.portalDiscMat);
    disc.rotation.x = -Math.PI / 2; disc.position.y = 0.03; this.portalGroup.add(disc);
    this.scene.add(this.portalGroup);
  }
  _buildAvatar() {
    const T = this.THREE;
    this.avatarGroup = new T.Group();
    this.avatarBodyMat = new T.MeshStandardMaterial({ color: 0xffffff, emissive: 0x222233, roughness: 0.5 });
    const body = new T.Mesh(new T.CapsuleGeometry(0.32, 0.7, 6, 14), this.avatarBodyMat); body.position.y = 0.8; this.avatarGroup.add(body);
    const head = new T.Mesh(new T.SphereGeometry(0.26, 20, 20), this.avatarBodyMat); head.position.y = 1.5; this.avatarGroup.add(head);
    const nose = new T.Mesh(new T.ConeGeometry(0.1, 0.28, 12), new T.MeshStandardMaterial({ color: 0xff4466 }));
    nose.rotation.x = Math.PI / 2; nose.position.set(0, 1.5, 0.28); this.avatarGroup.add(nose);
    if (this.role === "source") {
      const sp = (this.world.avatar && this.world.avatar.spawn_position) || [0, 0, 3.2];
      this.avatarGroup.position.set(sp[0], 0, sp[2]); this.avatarGroup.visible = true;
    } else { this.avatarGroup.visible = false; }
    this.scene.add(this.avatarGroup);
  }
  setAvatar(avatar) {
    if (!avatar) { this.avatarGroup.visible = false; return; }
    this.avatarGroup.visible = true;
    const p = avatar.position || [0, 0, 0];
    this.avatarGroup.position.set(p[0], 0, p[2]);
    this.avatarGroup.rotation.y = avatar.rotation_y || 0;
  }
  setPhase(phase) { this.phase = phase; }
  _loop() {
    const t = (performance.now() - this._t0) / 1000;
    let base = 0.5;
    if (this.phase === HANDOFF_PHASES.PORTAL_ACTIVE) base = 1.4;
    if (this.phase === HANDOFF_PHASES.DEPARTED) base = 1.9;
    if (this.phase === HANDOFF_PHASES.WAITING) base = 0.45;
    if (this.phase === HANDOFF_PHASES.ARRIVED) base = 1.6;
    const pulse = base + Math.sin(t * 3) * 0.25;
    this.portalRingMat.emissiveIntensity = Math.max(0.15, pulse);
    this.portalDiscMat.opacity = 0.14 + Math.max(0, pulse - 0.5) * 0.22;
    this.portalGroup.rotation.y = t * 0.4;
    if (this.role === "source" && this.phase === HANDOFF_PHASES.DEPARTED) {
      this.avatarBodyMat.transparent = true;
      this.avatarBodyMat.opacity = Math.max(0.05, 0.9 - (t % 1.0));
      this.avatarGroup.scale.setScalar(0.6 + Math.max(0.05, 1 - ((t * 0.6) % 1.0)) * 0.4);
    } else if (this.role === "source") {
      this.avatarBodyMat.opacity = 1; this.avatarGroup.scale.setScalar(1);
    }
    this.renderAdapter.requestRender();
    if (!this.externalFrame) this._raf = requestAnimationFrame(this._loop);
  }
  resize() {
    const w = this.mount.clientWidth || 640, h = this.mount.clientHeight || 420;
    this.camera.aspect = w / h; this.camera.updateProjectionMatrix(); this.renderer.setSize(w, h);
  }
  dispose() {
    cancelAnimationFrame(this._raf);
    window.removeEventListener("resize", this._onResize);
    this.renderAdapter.dispose();
  }
}
WebGLScene._three = null; // set by module init below

function parseHexColorRgb(color, fallback = [0.23, 0.63, 1.0]) {
  if (typeof color !== "string") return fallback;
  const m = /^#?([0-9a-f]{6})$/i.exec(color.trim());
  if (!m) return fallback;
  const n = parseInt(m[1], 16);
  return [((n >> 16) & 0xff) / 255, ((n >> 8) & 0xff) / 255, (n & 0xff) / 255];
}

function buildTorusMeshAsset(radius = 1.15, tube = 0.12, rSeg = 14, tSeg = 36) {
  const pos = [], norm = [], idx = [];
  for (let j = 0; j <= rSeg; j += 1) {
    const v = (j / rSeg) * Math.PI * 2;
    const cosV = Math.cos(v), sinV = Math.sin(v);
    for (let i = 0; i <= tSeg; i += 1) {
      const u = (i / tSeg) * Math.PI * 2;
      const cosU = Math.cos(u), sinU = Math.sin(u);
      const r = radius + tube * cosV;
      pos.push(r * cosU, r * sinU, tube * sinV);
      norm.push(cosV * cosU, cosV * sinU, sinV);
    }
  }
  for (let j = 1; j <= rSeg; j += 1) {
    for (let i = 1; i <= tSeg; i += 1) {
      const a = (tSeg + 1) * j + i - 1;
      const b = (tSeg + 1) * (j - 1) + i - 1;
      const c = (tSeg + 1) * (j - 1) + i;
      const d = (tSeg + 1) * j + i;
      idx.push(a, b, d, b, c, d);
    }
  }
  return { type: "mesh", mode: 4, attributes: { POSITION: pos, NORMAL: norm }, indices: idx };
}

/* --------------------- Neutral Scene-capable adapter path ------------------- */
class NeutralAdapterScene {
  constructor(mount, role, world, options = {}) {
    this.mount = mount;
    this.role = role;
    this.world = world;
    this.renderAdapter = options.renderAdapter;
    this.renderer = null;
    this.canvas = this.renderAdapter.canvas || null;
    this.sceneDescription = options.sceneDescription;
    this.externalFrame = options.frameLoop === false;

    const w = mount.clientWidth || 640;
    const h = mount.clientHeight || 420;
    const THREE = WebGLScene._three;
    this.THREE = THREE;
    // Lightweight evaluator container so shared AvatarEquipmentLayer evaluates poses without creating a second canvas.
    this.scene = THREE ? new THREE.Scene() : { children: [], add() {}, remove() {} };
    this.camera = THREE
      ? new THREE.PerspectiveCamera(50, w / h, 0.1, 1000)
      : {
          fov: 50, aspect: w / h, near: 0.1, far: 1000,
          position: { x: 0, y: 6.2, z: 8.4, set(x, y, z) { this.x = x; this.y = y; this.z = z; }, toArray() { return [this.x, this.y, this.z]; }, fromArray(a) { this.x = a[0]; this.y = a[1]; this.z = a[2]; } },
          quaternion: { x: 0, y: 0, z: 0, w: 1, set(x, y, z, wv) { this.x = x; this.y = y; this.z = z; this.w = wv; }, toArray() { return [this.x, this.y, this.z, this.w]; } },
          lookAt() {}, updateProjectionMatrix() {}, updateMatrixWorld() {},
        };
    this.camera.position.set(0, 6.2, 8.4);
    this.camera.lookAt(0, 0, 0);

    this.engineScene = this._buildNeutralWorld(world, role);
    this.renderAdapter.setBackgroundColor("#0c1526");
    this.renderAdapter.setLighting({
      key: { color: "#fff8ee", intensity: 2.2, direction: [-0.35, -0.82, -0.45] },
      fill: { color: "#8fb8e6", intensity: 0.55 },
      exposure: 1.05,
    });
    this.renderAdapter.attachScene(this.engineScene);
    this.renderAdapter.syncScene();
    this._syncCamera();

    this.phase = role === "source" ? HANDOFF_PHASES.IDLE : HANDOFF_PHASES.WAITING;
    this._t0 = performance.now();
    this._loop = this._loop.bind(this);
    if (!this.externalFrame) this._raf = requestAnimationFrame(this._loop);
    this._onResize = () => this.resize();
    window.addEventListener("resize", this._onResize);
  }

  _buildNeutralWorld(world, role) {
    const scene = createScene();
    const isSource = role === "source";
    const roomRgb = parseHexColorRgb(world?.color, isSource ? [0.23, 0.63, 1.0] : [1.0, 0.48, 0.23]);
    const floorRgb = [0.09 + roomRgb[0] * 0.14, 0.12 + roomRgb[1] * 0.16, 0.18 + roomRgb[2] * 0.18];
    const trimRgb = [0.16 + roomRgb[0] * 0.24, 0.20 + roomRgb[1] * 0.26, 0.28 + roomRgb[2] * 0.28];
    const primaryPortalPos = isSource ? [2.8, 0, -2.8] : [0, 0, 3.6];
    const worldPortals = Array.isArray(world?.portals) && world.portals.length
      ? world.portals
      : [{ portal_id: "primary-portal", position: primaryPortalPos, color: isSource ? "#66e0ff" : "#ffc266" }];

    const geometries = {
      "geom-floor": { type: "box", size: [12.4, 0.16, 12.4] },
      "geom-plinth": { type: "box", size: [6.4, 0.05, 6.4] },
      "geom-wall-x": { type: "box", size: [12.4, 0.55, 0.18] },
      "geom-wall-z": { type: "box", size: [0.18, 0.55, 12.4] },
      "geom-pillar": { type: "cylinder", radius: 0.22, height: 2.8 },
      "geom-portal-ring": buildTorusMeshAsset(1.15, 0.12, 14, 36),
      "geom-portal-disc": { type: "cylinder", radius: 1.02, height: 0.04 },
      "geom-avatar-body": { type: "cylinder", radius: 0.3, height: 1.15 },
      "geom-avatar-head": { type: "sphere", radius: 0.25 },
    };
    const materials = {
      "mat-floor": { model: "pbr", baseColorFactor: [floorRgb[0], floorRgb[1], floorRgb[2], 1], metallicFactor: 0.08, roughnessFactor: 0.72, emissiveFactor: [0.01, 0.02, 0.03], doubleSided: false, alphaMode: "OPAQUE" },
      "mat-plinth": { model: "pbr", baseColorFactor: [trimRgb[0], trimRgb[1], trimRgb[2], 1], metallicFactor: 0.18, roughnessFactor: 0.52, emissiveFactor: [0.02, 0.04, 0.06], doubleSided: false, alphaMode: "OPAQUE" },
      "mat-wall": { model: "pbr", baseColorFactor: [trimRgb[0] * 0.9, trimRgb[1] * 0.95, trimRgb[2] * 1.05, 1], metallicFactor: 0.15, roughnessFactor: 0.58, emissiveFactor: [0.01, 0.02, 0.04], doubleSided: false, alphaMode: "OPAQUE" },
      "mat-avatar": { model: "pbr", baseColorFactor: [0.92, 0.95, 1.0, 1], metallicFactor: 0.1, roughnessFactor: 0.45, emissiveFactor: [0.08, 0.1, 0.14], doubleSided: false, alphaMode: "OPAQUE" },
    };

    const entities = [
      { id: "room-floor", name: "RoomFloor", parent: null, transform: { translation: [0, -0.08, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] }, components: { mesh: { primitives: [{ geometry: "geom-floor", material: "mat-floor" }] } } },
      { id: "room-plinth", name: "CenterPlinth", parent: null, transform: { translation: [0, 0.025, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] }, components: { mesh: { primitives: [{ geometry: "geom-plinth", material: "mat-plinth" }] } } },
      { id: "wall-north", name: "WallNorth", parent: null, transform: { translation: [0, 0.275, -6.1], rotation: [0, 0, 0, 1], scale: [1, 1, 1] }, components: { mesh: { primitives: [{ geometry: "geom-wall-x", material: "mat-wall" }] } } },
      { id: "wall-south", name: "WallSouth", parent: null, transform: { translation: [0, 0.275, 6.1], rotation: [0, 0, 0, 1], scale: [1, 1, 1] }, components: { mesh: { primitives: [{ geometry: "geom-wall-x", material: "mat-wall" }] } } },
      { id: "wall-east", name: "WallEast", parent: null, transform: { translation: [6.1, 0.275, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] }, components: { mesh: { primitives: [{ geometry: "geom-wall-z", material: "mat-wall" }] } } },
      { id: "wall-west", name: "WallWest", parent: null, transform: { translation: [-6.1, 0.275, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] }, components: { mesh: { primitives: [{ geometry: "geom-wall-z", material: "mat-wall" }] } } },
      { id: "pillar-nw", name: "PillarNW", parent: null, transform: { translation: [-5.6, 1.4, -5.6], rotation: [0, 0, 0, 1], scale: [1, 1, 1] }, components: { mesh: { primitives: [{ geometry: "geom-pillar", material: "mat-plinth" }] } } },
      { id: "pillar-ne", name: "PillarNE", parent: null, transform: { translation: [5.6, 1.4, -5.6], rotation: [0, 0, 0, 1], scale: [1, 1, 1] }, components: { mesh: { primitives: [{ geometry: "geom-pillar", material: "mat-plinth" }] } } },
      { id: "pillar-sw", name: "PillarSW", parent: null, transform: { translation: [-5.6, 1.4, 5.6], rotation: [0, 0, 0, 1], scale: [1, 1, 1] }, components: { mesh: { primitives: [{ geometry: "geom-pillar", material: "mat-plinth" }] } } },
      { id: "pillar-se", name: "PillarSE", parent: null, transform: { translation: [5.6, 1.4, 5.6], rotation: [0, 0, 0, 1], scale: [1, 1, 1] }, components: { mesh: { primitives: [{ geometry: "geom-pillar", material: "mat-plinth" }] } } },
    ];

    this._portalEntities = [];
    worldPortals.forEach((p, idx) => {
      const pos = Array.isArray(p?.position) && p.position.length >= 3
        ? [Number(p.position[0]) || 0, Number(p.position[1]) || 0, Number(p.position[2]) || 0]
        : primaryPortalPos;
      const pRgb = parseHexColorRgb(p?.color, idx === 0 ? [0.4, 0.88, 1.0] : idx === 1 ? [1.0, 0.76, 0.4] : [0.56, 0.86, 0.62]);
      const ringMat = `mat-portal-ring-${idx}`;
      const discMat = `mat-portal-disc-${idx}`;
      materials[ringMat] = {
        model: "pbr", baseColorFactor: [pRgb[0], pRgb[1], pRgb[2], 1],
        metallicFactor: 0.35, roughnessFactor: 0.32,
        emissiveFactor: [pRgb[0] * 0.42, pRgb[1] * 0.42, pRgb[2] * 0.42],
        doubleSided: true, alphaMode: "OPAQUE",
      };
      materials[discMat] = {
        model: "pbr", baseColorFactor: [pRgb[0], pRgb[1], pRgb[2], 0.38],
        metallicFactor: 0.1, roughnessFactor: 0.4,
        emissiveFactor: [pRgb[0] * 0.25, pRgb[1] * 0.25, pRgb[2] * 0.25],
        doubleSided: true, alphaMode: "BLEND",
      };
      const ringId = `portal-ring-${idx}`;
      const discId = `portal-disc-${idx}`;
      this._portalEntities.push({ id: ringId, position: [pos[0], 1.2, pos[2]] });
      entities.push(
        { id: ringId, name: `PortalRing_${idx}`, parent: null, transform: { translation: [pos[0], 1.2, pos[2]], rotation: [0, 0, 0, 1], scale: [1, 1, 1] }, components: { mesh: { primitives: [{ geometry: "geom-portal-ring", material: ringMat }] } } },
        { id: discId, name: `PortalDisc_${idx}`, parent: null, transform: { translation: [pos[0], 0.04, pos[2]], rotation: [0, 0, 0, 1], scale: [1, 1, 1] }, components: { mesh: { primitives: [{ geometry: "geom-portal-disc", material: discMat }] } } },
      );
    });

    const sp = (world?.avatar && world.avatar.spawn_position) || [0, 0, 3.2];
    entities.push(
      { id: "fallback-avatar-root", name: "FallbackAvatar", parent: null, visible: false, transform: { translation: [sp[0], 0, sp[2]], rotation: [0, 0, 0, 1], scale: [1, 1, 1] }, components: {} },
      { id: "fallback-avatar-body", name: "FallbackAvatarBody", parent: "fallback-avatar-root", transform: { translation: [0, 0.72, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] }, components: { mesh: { primitives: [{ geometry: "geom-avatar-body", material: "mat-avatar" }] } } },
      { id: "fallback-avatar-head", name: "FallbackAvatarHead", parent: "fallback-avatar-root", transform: { translation: [0, 1.5, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] }, components: { mesh: { primitives: [{ geometry: "geom-avatar-head", material: "mat-avatar" }] } } },
    );

    scene.addLayer({
      kind: "content",
      role: "application",
      source: { uri: null, format: "application" },
      info: { title: world?.title || "Lobby", notes: [] },
      environment: null,
      navigation: null,
      entities,
      assets: { geometries, materials, textures: {}, images: {}, bodies: {} },
    }, { name: "room", role: "application" });
    return scene;
  }

  _syncCamera() {
    if (typeof this.renderAdapter.setCameraRig !== "function") return;
    this.camera.updateMatrixWorld?.(true);
    this.renderAdapter.setCameraRig({
      position: this.camera.position.toArray(),
      quaternion: this.camera.quaternion.toArray(),
      fovDeg: this.camera.fov ?? 50,
      near: this.camera.near ?? 0.1,
      far: this.camera.far ?? 1000,
    });
  }

  setAvatar(avatar) {
    if (!this.engineScene) return;
    if (!avatar) {
      this.engineScene.write({ layer: "room", id: "fallback-avatar-root" }, "visible", false);
      return;
    }
    const p = avatar.position || [0, 0, 0];
    const yaw = Number(avatar.rotation_y) || 0;
    this.engineScene.write({ layer: "room", id: "fallback-avatar-root" }, "visible", true);
    this.engineScene.write({ layer: "room", id: "fallback-avatar-root" }, "transform", {
      translation: [p[0], 0, p[2]],
      rotation: [0, Math.sin(yaw * 0.5), 0, Math.cos(yaw * 0.5)],
      scale: [1, 1, 1],
    });
  }

  setPhase(phase) { this.phase = phase; }

  _loop() {
    const t = (performance.now() - this._t0) / 1000;
    const angle = t * 0.4;
    const rotY = [0, Math.sin(angle * 0.5), 0, Math.cos(angle * 0.5)];
    for (const p of this._portalEntities) {
      this.engineScene.write({ layer: "room", id: p.id }, "transform", {
        translation: p.position,
        rotation: rotY,
        scale: [1, 1, 1],
      });
    }
    this.renderAdapter.syncScene();
    this._syncCamera();
    this.renderAdapter.requestRender();
    if (!this.externalFrame) this._raf = requestAnimationFrame(this._loop);
  }

  resize() {
    const w = this.mount.clientWidth || 640, h = this.mount.clientHeight || 420;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix?.();
    this.renderAdapter.resize?.({ width: w, height: h });
    this._syncCamera();
  }

  dispose() {
    cancelAnimationFrame(this._raf);
    window.removeEventListener("resize", this._onResize);
    this.renderAdapter.detachScene?.();
    this.renderAdapter.dispose();
  }
}

/* --------------------------- Canvas2D degrade ------------------------------ */
class Canvas2DScene {
  constructor(mount, role, world, options = {}) {
    this.externalFrame = options.frameLoop === false;
    this.mount = mount; this.role = role; this.world = world;
    this.roomColor = world.color || (role === "source" ? "#3aa0ff" : "#ff7a3a");
    this.canvas = document.createElement("canvas");
    this.canvas.style.width = "100%"; this.canvas.style.height = "100%";
    this._resizeCanvas();
    mount.appendChild(this.canvas);
    this.ctx = this.canvas.getContext("2d");
    this.phase = role === "source" ? HANDOFF_PHASES.IDLE : HANDOFF_PHASES.WAITING;
    this.avatar = role === "source" ? { position: (world.avatar && world.avatar.spawn_position) || [0, 0, 3.2] } : null;
    this._t0 = performance.now();
    this._loop = this._loop.bind(this);
    if (!this.externalFrame) this._raf = requestAnimationFrame(this._loop);
    this._onResize = () => { this._resizeCanvas(); };
    window.addEventListener("resize", this._onResize);
  }
  _resizeCanvas() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = this.mount.clientWidth || 640, h = this.mount.clientHeight || 420;
    this.canvas.width = w * dpr; this.canvas.height = h * dpr;
    this._dpr = dpr; this._w = w; this._h = h;
  }
  setPhase(phase) { this.phase = phase; }
  setAvatar(avatar) { this.avatar = avatar; }
  // world (x,z) in ~[-6,6] -> canvas px (top-down)
  _proj(x, z) {
    const cx = this._w / 2, cy = this._h / 2;
    const scale = Math.min(this._w, this._h) / 13;
    return [cx + x * scale, cy + z * scale];
  }
  _loop() {
    const ctx = this.ctx, t = (performance.now() - this._t0) / 1000;
    ctx.save();
    ctx.scale(this._dpr, this._dpr);
    ctx.clearRect(0, 0, this._w, this._h);

    // room floor
    ctx.fillStyle = this.roomColor + "22";
    ctx.fillRect(0, 0, this._w, this._h);
    // grid
    ctx.strokeStyle = "rgba(136,170,204,0.28)"; ctx.lineWidth = 1;
    for (let i = -6; i <= 6; i++) {
      const [ax, ay] = this._proj(i, -6), [bx, by] = this._proj(i, 6);
      ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.stroke();
      const [cx, cy] = this._proj(-6, i), [dx, dy] = this._proj(6, i);
      ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(dx, dy); ctx.stroke();
    }

    // portal
    const isSource = this.role === "source";
    const [px, pz] = isSource ? [2.8, -2.8] : [0, 3.6];
    const [portX, portY] = this._proj(px, pz);
    let base = 0.4;
    if (this.phase === HANDOFF_PHASES.PORTAL_ACTIVE) base = 0.9;
    if (this.phase === HANDOFF_PHASES.DEPARTED) base = 1.0;
    if (this.phase === HANDOFF_PHASES.ARRIVED) base = 0.95;
    const glow = base + Math.sin(t * 3) * 0.2;
    const rPx = Math.min(this._w, this._h) / 13 * 1.15;
    ctx.beginPath(); ctx.arc(portX, portY, rPx, 0, Math.PI * 2);
    ctx.strokeStyle = isSource ? `rgba(43,212,255,${Math.min(1, glow)})` : `rgba(255,177,77,${Math.min(1, glow)})`;
    ctx.lineWidth = 6; ctx.stroke();
    ctx.fillStyle = isSource ? `rgba(43,212,255,${0.12 + glow * 0.12})` : `rgba(255,177,77,${0.12 + glow * 0.12})`;
    ctx.fill();

    // avatar
    if (this.avatar) {
      const a = this.avatar.position || [0, 0, 0];
      const [axp, ayp] = this._proj(a[0], a[2]);
      let alpha = 1, rad = 12;
      if (this.role === "source" && this.phase === HANDOFF_PHASES.DEPARTED) {
        alpha = Math.max(0.1, 0.9 - (t % 1.0)); rad = 12 * Math.max(0.4, 1 - ((t * 0.6) % 1.0));
      }
      ctx.globalAlpha = alpha;
      ctx.beginPath(); ctx.arc(axp, ayp, rad, 0, Math.PI * 2);
      ctx.fillStyle = "#ffffff"; ctx.fill();
      ctx.strokeStyle = "#ff4466"; ctx.lineWidth = 2; ctx.stroke();
      ctx.globalAlpha = 1;
    }

    // corner label so a screenshot self-documents the degrade path
    ctx.fillStyle = "rgba(255,204,85,0.9)"; ctx.font = "11px ui-monospace, Menlo, monospace";
    ctx.fillText("canvas2d fallback (no GPU) — top-down depiction", 12, this._h - 12);

    ctx.restore();
    if (!this.externalFrame) this._raf = requestAnimationFrame(this._loop);
  }
  resize() { this._resizeCanvas(); }
  dispose() {
    cancelAnimationFrame(this._raf);
    window.removeEventListener("resize", this._onResize);
    if (this.canvas.parentNode) this.canvas.parentNode.removeChild(this.canvas);
  }
}

// Load three once and hand it to WebGLScene. If the import fails, WebGLScene
// construction throws and we degrade — the app still runs.
try {
  const THREE = await import("./vendor/three/three.module.js");
  WebGLScene._three = THREE;
} catch (e) {
  console.warn("[scene-runtime] three import failed; canvas2d fallback will be used", e && e.message);
}
