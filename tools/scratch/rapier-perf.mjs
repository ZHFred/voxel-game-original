// Scratch: tunnelling sweep with safe shapes + body-count perf (simd vs scalar).
import RAPIER_SIMD from '@dimforge/rapier3d-simd-compat';
import RAPIER_SCALAR from '@dimforge/rapier3d-compat';
await RAPIER_SIMD.init();
await RAPIER_SCALAR.init();
const RAPIER = RAPIER_SIMD;

function voxelList(fn, sx, sy, sz) {
  const out = [];
  for (let x = 0; x < sx; x++) for (let y = 0; y < sy; y++) for (let z = 0; z < sz; z++) if (fn(x, y, z)) out.push(x, y, z);
  return new Int32Array(out);
}
function hull(R, n, r) {
  const pts = [];
  for (let i = 0; i < n; i++) {
    const y = 1 - (2 * (i + 0.5)) / n, rad = Math.sqrt(1 - y * y), th = i * 2.399963;
    pts.push(Math.cos(th) * rad * r, y * r, Math.sin(th) * rad * r);
  }
  return R.ColliderDesc.convexHull(new Float32Array(pts));
}

for (const shape of ['hull', 'cuboid']) {
  for (const mode of ['none', 'ccd', 'soft']) {
    let tunnelled = 0, total = 0;
    const detail = [];
    for (const speed of [30, 45, 67, 95, 133, 171]) {
      let t = 0;
      for (const off of [0, 0.31, 0.77, 1.13, 1.57]) {
        const world = new RAPIER.World({ x: 0, y: 0, z: 0 });
        world.timestep = 1 / 60;
        world.createCollider(RAPIER.ColliderDesc.voxels(voxelList((x) => x === 10, 16, 16, 16), { x: 1, y: 1, z: 1 }));
        const desc = RAPIER.RigidBodyDesc.dynamic().setTranslation(2 + off, 8.3, 8.4).setLinvel(speed, 0, 0);
        if (mode === 'ccd') desc.setCcdEnabled(true);
        if (mode === 'soft') desc.setSoftCcdPrediction(8);
        const body = world.createRigidBody(desc);
        world.createCollider(shape === 'hull' ? hull(RAPIER, 42, 0.15) : RAPIER.ColliderDesc.cuboid(0.15, 0.15, 0.15), body);
        for (let i = 0; i < 40; i++) world.step();
        total++;
        if (body.translation().x > 10.5) { tunnelled++; t++; }
        world.free();
      }
      detail.push(`${speed}:${t}/5`);
    }
    console.log(`tunnel ${shape} mode=${mode}: ${tunnelled}/${total} tunnelled (${detail.join(' ')})`);
  }
}

function perf(R, label, n) {
  const world = new R.World({ x: 0, y: -25, z: 0 });
  world.timestep = 1 / 60;
  const h = (x, z) => 4 + Math.round(1.5 * Math.sin(x * 0.4) * Math.cos(z * 0.33));
  const vox = voxelList((x, y, z) => y <= h(x, z) && y >= h(x, z) - 2, 32, 8, 32);
  const cols = [];
  for (let cx = 0; cx < 3; cx++) for (let cz = 0; cz < 3; cz++) cols.push([cx, cz, world.createCollider(R.ColliderDesc.voxels(vox, { x: 1, y: 1, z: 1 }).setTranslation(cx * 32, 0, cz * 32))]);
  for (const [ax, az, a] of cols) for (const [bx, bz, b] of cols) {
    if ((bx - ax === 1 && bz === az) || (bz - az === 1 && bx === ax)) a.combineVoxelStates(b, (bx - ax) * 32, 0, (bz - az) * 32);
  }
  const bodies = [];
  let seed = 1234;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
  for (let i = 0; i < n; i++) {
    const b = world.createRigidBody(R.RigidBodyDesc.dynamic().setTranslation(30 + rnd() * 36, 8 + rnd() * 40, 30 + rnd() * 36));
    const s = 0.2 + rnd() * 0.3;
    world.createCollider(i % 5 === 0 ? hull(R, 20, s) : R.ColliderDesc.cuboid(s, s, s), b);
    bodies.push(b);
  }
  const times = [];
  const awakeAt = [];
  for (let i = 0; i < 480; i++) {
    const t0 = performance.now();
    world.step();
    times.push(performance.now() - t0);
    if (i % 60 === 59) { let a = 0; for (const b of bodies) if (!b.isSleeping()) a++; awakeAt.push(a); }
  }
  const seg = (a, b) => (times.slice(a, b).reduce((x, y) => x + y, 0) / (b - a)).toFixed(2);
  const tv = { x: 0, y: 0, z: 0 }, tq = { x: 0, y: 0, z: 0, w: 1 };
  const buf = new Float32Array(n * 7);
  const t0 = performance.now();
  for (let k = 0; k < 10; k++) for (let i = 0; i < n; i++) {
    const b = bodies[i];
    b.translation(tv); b.rotation(tq);
    const o = i * 7; buf[o] = tv.x; buf[o + 1] = tv.y; buf[o + 2] = tv.z; buf[o + 3] = tq.x; buf[o + 4] = tq.y; buf[o + 5] = tq.z; buf[o + 6] = tq.w;
  }
  const readMs = (performance.now() - t0) / 10;
  // raw scratch path
  const scratch = new Float32Array(4);
  const raw = world.bodies.raw;
  const t1 = performance.now();
  for (let k = 0; k < 10; k++) for (let i = 0; i < n; i++) {
    const hnd = bodies[i].handle;
    raw.rbTranslation(hnd, scratch); const o = i * 7; buf[o] = scratch[0]; buf[o + 1] = scratch[1]; buf[o + 2] = scratch[2];
    raw.rbRotation(hnd, scratch); buf[o + 3] = scratch[0]; buf[o + 4] = scratch[1]; buf[o + 5] = scratch[2]; buf[o + 6] = scratch[3];
  }
  const rawMs = (performance.now() - t1) / 10;
  const t2 = performance.now();
  let sl = 0;
  for (let k = 0; k < 10; k++) for (let i = 0; i < n; i++) if (bodies[i].isSleeping()) sl++;
  const sleepMs = (performance.now() - t2) / 10;
  let inside = 0;
  for (const b of bodies) { const p = b.translation(); if (p.y < 1.5 && p.x > 0 && p.x < 96 && p.z > 0 && p.z < 96) inside++; }
  console.log(`${label} n=${n}: step ms/s: ${[0, 1, 2, 3, 4, 5, 6, 7].map((s) => seg(s * 60, s * 60 + 60)).join(' ')} | max ${Math.max(...times).toFixed(1)} | awake ${awakeAt.join(',')} | poseRead ${readMs.toFixed(2)} raw ${rawMs.toFixed(2)} isSleeping ${sleepMs.toFixed(2)} ms | inside ${inside}`);
  world.free();
}
for (const n of [1000, 2000, 3000]) {
  perf(RAPIER_SIMD, 'simd  ', n);
  perf(RAPIER_SCALAR, 'scalar', n);
}
