// Scratch (P2 design questions):
//   1. Is the voxels shape stored sparsely? (cost and memory of setVoxel far outside the domain)
//   2. Streaming a ground shell in with setVoxel vs building a collider at once.
//   3. 1000 crates on a 2-voxel shell at 2.5 / 5 / 10 cm: mean and worst step, bodies lost.
//   4. Does removing the voxels under a sleeping crate wake it?  5. Thin shell vs fast debris (CCD).
//   node tools/scratch/rapier-p2.mjs
import RAPIER from '@dimforge/rapier3d-simd-compat';
await RAPIER.init();
const now = () => performance.now();
const mb = () => +(process.memoryUsage().rss / 1048576).toFixed(0);

function shell(n, layers) {
  const out = new Int32Array(n * n * layers * 3);
  let p = 0;
  for (let y = 0; y < layers; y++) for (let z = 0; z < n; z++) for (let x = 0; x < n; x++) { out[p++] = x; out[p++] = y; out[p++] = z; }
  return out;
}

// 1 ------------------------------------------------------------------------------------------------
{
  const world = new RAPIER.World({ x: 0, y: -20, z: 0 });
  const vs = 0.025;
  const col = world.createCollider(RAPIER.ColliderDesc.voxels(shell(64, 2), { x: vs, y: vs, z: vs }));
  const res = { rss0: mb() };
  for (const far of [200, 2000, 20000]) {
    let t = now();
    col.setVoxel(far, 0, far, true);
    const first = now() - t;
    t = now();
    for (let i = 1; i <= 1000; i++) col.setVoxel(far + (i % 32), 1 + ((i / 32) | 0), far, true);
    res[`far${far}`] = { firstMs: +first.toFixed(3), next1000Ms: +(now() - t).toFixed(3), rss: mb() };
  }
  let t = now();
  for (let i = 0; i < 100; i++) col.setVoxel(-5000 - i * 640, 300, 7000 + i * 640, true);
  res.scattered100Ms = +(now() - t).toFixed(3);
  res.rssEnd = mb();
  world.step();
  console.log('1 far setVoxel', JSON.stringify(res));
  world.free();
}

// 2 + 3 ---------------------------------------------------------------------------------------------
function crates(vs, mode, count, half, hz, opts = {}) {
  const world = new RAPIER.World({ x: 0, y: -20, z: 0 });
  world.timestep = 1 / hz;
  const n = Math.round(8 / vs);
  const layers = 2;
  let t = now();
  let col;
  if (mode === 'build') {
    col = world.createCollider(RAPIER.ColliderDesc.voxels(shell(n, layers), { x: vs, y: vs, z: vs }));
  } else {
    col = world.createCollider(RAPIER.ColliderDesc.voxels(new Int32Array([0, 0, 0]), { x: vs, y: vs, z: vs }));
    for (let y = 0; y < layers; y++) for (let z = 0; z < n; z++) for (let x = 0; x < n; x++) col.setVoxel(x, y, z, true);
  }
  const buildMs = now() - t;
  const G = layers * vs;
  const bodies = [];
  const side = 10;
  for (let i = 0; i < count; i++) {
    const layer = (i / (side * side)) | 0;
    const k = i % (side * side);
    const x = 2.5 + (k % side) * half * 2.6 + (layer % 2) * half * 0.7;
    const z = 2.5 + ((k / side) | 0) * half * 2.6 + (layer % 3) * half * 0.5;
    const desc = RAPIER.RigidBodyDesc.dynamic().setTranslation(x, G + half + 0.3 + layer * half * 2.6, z);
    if (opts.ccd) desc.setCcdEnabled(true);
    if (opts.soft) desc.setSoftCcdPrediction(opts.soft);
    const b = world.createRigidBody(desc);
    world.createCollider(RAPIER.ColliderDesc.cuboid(half, half, half).setDensity(500).setFriction(0.6), b);
    bodies.push(b);
  }
  const ms = [];
  const steps = hz * 10;
  for (let i = 0; i < steps; i++) {
    t = now();
    world.step();
    ms.push(now() - t);
  }
  const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;
  const sorted = [...ms].sort((a, b) => b - a);
  let below = 0, asleep = 0, maxY = 0, lowest = 1e9;
  for (const b of bodies) {
    const p = b.translation();
    if (p.y - half < G - vs) below++;
    lowest = Math.min(lowest, p.y - half - G);
    if (b.isSleeping()) asleep++;
    maxY = Math.max(maxY, p.y);
  }
  const res = {
    vs, mode, count, half, hz, voxels: n * n * layers, buildMs: +buildMs.toFixed(1),
    meanMs: +mean(ms).toFixed(2), mean1stSecond: +mean(ms.slice(0, hz)).toFixed(2), mean2to4s: +mean(ms.slice(hz, hz * 4)).toFixed(2),
    worstMs: +sorted[0].toFixed(1), worstAt: ms.indexOf(sorted[0]), p99Ms: +sorted[Math.floor(steps / 100)].toFixed(1), over16: ms.filter((v) => v > 16.7).length,
    below, lowestBottom: +lowest.toFixed(4), asleep, pileTop: +maxY.toFixed(2), ...opts,
  };
  world.free();
  return res;
}
console.log('2 build   ', JSON.stringify(crates(0.025, 'build', 0, 0.125, 60)));
console.log('2 setVoxel', JSON.stringify(crates(0.025, 'set', 0, 0.125, 60)));
for (const vs of [0.025, 0.05, 0.1]) console.log('3', JSON.stringify(crates(vs, 'build', 1000, 0.125, 60)));
console.log('3 120Hz', JSON.stringify(crates(0.025, 'build', 1000, 0.125, 120)));
console.log('3 small', JSON.stringify(crates(0.025, 'build', 1000, 0.05, 60)));

// 4 + 5 ---------------------------------------------------------------------------------------------
{
  const vs = 0.025;
  const world = new RAPIER.World({ x: 0, y: -20, z: 0 });
  world.timestep = 1 / 60;
  const col = world.createCollider(RAPIER.ColliderDesc.voxels(shell(80, 2), { x: vs, y: vs, z: vs }));
  const b = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(1, 0.05 + 0.125 + 0.01, 1));
  world.createCollider(RAPIER.ColliderDesc.cuboid(0.125, 0.125, 0.125), b);
  let slept = -1;
  for (let i = 0; i < 400 && slept < 0; i++) { world.step(); if (b.isSleeping()) slept = i; }
  const y0 = b.translation().y;
  for (let x = 30; x < 50; x++) for (let z = 30; z < 50; z++) for (let y = 0; y < 2; y++) col.setVoxel(x, y, z, false);
  const awakeRightAfter = !b.isSleeping();
  world.step(); world.step();
  const y2 = b.translation().y;
  console.log('4 dig under sleeping crate', JSON.stringify({ sleptAtStep: slept, awakeRightAfter, restY: +y0.toFixed(4), yAfter2Steps: +y2.toFixed(4), fellAfter2: y2 < y0 - 1e-4, vy: +b.linvel().y.toFixed(3) }));
  world.free();
}
for (const opt of [{}, { ccd: true }, { soft: 0.5 }]) {
  const vs = 0.025;
  const world = new RAPIER.World({ x: 0, y: -20, z: 0 });
  world.timestep = 1 / 60;
  world.createCollider(RAPIER.ColliderDesc.voxels(shell(80, 2), { x: vs, y: vs, z: vs }));
  let lost = 0;
  const bodies = [];
  for (let i = 0; i < 100; i++) {
    const desc = RAPIER.RigidBodyDesc.dynamic().setTranslation(0.3 + (i % 10) * 0.15, 1.5, 0.3 + ((i / 10) | 0) * 0.15).setLinvel(0, -12 - i * 0.2, 0);
    if (opt.ccd) desc.setCcdEnabled(true);
    if (opt.soft) desc.setSoftCcdPrediction(opt.soft);
    const b = world.createRigidBody(desc);
    world.createCollider(RAPIER.ColliderDesc.cuboid(0.025, 0.025, 0.025), b);
    bodies.push(b);
  }
  const ms = [];
  for (let i = 0; i < 120; i++) { const t = now(); world.step(); ms.push(now() - t); }
  for (const b of bodies) if (b.translation().y < 0) lost++;
  console.log('5 debris 5 cm at 12-32 m/s through a 5 cm shell', JSON.stringify({ ...opt, lostOf100: lost, worstMs: +Math.max(...ms).toFixed(2) }));
  world.free();
}
