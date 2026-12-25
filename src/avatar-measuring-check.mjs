// Measuring a loaded rig (process/body/rig-metrics.mjs), seating a head item on it (process/items/seat-item.mjs) and the motion
// record (animation/drivers/humanoid/motion-record.mjs), on a small rig built here.
//   node src/avatar-measuring-check.mjs
import assert from "node:assert/strict";
import * as THREE from "three";
import { avatarBodyBounds, measureRigMetrics } from "../runtime/scene-core/public/process/body/rig-metrics.mjs";
import { seatHeadItem } from "../runtime/scene-core/public/process/items/seat-item.mjs";
import { createMotionReader, motionRecord } from "../runtime/scene-core/public/animation/drivers/humanoid/motion-record.mjs";
import { nodeChecks } from "../tools/behavior/node-checks.mjs";

const { check, finish } = nodeChecks("avatar-measuring");
const near = (a, b, e = 0.011) => Math.abs(a - b) <= e;

/** A body box, a head box whose skull top is 1.7 m, and a thin fin of hair up to 1.8 m; the head bone is at 1.5 m. */
function rig() {
    const model = new THREE.Group(), root = new THREE.Bone(), head = new THREE.Bone();
    head.position.y = 1.5;
    root.add(head);
    const part = (w, h, d, y, bone) => {
        const geometry = new THREE.BoxGeometry(w, h, d, 4, 24, 4).translate(0, y, 0), n = geometry.attributes.position.count;
        geometry.setAttribute("skinIndex", new THREE.Uint16BufferAttribute(Array.from({ length: n }, () => [bone, 0, 0, 0]).flat(), 4));
        geometry.setAttribute("skinWeight", new THREE.Float32BufferAttribute(Array.from({ length: n }, () => [1, 0, 0, 0]).flat(), 4));
        return new THREE.SkinnedMesh(geometry, new THREE.MeshBasicMaterial());
    };
    const meshes = [part(0.4, 1.4, 0.3, 0.7, 0), part(0.2, 0.3, 0.2, 1.55, 1), part(0.02, 0.1, 0.16, 1.75, 1)];
    model.add(root);
    model.updateMatrixWorld(true);
    const skeleton = new THREE.Skeleton([root, head]);
    for (const mesh of meshes) { model.add(mesh); mesh.bind(skeleton); }
    return { model, head, vrm: { humanoid: { getRawBoneNode: (name) => (name === "head" ? head : null) } } };
}
const hat = () => { const item = new THREE.Group(), asset = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.2, 0.3).translate(0, 0.1, 0)); asset.name = "asset-hat"; item.add(asset); return item; };

await check("skull", "A hat rests on the skull, not on a thin fin of hair above it", () => {
    const { model, vrm } = rig(), m = measureRigMetrics(model, vrm);
    assert.ok(near(m.natural_height_m, 1.8) && near(m.sole_y_m, 0) && near(m.head_bone_y_m, 1.5), JSON.stringify(m));
    assert.equal(m.head_top_source, "measured-skull");
    assert.ok(near(m.head_silhouette_offset_m, 0.3), "the silhouette includes the fin");
    assert.ok(near(m.head_top_offset_m, 0.2), `the skull top is ${m.head_top_offset_m} m above the head bone, not 0.2`);
    const item = hat(), seat = seatHeadItem(item, { itemId: "equip-hat" }, m.head_top_offset_m);
    assert.ok(near(item.position.y, 0.2 - 0.42 * 0.2), `the hat sits at ${item.position.y}`);
    assert.equal(seat.sink_fraction, 0.42);
    assert.equal(seatHeadItem(hat(), { itemId: "equip-hat" }, null), null, "an unmeasured head seats nothing");
});

await check("equipment", "What the avatar wears does not change its measured height", () => {
    const { model, head, vrm } = rig(), worn = hat();
    worn.name = "attached-equipment-hat";
    worn.position.y = 0.6;
    head.add(worn);
    assert.ok(near(avatarBodyBounds(model).max.y, 1.8), "the hat raised the avatar's height");
    assert.ok(near(measureRigMetrics(model, vrm).natural_height_m, 1.8));
});

await check("motion-record", "A client plays the newest record and lets time run on between records", () => {
    const tuning = { gravity: 10, crouchStanding: 0.1 }, reader = createMotionReader(tuning);
    const moving = { speed: 1.5, phase: "air", phaseTime: 0.2, crouchTime: 0.1, jumpStyle: "running", landMoving: true, vy: 3, turnRate: 0.5 };
    const motion = motionRecord(moving, 10), published = { motion, jump_height_m: 0.8 };
    assert.equal(motion.phase_started_s, 9.8);
    let state = reader.state(published);
    assert.ok(near(state.phaseTime, 0.2, 1e-6) && state.vy === 3 && state.speed === 1.5);
    assert.ok(near(state.timeToContact, (3 + Math.sqrt(9 + 16)) / 10, 1e-6));
    reader.advance(0.1);
    state = reader.state(published);
    assert.ok(near(state.phaseTime, 0.3, 1e-6) && near(state.vy, 2, 1e-6), "time did not run on");
    const plain = createMotionReader(tuning).state({ speed_mps: 2, grounded: true });
    assert.deepEqual([plain.speed, plain.phase, plain.jumpStyle], [2, "none", "standing"], "a sender without records");
});

await finish({ checkFile: "src/avatar-measuring-check.mjs", faults: [
    { statement: "skull", name: "any slab holds a hat", expect: /the skull top is/, edits: [{ file: "runtime/scene-core/public/process/body/rig-metrics.mjs", find: "const HEAD_SUPPORT_WIDTH_FRACTION = 0.5;", replace: "const HEAD_SUPPORT_WIDTH_FRACTION = 0;" }] },
    { statement: "equipment", name: "worn items count as body", expect: /raised the avatar's height/, edits: [{ file: "runtime/scene-core/public/process/body/rig-metrics.mjs", find: 'if (p.name && p.name.startsWith("attached-equipment-")) return true;', replace: "" }] },
    { statement: "motion-record", name: "time stops between records", expect: /time did not run on/, edits: [{ file: "runtime/scene-core/public/animation/drivers/humanoid/motion-record.mjs", find: "clock += dt;", replace: "" }] },
] });
