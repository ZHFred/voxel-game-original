// Scratch experiment: verify Rapier 0.21 voxels shape + KCC behaviour under Node.
import RAPIER from '@dimforge/rapier3d-simd-compat';

await RAPIER.init();
console.log('rapier version', RAPIER.version());

function makeWorld() {
  const world = new RAPIER.World({ x: 0, y: -25, z: 0 });
  world.timestep = 1 / 60;
  return world;
}

function voxelList(fn, sx, sy, sz) {
  const out = [];
  for (let x = 0; x < sx; x++) for (let y = 0; y < sy; y++) for (let z = 0; z < sz; z++) if (fn(x, y, z)) out.push(x, y, z);
  return new Int32Array(out);
}

// ---------- 1. dynamic box resting on voxels ----------
{
  const world = makeWorld();
  const vox = voxelList((x, y, z) => y === 0, 32, 1, 32);
  const t0 = performance.now();
  const col = world.createCollider(RAPIER.ColliderDesc.voxels(vox, { x: 1, y: 1, z: 1 }).setTranslation(0, 0, 0));
  console.log('create 1024-voxel collider ms', (performance.now() - t0).toFixed(3), 'shapeType', col.shapeType());
  const body = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(16, 5, 16));
  world.createCollider(RAPIER.ColliderDesc.cuboid(0.5, 0.5, 0.5), body);
  for (let i = 0; i < 180; i++) world.step();
  const p = body.translation();
  console.log('box rest y (expect ~1.5):', p.y.toFixed(4), 'sleeping', body.isSleeping());
  // ray cast
  const hit = world.castRayAndGetNormal(new RAPIER.Ray({ x: 10.5, y: 10, z: 10.5 }, { x: 0, y: -1, z: 0 }), 100, true);
  console.log('ray hit toi (expect 9):', hit && hit.timeOfImpact.toFixed(4), hit && hit.normal);
}

// ---------- 2. KCC on voxels: step-up 1, blocked by 2 ----------
{
  const world = makeWorld();
  // floor y=0 for all; a 1-high step at x>=10 (y=1), a 2-high wall at x>=20 (y=1,2)
  const vox = voxelList((x, y, z) => y === 0 || (x >= 10 && y === 1) || (x >= 20 && y <= 2), 32, 4, 8);
  world.createCollider(RAPIER.ColliderDesc.voxels(vox, { x: 1, y: 1, z: 1 }));
  const body = world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(5, 1.0 + 0.9 + 0.02, 4));
  const col = world.createCollider(RAPIER.ColliderDesc.capsule(0.55, 0.35), body);
  const kcc = world.createCharacterController(0.02);
  kcc.enableAutostep(1.05, 0.3, true);
  kcc.enableSnapToGround(0.3);
  kcc.setSlideEnabled(true);
  kcc.setApplyImpulsesToDynamicBodies(true);
  world.step();
  let vy = 0;
  const dt = 1 / 60;
  let maxX = 0;
  const log = [];
  for (let i = 0; i < 400; i++) {
    vy -= 25 * dt;
    const delta = { x: 5.5 * dt, y: vy * dt, z: 0 };
    kcc.computeColliderMovement(col, delta);
    const m = kcc.computedMovement();
    if (kcc.computedGrounded()) vy = 0;
    const p = body.translation();
    body.setNextKinematicTranslation({ x: p.x + m.x, y: p.y + m.y, z: p.z + m.z });
    world.step();
    const q = body.translation();
    maxX = Math.max(maxX, q.x);
    if (i % 40 === 0) log.push(`i=${i} x=${q.x.toFixed(2)} y=${q.y.toFixed(3)} g=${kcc.computedGrounded()}`);
  }
  console.log('KCC walk log:', log.join(' | '));
  const q = body.translation();
  console.log('KCC final x (expect ~19.63, blocked by 2-high wall), y (expect ~2.92):', q.x.toFixed(3), q.y.toFixed(3));
}

// ---------- 2b. KCC without ground must fall; with wall slide ----------
{
  const world = makeWorld();
  // floor + a tall wall along x at z=6..7
  const vox = voxelList((x, y, z) => y === 0 || (z >= 6 && y <= 3), 32, 4, 8);
  world.createCollider(RAPIER.ColliderDesc.voxels(vox, { x: 1, y: 1, z: 1 }));
  const body = world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(5, 1.92, 5.5));
  const col = world.createCollider(RAPIER.ColliderDesc.capsule(0.55, 0.35), body);
  const kcc = world.createCharacterController(0.02);
  kcc.enableAutostep(1.05, 0.3, true);
  kcc.enableSnapToGround(0.3);
  world.step();
  const dt = 1 / 60;
  let vy = 0;
  for (let i = 0; i < 200; i++) {
    vy -= 25 * dt;
    // push diagonally into the wall: should slide along +x and never climb
    kcc.computeColliderMovement(col, { x: 4 * dt, y: vy * dt, z: 4 * dt });
    const m = kcc.computedMovement();
    if (kcc.computedGrounded()) vy = 0;
    const p = body.translation();
    body.setNextKinematicTranslation({ x: p.x + m.x, y: p.y + m.y, z: p.z + m.z });
    world.step();
  }
  const q = body.translation();
  console.log('wall slide: x (expect ~18), y (expect 1.92), z (expect ~5.63):', q.x.toFixed(3), q.y.toFixed(3), q.z.toFixed(3));
}

// ---------- 3. two chunk colliders: seam ghost collisions ----------
for (const combine of [false, true]) {
  const world = makeWorld();
  const voxA = voxelList((x, y, z) => y === 0, 16, 1, 16);
  const a = world.createCollider(RAPIER.ColliderDesc.voxels(voxA, { x: 1, y: 1, z: 1 }).setTranslation(0, 0, 0).setFriction(0.0));
  const b = world.createCollider(RAPIER.ColliderDesc.voxels(voxA, { x: 1, y: 1, z: 1 }).setTranslation(16, 0, 0).setFriction(0.0));
  if (combine) a.combineVoxelStates(b, 16, 0, 0);
  const body = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(12, 1.5, 8).setLinvel(6, 0, 0).setCanSleep(false));
  world.createCollider(RAPIER.ColliderDesc.cuboid(0.5, 0.5, 0.5).setFriction(0.0), body);
  let minVx = 1e9, maxY = 0, maxAng = 0;
  for (let i = 0; i < 120; i++) {
    world.step();
    const v = body.linvel(), p = body.translation(), w = body.angvel();
    minVx = Math.min(minVx, v.x); maxY = Math.max(maxY, p.y);
    maxAng = Math.max(maxAng, Math.hypot(w.x, w.y, w.z));
  }
  console.log(`seam slide combine=${combine}: minVx=${minVx.toFixed(3)} (expect 6) maxY=${maxY.toFixed(4)} maxAngVel=${maxAng.toFixed(4)} endX=${body.translation().x.toFixed(2)}`);
}

// ---------- 4. fast projectile vs 1-thick voxel wall ----------
for (const mode of ['none', 'ccd', 'soft']) {
  const world = makeWorld();
  const vox = voxelList((x, y, z) => x === 10, 16, 16, 16);
  world.createCollider(RAPIER.ColliderDesc.voxels(vox, { x: 1, y: 1, z: 1 }));
  const desc = RAPIER.RigidBodyDesc.dynamic().setTranslation(2, 8, 8).setLinvel(120, 0, 0).setGravityScale(0);
  if (mode === 'ccd') desc.setCcdEnabled(true);
  if (mode === 'soft') desc.setSoftCcdPrediction(4);
  const body = world.createRigidBody(desc);
  world.createCollider(RAPIER.ColliderDesc.ball(0.15), body);
  for (let i = 0; i < 30; i++) world.step();
  console.log(`projectile 120m/s mode=${mode}: x=${body.translation().x.toFixed(2)} (tunnelled if > 11)`);
}

// ---------- 5. setVoxel + wake + perf ----------
{
  const world = makeWorld();
  const vox = voxelList((x, y, z) => y <= 1, 32, 2, 32);
  const col = world.createCollider(RAPIER.ColliderDesc.voxels(vox, { x: 1, y: 1, z: 1 }));
  const body = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(8.5, 2.5, 8.5));
  world.createCollider(RAPIER.ColliderDesc.cuboid(0.5, 0.5, 0.5), body);
  for (let i = 0; i < 240; i++) world.step();
  console.log('before dig: y', body.translation().y.toFixed(3), 'sleeping', body.isSleeping());
  col.setVoxel(8, 1, 8, false);
  for (let i = 0; i < 5; i++) world.step();
  console.log('after dig (no wake): y', body.translation().y.toFixed(3), 'sleeping', body.isSleeping());
  body.wakeUp();
  for (let i = 0; i < 120; i++) world.step();
  console.log('after dig + wake: y (expect 1.5)', body.translation().y.toFixed(3));
  col.setVoxel(8, 1, 8, true);
  const t0 = performance.now();
  for (let i = 0; i < 2000; i++) col.setVoxel(i % 32, 5 + ((i / 1024) | 0), (i / 32) & 31, true);
  console.log('2000 setVoxel ms', (performance.now() - t0).toFixed(3));
  // out-of-domain growth
  const t1 = performance.now();
  col.setVoxel(100, 50, 100, true);
  console.log('far setVoxel ms', (performance.now() - t1).toFixed(3));
}

// ---------- 6. build cost of realistic shell ----------
{
  const world = makeWorld();
  // hilly surface shell ~ 2 layers thick over 32x32
  const h = (x, z) => 12 + Math.round(6 * Math.sin(x * 0.3) * Math.cos(z * 0.25));
  const vox = voxelList((x, y, z) => y <= h(x, z) && y >= h(x, z) - 3, 32, 32, 32);
  const t0 = performance.now();
  const cols = [];
  for (let i = 0; i < 20; i++) cols.push(world.createCollider(RAPIER.ColliderDesc.voxels(vox, { x: 1, y: 1, z: 1 }).setTranslation(i * 32, 0, 0)));
  const t1 = performance.now();
  console.log('shell voxels', vox.length / 3, 'create ms/collider', ((t1 - t0) / 20).toFixed(3));
  for (let i = 0; i + 1 < cols.length; i++) cols[i].combineVoxelStates(cols[i + 1], 32, 0, 0);
  console.log('combine ms/pair', ((performance.now() - t1) / 19).toFixed(3));
  const t2 = performance.now();
  for (const c of cols) world.removeCollider(c, false);
  console.log('remove ms/collider', ((performance.now() - t2) / 20).toFixed(3));
}
