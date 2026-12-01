// Scratch: isolated-process panic bisect. Usage: node rapier-crash3.mjs <scenario> <seed>
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const [, , scenario, seedArg] = process.argv;

if (!scenario) {
  const self = fileURLToPath(import.meta.url);
  const scenarios = ['singleRollOff', 'ballStackDamped', 'ballStackRolling', 'twoBallsRest', 'ballOnBox', 'ballBesideBall', 'ballStackCuboidFloor', 'ballTrimeshFloor', 'boxStackRolling', 'ballSleepWake', 'ballStackNoSleep', 'ballStackScalar'];
  for (const s of scenarios) {
    let fails = 0;
    const notes = [];
    const N = 12;
    for (let seed = 1; seed <= N; seed++) {
      const r = spawnSync(process.execPath, [self, s, String(seed)], { encoding: 'utf8' });
      if (r.status !== 0) { fails++; if (notes.length < 2) notes.push((r.stdout || '').trim().split('\n').pop()); }
    }
    console.log(`${s}: ${fails}/${N} panics ${notes.join(' || ')}`);
  }
  process.exit(0);
}

const RAPIER = (await import(scenario === 'ballStackScalar' ? '@dimforge/rapier3d-compat' : '@dimforge/rapier3d-simd-compat')).default;
await RAPIER.init();
let seed = Number(seedArg) * 7919;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
function voxelList(fn, sx, sy, sz) {
  const out = [];
  for (let x = 0; x < sx; x++) for (let y = 0; y < sy; y++) for (let z = 0; z < sz; z++) if (fn(x, y, z)) out.push(x, y, z);
  return new Int32Array(out);
}
const flat = voxelList((x, y, z) => y <= 4 && y >= 2, 32, 8, 32);
const world = new RAPIER.World({ x: 0, y: -25, z: 0 });
world.timestep = 1 / 60;
const bodies = [];
const add = (desc, cd) => { const b = world.createRigidBody(desc); world.createCollider(cd, b); bodies.push(b); return b; };
const voxFloor = () => world.createCollider(RAPIER.ColliderDesc.voxels(flat, { x: 1, y: 1, z: 1 }));
const r = 0.2 + rnd() * 0.3;
const x = 12 + rnd() * 8, z = 12 + rnd() * 8;

switch (scenario) {
  case 'singleRollOff':
    voxFloor();
    add(RAPIER.RigidBodyDesc.dynamic().setTranslation(28 + rnd() * 3, 6, 10 + rnd() * 10).setLinvel(3 + rnd() * 5, 0, rnd() * 2 - 1), RAPIER.ColliderDesc.ball(r));
    break;
  case 'ballStackDamped':
    voxFloor();
    for (let k = 0; k < 6; k++) add(RAPIER.RigidBodyDesc.dynamic().setTranslation(x + rnd() * 0.6, 6 + k * 1.2, z + rnd() * 0.6).setLinearDamping(2).setAngularDamping(2), RAPIER.ColliderDesc.ball(r));
    break;
  case 'ballStackRolling':
  case 'ballStackScalar':
    voxFloor();
    for (let k = 0; k < 6; k++) add(RAPIER.RigidBodyDesc.dynamic().setTranslation(x + rnd() * 0.6, 6 + k * 1.2, z + rnd() * 0.6), RAPIER.ColliderDesc.ball(r));
    break;
  case 'ballStackNoSleep':
    voxFloor();
    for (let k = 0; k < 6; k++) add(RAPIER.RigidBodyDesc.dynamic().setTranslation(x + rnd() * 0.6, 6 + k * 1.2, z + rnd() * 0.6).setCanSleep(false).setLinearDamping(2).setAngularDamping(2), RAPIER.ColliderDesc.ball(r));
    break;
  case 'twoBallsRest':
    voxFloor();
    add(RAPIER.RigidBodyDesc.dynamic().setTranslation(x, 5 + r + 0.01, z).setLinearDamping(3).setAngularDamping(3), RAPIER.ColliderDesc.ball(r));
    add(RAPIER.RigidBodyDesc.dynamic().setTranslation(x + 2 * r + 0.3, 5 + r + 0.01, z).setLinvel(-1.5, 0, 0).setLinearDamping(1), RAPIER.ColliderDesc.ball(r));
    break;
  case 'ballOnBox':
    voxFloor();
    add(RAPIER.RigidBodyDesc.dynamic().setTranslation(x, 5.6, z), RAPIER.ColliderDesc.cuboid(0.5, 0.5, 0.5));
    add(RAPIER.RigidBodyDesc.dynamic().setTranslation(x + 0.1, 8, z).setLinearDamping(2).setAngularDamping(2), RAPIER.ColliderDesc.ball(r));
    break;
  case 'ballBesideBall':
    voxFloor();
    for (let k = 0; k < 6; k++) add(RAPIER.RigidBodyDesc.dynamic().setTranslation(x + k * (2 * r + 0.02), 5 + r + 0.3, z).setLinearDamping(3).setAngularDamping(3), RAPIER.ColliderDesc.ball(r));
    break;
  case 'ballStackCuboidFloor':
    world.createCollider(RAPIER.ColliderDesc.cuboid(50, 1, 50).setTranslation(0, 4, 0));
    for (let k = 0; k < 6; k++) add(RAPIER.RigidBodyDesc.dynamic().setTranslation(x + rnd() * 0.6, 6 + k * 1.2, z + rnd() * 0.6), RAPIER.ColliderDesc.ball(r));
    break;
  case 'ballTrimeshFloor': {
    const v = new Float32Array([0, 5, 0, 32, 5, 0, 32, 5, 32, 0, 5, 32]);
    world.createCollider(RAPIER.ColliderDesc.trimesh(v, new Uint32Array([0, 2, 1, 0, 3, 2]), RAPIER.TriMeshFlags.FIX_INTERNAL_EDGES));
    for (let k = 0; k < 6; k++) add(RAPIER.RigidBodyDesc.dynamic().setTranslation(x + rnd() * 0.6, 6 + k * 1.2, z + rnd() * 0.6), RAPIER.ColliderDesc.ball(r));
    break;
  }
  case 'boxStackRolling':
    voxFloor();
    for (let k = 0; k < 6; k++) add(RAPIER.RigidBodyDesc.dynamic().setTranslation(x + rnd() * 0.6, 6 + k * 1.2, z + rnd() * 0.6).setLinvel(rnd() * 6 - 3, 0, rnd() * 6 - 3), RAPIER.ColliderDesc.cuboid(r, r, r));
    break;
  case 'ballSleepWake':
    voxFloor();
    add(RAPIER.RigidBodyDesc.dynamic().setTranslation(x, 6, z).setLinearDamping(3).setAngularDamping(3), RAPIER.ColliderDesc.ball(r));
    break;
}

let i = 0;
try {
  for (; i < 600; i++) {
    world.step();
    if (scenario === 'ballSleepWake' && i % 150 === 149) bodies[0].applyImpulse({ x: 0.5, y: 1, z: 0 }, true);
  }
  process.exit(0);
} catch (e) {
  console.log(`PANIC step ${i} r=${r.toFixed(3)}`);
  process.exit(3);
}
