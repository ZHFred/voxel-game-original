// Scratch: which dynamic shapes are safe on voxels colliders? Isolated processes.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const [, , kind, seedArg, ccdArg] = process.argv;

if (!kind) {
  const self = fileURLToPath(import.meta.url);
  for (const ccd of ['0', '1']) {
    for (const s of ['cuboid', 'capsule', 'cylinder', 'roundCuboid', 'roundCylinder', 'cone', 'hull12', 'hull42', 'ball']) {
      let fails = 0;
      const notes = [];
      const N = 10;
      let last = '';
      for (let seed = 1; seed <= N; seed++) {
        const r = spawnSync(process.execPath, [self, s, String(seed), ccd], { encoding: 'utf8' });
        last = (r.stdout || '').trim().split('\n').pop();
        if (r.status !== 0) { fails++; if (notes.length < 2) notes.push(last); }
      }
      console.log(`ccd=${ccd} ${s}: ${fails}/${N} panics ${notes.join(' || ')} last: ${last}`);
    }
  }
  process.exit(0);
}

const RAPIER = (await import('@dimforge/rapier3d-simd-compat')).default;
await RAPIER.init();
let seed = Number(seedArg) * 7919;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
function voxelList(fn, sx, sy, sz) {
  const out = [];
  for (let x = 0; x < sx; x++) for (let y = 0; y < sy; y++) for (let z = 0; z < sz; z++) if (fn(x, y, z)) out.push(x, y, z);
  return new Int32Array(out);
}
// bumpy ground with a pit and pillars so shapes hit edges, corners, walls
const h = (x, z) => 4 + ((x * 7 + z * 13) % 11 === 0 ? 2 : 0) - ((x > 12 && x < 16 && z > 12 && z < 16) ? 2 : 0);
const vox = voxelList((x, y, z) => y <= h(x, z), 32, 8, 32);
const world = new RAPIER.World({ x: 0, y: -25, z: 0 });
world.timestep = 1 / 60;
const a = world.createCollider(RAPIER.ColliderDesc.voxels(vox, { x: 1, y: 1, z: 1 }));
const b = world.createCollider(RAPIER.ColliderDesc.voxels(vox, { x: 1, y: 1, z: 1 }).setTranslation(32, 0, 0));
a.combineVoxelStates(b, 32, 0, 0);

function hull(n, r) {
  const pts = [];
  // fibonacci sphere
  for (let i = 0; i < n; i++) {
    const y = 1 - (2 * (i + 0.5)) / n, rad = Math.sqrt(1 - y * y), th = i * 2.399963;
    pts.push(Math.cos(th) * rad * r, y * r, Math.sin(th) * rad * r);
  }
  return RAPIER.ColliderDesc.convexHull(new Float32Array(pts));
}
const bodies = [];
for (let k = 0; k < 40; k++) {
  const r = 0.2 + rnd() * 0.3;
  let d;
  switch (kind) {
    case 'cuboid': d = RAPIER.ColliderDesc.cuboid(r, r, r); break;
    case 'capsule': d = RAPIER.ColliderDesc.capsule(r, r * 0.6); break;
    case 'cylinder': d = RAPIER.ColliderDesc.cylinder(r, r); break;
    case 'roundCuboid': d = RAPIER.ColliderDesc.roundCuboid(r * 0.7, r * 0.7, r * 0.7, r * 0.3); break;
    case 'roundCylinder': d = RAPIER.ColliderDesc.roundCylinder(r * 0.7, r * 0.7, r * 0.3); break;
    case 'cone': d = RAPIER.ColliderDesc.cone(r, r); break;
    case 'hull12': d = hull(12, r); break;
    case 'hull42': d = hull(42, r); break;
    case 'ball': d = RAPIER.ColliderDesc.ball(r); break;
  }
  d.setRestitution(0.3);
  const desc = RAPIER.RigidBodyDesc.dynamic().setTranslation(20 + rnd() * 20, 7 + rnd() * 20, 6 + rnd() * 20).setLinvel(rnd() * 16 - 8, 0, rnd() * 16 - 8);
  if (ccdArg === '1') desc.setCcdEnabled(true);
  const body = world.createRigidBody(desc);
  world.createCollider(d, body);
  bodies.push(body);
}
let i = 0;
try {
  for (; i < 720; i++) {
    world.step();
    if (i % 90 === 89) for (const body of bodies) body.applyImpulse({ x: (rnd() - 0.5) * 2, y: 1.5 + rnd(), z: (rnd() - 0.5) * 2 }, true);
    if (i === 400) for (const body of bodies) { const p = body.translation(); if (p.y < -5) body.setTranslation({ x: 24 + rnd() * 16, y: 12, z: 8 + rnd() * 16 }, true); }
  }
  let below = 0, minY = 1e9;
  for (const body of bodies) { const p = body.translation(); if (p.y < 3.0 && p.x > 0 && p.x < 64 && p.z > 0 && p.z < 32) below++; minY = Math.min(minY, p.y); }
  console.log(`OK inside-terrain=${below} minY=${minY.toFixed(1)}`);
  process.exit(0);
} catch (e) {
  console.log(`PANIC step ${i}`);
  process.exit(3);
}
