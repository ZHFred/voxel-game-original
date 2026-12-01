// Scratch experiment 2: KCC walls, tunnelling sweep, body-count perf (simd vs scalar).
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

function kccRun(label, voxFn, size, start, steps, wish, opts = {}) {
  const world = new RAPIER.World({ x: 0, y: -25, z: 0 });
  world.timestep = 1 / 60;
  world.createCollider(RAPIER.ColliderDesc.voxels(voxelList(voxFn, ...size), { x: 1, y: 1, z: 1 }));
  const body = world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(...start));
  const col = world.createCollider(RAPIER.ColliderDesc.capsule(0.55, 0.35), body);
  const kcc = world.createCharacterController(0.02);
  kcc.enableAutostep(opts.stepH ?? 1.05, opts.stepW ?? 0.3, true);
  if (opts.snap !== 0) kcc.enableSnapToGround(opts.snap ?? 0.3);
  kcc.setSlideEnabled(true);
  world.step();
  let vy = 0;
  const dt = 1 / 60;
  let maxY = -1e9;
  const tr = [];
  for (let i = 0; i < steps; i++) {
    vy -= 25 * dt;
    if (opts.jumpAt === i) vy = 8.06;
    kcc.computeColliderMovement(col, { x: wish[0] * dt, y: vy * dt, z: wish[1] * dt });
    const m = kcc.computedMovement();
    if (kcc.computedGrounded() && vy < 0) vy = 0;
    const p = body.translation();
    body.setNextKinematicTranslation({ x: p.x + m.x, y: p.y + m.y, z: p.z + m.z });
    world.step();
    const q = body.translation();
    maxY = Math.max(maxY, q.y);
    if (opts.trace && i % opts.trace === 0) tr.push(`${q.x.toFixed(2)},${q.y.toFixed(2)}`);
  }
  const q = body.translation();
  console.log(`${label}: x=${q.x.toFixed(3)} y=${q.y.toFixed(3)} z=${q.z.toFixed(3)} maxY=${maxY.toFixed(3)} ${tr.join(' ')}`);
}

// floor top at y=1. Capsule centre rests at 1 + 0.9 + 0.02 = 1.92
kccRun('2-high wall (expect x~9.63,y~1.92)', (x, y, z) => y === 0 || (x >= 10 && y <= 2), [20, 4, 8], [5, 1.92, 4], 240, [5.5, 0]);
kccRun('1-high step (expect y~2.92)', (x, y, z) => y === 0 || (x >= 10 && y <= 1), [20, 4, 8], [5, 1.92, 4], 120, [5.5, 0], { trace: 6 });
kccRun('stairs up 1 per block (expect y rising)', (x, y, z) => y <= Math.max(0, x - 8), [20, 14, 8], [5, 1.92, 4], 200, [5.5, 0], { trace: 20 });
kccRun('2-high wall + jump (expect blocked x~9.63)', (x, y, z) => y === 0 || (x >= 10 && y <= 2), [20, 4, 8], [8.6, 1.92, 4], 120, [5.5, 0], { jumpAt: 2 });
kccRun('3-high wall + jump (expect blocked)', (x, y, z) => y === 0 || (x >= 10 && y <= 3), [20, 6, 8], [8.6, 1.92, 4], 120, [5.5, 0], { jumpAt: 2 });
kccRun('walk off 1-high ledge (expect y~1.92)', (x, y, z) => y === 0 || (x < 10 && y <= 1), [20, 4, 8], [5, 2.92, 4], 120, [5.5, 0], { trace: 6 });
kccRun('1-wide gap in 1-high step row: sprint 8.5', (x, y, z) => y === 0 || (x >= 10 && y <= 1), [20, 4, 8], [5, 1.92, 4], 120, [8.5, 0]);
kccRun('low ceiling 2-high tunnel: must enter (x>12)', (x, y, z) => y === 0 || (x >= 10 && y >= 3), [20, 5, 8], [5, 1.92, 4], 120, [5.5, 0]);
kccRun('step up under low ceiling (1 step, ceiling 2 above step: blocked? )', (x, y, z) => y === 0 || (x >= 10 && (y <= 1 || y >= 4)), [20, 6, 8], [5, 1.92, 4], 120, [5.5, 0]);

// ---- dig under a small sleeping box ----
{
  const world = new RAPIER.World({ x: 0, y: -25, z: 0 });
  const col = world.createCollider(RAPIER.ColliderDesc.voxels(voxelList((x, y, z) => y <= 1, 16, 2, 16), { x: 1, y: 1, z: 1 }));
  const body = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(8.5, 2.4, 8.5));
  world.createCollider(RAPIER.ColliderDesc.cuboid(0.4, 0.4, 0.4), body);
  for (let i = 0; i < 300; i++) world.step();
  console.log('small box before dig y', body.translation().y.toFixed(3), 'sleeping', body.isSleeping());
  col.setVoxel(8, 1, 8, false);
  for (let i = 0; i < 90; i++) world.step();
  console.log('small box after dig, no explicit wake: y (expect 1.4)', body.translation().y.toFixed(3), 'sleeping', body.isSleeping());
}

// ---- tunnelling sweep ----
for (const mode of ['none', 'ccd', 'soft']) {
  let tunnelled = 0, total = 0;
  for (const speed of [40, 67, 95, 133, 171, 260]) {
    for (const off of [0, 0.31, 0.77, 1.13]) {
      const world = new RAPIER.World({ x: 0, y: 0, z: 0 });
      world.createCollider(RAPIER.ColliderDesc.voxels(voxelList((x) => x === 10, 16, 16, 16), { x: 1, y: 1, z: 1 }));
      const desc = RAPIER.RigidBodyDesc.dynamic().setTranslation(2 + off, 8.3, 8.4).setLinvel(speed, 0, 0);
      if (mode === 'ccd') desc.setCcdEnabled(true);
      if (mode === 'soft') desc.setSoftCcdPrediction(6);
      const body = world.createRigidBody(desc);
      world.createCollider(RAPIER.ColliderDesc.ball(0.15), body);
      for (let i = 0; i < 40; i++) world.step();
      total++;
      if (body.translation().x > 10.5) tunnelled++;
    }
  }
  console.log(`tunnel sweep mode=${mode}: ${tunnelled}/${total} tunnelled`);
}

// ---- perf: piles of boxes ----
function perf(R, label, n) {
  const world = new R.World({ x: 0, y: -25, z: 0 });
  world.timestep = 1 / 60;
  // 3x3 chunk colliders of flat-ish ground with bumps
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
    world.createCollider(i % 5 === 0 ? R.ColliderDesc.ball(s) : R.ColliderDesc.cuboid(s, s, s), b);
    bodies.push(b);
  }
  const times = [];
  let awakeAt = [];
  for (let i = 0; i < 360; i++) {
    const t0 = performance.now();
    world.step();
    times.push(performance.now() - t0);
    if (i % 60 === 59) { let a = 0; for (const b of bodies) if (!b.isSleeping()) a++; awakeAt.push(a); }
  }
  const seg = (a, b) => (times.slice(a, b).reduce((x, y) => x + y, 0) / (b - a)).toFixed(2);
  // pose readout cost
  const tv = { x: 0, y: 0, z: 0 }, tq = { x: 0, y: 0, z: 0, w: 1 };
  const buf = new Float32Array(n * 7);
  const t0 = performance.now();
  for (let k = 0; k < 10; k++) for (let i = 0; i < n; i++) {
    const b = bodies[i];
    b.translation(tv); b.rotation(tq);
    const o = i * 7; buf[o] = tv.x; buf[o + 1] = tv.y; buf[o + 2] = tv.z; buf[o + 3] = tq.x; buf[o + 4] = tq.y; buf[o + 5] = tq.z; buf[o + 6] = tq.w;
  }
  const readMs = (performance.now() - t0) / 10;
  let minY = 1e9; for (const b of bodies) minY = Math.min(minY, b.translation().y);
  console.log(`${label} n=${n}: step ms 0-1s ${seg(0, 60)} | 1-2s ${seg(60, 120)} | 2-3s ${seg(120, 180)} | 3-4s ${seg(180, 240)} | 5-6s ${seg(300, 360)} max ${Math.max(...times).toFixed(1)} awake/s ${awakeAt.join(',')} poseRead ${readMs.toFixed(2)}ms minY ${minY.toFixed(2)}`);
  world.free();
}
for (const n of [1000, 2000, 3000]) {
  perf(RAPIER_SIMD, 'simd  ', n);
  perf(RAPIER_SCALAR, 'scalar', n);
}
