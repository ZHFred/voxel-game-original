// Scratch: get a clean, immediate 1-block step-up for a capsule KCC on voxels.
import RAPIER from '@dimforge/rapier3d-simd-compat';
await RAPIER.init();

function voxelList(fn, sx, sy, sz) {
  const out = [];
  for (let x = 0; x < sx; x++) for (let y = 0; y < sy; y++) for (let z = 0; z < sz; z++) if (fn(x, y, z)) out.push(x, y, z);
  return new Int32Array(out);
}

const R = 0.35, HH = 0.55, OFFSET = 0.02;

function run(label, voxFn, size, start, steps, wish, mode, opts = {}) {
  const world = new RAPIER.World({ x: 0, y: -25, z: 0 });
  world.timestep = 1 / 60;
  world.createCollider(RAPIER.ColliderDesc.voxels(voxelList(voxFn, ...size), { x: 1, y: 1, z: 1 }));
  const body = world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(...start));
  const col = world.createCollider(RAPIER.ColliderDesc.capsule(HH, R), body);
  const shape = new RAPIER.Capsule(HH, R);
  const kcc = world.createCharacterController(OFFSET);
  if (mode === 'builtin' || mode === 'lunge') kcc.enableAutostep(1.05, 0.3, true);
  kcc.enableSnapToGround(0.3);
  kcc.setSlideEnabled(true);
  world.step();
  let vy = 0, grounded = false;
  const dt = 1 / 60;
  const tr = [];
  const rot = { x: 0, y: 0, z: 0, w: 1 };
  let stepFrames = 0;
  for (let i = 0; i < steps; i++) {
    vy -= 25 * dt;
    if (opts.jumpAt === i) vy = 8.06;
    const p = body.translation();
    let dx = wish[0] * dt, dz = wish[1] * dt;
    kcc.computeColliderMovement(col, { x: dx, y: vy * dt, z: dz });
    let m = kcc.computedMovement();
    const wasGrounded = grounded;
    grounded = kcc.computedGrounded();
    let nx = p.x + m.x, ny = p.y + m.y, nz = p.z + m.z;
    const wishLen = Math.hypot(dx, dz);
    const movedAlong = wishLen > 0 ? (m.x * dx + m.z * dz) / wishLen : 0;
    const blocked = wishLen > 1e-5 && movedAlong < wishLen * 0.6;
    if (mode === 'lunge' && blocked && (grounded || wasGrounded)) {
      const s = 0.45 / wishLen;
      kcc.computeColliderMovement(col, { x: dx * s, y: Math.min(vy * dt, 0), z: dz * s });
      const m2 = kcc.computedMovement();
      if (m2.y > 0.2) { m = m2; nx = p.x + m.x; ny = p.y + m.y; nz = p.z + m.z; stepFrames++; }
    }
    if (mode === 'custom' && blocked && (grounded || wasGrounded) && vy <= 0) {
      const ux = dx / wishLen, uz = dz / wishLen;
      const H = 1.05, D = R + OFFSET + 0.08;
      const from = { x: nx, y: ny, z: nz };
      // 1. headroom
      const up = world.castShape(from, rot, { x: 0, y: 1, z: 0 }, shape, OFFSET, H, true, undefined, undefined, col);
      const rise = up ? up.time_of_impact : H;
      if (rise > 0.1) {
        const raised = { x: from.x, y: from.y + rise, z: from.z };
        // 2. forward room
        const fwd = world.castShape(raised, rot, { x: ux, y: 0, z: uz }, shape, OFFSET, D, true, undefined, undefined, col);
        if (!fwd) {
          const over = { x: raised.x + ux * D, y: raised.y, z: raised.z + uz * D };
          // 3. settle down
          const down = world.castShape(over, rot, { x: 0, y: -1, z: 0 }, shape, OFFSET, rise + 0.05, true, undefined, undefined, col);
          if (down) {
            const finalY = over.y - down.time_of_impact;
            const stepH = finalY - from.y;
            if (stepH > 0.05 && stepH <= H && down.normal1.y > 0.7) {
              nx = over.x; ny = finalY; nz = over.z; grounded = true; stepFrames++;
            }
          }
        }
      }
    }
    if (grounded && vy < 0) vy = 0;
    body.setNextKinematicTranslation({ x: nx, y: ny, z: nz });
    world.step();
    const q = body.translation();
    if (opts.trace && i % opts.trace === 0) tr.push(`${q.x.toFixed(2)},${q.y.toFixed(2)}`);
  }
  const q = body.translation();
  const expectedX = start[0] + wish[0] * dt * steps;
  console.log(`[${mode}] ${label}: x=${q.x.toFixed(3)} (free-run ${expectedX.toFixed(2)}) y=${q.y.toFixed(3)} z=${q.z.toFixed(3)} stepEvents=${stepFrames} ${tr.join(' ')}`);
}

for (const mode of ['builtin', 'lunge', 'custom']) {
  run('1-high step', (x, y, z) => y === 0 || (x >= 10 && y <= 1), [24, 4, 8], [5, 1.92, 4], 120, [5.5, 0], mode, { trace: 10 });
  run('stairs x8', (x, y, z) => y <= Math.max(0, Math.min(8, x - 8)), [30, 14, 8], [5, 1.92, 4], 200, [5.5, 0], mode);
  run('2-high wall', (x, y, z) => y === 0 || (x >= 10 && y <= 2), [20, 4, 8], [5, 1.92, 4], 200, [5.5, 0], mode);
  run('2-high wall diagonal slide', (x, y, z) => y === 0 || (x >= 10 && y <= 2), [20, 4, 30], [5, 1.92, 4], 200, [4, 4], mode);
  run('1-high step diagonal', (x, y, z) => y === 0 || (x >= 10 && y <= 1), [24, 4, 30], [5, 1.92, 4], 120, [4, 4], mode);
  run('2-high wall + jump', (x, y, z) => y === 0 || (x >= 10 && y <= 2), [20, 4, 8], [8.6, 1.92, 4], 120, [5.5, 0], mode, { jumpAt: 2 });
  run('1-high step under 2.5 ceiling (blocked: head)', (x, y, z) => y === 0 || (x >= 10 && (y <= 1 || y >= 3)), [20, 6, 8], [5, 1.92, 4], 120, [5.5, 0], mode);
  run('1-wide pillar step (1 high)', (x, y, z) => y === 0 || (x === 10 && z === 4 && y <= 1), [20, 4, 8], [5, 1.92, 4.5], 160, [5.5, 0], mode);
  run('slow walk 1.2 m/s onto step', (x, y, z) => y === 0 || (x >= 10 && y <= 1), [24, 4, 8], [8.8, 1.92, 4], 120, [1.2, 0], mode);
}
