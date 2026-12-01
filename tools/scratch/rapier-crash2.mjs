// Scratch: find minimal repro for ball-vs-voxels panic.
import RAPIER from '@dimforge/rapier3d-simd-compat';
await RAPIER.init();

function voxelList(fn, sx, sy, sz) {
  const out = [];
  for (let x = 0; x < sx; x++) for (let y = 0; y < sy; y++) for (let z = 0; z < sz; z++) if (fn(x, y, z)) out.push(x, y, z);
  return new Int32Array(out);
}

function trial(setup) {
  const world = new RAPIER.World({ x: 0, y: -25, z: 0 });
  world.timestep = 1 / 60;
  const bodies = setup(world);
  let i = 0;
  try {
    for (; i < 400; i++) world.step();
    return { ok: true };
  } catch (e) {
    return { ok: false, step: i, pos: bodies.map((b) => { try { const p = b.translation(); return [p.x, p.y, p.z]; } catch { return null; } }) };
  }
}

const flat = voxelList((x, y, z) => y <= 4 && y >= 2, 32, 8, 32);

// A: single ball, various radii and positions, flat ground
let fails = 0, total = 0;
let seed = 99;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
const failList = [];
for (let t = 0; t < 300; t++) {
  const r = 0.2 + rnd() * 0.3, x = 4 + rnd() * 24, z = 4 + rnd() * 24, y = 8 + rnd() * 40;
  const res = trial((world) => {
    world.createCollider(RAPIER.ColliderDesc.voxels(flat, { x: 1, y: 1, z: 1 }));
    const b = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(x, y, z));
    world.createCollider(RAPIER.ColliderDesc.ball(r), b);
    return [b];
  });
  total++;
  if (!res.ok) { fails++; if (failList.length < 5) failList.push({ r, x, y, z, step: res.step }); }
}
console.log(`A single ball on flat voxels: ${fails}/${total} panics`, JSON.stringify(failList));

// B: two balls colliding on voxels
fails = 0; total = 0; failList.length = 0;
for (let t = 0; t < 200; t++) {
  const r = 0.2 + rnd() * 0.3, x = 8 + rnd() * 16, z = 8 + rnd() * 16;
  const res = trial((world) => {
    world.createCollider(RAPIER.ColliderDesc.voxels(flat, { x: 1, y: 1, z: 1 }));
    const out = [];
    for (let k = 0; k < 6; k++) {
      const b = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(x + rnd() * 0.6, 6 + k * 1.2, z + rnd() * 0.6));
      world.createCollider(RAPIER.ColliderDesc.ball(r), b);
      out.push(b);
    }
    return out;
  });
  total++;
  if (!res.ok) { fails++; if (failList.length < 3) failList.push({ r, x, z, step: res.step, pos: res.pos }); }
}
console.log(`B ball stack on flat voxels: ${fails}/${total} panics`, JSON.stringify(failList));

// C: same as B but ball stack on cuboid ground (control)
fails = 0; total = 0;
for (let t = 0; t < 100; t++) {
  const r = 0.2 + rnd() * 0.3, x = 8 + rnd() * 16, z = 8 + rnd() * 16;
  const res = trial((world) => {
    world.createCollider(RAPIER.ColliderDesc.cuboid(50, 1, 50).setTranslation(0, 4, 0));
    const out = [];
    for (let k = 0; k < 6; k++) {
      const b = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(x + rnd() * 0.6, 6 + k * 1.2, z + rnd() * 0.6));
      world.createCollider(RAPIER.ColliderDesc.ball(r), b);
      out.push(b);
    }
    return out;
  });
  total++;
  if (!res.ok) fails++;
}
console.log(`C ball stack on cuboid: ${fails}/${total} panics`);

// D: ball rolling off the edge of the voxel domain
fails = 0; total = 0; failList.length = 0;
for (let t = 0; t < 100; t++) {
  const r = 0.2 + rnd() * 0.3;
  const res = trial((world) => {
    world.createCollider(RAPIER.ColliderDesc.voxels(flat, { x: 1, y: 1, z: 1 }));
    const b = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(28 + rnd() * 3, 6, 10 + rnd() * 10).setLinvel(3 + rnd() * 5, 0, rnd() * 2 - 1));
    world.createCollider(RAPIER.ColliderDesc.ball(r), b);
    return [b];
  });
  total++;
  if (!res.ok) { fails++; if (failList.length < 3) failList.push({ r, step: res.step, pos: res.pos }); }
}
console.log(`D ball rolling off voxel domain edge: ${fails}/${total} panics`, JSON.stringify(failList));

// E: capsule / small cuboid / cylinder / convex rolling off the edge & piles (alternatives to ball)
for (const kind of ['cuboid', 'capsule', 'cylinder', 'roundCuboid', 'convexHull']) {
  fails = 0; total = 0;
  for (let t = 0; t < 60; t++) {
    const r = 0.2 + rnd() * 0.3;
    const res = trial((world) => {
      world.createCollider(RAPIER.ColliderDesc.voxels(flat, { x: 1, y: 1, z: 1 }));
      const out = [];
      for (let k = 0; k < 8; k++) {
        const b = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(24 + rnd() * 7, 6 + k * 1.3, 10 + rnd() * 3).setLinvel(2 + rnd() * 5, 0, rnd() * 2 - 1));
        let d;
        if (kind === 'cuboid') d = RAPIER.ColliderDesc.cuboid(r, r, r);
        else if (kind === 'capsule') d = RAPIER.ColliderDesc.capsule(r, r * 0.6);
        else if (kind === 'cylinder') d = RAPIER.ColliderDesc.cylinder(r, r);
        else if (kind === 'roundCuboid') d = RAPIER.ColliderDesc.roundCuboid(r * 0.7, r * 0.7, r * 0.7, r * 0.3);
        else {
          // icosphere-ish convex hull approximating a ball
          const pts = [];
          const phi = (1 + Math.sqrt(5)) / 2;
          for (const [a, b2, c] of [[0, 1, phi], [0, -1, phi], [0, 1, -phi], [0, -1, -phi], [1, phi, 0], [-1, phi, 0], [1, -phi, 0], [-1, -phi, 0], [phi, 0, 1], [-phi, 0, 1], [phi, 0, -1], [-phi, 0, -1]]) {
            const l = Math.hypot(a, b2, c); pts.push((a / l) * r, (b2 / l) * r, (c / l) * r);
          }
          d = RAPIER.ColliderDesc.convexHull(new Float32Array(pts));
        }
        world.createCollider(d, b);
        out.push(b);
      }
      return out;
    });
    total++;
    if (!res.ok) fails++;
  }
  console.log(`E ${kind} pile + roll-off on voxels: ${fails}/${total} panics`);
}
