// Scratch: bisect the wasm panic seen with many bodies on voxel colliders.
import RAPIER from '@dimforge/rapier3d-simd-compat';
await RAPIER.init();

function voxelList(fn, sx, sy, sz) {
  const out = [];
  for (let x = 0; x < sx; x++) for (let y = 0; y < sy; y++) for (let z = 0; z < sz; z++) if (fn(x, y, z)) out.push(x, y, z);
  return new Int32Array(out);
}

function run(label, { n, combine, shapes, grid, flat, spread = 36, ground = 'voxels' }) {
  const world = new RAPIER.World({ x: 0, y: -25, z: 0 });
  world.timestep = 1 / 60;
  const h = (x, z) => (flat ? 4 : 4 + Math.round(1.5 * Math.sin(x * 0.4) * Math.cos(z * 0.33)));
  const vox = voxelList((x, y, z) => y <= h(x, z) && y >= h(x, z) - 2, 32, 8, 32);
  const cols = [];
  if (ground === 'voxels') {
    for (let cx = 0; cx < grid; cx++) for (let cz = 0; cz < grid; cz++) cols.push([cx, cz, world.createCollider(RAPIER.ColliderDesc.voxels(vox, { x: 1, y: 1, z: 1 }).setTranslation(cx * 32, 0, cz * 32))]);
    if (combine) for (const [ax, az, a] of cols) for (const [bx, bz, b] of cols) {
      if ((bx - ax === 1 && bz === az) || (bz - az === 1 && bx === ax)) a.combineVoxelStates(b, (bx - ax) * 32, 0, (bz - az) * 32);
    }
  } else {
    world.createCollider(RAPIER.ColliderDesc.cuboid(200, 1, 200).setTranslation(0, 4, 0));
  }
  const bodies = [];
  let seed = 1234;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
  const base = grid === 1 ? 4 : 30;
  for (let i = 0; i < n; i++) {
    const b = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(base + rnd() * spread, 8 + rnd() * 40, base + rnd() * spread));
    const s = 0.2 + rnd() * 0.3;
    const kind = shapes === 'mix' ? (i % 5 === 0 ? 'ball' : 'box') : shapes;
    world.createCollider(kind === 'ball' ? RAPIER.ColliderDesc.ball(s) : RAPIER.ColliderDesc.cuboid(s, s, s), b);
    bodies.push(b);
  }
  let i = 0;
  try {
    for (; i < 360; i++) world.step();
    let minY = 1e9, nan = 0;
    for (const b of bodies) { const y = b.translation().y; if (Number.isNaN(y)) nan++; minY = Math.min(minY, y); }
    console.log(`${label}: OK minY=${minY.toFixed(2)} nan=${nan}`);
  } catch (e) {
    console.log(`${label}: PANIC at step ${i}: ${String(e).slice(0, 60)}`);
  }
}

run('cuboid ground, mix 1000', { n: 1000, shapes: 'mix', ground: 'cuboid', grid: 1 });
run('1 voxel chunk flat, 200 boxes', { n: 200, combine: false, shapes: 'box', grid: 1, flat: true, spread: 24 });
run('1 voxel chunk flat, 200 balls', { n: 200, combine: false, shapes: 'ball', grid: 1, flat: true, spread: 24 });
run('1 voxel chunk bumpy, 200 boxes', { n: 200, combine: false, shapes: 'box', grid: 1, flat: false, spread: 24 });
run('1 voxel chunk bumpy, 200 balls', { n: 200, combine: false, shapes: 'ball', grid: 1, flat: false, spread: 24 });
run('3x3 no-combine, 1000 mix', { n: 1000, combine: false, shapes: 'mix', grid: 3 });
run('3x3 combine, 1000 boxes', { n: 1000, combine: true, shapes: 'box', grid: 3 });
run('3x3 combine, 1000 balls', { n: 1000, combine: true, shapes: 'ball', grid: 3 });
run('3x3 combine, 1000 mix', { n: 1000, combine: true, shapes: 'mix', grid: 3 });
