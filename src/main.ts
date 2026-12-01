// P2 build: the ray-marched sample garden with a first-person player, a sphere brush that digs and
// places voxels, and rigid bodies simulated by Rapier in a worker.
//   ?res=2560x1440   fixed drawing-buffer size (default: window size x devicePixelRatio)
//   ?tiles=1..3      garden tiles per side (default 3 = 48 m)
//   ?density=1|2|4   vegetation density of the sample generator
//   ?dense=1         benchmark only: dense 3D-texture walk instead of the sparse bricks (tiles=1)
//   ?leafFill=0.12   benchmark only: thin, see-through tree crowns
//   ?cloud=0.01      benchmark only: a block of random single voxels (worst case for the ray walk)

import './app.css';
import { hash3i } from './core/noise';
import { Overlay } from './debug/overlay';
import { WireBuilder } from './debug/wire';
import { BRUSH_MATERIALS, BRUSH_RADII } from './game/brush';
import { WorldEditor, type MaterialFn } from './game/editor';
import { Environment } from './game/environment';
import { Input } from './game/input';
import { BodyObstacles } from './game/obstacles';
import { Player, type PlayerInput } from './game/player';
import { buildSampleWorld, samplePalette, type SampleWorld } from './game/sampleWorld';
import { TerrainWorld } from './game/terrainWorld';
import { T_SAND, T_SNOW, T_SY, T_TOP_H, T_TOP_Y, T_WATER, terrainHeight, terrainIsLand } from './vox/terrainGen';
import { Physics, type BodyHit, type BodySpec } from './physics/client';
import { COLLISION_CELL, PHYS_HZ, PLAYER_HEIGHT, PLAYER_RADIUS, PROXY_HALF, PROXY_LIFT, PROXY_TOP } from './physics/protocol';
import { Camera } from './render/camera';
import { KIND_CRATE, KIND_PLAIN } from './render/shaders/body';
import { VoxelRenderer, type RenderOptions } from './render/voxelRenderer';
import { buildBrickMap } from './vox/brickMap';
import { COLLIDABLE, MAT, VOXEL_SIZE } from './vox/gardenSample';
import { downsample, LOD_SEED_BASE } from './vox/lod';
import { raycastVoxels } from './vox/raycast';
import { CHUNK_VOL, type VoxelVolume } from './vox/volume';

const MOUSE_SENS = 0.0022;
/** Reach of the crosshair (brush, picking), metres. */
const REACH = 20;
/** Seconds between brush strokes while a mouse button is held. */
const BRUSH_REPEAT = 0.09;
const K = 1 / VOXEL_SIZE;
/** Body groups with their own budgets: when a group is full its oldest bodies are recycled. */
const TAG_DEBRIS = 1;
const TAG_SHOT = 2;
const DEBRIS_BUDGET = 1024;
const SHOT_BUDGET = 64;

interface FrameStats {
  fps: number;
  frameMs: number;
  low1Fps: number;
  cpuMs: number;
  gpuMs: number;
  passes: Record<string, number>;
}

/** What a ray found: a voxel of the world or a rigid body. Distances and positions in metres. */
interface Pick {
  kind: 'voxel' | 'body';
  t: number;
  x: number;
  y: number;
  z: number;
  nx: number;
  ny: number;
  nz: number;
  /** Voxel coordinates and material (kind 'voxel'). */
  vx: number;
  vy: number;
  vz: number;
  material: number;
  /** Body slot (kind 'body'). */
  slot: number;
}

interface EditSummary {
  changed: number;
  added: number;
  removed: number;
  bricks: number;
  voxelMs: number;
  lodMs: number;
  brickMs: number;
  totalMs: number;
}

interface BlastSummary {
  /** Voxels removed, debris bodies created, old debris recycled to stay inside the budget. */
  removed: number;
  debris: number;
  recycled: number;
  /** Frames the dig was spread over; main-thread cost in total and in the most expensive of those frames, ms. */
  frames: number;
  totalMs: number;
  maxFrameMs: number;
}

/** An explosion in progress: its sphere is dug slab by slab, one slab per frame. */
interface PendingBlast {
  x: number;
  y: number;
  z: number;
  radius: number;
  power: number;
  specs: BodySpec[];
  /** Voxel layers [from, to] still to dig. */
  slabs: [number, number][];
  removed: number;
  ms: number;
  maxMs: number;
}

interface QueuedEdit {
  x: number;
  y: number;
  z: number;
  radius: number;
  material: number;
}

declare global {
  interface Window {
    __engine?: ReturnType<typeof createApi>;
  }
}

const params = new URLSearchParams(location.search);
const canvas = document.getElementById('view') as HTMLCanvasElement;
const overlay = new Overlay(document.getElementById('ui') as HTMLElement);
const resMatch = /^(\d+)x(\d+)$/.exec(params.get('res') ?? '');
const fixedRes = resMatch ? { w: Number(resMatch[1]), h: Number(resMatch[2]) } : null;
const dense = params.has('dense');
const tiles = dense ? 1 : Math.min(3, Math.max(1, Number(params.get('tiles') ?? 3) | 0));
const density = Number(params.get('density') ?? 1) || 1;
//   ?world=terrain[&seed=N]   endless procedural overworld (streamed around the player) instead of the garden
const terrainMode = params.get('world') === 'terrain' && !dense;
const terrainSeed = Number(params.get('seed') ?? 1) | 0;
/** Highest surface place() may put the player on, metres. */
const PLACE_MAX_Y = terrainMode ? 52 : 3;
/** Atlas layers (65536 bricks, 32 MB each) of the streaming terrain. */
const TERRAIN_ATLAS_LAYERS = 10;

const renderer = new VoxelRenderer(canvas);
const cam = new Camera();
cam.fov = 60;
cam.near = 0.05;
cam.far = 400;
const env = new Environment();
env.daySpeed = 0;
env.timeOfDay = 15.4;
const input = new Input(canvas);

let manual = false;
let showStats = true;
const intervals = new Float32Array(240);
let intervalN = 0;
let cpuSmooth = 0;
let cpuSum = 0;
let cpuCount = 0;
let cpuWorst = 0;
let frameSum = 0;
let frameCount = 0;
let frameWorst: number[] = [];

function resize(): void {
  const w = fixedRes ? fixedRes.w : Math.max(1, Math.round(canvas.clientWidth * devicePixelRatio));
  const h = fixedRes ? fixedRes.h : Math.max(1, Math.round(canvas.clientHeight * devicePixelRatio));
  renderer.resize(w, h);
  cam.aspect = w / h;
}

function applySun(): void {
  env.update(0);
  renderer.setSun(env.sunDir, env.lightAxis);
}

/** Voxels that differ between two volumes of the same size. */
function volumeDiff(a: VoxelVolume, b: VoxelVolume): number {
  let diff = 0;
  for (let ci = 0; ci < a.chunks.length; ci++) {
    const ca = a.chunks[ci];
    const cb = b.chunks[ci];
    const ua = a.uniform[ci];
    const ub = b.uniform[ci];
    if (!ca && !cb) {
      if (ua !== ub) diff += CHUNK_VOL;
      continue;
    }
    for (let i = 0; i < CHUNK_VOL; i++) if ((ca ? ca[i] : ua) !== (cb ? cb[i] : ub)) diff++;
  }
  return diff;
}

function createApi(world: SampleWorld, player: Player, physics: Physics | null, terrain: TerrainWorld | null) {
  let editor: WorldEditor | null = dense ? null : new WorldEditor(world.lods, world.map, world.palette, renderer, terrain);
  const brush = { radius: 5, material: 0 };
  let lastEdit: EditSummary | null = null;
  let editWorst = 0;
  let editCount = 0;
  let rebuilds = 0;
  const editQueue: QueuedEdit[] = [];
  const blastQueue: { x: number; y: number; z: number; radius: number }[] = [];
  let editLog: EditSummary[] = [];
  let blasts = 0;
  let lastBlast: BlastSummary | null = null;
  let blastWorst = 0;
  const pendingBlasts: PendingBlast[] = [];
  const wire = new WireBuilder(renderer.wireData);
  let wireOn = false;
  let wireCells: Uint32Array | null = null;
  let wireCellsAt = -1e9;
  let wireAsked = false;

  /** Debug lines: the player's cylinder, every rigid body (orange = awake, blue = asleep), collision cells. */
  const buildWire = (): void => {
    if (!wireOn) {
      if (renderer.wireCount !== 0) renderer.setWireCount(0);
      return;
    }
    wire.reset();
    const ex = player.eyeX;
    const ey = player.eyeY;
    const ez = player.eyeZ;
    if (!player.fly) {
      wire.cylinder(ex, player.feetY, player.feetY + PLAYER_HEIGHT, ez, PLAYER_RADIUS, 1, 0.3, 0.9);
      // the box that stands in for the player in the physics worker
      const hy = (PLAYER_HEIGHT + PROXY_TOP - PROXY_LIFT) / 2;
      wire.box(ex, player.feetY + PROXY_LIFT + hy, ez, 0, 0, 0, 1, PROXY_HALF, hy, PROXY_HALF, 1, 1, 1);
    }
    if (physics && physics.isReady) {
      const { pose, posed, alive, half } = physics;
      physics.latest();
      for (let s = 0; s < physics.high; s++) {
        if (alive[s] === 0 || posed[s] === 0) continue;
        const q = s * 7;
        const asleep = physics.asleep(s);
        wire.box(pose[q], pose[q + 1], pose[q + 2], pose[q + 3], pose[q + 4], pose[q + 5], pose[q + 6], half[s * 3], half[s * 3 + 1], half[s * 3 + 2], asleep ? 0.35 : 1, asleep ? 0.65 : 0.55, asleep ? 1 : 0.1);
      }
      // collision cells built so far: asked from the worker twice a second, drawn near the camera
      const t = performance.now();
      if (!wireAsked && t - wireCellsAt > 500) {
        wireAsked = true;
        void physics.cells().then((cells) => {
          wireCells = cells;
          wireCellsAt = performance.now();
          wireAsked = false;
        });
      }
      const cells = wireCells as Uint32Array | null;
      if (cells) {
        const gx = Math.ceil(world.vol.sx / COLLISION_CELL);
        const gz = Math.ceil(world.vol.sz / COLLISION_CELL);
        const cs = COLLISION_CELL * VOXEL_SIZE;
        const reach = 8;
        for (let n = 0; n < cells.length && wire.room >= 12; n++) {
          const idx = cells[n];
          const x0 = (idx % gx) * cs;
          const z0 = (Math.floor(idx / gx) % gz) * cs;
          const y0 = Math.floor(idx / (gx * gz)) * cs;
          if (Math.abs(x0 + cs / 2 - ex) > reach || Math.abs(z0 + cs / 2 - ez) > reach || Math.abs(y0 + cs / 2 - ey) > reach) continue;
          wire.aabb(x0, y0, z0, x0 + cs, y0 + cs, z0 + cs, 0.2, 1, 0.45);
        }
      }
    }
    renderer.setWireCount(wire.count);
  };

  /** Tells the physics worker where the player is and what the player is doing to the bodies. */
  const syncPlayer = (): void => {
    if (!physics || !physics.isReady) return;
    physics.setPlayer(!player.fly, player.eyeX, player.feetY, player.eyeZ, player.wishX * VOXEL_SIZE, player.wishZ * VOXEL_SIZE, player.grounded ? player.supportBody : -1);
  };

  const syncCamera = (): void => {
    cam.x = player.eyeX;
    cam.y = player.eyeY;
    cam.z = player.eyeZ;
    cam.yaw = player.yaw;
    cam.pitch = player.pitch;
  };
  /** Render one frame now. (jx, jy) is a sub-pixel camera offset in pixels. */
  const renderOnce = (jx = 0, jy = 0): void => {
    syncCamera();
    cam.update((2 * jx) / renderer.width, (2 * jy) / renderer.height);
    renderer.setBodyCount(physics && physics.isReady ? physics.fillInstances(renderer.bodyData) : 0);
    buildWire();
    renderer.render(cam);
    cam.endFrame();
  };
  const state = () => ({
    x: player.eyeX,
    y: player.feetY,
    z: player.eyeZ,
    vx: player.vx * VOXEL_SIZE,
    vy: player.vy * VOXEL_SIZE,
    vz: player.vz * VOXEL_SIZE,
    yaw: player.yaw,
    pitch: player.pitch,
    grounded: player.grounded,
    fly: player.fly,
    overlap: player.overlap(),
    supportBody: player.grounded ? player.supportBody : -1,
  });
  const raf = (): Promise<number> => new Promise((r) => requestAnimationFrame(r));

  // --- rays --------------------------------------------------------------------------------------------

  /** Voxel walk on the main thread (any non-air voxel). Metres in, metres out. */
  const pickVoxel = (ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, max = REACH): Pick | null => {
    const len = Math.hypot(dx, dy, dz);
    if (!(len > 0)) return null;
    const h = raycastVoxels(world.vol, ox * K, oy * K, oz * K, dx, dy, dz, max * K);
    if (!h) return null;
    const t = h.t * VOXEL_SIZE;
    return {
      kind: 'voxel',
      t,
      x: ox + (dx / len) * t,
      y: oy + (dy / len) * t,
      z: oz + (dz / len) * t,
      nx: h.nx,
      ny: h.ny,
      nz: h.nz,
      vx: h.x,
      vy: h.y,
      vz: h.z,
      material: h.material,
      slot: -1,
    };
  };
  const bodyPick = (ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, hit: BodyHit | null): Pick | null => {
    if (!hit) return null;
    const len = Math.hypot(dx, dy, dz);
    return {
      kind: 'body',
      t: hit.toi,
      x: ox + (dx / len) * hit.toi,
      y: oy + (dy / len) * hit.toi,
      z: oz + (dz / len) * hit.toi,
      nx: hit.nx,
      ny: hit.ny,
      nz: hit.nz,
      vx: 0,
      vy: 0,
      vz: 0,
      material: 0,
      slot: hit.slot,
    };
  };
  /** Rapier ray against the rigid bodies, answered by the worker. */
  const pickBody = async (ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, max = REACH): Promise<Pick | null> => {
    if (!physics || !physics.isReady) return null;
    return bodyPick(ox, oy, oz, dx, dy, dz, await physics.castRay(ox, oy, oz, dx, dy, dz, max));
  };
  const nearer = (a: Pick | null, b: Pick | null): Pick | null => (!a ? b : !b ? a : b.t < a.t ? b : a);
  /** Merged pick: whichever of the voxel world and the rigid bodies the ray meets first. */
  const pick = async (ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, max = REACH): Promise<Pick | null> =>
    nearer(pickVoxel(ox, oy, oz, dx, dy, dz, max), await pickBody(ox, oy, oz, dx, dy, dz, max));
  /** Per-frame version for the crosshair: the body ray is the one the worker answers every tick. */
  const pickCrosshair = (): Pick | null => {
    const cp = Math.cos(player.pitch);
    const dx = -Math.sin(player.yaw) * cp;
    const dy = Math.sin(player.pitch);
    const dz = -Math.cos(player.yaw) * cp;
    const ox = player.eyeX;
    const oy = player.eyeY;
    const oz = player.eyeZ;
    const v = pickVoxel(ox, oy, oz, dx, dy, dz, REACH);
    if (!physics || !physics.isReady) return v;
    physics.setCrosshairRay(ox, oy, oz, dx, dy, dz, REACH);
    return nearer(v, bodyPick(ox, oy, oz, dx, dy, dz, physics.crosshairHit()));
  };

  // --- editing -------------------------------------------------------------------------------------------

  /**
   * Placing never fills voxels that would bury the player or cut into a rigid body: the player's
   * cylinder and every body's box (grown by 0.75 voxel) are left free.
   */
  const keepOut = (cx: number, cy: number, cz: number, r: number): ((x: number, y: number, z: number) => boolean) => {
    const pr = player.radius + 1;
    const pr2 = pr * pr;
    const py0 = player.y - 0.01;
    const py1 = player.y + player.height + 1;
    const px = player.x;
    const pz = player.z;
    const x0 = Math.floor(cx - r - 1);
    const y0 = Math.floor(cy - r - 1);
    const z0 = Math.floor(cz - r - 1);
    const w = Math.ceil(cx + r + 1) - x0 + 1;
    const h = Math.ceil(cy + r + 1) - y0 + 1;
    const d = Math.ceil(cz + r + 1) - z0 + 1;
    let mask: Uint8Array | null = null;
    if (physics) {
      const { pose, posed, alive, half } = physics;
      for (let s = 0; s < physics.high; s++) {
        if (alive[s] === 0 || posed[s] === 0) continue;
        const p = s * 7;
        const bx = pose[p] * K;
        const by = pose[p + 1] * K;
        const bz = pose[p + 2] * K;
        const hx = half[s * 3] * K + 0.75;
        const hy = half[s * 3 + 1] * K + 0.75;
        const hz = half[s * 3 + 2] * K + 0.75;
        const br = Math.hypot(hx, hy, hz);
        const ex = bx - cx;
        const ey = by - cy;
        const ez = bz - cz;
        if (ex * ex + ey * ey + ez * ez > (r + br) * (r + br)) continue;
        mask ??= new Uint8Array(w * h * d);
        // rows of the rotation matrix = body axes in world space
        const qx = pose[p + 3];
        const qy = pose[p + 4];
        const qz = pose[p + 5];
        const qw = pose[p + 6];
        const m00 = 1 - 2 * (qy * qy + qz * qz);
        const m01 = 2 * (qx * qy - qz * qw);
        const m02 = 2 * (qx * qz + qy * qw);
        const m10 = 2 * (qx * qy + qz * qw);
        const m11 = 1 - 2 * (qx * qx + qz * qz);
        const m12 = 2 * (qy * qz - qx * qw);
        const m20 = 2 * (qx * qz - qy * qw);
        const m21 = 2 * (qy * qz + qx * qw);
        const m22 = 1 - 2 * (qx * qx + qy * qy);
        const ya = Math.max(y0, Math.floor(by - br));
        const yb = Math.min(y0 + h - 1, Math.floor(by + br));
        const za = Math.max(z0, Math.floor(bz - br));
        const zb = Math.min(z0 + d - 1, Math.floor(bz + br));
        const xa = Math.max(x0, Math.floor(bx - br));
        const xb = Math.min(x0 + w - 1, Math.floor(bx + br));
        for (let y = ya; y <= yb; y++) {
          const ry = y + 0.5 - by;
          for (let z = za; z <= zb; z++) {
            const rz = z + 0.5 - bz;
            const row = -x0 + w * (z - z0 + d * (y - y0));
            for (let x = xa; x <= xb; x++) {
              const rx = x + 0.5 - bx;
              // world -> body: transpose of the rotation
              if (Math.abs(m00 * rx + m10 * ry + m20 * rz) > hx) continue;
              if (Math.abs(m01 * rx + m11 * ry + m21 * rz) > hy) continue;
              if (Math.abs(m02 * rx + m12 * ry + m22 * rz) > hz) continue;
              mask[row + x] = 1;
            }
          }
        }
      }
    }
    const m = mask;
    return (x, y, z) => {
      if (y < py1 && y + 1 > py0) {
        const ex = x + 0.5 - px;
        const ez = z + 0.5 - pz;
        if (ex * ex + ez * ez < pr2) return false;
      }
      return !(m && m[x - x0 + w * (z - z0 + d * (y - y0))] !== 0);
    };
  };

  const rebuildBricks = (): void => {
    if (terrain) return;
    world.map = buildBrickMap(world.lods);
    renderer.setWorld(world.map, world.palette, VOXEL_SIZE, null);
    world.map.atlasLayers.length = 0;
    editor = new WorldEditor(world.lods, world.map, world.palette, renderer);
    rebuilds++;
  };

  /**
   * Sphere brush. Centre and radius in voxels; material 0 digs, n > 0 places BRUSH_MATERIALS[n - 1].
   * Voxels, LOD levels, bricks and GPU textures are updated before this returns; the collision
   * changes are sent to the physics worker.
   */
  const editVoxels = (cx: number, cy: number, cz: number, r: number, material: number): EditSummary | null => {
    if (!editor) return null;
    const t0 = performance.now();
    const what: number | MaterialFn = material <= 0 ? 0 : BRUSH_MATERIALS[Math.min(BRUSH_MATERIALS.length, material) - 1].material;
    const res = editor.sphere(cx, cy, cz, r, what, material <= 0 ? null : keepOut(cx, cy, cz, r));
    const added = res.added.length;
    const removed = res.removed.length;
    physics?.edit(res.added, res.removed, res.base);
    if (editor.overflow) rebuildBricks();
    const totalMs = performance.now() - t0;
    lastEdit = { changed: res.changed, added, removed, bricks: res.bricks, voxelMs: res.voxelMs, lodMs: res.lodMs, brickMs: res.brickMs, totalMs };
    if (totalMs > editWorst) editWorst = totalMs;
    editCount++;
    editLog.push(lastEdit);
    if (editLog.length > 4096) editLog = editLog.slice(-1024);
    return lastEdit;
  };

  // --- rigid bodies ------------------------------------------------------------------------------------

  const blocked = (x: number, y: number, z: number, half: number): boolean => {
    const r = half * 1.3;
    for (let j = -1; j <= 1; j++) {
      for (let k = -1; k <= 1; k++) {
        for (let i = -1; i <= 1; i++) {
          if (COLLIDABLE[world.vol.get(Math.floor((x + i * r) * K), Math.floor((y + j * r) * K), Math.floor((z + k * r) * K))] !== 0) return true;
        }
      }
    }
    return false;
  };

  /** A block of crates (layers of side x side) whose lowest layer starts at height y; metres. */
  const spawnCrates = (n: number, x: number, y: number, z: number): number[] => {
    if (!physics || !physics.isReady) return [];
    const side = n >= 500 ? 10 : n >= 100 ? 6 : 4;
    const pitch = 0.46;
    const sizes = [10, 10, 10, 12, 8, 14];
    const specs: BodySpec[] = [];
    for (let i = 0; i < n; i++) {
      const layer = Math.floor(i / (side * side));
      const q = i % (side * side);
      const h = hash3i(i, layer, 7, 4711);
      const half = (sizes[h % sizes.length] * VOXEL_SIZE) / 2;
      const yaw = (((h >>> 8) & 255) / 255) * 0.5 - 0.25;
      const bx = x + ((q % side) - (side - 1) / 2) * pitch;
      const bz = z + (Math.floor(q / side) - (side - 1) / 2) * pitch;
      let by = y + layer * pitch + half;
      // never start inside the world (a wall, a trunk): move up until free
      for (let tries = 0; tries < 80 && blocked(bx, by, bz, half); tries++) by += 0.2;
      specs.push({ x: bx, y: by, z: bz, hx: half, hy: half, hz: half, look: (KIND_CRATE << 8) | MAT.PLANK_A, qy: Math.sin(yaw / 2), qw: Math.cos(yaw / 2), density: 420 });
    }
    return physics.spawn(specs);
  };

  /** One box (metres). crate = true gives it the crate look, otherwise plain voxels of `material`. */
  const spawnBox = (x: number, y: number, z: number, half: number, density = 420, crate = true, material: number = MAT.ROCK): number => {
    if (!physics || !physics.isReady) return -1;
    return physics.spawn([{ x, y, z, hx: half, hy: half, hz: half, look: crate ? (KIND_CRATE << 8) | MAT.PLANK_A : (KIND_PLAIN << 8) | material, density }])[0];
  };

  /** Throws a 15 cm stone from the eye along the view direction. Returns its slot (-1: no room in front). */
  const throwBody = (speed = 24): number => {
    if (!physics || !physics.isReady) return -1;
    const cp = Math.cos(player.pitch);
    const dx = -Math.sin(player.yaw) * cp;
    const dy = Math.sin(player.pitch);
    const dz = -Math.cos(player.yaw) * cp;
    const half = 3 * VOXEL_SIZE;
    // start outside the player's own body: at least 0.5 m in front of the player's axis
    const ahead = Math.max(0.5, 0.6 * cp);
    const sx = player.eyeX - Math.sin(player.yaw) * ahead;
    const sy = player.eyeY + dy * 0.6 - 0.05;
    const sz = player.eyeZ - Math.cos(player.yaw) * ahead;
    if (blocked(sx, sy, sz, half)) return -1;
    const slot = physics.spawn([{ x: sx, y: sy, z: sz, hx: half, hy: half, hz: half, look: (KIND_PLAIN << 8) | MAT.ROCK, vx: dx * speed, vy: dy * speed + 1, vz: dz * speed, wx: 3, wy: 2, wz: -4, density: 2600, ccd: true }], TAG_SHOT)[0];
    physics.trim(TAG_SHOT, SHOT_BUDGET);
    return slot;
  };

  /**
   * Starts an explosion at a point (metres): it removes the voxels within `radius`, pushes every
   * rigid body within 2.5 radii away from the centre, and throws out up to `debris` fragments made of
   * the destroyed materials. Fragments are rigid bodies with their own budget; the oldest are recycled.
   * Large spheres are dug in up to four slabs, one per frame (stepBlasts), so no single frame pays
   * for the whole crater; bodies are pushed and fragments appear with the last slab.
   */
  const beginBlast = (x: number, y: number, z: number, radius = 1, power = 1, debris = 64): void => {
    if (!editor) return;
    const t0 = performance.now();
    const rv = radius * K;
    const specs: BodySpec[] = [];
    if (physics && physics.isReady) {
      // Fragments are the expensive part of an explosion for the physics thread. While it is busy
      // (step cost above 2.5 ms of its 8.33 ms period) new explosions throw fewer of them.
      const load = physics.stats().stepMs;
      debris = Math.max(8, Math.round(debris * (load < 2.5 ? 1 : Math.max(0.2, 2.5 / load))));
      const seed = 9001 + blasts * 131;
      const unit = (h: number, shift: number): number => ((h >>> shift) & 1023) / 1023;
      for (let i = 0; specs.length < debris && i < debris * 10; i++) {
        const h1 = hash3i(i, seed, 1, 77);
        const h2 = hash3i(i, seed, 2, 77);
        const h3 = hash3i(i, seed, 3, 77);
        const ux = unit(h1, 0) * 2 - 1;
        const uy = unit(h1, 10) * 2 - 1;
        const uz = unit(h1, 20) * 2 - 1;
        const l2 = ux * ux + uy * uy + uz * uz;
        if (l2 > 1 || l2 < 1e-4) continue;
        const vx = Math.floor(x * K + ux * rv * 0.85);
        const vy = Math.floor(y * K + uy * rv * 0.85);
        const vz = Math.floor(z * K + uz * rv * 0.85);
        if (vy < WorldEditor.BEDROCK) continue;
        const m = world.vol.get(vx, vy, vz);
        if (m === 0 || COLLIDABLE[m] === 0) continue;
        // 5 to 10 cm chunks of the material that was there
        const half = ((2 + (h2 % 3)) * VOXEL_SIZE) / 2;
        const l = Math.sqrt(l2);
        const sp = (4 + 7 * unit(h2, 8)) * power;
        specs.push({
          x: (vx + 0.5) * VOXEL_SIZE,
          y: (vy + 0.5) * VOXEL_SIZE,
          z: (vz + 0.5) * VOXEL_SIZE,
          hx: half,
          hy: half * (0.5 + 0.5 * unit(h2, 18)),
          hz: half * (0.6 + 0.4 * unit(h3, 0)),
          look: (KIND_PLAIN << 8) | m,
          vx: (ux / l) * sp,
          vy: (uy / l) * sp + 3.5 * power,
          vz: (uz / l) * sp,
          wx: unit(h3, 10) * 24 - 12,
          wy: unit(h3, 20) * 24 - 12,
          wz: unit(h1, 5) * 24 - 12,
          density: 1500,
        });
      }
    }
    // slabs of roughly equal volume, about 110 000 voxels of sphere each
    const n = Math.min(4, Math.max(1, Math.ceil((4.19 * rv * rv * rv) / 110000)));
    const cuts = n === 1 ? [] : n === 2 ? [0] : n === 3 ? [-0.226, 0.226] : [-0.347, 0, 0.347];
    const slabs: [number, number][] = [];
    let from = -Infinity;
    for (const c of cuts) {
      const at = Math.floor(y * K + c * rv);
      slabs.push([from, at]);
      from = at + 1;
    }
    slabs.push([from, Infinity]);
    slabs.reverse(); // top first: nothing hangs in the air while the rest follows
    const ms = performance.now() - t0;
    pendingBlasts.push({ x, y, z, radius, power, specs, slabs, removed: 0, ms, maxMs: ms });
  };

  /** One slab of the oldest explosion in progress. The frame loop calls this once per frame. */
  const stepBlasts = (): void => {
    const b = pendingBlasts[0];
    if (!b || !editor) return;
    const t0 = performance.now();
    const slab = b.slabs.shift() as [number, number];
    const res = editor.sphere(b.x * K, b.y * K, b.z * K, b.radius * K, 0, null, slab[0], slab[1]);
    physics?.edit(res.added, res.removed, res.base);
    if (editor.overflow) rebuildBricks();
    b.removed += res.changed;
    let recycled = 0;
    const last = b.slabs.length === 0;
    if (last && physics && physics.isReady) {
      physics.explode(b.x, b.y, b.z, b.radius * 2.5, 9 * b.power);
      physics.spawn(b.specs, TAG_DEBRIS);
      recycled = physics.trim(TAG_DEBRIS, DEBRIS_BUDGET);
    }
    const ms = performance.now() - t0;
    b.ms += ms;
    if (ms > b.maxMs) b.maxMs = ms;
    if (!last) return;
    pendingBlasts.shift();
    blasts++;
    lastBlast = { removed: b.removed, debris: b.specs.length, recycled, frames: b.ms === b.maxMs ? 1 : Math.max(1, Math.round(b.ms / b.maxMs)), totalMs: b.ms, maxFrameMs: b.maxMs };
    if (b.maxMs > blastWorst) blastWorst = b.maxMs;
  };

  /** The whole explosion at once (scripts): same as beginBlast followed by every stepBlasts it needs. */
  const explode = (x: number, y: number, z: number, radius = 1, power = 1, debris = 64): BlastSummary | null => {
    if (!editor) return null;
    const mine = pendingBlasts.length;
    beginBlast(x, y, z, radius, power, debris);
    while (pendingBlasts.length > mine) stepBlasts();
    return lastBlast;
  };

  return {
    ready: true,
    world: { spawn: world.spawn, stair: world.stair, tiles: world.tiles, density: world.density },
    options: renderer.options,
    brush,
    info: () => ({
      gpu: renderer.gpuName(),
      width: renderer.width,
      height: renderer.height,
      timerQueries: renderer.timer.available,
      dense,
      tiles: world.tiles,
      density: world.density,
      sizeMetres: [world.vol.sx * VOXEL_SIZE, world.vol.sy * VOXEL_SIZE, world.vol.sz * VOXEL_SIZE],
      solidVoxels: world.stats.solid,
      lodSolid: world.stats.lodSolid,
      cpuVolumeMB: world.stats.volumeMB,
      atlasBricks: world.map.atlasBricks,
      uniformBricks: world.map.uniformBricks,
      voxelTextureMB: renderer.voxelBytes / 1048576,
      targetMB: renderer.targetBytes / 1048576,
      timings: world.timings,
      uploadMs,
      compileMs: renderer.compileMs,
      crossOriginIsolated: self.crossOriginIsolated,
      sharedVoxels: world.vol.shared,
      physics: physics ? { ready: physics.isReady, error: physics.error, initMs: physics.initMs, version: physics.version } : null,
      atlas: editor ? editor.atlasUse : null,
      rebuilds,
      terrain: terrain ? { seed: terrain.seed, ...terrain.stats() } : null,
      jsHeapMB: (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory ? (performance as unknown as { memory: { usedJSHeapSize: number } }).memory.usedJSHeapSize / 1048576 : 0,
    }),
    setOption<K2 extends keyof RenderOptions>(key: K2, value: RenderOptions[K2]): void {
      renderer.options[key] = value;
    },
    setSunTime(hours: number): void {
      env.timeOfDay = hours;
      applySun();
    },
    /** Unit vector toward the sun. */
    sun: (): number[] => [env.sunDir.x, env.sunDir.y, env.sunDir.z],
    setPanels(on: boolean): void {
      overlay.setVisible(on);
    },
    /** Free camera (eye position in metres). */
    setEye(x: number, y: number, z: number, yaw: number, pitch: number): void {
      player.setEye(x, y, z, yaw, pitch);
      cam.resetHistory();
      syncPlayer();
    },
    /** Put the player on the ground at (x, z) metres, walking. */
    place(x: number, z: number, yaw = 0, pitch = 0): ReturnType<typeof state> {
      player.place(x, z, yaw, pitch, PLACE_MAX_Y);
      cam.resetHistory();
      syncPlayer();
      return state();
    },
    state,
    /** Material id at a position in metres (0 = air). */
    voxelAt(x: number, y: number, z: number): number {
      return world.vol.get(Math.floor(x * K), Math.floor(y * K), Math.floor(z * K));
    },
    /** Height (metres) of the highest collidable voxel top in the column at (x, z), below maxY. */
    groundAt(x: number, z: number, maxY = 16): number {
      return (world.vol.columnTop(Math.floor(x * K), Math.floor(z * K), Math.min(world.vol.sy, Math.floor(maxY * K)), 0, COLLIDABLE) + 1) * VOXEL_SIZE;
    },
    /** Deterministic player tick (no rendering). */
    step(dt: number, inp: Partial<PlayerInput> & { yaw?: number }): ReturnType<typeof state> {
      if (inp.yaw !== undefined) player.yaw = inp.yaw;
      player.update(dt, { forward: inp.forward ?? 0, right: inp.right ?? 0, up: inp.up ?? 0, jump: inp.jump ?? false, sprint: inp.sprint ?? false });
      syncPlayer();
      return state();
    },
    /** Milliseconds per player update, averaged over `ticks` updates with a fixed input. */
    timePlayer(ticks: number, dt: number, inp: Partial<PlayerInput>): number {
      const full = { forward: inp.forward ?? 0, right: inp.right ?? 0, up: 0, jump: inp.jump ?? false, sprint: inp.sprint ?? false };
      const t0 = performance.now();
      for (let i = 0; i < ticks; i++) player.update(dt, full);
      return (performance.now() - t0) / ticks;
    },
    setManual(on: boolean): void {
      manual = on;
    },
    renderOnce,
    /** Render with a sub-pixel offset and return the canvas pixels of a rectangle (rows bottom-up). */
    renderRead(x: number, y: number, w: number, h: number, jx = 0, jy = 0): Uint8Array {
      renderOnce(jx, jy);
      return renderer.readPixels(x, y, w, h);
    },

    // --- P2: rays, editing, rigid bodies ---------------------------------------------------------------
    pickVoxel,
    pickBody,
    pick,
    pickCrosshair,
    /** Sphere brush at a position in metres, radius in metres. material: 0 = dig, n = n-th brush material. */
    edit(x: number, y: number, z: number, radius: number, material: number): EditSummary | null {
      return editVoxels(x * K, y * K, z * K, radius * K, material);
    },
    editVoxels,
    /** Queue edits (metres); the frame loop applies one per displayed frame, like a held mouse button. */
    queueEdits(list: QueuedEdit[]): void {
      for (const e of list) editQueue.push(e);
    },
    takeQueuedEdit(): QueuedEdit | undefined {
      return editQueue.shift();
    },
    /** Queue explosions (metres); the frame loop sets off one per displayed frame. */
    queueBlasts(list: { x: number; y: number; z: number; radius: number }[]): void {
      for (const b of list) blastQueue.push(b);
    },
    takeQueuedBlast(): { x: number; y: number; z: number; radius: number } | undefined {
      return blastQueue.shift();
    },
    /**
     * One edit per displayed frame; reports the frame intervals while that happens.
     * (Refresh-capped: an interval above the refresh period means a missed frame.)
     */
    async editRun(list: QueuedEdit[]): Promise<{ frames: number; meanFrameMs: number; maxFrameMs: number; over16: number; maxCpuMs: number; meanEditMs: number; maxEditMs: number; edits: number }> {
      for (let i = 0; i < 10; i++) await raf();
      frameWorst = [];
      cpuWorst = 0;
      editLog = [];
      for (const e of list) editQueue.push(e);
      while (editQueue.length > 0) await raf();
      for (let i = 0; i < 3; i++) await raf();
      const fr = frameWorst.slice();
      const ed = editLog.slice();
      return {
        frames: fr.length,
        meanFrameMs: fr.reduce((s, v) => s + v, 0) / Math.max(1, fr.length),
        maxFrameMs: fr.reduce((s, v) => Math.max(s, v), 0),
        over16: fr.filter((v) => v > 16.7).length,
        maxCpuMs: cpuWorst,
        meanEditMs: ed.reduce((s, v) => s + v.totalMs, 0) / Math.max(1, ed.length),
        maxEditMs: ed.reduce((s, v) => Math.max(s, v.totalMs), 0),
        edits: ed.length,
      };
    },
    editStats: () => ({ last: lastEdit, worstMs: editWorst, count: editCount, uploads: renderer.uploads }),
    /** Throws the incrementally edited brick map away and builds it again from the voxels. */
    rebuildBricks,
    /** Voxels per LOD level that differ from a fresh downsample of the level below (must be all 0). */
    lodCheck(): number[] {
      const out: number[] = [];
      for (let l = 1; l < world.lods.length; l++) out.push(volumeDiff(world.lods[l], downsample(world.lods[l - 1], LOD_SEED_BASE + l, world.palette)));
      return out;
    },
    spawnCrates,
    spawnBox,
    throwBody,
    explode,
    beginBlast,
    stepBlasts,
    blastStats: () => ({ last: lastBlast, worstMs: blastWorst, count: blasts, debris: physics ? physics.countTag(TAG_DEBRIS) : 0, shots: physics ? physics.countTag(TAG_SHOT) : 0, debrisBudget: DEBRIS_BUDGET }),
    syncPlayer,
    /** Collision wireframes: built collision cells, rigid bodies, the player. */
    setWire(on: boolean): void {
      wireOn = on;
      if (!on) wireCells = null;
      wireCellsAt = -1e9;
    },
    wireInfo: () => ({ on: wireOn, lines: renderer.wireCount / 2, cells: wireCells ? (wireCells as Uint32Array).length : 0 }),
    physics: physics
      ? {
          ready: (): Promise<{ initMs: number; version: string }> => physics.ready.then(() => ({ initMs: physics.initMs, version: physics.version })),
          stats: () => physics.stats(),
          resetStats: (): void => physics.resetStats(),
          pause: (on: boolean): void => physics.pause(on),
          step: (count: number): Promise<number> => physics.step(count),
          spawn: (specs: BodySpec[]): number[] => physics.spawn(specs),
          remove: (slot: number): void => physics.remove(slot),
          clear: (): void => physics.clear(),
          bodyState: (slot: number) => physics.bodyState(slot),
          census: (floorY = -0.5) => physics.census(floorY),
          castRay: (ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, max: number) => physics.castRay(ox, oy, oz, dx, dy, dz, max),
          cells: (): Promise<number> => physics.cells().then((c) => c.length),
          pushed: (): number => physics.pushed,
          asleep: (slot: number): boolean => (physics.latest(), physics.asleep(slot)),
        }
      : null,

    /**
     * Back-to-back frames with a GPU sync after each one: the wall time per frame is the real cost at
     * full GPU clocks, independent of the display's refresh cap.
     */
    async burst(frames = 300, warm = 80): Promise<{ msPerFrame: number; passes: Record<string, number> }> {
      const was = manual;
      manual = true;
      const timer = renderer.timer;
      timer.enabled = false;
      for (let i = 0; i < warm; i++) {
        renderOnce();
        renderer.sync();
      }
      while (timer.pendingCount > 0) {
        await raf();
        timer.poll();
      }
      timer.resetWindow();
      const t0 = performance.now();
      for (let i = 0; i < frames; i++) {
        timer.enabled = i % 4 === 0;
        renderOnce();
        renderer.sync();
      }
      const msPerFrame = (performance.now() - t0) / frames;
      timer.enabled = true;
      for (let i = 0; i < 120 && timer.pendingCount > 0; i++) {
        await raf();
        timer.poll();
      }
      manual = was;
      return { msPerFrame, passes: timer.window() };
    },
    /** Statistics over the next `frames` displayed frames (refresh-capped). */
    async measure(frames = 240): Promise<FrameStats & { maxFrameMs: number; maxCpuMs: number }> {
      for (let i = 0; i < 20; i++) await raf();
      renderer.timer.resetWindow();
      cpuSum = cpuCount = frameSum = frameCount = 0;
      cpuWorst = 0;
      frameWorst = [];
      for (let i = 0; i < frames; i++) await raf();
      const passes = renderer.timer.window();
      const maxFrameMs = frameWorst.reduce((s, v) => Math.max(s, v), 0);
      frameWorst.sort((a, b) => b - a);
      const n = Math.max(1, Math.round(frameWorst.length / 100));
      const worst = frameWorst.slice(0, n).reduce((s, v) => s + v, 0) / n;
      return {
        fps: 1000 / (frameSum / Math.max(1, frameCount)),
        frameMs: frameSum / Math.max(1, frameCount),
        low1Fps: 1000 / worst,
        cpuMs: cpuSum / Math.max(1, cpuCount),
        gpuMs: Object.values(passes).reduce((s, v) => s + v, 0),
        passes,
        maxFrameMs,
        maxCpuMs: cpuWorst,
      };
    },
  };
}

let uploadMs = 0;

async function boot(): Promise<void> {
  resize();
  overlay.setStats(['正在生成花园…']);
  overlay.setMessage('正在生成花园（体素 2.5 cm）…');
  await new Promise((r) => setTimeout(r, 30));

  let terrain: TerrainWorld | null = null;
  let world: SampleWorld;
  if (terrainMode) {
    overlay.setMessage('正在生成地形（体素 2.5 cm）…');
    const palette = samplePalette();
    palette.set([214, 196, 150, 232], T_SAND * 4);
    palette.set([236, 240, 244, 180], T_SNOW * 4);
    palette.set([46, 104, 150, 40], T_WATER * 4);
    const map = { lods: 1, dims: [2048, T_SY, 2048] as [number, number, number], topSize: [1, 1, 1] as [number, number, number], topZ: [0], top: new Uint32Array(1), atlasLayers: [], atlasBricks: [0], uniformBricks: [0], coarseSize: [1, 1, 1] as [number, number, number], coarse: new Uint8Array(1) };
    renderer.setWorld(map, palette, VOXEL_SIZE, null, { layers: TERRAIN_ATLAS_LAYERS, height: T_SY, topY: T_TOP_Y, topH: T_TOP_H });
    terrain = new TerrainWorld(terrainSeed, VOXEL_SIZE, renderer, Math.max(2, Math.min(6, (navigator.hardwareConcurrency || 4) - 3)));
    // spawn on dry land near the origin
    let sx = 0.5;
    for (let i = 0; i < 400 && !terrainIsLand(terrainSeed, sx, 0.5); i++) sx += 8;
    const t0 = performance.now();
    terrain.depth = 8;
    while (true) {
      terrain.update(sx * K, 0.5 * K, 12);
      if (terrain.idle) break;
      await new Promise((r) => setTimeout(r, 0));
    }
    terrain.depth = 4;
    world = { vol: terrain.vol, lods: [terrain.vol], map, palette, tiles: 0, density: 0, spawn: { x: sx, z: 0.5, yaw: -1.05 }, stair: { x: 0, z: 0, topX: 0, topY: 0 }, timings: { generateMs: performance.now() - t0, lodMs: 0, brickMs: 0 }, stats: { solid: 0, volumeMB: 0, lodSolid: [0] } };
    if (!terrain.vol.shared) throw new Error('无限地形需要跨源隔离（SharedArrayBuffer）');
    void terrainHeight;
  } else {
    world = buildSampleWorld({
      tiles,
      density,
      leafFill: params.has('leafFill') ? Number(params.get('leafFill')) : undefined,
      cloud: params.has('cloud') ? Number(params.get('cloud')) : undefined,
    });
    const tUp = performance.now();
    renderer.setWorld(world.map, world.palette, VOXEL_SIZE, dense ? world.vol : null);
    uploadMs = performance.now() - tUp;
    world.map.atlasLayers.length = 0;
  }
  applySun();

  // Rigid bodies live in a worker that reads the voxels through shared memory.
  let physics: Physics | null = null;
  let physicsNote = '';
  if (world.vol.shared) {
    physics = new Physics(world.vol);
    physics.onError = (message) => {
      console.error(`physics worker: ${message}`);
      physicsNote = '物理线程出错，刚体已停用';
    };
  } else {
    physicsNote = '物理不可用：页面未处于跨源隔离状态（需要 COOP / COEP 响应头）';
  }

  const player = new Player(world.vol);
  if (physics) player.bodies = new BodyObstacles(physics, K);
  player.place(world.spawn.x, world.spawn.z, world.spawn.yaw, -0.06, PLACE_MAX_Y);
  const api = createApi(world, player, physics, terrain);
  /** Streaming world: the player is put down here as soon as the ground around it is loaded. */
  let pendingPlace = false;
  let cullTimer = 0;
  overlay.setMessage(null);
  overlay.setCrosshair(true);
  window.addEventListener('resize', resize);

  const bricks = world.map.atlasBricks.reduce((s, v) => s + v, 0);
  const palette = world.palette;
  let last = performance.now();
  let statsTimer = 0;
  let brushTimer = 0;
  const optToggle = (key: 'shadows' | 'aoRays' | 'lodPx'): void => {
    const o = renderer.options;
    if (key === 'shadows') o.shadows = !o.shadows;
    else if (key === 'aoRays') o.aoRays = o.aoRays > 0 ? 0 : 4;
    else o.lodPx = o.lodPx > 0 ? 0 : 1;
  };

  const frame = (now: number): void => {
    requestAnimationFrame(frame);
    const interval = now - last;
    last = now;
    if (manual) {
      input.endFrame();
      return;
    }
    const t0 = performance.now();
    const dt = Math.min(0.1, interval / 1000);

    if (input.locked) player.look(-input.dx * MOUSE_SENS, -input.dy * MOUSE_SENS);
    if (input.hit('KeyF')) {
      player.fly = !player.fly;
      player.grounded = false;
    }
    if (input.hit('KeyR')) {
      if (terrain) {
        player.setEye(world.spawn.x, 50, world.spawn.z, world.spawn.yaw, -0.06);
        pendingPlace = true;
      } else player.place(world.spawn.x, world.spawn.z, world.spawn.yaw, -0.06);
    }
    let canMove = true;
    if (terrain) {
      terrain.update(player.x, player.z, 4);
      if (terrain.dropped.length > 0) {
        if (physics && physics.isReady) physics.forget(terrain.dropped);
        terrain.dropped = [];
      }
      // never walk (or fall) where the ground is not loaded yet
      const ok = terrain.ready(player.x, player.z, 40);
      canMove = player.fly || ok;
      if (pendingPlace && ok) {
        pendingPlace = false;
        player.place(world.spawn.x, world.spawn.z, world.spawn.yaw, -0.06, PLACE_MAX_Y);
        canMove = false;
      }
      // rigid bodies only exist near the player: beyond 21 m the ground under them is about to unload
      if (physics && physics.isReady && ++cullTimer >= 60) {
        cullTimer = 0;
        const { pose, posed, alive } = physics;
        for (let s = 0; s < physics.high; s++) {
          if (alive[s] === 0 || posed[s] === 0) continue;
          if (Math.abs(pose[s * 7] - player.eyeX) > 21 || Math.abs(pose[s * 7 + 2] - player.eyeZ) > 21) physics.remove(s);
        }
      }
    }
    if (input.hit('KeyH')) overlay.toggleHelp();
    if (input.hit('F3')) {
      showStats = !showStats;
      overlay.toggleStats();
    }
    if (input.hit('Digit1')) optToggle('shadows');
    if (input.hit('Digit2')) optToggle('aoRays');
    if (input.hit('Digit3')) optToggle('lodPx');
    if (input.hit('Digit4')) renderer.options.debug = (renderer.options.debug + 1) % 3;
    if (input.hit('Digit5')) renderer.options.bodyShadows = !renderer.options.bodyShadows;
    if (input.hit('F4')) api.setWire(!api.wireInfo().on);
    const sunStep = (input.hit('BracketRight') ? 1 : 0) - (input.hit('BracketLeft') ? 1 : 0);
    if (sunStep !== 0) {
      env.timeOfDay = Math.min(18.2, Math.max(5.8, env.timeOfDay + sunStep * 0.25));
      applySun();
    }
    if (canMove) player.update(dt, {
      forward: input.axis('KeyS', 'KeyW'),
      right: input.axis('KeyA', 'KeyD'),
      up: input.axis('KeyC', 'Space'),
      jump: input.hit('Space') || input.down.has('Space'),
      sprint: input.down.has('ShiftLeft') || input.down.has('ShiftRight'),
    });
    api.syncPlayer();

    // brush controls
    const b = api.brush;
    const radiusStep = input.wheel + (input.hit('Equal') ? 1 : 0) - (input.hit('Minus') ? 1 : 0);
    if (radiusStep !== 0) b.radius = Math.min(BRUSH_RADII.length - 1, Math.max(0, b.radius + Math.sign(radiusStep)));
    const matStep = (input.hit('KeyE') ? 1 : 0) - (input.hit('KeyQ') ? 1 : 0);
    if (matStep !== 0) b.material = (b.material + matStep + BRUSH_MATERIALS.length) % BRUSH_MATERIALS.length;
    const radius = BRUSH_RADII[b.radius];
    const mat = BRUSH_MATERIALS[b.material];

    // what the crosshair points at: voxel world or rigid body, whichever is nearer
    const target = api.pickCrosshair();
    const shift = input.down.has('ShiftLeft') || input.down.has('ShiftRight');
    if (input.hit('KeyB') && physics) {
      const n = shift ? 1000 : 40;
      const far = shift ? 5.5 : 3;
      const d = Math.max(far, target ? Math.min(target.t, 12) : far);
      const cx = player.eyeX - Math.sin(player.yaw) * d;
      const cz = player.eyeZ - Math.cos(player.yaw) * d;
      api.spawnCrates(n, cx, Math.max(api.groundAt(cx, cz, player.feetY + 3), player.feetY) + 0.8, cz);
    }
    if (input.hit('KeyK') && physics) physics.clear();
    if (input.hit('KeyN') && physics) {
      // one crate too heavy to push: 60 cm, about 90 kg
      const d = Math.max(2, target ? Math.min(target.t, 8) : 2);
      const cx = player.eyeX - Math.sin(player.yaw) * d;
      const cz = player.eyeZ - Math.cos(player.yaw) * d;
      api.spawnBox(cx, Math.max(api.groundAt(cx, cz, player.feetY + 3), player.feetY) + 0.5, cz, 0.3);
    }
    if (input.hit('KeyG') || input.hit('Mouse1')) api.throwBody();
    if (input.hit('KeyX') && target) api.beginBlast(target.x, target.y, target.z);

    // brush strokes: one on the press, then repeated while the button stays down
    const digHit = input.hit('Mouse0');
    const placeHit = input.hit('Mouse2');
    const digging = input.down.has('Mouse0');
    const placing = input.down.has('Mouse2');
    brushTimer -= dt;
    if (target && (digHit || placeHit || ((digging || placing) && brushTimer <= 0))) {
      const dig = digHit || (digging && !placeHit);
      api.editVoxels(target.x * K, target.y * K, target.z * K, radius, dig ? 0 : b.material + 1);
      brushTimer = BRUSH_REPEAT;
    }
    const queued = api.takeQueuedEdit();
    if (queued) api.edit(queued.x, queued.y, queued.z, queued.radius, queued.material);
    const blast = api.takeQueuedBlast();
    if (blast) api.beginBlast(blast.x, blast.y, blast.z, blast.radius);
    api.stepBlasts();
    input.endFrame();

    const sw = mat.swatch * 4;
    if (target) renderer.setBrush(target.x, target.y, target.z, radius * VOXEL_SIZE, 1, 0.92, 0.6);
    else renderer.setBrush(0, 0, 0, 0);
    overlay.setBrush(
      `笔刷 半径 ${(radius * VOXEL_SIZE * 100).toFixed(0)} cm　材质 ${mat.name}　准星 ${target ? `${target.kind === 'body' ? `箱子 #${target.slot}` : '体素'} ${target.t.toFixed(1)} m` : '—'}`,
      `rgb(${palette[sw]}, ${palette[sw + 1]}, ${palette[sw + 2]})`,
    );

    api.renderOnce();
    const cpu = performance.now() - t0;

    cpuSmooth += (cpu - cpuSmooth) * 0.05;
    cpuSum += cpu;
    cpuCount++;
    if (cpu > cpuWorst) cpuWorst = cpu;
    frameSum += interval;
    frameCount++;
    if (frameWorst.length < 100000) frameWorst.push(interval);
    intervals[intervalN++ % intervals.length] = interval;
    statsTimer += interval;
    if (showStats && statsTimer > 250) {
      statsTimer = 0;
      const n = Math.min(intervalN, intervals.length);
      let sum = 0;
      for (let i = 0; i < n; i++) sum += intervals[i];
      const sorted = Array.from(intervals.subarray(0, n)).sort((x, y) => y - x);
      const worstN = Math.max(1, Math.round(n / 100));
      let worst = 0;
      for (let i = 0; i < worstN; i++) worst += sorted[i];
      const t = renderer.timer;
      const march = t.smooth('march');
      const bodies = renderer.bodyCount > 0 ? t.smooth('bodies') : 0;
      const shadow = renderer.bodyCount > 0 && renderer.options.bodyShadows ? t.smooth('shadow') : 0;
      const light = renderer.options.direct ? 0 : t.smooth('light');
      const tone = t.smooth('tonemap');
      const o = renderer.options;
      const lines = [
        `帧率 ${(1000 / (sum / n)).toFixed(0)} FPS　帧间隔 ${(sum / n).toFixed(2)} ms　1% 低 ${(1000 / (worst / worstN)).toFixed(0)} FPS`,
        t.available
          ? `GPU ${(march + bodies + shadow + light + tone).toFixed(2)} ms ＝ 光线步进 ${march.toFixed(2)} ＋ 刚体 ${bodies.toFixed(2)} ＋ 刚体阴影 ${shadow.toFixed(2)} ＋ 光照 ${light.toFixed(2)} ＋ 输出 ${tone.toFixed(2)}`
          : 'GPU 计时不可用（缺少 EXT_disjoint_timer_query_webgl2）',
        `CPU ${cpuSmooth.toFixed(2)} ms（每帧脚本耗时）`,
        `分辨率 ${renderer.width}×${renderer.height}　体素 2.5 cm　世界 ${(world.vol.sx * VOXEL_SIZE).toFixed(0)}×${(world.vol.sy * VOXEL_SIZE).toFixed(0)}×${(world.vol.sz * VOXEL_SIZE).toFixed(0)} m`,
        `实心体素 ${(world.stats.solid / 1e6).toFixed(1)} 百万　砖块 ${(bricks / 1e4).toFixed(1)} 万　显存约 ${((renderer.voxelBytes + renderer.targetBytes) / 1048576).toFixed(0)} MB`,
        `阴影 ${o.shadows ? '开' : '关'}　刚体阴影 ${o.bodyShadows ? '开（4 级联 4096²）' : '关'}　遮蔽光线 ${o.aoRays}　LOD ${o.lodPx > 0 ? `${o.lodPx} 像素` : '关'}　太阳 ${env.timeText()}`,
        `位置 ${player.eyeX.toFixed(2)}, ${player.feetY.toFixed(2)}, ${player.eyeZ.toFixed(2)}　${player.fly ? '飞行' : player.grounded ? '着地' : '空中'}`,
      ];
      if (terrain) {
        const ts = terrain.stats();
        lines.push(
          `无限地形 种子 ${terrain.seed}　可视半径 ${(Math.min(7900, ts.loadedR[3]) * VOXEL_SIZE).toFixed(0)} m　已加载列 ${ts.loaded.join(' / ')}　待生成 ${ts.pending + ts.flying}`,
          `图集砖 ${(ts.atlasUsed / 1e4).toFixed(1)} / ${(ts.atlasCapacity / 1e4).toFixed(1)} 万　L0 体素区块 ${ts.chunks}（${((ts.chunks * 32768) / 1048576).toFixed(0)} MB）　每列生成 ${ts.genMs.toFixed(2)} ms`,
        );
      }
      if (physics && physics.isReady && !physics.error) {
        const ps = physics.stats();
        lines.push(
          `物理 ${PHYS_HZ} Hz　每步 ${ps.stepMs.toFixed(2)} ms（近 5 秒最差 ${ps.recentMaxMs.toFixed(2)}）　刚体 ${ps.bodies}（活动 ${ps.awake}）`,
          `碰撞体素 ${(ps.voxels / 1e6).toFixed(2)} 百万（${ps.cells} 块）　救回 ${ps.rescues}　超时 ${ps.late}`,
        );
      } else {
        lines.push(physicsNote || '物理线程启动中…');
      }
      const bs = api.blastStats();
      if (physics && physics.isReady && !physics.error) {
        lines.push(
          `碎片 ${bs.debris} / ${bs.debrisBudget}　石头 ${bs.shots}　${player.grounded && player.supportBody >= 0 ? `站在刚体 #${player.supportBody} 上` : '未站在刚体上'}　正在推 ${physics.pushed} 个`,
        );
      }
      if (bs.last) lines.push(`上次爆炸 ${bs.last.removed} 体素，${bs.last.debris} 碎片，分 ${bs.last.frames} 帧，最贵的一帧 ${bs.last.maxFrameMs.toFixed(2)} ms（历史最慢 ${bs.worstMs.toFixed(2)}）`);
      const wi = api.wireInfo();
      if (wi.on) lines.push(`碰撞线框 开：${wi.lines} 条线，碰撞块 ${wi.cells}（只画 8 m 内的）　橙 = 活动刚体，蓝 = 休眠，绿 = 碰撞块`);
      const es = api.editStats();
      if (es.last) lines.push(`上次编辑 ${es.last.totalMs.toFixed(2)} ms（${es.last.changed} 体素，${es.last.bricks} 砖块）　最慢 ${es.worstMs.toFixed(2)} ms`);
      overlay.setStats(lines);
    }
  };
  window.__engine = api;
  requestAnimationFrame(frame);
}

boot().catch((err: unknown) => {
  console.error(err);
  overlay.setMessage(`启动失败：${err instanceof Error ? err.message : String(err)}`);
});
