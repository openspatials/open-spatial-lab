// The humanoid role set "vrm-humanoid/1": one role name per job (VRM 1.0 humanoid names, plus root and the tip roles VRM does
// not name), each role's parent and aim, their order and the roles a rig must have (PROCESSOR-CONTRACT-V0 section 2,
// SCENE-CONTRACT-V0 section 18.2). The Scene checks skeletons against it and the processors read rigs with it, so it sits in
// core/. The tables that name each rig structure's bones, and the detection of a rig, stay in process/rig/roles.mjs, which
// re-exports these names. Plain names only: no three.js, no DOM.
export const SIDES = ['l', 'r'];
export const sideName = (s) => (s === 'l' ? 'left' : 'right');
export const FINGER_JOINTS = {
  Thumb: ['Metacarpal', 'Proximal', 'Distal', 'Tip'],
  Index: ['Proximal', 'Intermediate', 'Distal', 'Tip'],
  Middle: ['Proximal', 'Intermediate', 'Distal', 'Tip'],
  Ring: ['Proximal', 'Intermediate', 'Distal', 'Tip'],
  Little: ['Proximal', 'Intermediate', 'Distal', 'Tip'],
};

export const ROLE_PARENT = { hips: 'root', spine: 'hips', chest: 'spine', upperChest: 'chest', neck: 'upperChest', head: 'neck', headTip: 'head' };
export const ROLE_AIM = { spine: 'chest', chest: 'upperChest', upperChest: 'neck', neck: 'head', head: 'headTip' };
for (const s of SIDES) {
  const n = sideName(s);
  const chain = (list, top) => list.forEach((r, i) => {
    ROLE_PARENT[n + r] = i ? n + list[i - 1] : top;
    if (i + 1 < list.length) ROLE_AIM[n + r] = n + list[i + 1];
  });
  chain(['Shoulder', 'UpperArm', 'LowerArm', 'Hand'], 'upperChest');
  chain(['UpperLeg', 'LowerLeg', 'Foot', 'Toes', 'ToeTip'], 'hips');
  for (const [f, joints] of Object.entries(FINGER_JOINTS)) chain(joints.map((j) => f + j), `${n}Hand`);
  ROLE_AIM[`${n}Hand`] = `${n}MiddleProximal`;
}

// Parents before children.
export const ROLE_ORDER = (() => {
  const out = ['root'];
  const left = new Set(Object.keys(ROLE_PARENT));
  while (left.size) for (const r of [...left]) if (out.includes(ROLE_PARENT[r])) { out.push(r); left.delete(r); }
  return out;
})();

export const REQUIRED_ROLES = ['hips', 'spine', 'head', ...SIDES.flatMap((s) => ['UpperArm', 'LowerArm', 'Hand', 'UpperLeg', 'LowerLeg', 'Foot'].map((r) => sideName(s) + r))];
