// Scratch: what does Rapier's voxels shape cost when voxels are centimetres, not metres?
// Same 12 m x 12 m yard (ground, 3 m wall, 5-step stair) at several voxel sizes:
// collider build, character controller, shape casts, piles of small rigid bodies, edits.
//   node tools/scratch/rapier-fine.mjs
import RAPIER from '@dimforge/rapier3d-simd-compat';
await RAPIER.init();

const now = () => performance.now();

function buildYard(vs) {
  const n = Math.round(12 / vs); // columns per side
  const wallH = Math.round(3 / vs);
  const wallT = Math.max(1, Math.round(0.225 / vs));
  const stepH = Math.max(1, Math.round(0.15 / vs));
  const stepD = Math.max(1, Math.round(0.3 / vs));
  const out = [];
  for (let x = 0; x < n; x++) for (let z = 0; z < n; z++) for (let y = 0; y < 2; y++) out.push(x, y, z);
  // wall along z = 0
  for (let x = 0; x < n; x++) for (let y = 2; y < 2 + wallH; y++) for (let z = 0; z < wallT; z++) out.push(x, y, z);
  // stair rising along +x, starting at x = 8 m, 2 m wide, placed at z = 6..8 m
  const sx0 = Math.round(8 / vs);
  const sz0 = Math.round(6 / vs);
  const sz1 = Math.round(8 / vs);
  for (let s = 0; s < 5; s++) {
    for (let x = sx0 + s * stepD; x < sx0 + 5 * stepD + Math.round(1 / vs); x++) {
      for (let y = 2 + s * stepH; y < 2 + (s + 1) * stepH; y++) for (let z = sz0; z < sz1; z++) out.push(x, y, z);
    }
  }
  return { coords: new Int32Array(out), ground: 2 * vs, stepH: stepH * vs };
}

function test(vs) {
  const world = new RAPIER.World({ x: 0, y: -25, z: 0 });
  world.timestep = 1 / 60;
  const yard = buildYard(vs);
  let t = now();
  const terrain = world.createCollider(RAPIER.ColliderDesc.voxels(yard.coords, { x: vs, y: vs, z: vs }));
  const buildMs = now() - t;
  const G = yard.ground;

  // --- character controller ------------------------------------------------------------------
  const R = 0.3, HH = 0.55, OFFSET = 0.02;
  const body = world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(3, G + HH + R + 0.05, 6));
  const col = world.createCollider(RAPIER.ColliderDesc.capsule(HH, R), body);
  const shape = new RAPIER.Capsule(HH, R);
  const kcc = world.createCharacterController(OFFSET);
  kcc.enableSnapToGround(0.2);
  kcc.setSlideEnabled(true);
  world.step();
  const rot = { x: 0, y: 0, z: 0, w: 1 };
  const dt = 1 / 60;
  let vy = 0;
  let grounded = false;
  let kccMs = 0, kccCalls = 0, castMs = 0, casts = 0, stepUps = 0;
  const walk = (ticks, wx, wz) => {
    for (let i = 0; i < ticks; i++) {
      vy -= 25 * dt;
      const p = body.translation();
      const dx = wx * dt, dz = wz * dt;
      let t0 = now();
      kcc.computeColliderMovement(col, { x: dx, y: vy * dt, z: dz });
      kccMs += now() - t0;
      kccCalls++;
      const m = kcc.computedMovement();
      const was = grounded;
      grounded = kcc.computedGrounded();
      if (grounded) vy = 0;
      let nx = p.x + m.x, ny = p.y + m.y, nz = p.z + m.z;
      const wish = Math.hypot(dx, dz);
      const along = wish > 0 ? (m.x * dx + m.z * dz) / wish : 0;
      if (wish > 1e-5 && along < wish * 0.6 && (grounded || was) && vy <= 0) {
        const ux = dx / wish, uz = dz / wish;
        const H = 0.4, D = R + OFFSET + 0.08;
        t0 = now();
        const from = { x: nx, y: ny, z: nz };
        const up = world.castShape(from, rot, { x: 0, y: 1, z: 0 }, shape, OFFSET, H, true, undefined, undefined, col);
        const rise = up ? up.time_of_impact : H;
        casts++;
        if (rise > 0.05) {
          const raised = { x: from.x, y: from.y + rise, z: from.z };
          const fwd = world.castShape(raised, rot, { x: ux, y: 0, z: uz }, shape, OFFSET, D, true, undefined, undefined, col);
          casts++;
          if (!fwd) {
            const over = { x: raised.x + ux * D, y: raised.y, z: raised.z + uz * D };
            const down = world.castShape(over, rot, { x: 0, y: -1, z: 0 }, shape, OFFSET, rise + 0.05, true, undefined, undefined, col);
            casts++;
            if (down) {
              const fy = over.y - down.time_of_impact;
              const sh = fy - from.y;
              if (sh > 0.02 && sh <= H && down.normal1.y > 0.7) {
                nx = over.x; ny = fy; nz = over.z; grounded = true; stepUps++;
              }
            }
          }
        }
        castMs += now() - t0;
      }
      body.setNextKinematicTranslation({ x: nx, y: ny, z: nz });
      world.step();
    }
  };
  const teleport = (x, z) => {
    body.setNextKinematicTranslation({ x, y: G + HH + R + 0.03, z });
    world.step();
    vy = 0;
    grounded = false;
  };
  teleport(2, 4);
  walk(90, 4, 0); // flat ground, +x (2 m -> 8 m at z = 4, clear of the stair)
  const flatMs = kccMs / kccCalls;
  kccMs = 0; kccCalls = 0;
  teleport(3, 3);
  walk(150, 1.5, -4); // into the wall at z = 0.225 m, then sliding along it
  const wallMs = kccMs / kccCalls;
  const atWall = body.translation();
  kccMs = 0; kccCalls = 0; castMs = 0; casts = 0; stepUps = 0;
  teleport(7.2, 7); // stair foot
  walk(45, 4, 0);
  const top = body.translation();
  const stairMs = kccMs / kccCalls;
  const climbed = top.y - (G + HH + R);

  // --- rigid bodies -----------------------------------------------------------------------------
  const dropTest = (count, half) => {
    const bodies = [];
    const side = Math.ceil(Math.sqrt(count / 4));
    for (let i = 0; i < count; i++) {
      const layer = (i / (side * side)) | 0;
      const k = i % (side * side);
      const x = 2 + (k % side) * half * 3.1;
      const z = 2.5 + ((k / side) | 0) * half * 3.1;
      const b = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(x, G + 0.5 + layer * half * 3, z));
      world.createCollider(RAPIER.ColliderDesc.cuboid(half, half, half).setDensity(600), b);
      bodies.push(b);
    }
    const ms = [];
    for (let i = 0; i < 240; i++) {
      const t0 = now();
      world.step();
      ms.push(now() - t0);
    }
    const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;
    let below = 0, minY = 1e9, asleep = 0;
    for (const b of bodies) {
      const y = b.translation().y - half;
      if (y < G - 0.5 * vs) below++;
      minY = Math.min(minY, y);
      if (b.isSleeping()) asleep++;
    }
    const res = { count, half, activeMs: +mean(ms.slice(20, 120)).toFixed(2), maxMs: +Math.max(...ms).toFixed(2), lateMs: +mean(ms.slice(200)).toFixed(2), sunkBelowGround: below, lowestBottomAboveGround: +(minY - G).toFixed(4), asleep };
    for (const b of bodies) world.removeRigidBody(b);
    return res;
  };
  const crates = dropTest(400, 0.1);
  const debris = dropTest(1000, 0.04);

  // --- edits --------------------------------------------------------------------------------------
  const r = Math.round(0.5 / vs);
  const cx = Math.round(6 / vs), cz = Math.round(9 / vs);
  let edits = 0;
  t = now();
  for (let x = -r; x <= r; x++) for (let z = -r; z <= r; z++) for (let y = 0; y < 2; y++) {
    if (x * x + z * z <= r * r) { terrain.setVoxel(cx + x, y, cz + z, false); edits++; }
  }
  const editMs = now() - t;
  world.free();
  return {
    voxelSize: vs, voxels: yard.coords.length / 3, buildMs: +buildMs.toFixed(1),
    kccFlatMs: +flatMs.toFixed(3), kccWallMs: +wallMs.toFixed(3), wallStopZ: +atWall.z.toFixed(3), wallExpectedZ: +(Math.max(1, Math.round(0.225 / vs)) * vs + R + OFFSET).toFixed(3), wallSlideX: +atWall.x.toFixed(2), kccStairMs: +stairMs.toFixed(3),
    stairClimbed: +climbed.toFixed(3), stairExpected: +(5 * yard.stepH).toFixed(3), stepUps, castMsEach: casts ? +(castMs / casts).toFixed(3) : 0,
    crates, debris, edits, editUsEach: +((editMs * 1000) / edits).toFixed(2), editMs: +editMs.toFixed(1),
  };
}

for (const vs of [0.1, 0.05, 0.025]) {
  try {
    console.log(JSON.stringify(test(vs)));
  } catch (e) {
    console.log(`voxelSize ${vs}: FAILED ${e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e}`);
  }
}
