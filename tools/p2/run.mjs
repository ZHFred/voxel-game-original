// P2 verification on the real GPU (headless Chrome, refresh-capped). Starts and stops its own server.
//   node tools/p2/run.mjs smoke      load, physics worker ready, console check, screenshot
//   node tools/p2/run.mjs edit       brush: same-frame update, LOD / brick consistency, player, crate wakes up
//   node tools/p2/run.mjs rays       voxel DDA, Rapier body ray, merged pick
//   node tools/p2/run.mjs bodies     1000 crates: fall, pile up, come to rest; step cost; nothing lost
//   node tools/p2/run.mjs input      real mouse / keyboard events through the frame loop
//   node tools/p2/run.mjs shadow     shadows cast by rigid bodies (cascaded shadow map of the bodies only)
//   node tools/p2/run.mjs snap       opens the production build copied to %TEMP%\voxel-game-verify\snap-p2
//   node tools/p2/run.mjs perf       one frame-cost measurement (set P2_RES=2560x1440 for the 1440p run)
// Functional stages run at 1280x720 (P2_RES overrides). Results and images: %TEMP%\voxel-game-verify\p2\.
import { createServer, preview } from 'vite';
import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, OUT_DIR, problems, sleep } from '../lib/browser.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const out = join(OUT_DIR, 'p2');
mkdirSync(out, { recursive: true });
const stages = process.argv.slice(2);
const want = (s) => stages.includes(s) || stages.includes('all');
const PORT = 5198;
const SNAP_PORT = 4190;
const [W, H] = (process.env.P2_RES || '1280x720').split('x').map(Number);
const RES = `res=${W}x${H}`;
const T = 16; // origin of the centre garden tile, metres
const GROUND = 0.4;

function smi() {
  try {
    const [util, mem, power] = execSync('nvidia-smi --query-gpu=utilization.gpu,memory.used,power.draw --format=csv,noheader,nounits')
      .toString()
      .trim()
      .split(',')
      .map((s) => Number(s));
    return { util, memMiB: mem, powerW: power };
  } catch {
    return null;
  }
}

const snapOnly = stages.length === 1 && stages[0] === 'snap';
const server = snapOnly ? null : await createServer({ root, logLevel: 'warn', server: { port: PORT, strictPort: true, host: '127.0.0.1' } });
if (server) await server.listen();
const { browser, page, logs } = await launch({ headless: true, uncapped: false, width: W, height: H });
const requests = [];
page.on('request', (req) => requests.push(req.url()));
const report = existsSync(join(out, 'results.json')) ? JSON.parse(readFileSync(join(out, 'results.json'), 'utf8')) : {};
const save = () => writeFileSync(join(out, 'results.json'), JSON.stringify(report, null, 2));
const r3 = (v) => Math.round(v * 1000) / 1000;

async function open(query, port = PORT) {
  const t0 = Date.now();
  await page.goto(`http://127.0.0.1:${port}/?${query}`, { waitUntil: 'load', timeout: 300000 });
  await page.waitForFunction(() => window.__engine && window.__engine.ready, null, { timeout: 300000 });
  const phys = await page.evaluate(() => (window.__engine.physics ? window.__engine.physics.ready() : null));
  await sleep(600);
  const info = await page.evaluate(() => window.__engine.info());
  info.loadMs = Date.now() - t0;
  info.physicsReady = phys;
  return info;
}

async function shot(name, panels = true) {
  await page.evaluate((p) => window.__engine.setPanels(p), panels);
  await sleep(250);
  await page.screenshot({ path: join(out, `${name}.png`) });
  await page.evaluate(() => window.__engine.setPanels(true));
}

/** Waits until no rigid body is awake (or the timeout passes). Returns seconds waited and the stats. */
async function settle(timeoutMs, minMs = 300) {
  const t0 = Date.now();
  await sleep(minMs);
  let st = await page.evaluate(() => window.__engine.physics.stats());
  while (st.awake > 0 && Date.now() - t0 < timeoutMs) {
    await sleep(100);
    st = await page.evaluate(() => window.__engine.physics.stats());
  }
  return { seconds: (Date.now() - t0) / 1000, stats: st };
}

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${JSON.stringify(detail)}`);
}

try {
  // ------------------------------------------------------------------------------------------
  if (want('smoke')) {
    const info = await open(RES);
    report.smoke = { info };
    console.log('info', JSON.stringify(info));
    check('physics worker ready', info.physics && info.physics.ready && !info.physics.error, info.physics);
    check('shared voxel memory', info.crossOriginIsolated && info.sharedVoxels, { crossOriginIsolated: info.crossOriginIsolated, sharedVoxels: info.sharedVoxels });
    const m = await page.evaluate(() => window.__engine.measure(120));
    report.smoke.measure = m;
    console.log('measure (refresh-capped)', JSON.stringify(m));
    await sleep(2200);
    await shot('spawn');
    report.smoke.console = problems(logs);
    check('console clean (smoke)', problems(logs).length === 0, problems(logs).slice(0, 5));
    save();
  }

  // ------------------------------------------------------------------------------------------
  if (want('edit')) {
    await open(RES);
    const res = {};

    // 1. the frame rendered right after an edit already shows it (no async upload, no extra frame)
    res.sameFrame = await page.evaluate(
      ([T, GROUND, W, H]) => {
        const e = window.__engine;
        const diff = (a, b) => {
          let n = 0;
          for (let i = 0; i < a.length; i += 4) if (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2]) n++;
          return n;
        };
        e.setManual(true);
        e.setEye(T + 3.0, 1.65, T + 4.4, -Math.PI / 2, -0.5);
        const target = [T + 5.0, GROUND, T + 4.4];
        const X = W / 2 - 200;
        const Y = H / 2 - 200;
        const before = e.renderRead(X, Y, 400, 400);
        const again = e.renderRead(X, Y, 400, 400);
        const matBefore = e.voxelAt(target[0], target[1] - 0.05, target[2]);
        const dig = e.edit(target[0], target[1], target[2], 0.3, 0);
        const afterDig = e.renderRead(X, Y, 400, 400);
        const matAfterDig = e.voxelAt(target[0], target[1] - 0.05, target[2]);
        const place = e.edit(target[0], target[1], target[2], 0.2, 1);
        const afterPlace = e.renderRead(X, Y, 400, 400);
        const matAfterPlace = e.voxelAt(target[0], target[1] + 0.1, target[2]);
        e.setManual(false);
        return {
          noiseBetweenIdenticalFrames: diff(before, again),
          pixelsChangedByDig: diff(before, afterDig),
          pixelsChangedByPlace: diff(afterDig, afterPlace),
          matBefore,
          matAfterDig,
          matAfterPlace,
          dig,
          place,
        };
      },
      [T, GROUND, W, H],
    );
    const sf = res.sameFrame;
    check('dig shows in the same frame', sf.noiseBetweenIdenticalFrames === 0 && sf.pixelsChangedByDig > 2000 && sf.matBefore !== 0 && sf.matAfterDig === 0, {
      noise: sf.noiseBetweenIdenticalFrames,
      changedPixels: sf.pixelsChangedByDig,
      material: [sf.matBefore, sf.matAfterDig],
      editMs: r3(sf.dig.totalMs),
      voxels: sf.dig.changed,
    });
    check('place shows in the same frame', sf.pixelsChangedByPlace > 1000 && sf.matAfterPlace !== 0, {
      changedPixels: sf.pixelsChangedByPlace,
      material: sf.matAfterPlace,
      editMs: r3(sf.place.totalMs),
      voxels: sf.place.changed,
    });
    await shot('edit_dig_place', false);

    // 2. many edits, then: incremental LODs == fresh downsample, incremental bricks == full rebuild
    res.consistency = await page.evaluate(
      ([T, GROUND, W, H]) => {
        const e = window.__engine;
        let seed = 99;
        const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
        let voxels = 0;
        for (let i = 0; i < 60; i++) {
          const x = T + 2 + rnd() * 9;
          const z = T + 0.2 + rnd() * 12;
          const y = GROUND + (rnd() - 0.35) * 1.2;
          const r = 0.06 + rnd() * 0.5;
          const s = e.edit(x, y, z, r, i % 3 === 0 ? 1 + Math.floor(rnd() * 9) : 0);
          voxels += s.changed;
        }
        e.edit(T + 10.75, 6.0, T + 11.0, 0.8, 0); // a bite out of the tree crown
        e.edit(T + 8, 9, T + 8, 0.5, 6); // a rock floating in empty air (new chunks, coarse field update)
        const lod = e.lodCheck();
        e.setManual(true);
        const views = [
          [T + 1.5, 2.2, T + 6.0, -1.2, -0.35],
          [T + 8, 13.0, T + 14.0, 0.0, -1.0],
          [T + 4, 9.0, T + 8.0, -Math.PI / 2, 0.0],
        ];
        const diff = (a, b) => {
          let n = 0;
          for (let i = 0; i < a.length; i += 4) if (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2]) n++;
          return n;
        };
        // Now and then the first image of a view after the edits differs from later images of the same
        // view by one 8-bit step in about ten pixels (cause not found; no rebuild needed for it). So each
        // view is rendered twice: the second must match the rebuild exactly, the first within that step.
        const shoot = () =>
          views.map((v) => {
            e.setEye(...v);
            return e.renderRead(0, 0, W, H);
          });
        const loose = (a, b) => {
          let n = 0;
          let worst = 0;
          for (let i = 0; i < a.length; i += 4) {
            const d = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
            if (d > 0) n++;
            if (d > worst) worst = d;
          }
          return [n, worst];
        };
        const firstFrame = shoot();
        const inc = shoot();
        const atlasBefore = e.info().atlas;
        e.rebuildBricks();
        const full = shoot();
        e.setManual(false);
        return {
          edits: 62,
          voxelsChanged: voxels,
          lodMismatch: lod,
          pixelDiffIncrementalVsRebuild: inc.map((b, i) => diff(b, full[i])),
          firstFrameVsRebuild: firstFrame.map((b, i) => loose(b, full[i])),
          atlasBefore,
          stats: e.editStats(),
        };
      },
      [T, GROUND, W, H],
    );
    const cs = res.consistency;
    check('LOD levels match a fresh downsample after 62 edits', cs.lodMismatch.every((v) => v === 0), { mismatchPerLevel: cs.lodMismatch, voxelsChanged: cs.voxelsChanged });
    check('incremental brick updates render identically to a full rebuild', cs.pixelDiffIncrementalVsRebuild.every((v) => v === 0) && cs.firstFrameVsRebuild.every(([n, d]) => n < 100 && d <= 1), {
      pixelDiff: cs.pixelDiffIncrementalVsRebuild,
      firstFrameAtNewPose_pixelsAndMaxStep: cs.firstFrameVsRebuild,
      atlas: cs.atlasBefore,
    });
    await page.evaluate(([T]) => window.__engine.setEye(T + 1.5, 2.2, T + 6.0, -1.2, -0.35), [T]);
    await shot('edit_many', false);

    // 3. player: walks into a freshly dug pit, climbs onto freshly placed voxels, is never buried
    await open(RES);
    res.player = await page.evaluate(
      ([T, GROUND]) => {
        const e = window.__engine;
        const dt = 1 / 120;
        const r3 = (v) => Math.round(v * 1000) / 1000;
        const run = (ticks, inp, each) => {
          let s = e.state();
          let maxOverlap = 0;
          for (let i = 0; i < ticks; i++) {
            s = e.step(dt, inp);
            if (s.overlap > maxOverlap) maxOverlap = s.overlap;
            if (each) each(s);
          }
          return { ...s, maxOverlap };
        };
        const out = {};
        // pit: 0.8 m sphere centred on the paving surface, 2 m ahead (the ground slab is 0.4 m thick,
        // the lowest 5 cm cannot be dug)
        let s0 = e.place(T + 3.0, T + 4.4, -Math.PI / 2);
        const dig = e.edit(T + 5.0, GROUND, T + 4.4, 0.8, 0);
        let minY = 1e9;
        let atMin = 0;
        let s = run(170, { forward: 1 }, (st) => {
          if (st.y < minY) {
            minY = st.y;
            atMin = st.x;
          }
        });
        out.pit = { startY: r3(s0.y), lowestFeetY: r3(minY), atX: r3(atMin), pitFloorY: 0.05, endX: r3(s.x), endY: r3(s.y), maxOverlap: s.maxOverlap, editMs: r3(dig.totalMs), voxels: dig.changed };
        // mound: 0.4 m brick dome on the paving, walk over it
        s0 = e.place(T + 4.5, T + 3.4, -Math.PI / 2);
        const put = e.edit(T + 7.5, GROUND, T + 3.4, 0.4, 1);
        let maxY = -1e9;
        s = run(300, { forward: 1 }, (st) => (maxY = Math.max(maxY, st.y)));
        const top = e.place(T + 7.5, T + 3.4, 0);
        out.mound = { startY: r3(s0.y), highestFeetY: r3(maxY), domeTopY: r3(GROUND + 0.4), endX: r3(s.x), maxOverlap: s.maxOverlap, placedOnTopY: r3(top.y), editMs: r3(put.totalMs), voxels: put.changed };
        // placing a 0.8 m sphere centred on the player's own body must leave the player free
        s0 = e.place(T + 3.0, T + 3.4, -Math.PI / 2);
        const bury = e.edit(s0.x, s0.y + 0.8, s0.z, 0.8, 1);
        const after = e.state();
        s = run(60, { jump: true });
        out.selfPlace = { voxelsPlaced: bury.changed, overlapAfter: after.overlap, canStillJump: r3(s.y) > r3(s0.y) || s.maxOverlap === 0, maxOverlap: s.maxOverlap };
        return out;
      },
      [T, GROUND],
    );
    const pl = res.player;
    check('player walks down into a dug pit', pl.pit.lowestFeetY < GROUND - 0.3 && pl.pit.maxOverlap === 0, pl.pit);
    check('player climbs onto placed voxels', pl.mound.highestFeetY > GROUND + 0.3 && pl.mound.maxOverlap === 0 && pl.mound.placedOnTopY > GROUND + 0.35, pl.mound);
    check('placing around the player does not bury them', pl.selfPlace.voxelsPlaced > 1000 && pl.selfPlace.overlapAfter === 0 && pl.selfPlace.maxOverlap === 0, pl.selfPlace);

    // 4. a sleeping crate starts to fall within 2 physics steps after the ground under it is dug away
    const crate = await page.evaluate(
      ([T, GROUND]) => window.__engine.physics.spawn([{ x: T + 4.0, y: GROUND + 0.125 + 0.03, z: T + 9.0, hx: 0.125, hy: 0.125, hz: 0.125, look: 256 + 35 }])[0],
      [T, GROUND],
    );
    const rest = await settle(15000, 600);
    res.wake = await page.evaluate(
      async ([slot, T, GROUND]) => {
        const e = window.__engine;
        const p = e.physics;
        const y0 = p.bodyState(slot).y;
        p.pause(true);
        await new Promise((r) => setTimeout(r, 60));
        const stepBefore = p.stats().step;
        const dig = e.edit(T + 4.0, GROUND, T + 9.0, 0.3, 0);
        const s1 = await p.step(1);
        const y1 = p.bodyState(slot).y;
        const s2 = await p.step(1);
        const y2 = p.bodyState(slot).y;
        p.pause(false);
        await new Promise((r) => setTimeout(r, 1500));
        const y3 = p.bodyState(slot).y;
        return { restY: y0, afterStep1: y1, afterStep2: y2, dropAfter2StepsMm: (y0 - y2) * 1000, after1500ms: y3, steps: [stepBefore, s1, s2], removedCollidable: dig.removed };
      },
      [crate, T, GROUND],
    );
    res.wake.settleSeconds = rest.seconds;
    res.wake.asleepBefore = rest.stats.awake === 0;
    check('crate on dug ground falls within 2 physics steps', res.wake.asleepBefore && res.wake.dropAfter2StepsMm > 0.5 && res.wake.after1500ms < res.wake.restY - 0.2, {
      asleepBefore: res.wake.asleepBefore,
      restY: r3(res.wake.restY),
      dropAfter1StepMm: r3((res.wake.restY - res.wake.afterStep1) * 1000),
      dropAfter2StepsMm: r3(res.wake.dropAfter2StepsMm),
      yAfter1500ms: r3(res.wake.after1500ms),
      steps: res.wake.steps,
    });

    // 5. placing on top of a resting crate leaves the crate's volume free
    const crate2 = await page.evaluate(
      ([T, GROUND]) => window.__engine.physics.spawn([{ x: T + 6.0, y: GROUND + 0.175 + 0.03, z: T + 4.6, hx: 0.175, hy: 0.175, hz: 0.175, look: 256 + 35, qy: Math.sin(0.3), qw: Math.cos(0.3) }])[0],
      [T, GROUND],
    );
    await settle(15000, 600);
    await sleep(200);
    res.bodyKeepOut = await page.evaluate(
      async ([slot]) => {
        const e = window.__engine;
        const b0 = e.physics.bodyState(slot);
        // sample the crate's own box (in its rotated frame) before and after placing a sphere over it;
        // grass blades that already poke into the crate (they do not collide) are not the brush's doing
        const c = 1 - 2 * b0.qy * b0.qy;
        const s = 2 * b0.qy * b0.qw;
        const sample = () => {
          const out = [];
          for (let i = -6; i <= 6; i++) {
            for (let j = -6; j <= 6; j++) {
              for (let k = -6; k <= 6; k++) {
                const lx = (i / 6) * 0.17;
                const ly = (j / 6) * 0.17;
                const lz = (k / 6) * 0.17;
                out.push(e.voxelAt(b0.x + c * lx + s * lz, b0.y + ly, b0.z - s * lx + c * lz));
              }
            }
          }
          return out;
        };
        const before = sample();
        const put = e.edit(b0.x, b0.y, b0.z, 0.45, 1);
        const after = sample();
        let changed = 0;
        for (let i = 0; i < before.length; i++) if (before[i] !== after[i]) changed++;
        // just outside the crate the brush did place voxels
        const outside = e.voxelAt(b0.x, b0.y + 0.175 + 0.06, b0.z);
        await new Promise((r) => setTimeout(r, 700));
        const b1 = e.physics.bodyState(slot);
        return {
          voxelsPlaced: put.changed,
          samplesInsideCrate: before.length,
          preExistingFoliageSamples: before.filter((m) => m !== 0).length,
          solidSamplesInsideCrate: changed,
          materialJustAboveCrate: outside,
          movedMm: Math.hypot(b1.x - b0.x, b1.y - b0.y, b1.z - b0.z) * 1000,
          rescues: e.physics.stats().rescues,
        };
      },
      [crate2],
    );
    check('placing over a crate leaves the crate free', res.bodyKeepOut.voxelsPlaced > 5000 && res.bodyKeepOut.solidSamplesInsideCrate === 0 && res.bodyKeepOut.materialJustAboveCrate !== 0 && res.bodyKeepOut.movedMm < 20, res.bodyKeepOut);
    await page.evaluate(([T]) => window.__engine.setEye(T + 4.6, 1.3, T + 5.6, -0.75, -0.45), [T]);
    await shot('edit_crate_keepout', false);

    // 6. frame pacing while editing every displayed frame
    const editList = (n, radius) => {
      const list = [];
      for (let i = 0; i < n; i++) list.push({ x: T + 2.5 + (i % 12) * 0.5, y: GROUND + (i % 2 === 0 ? 0 : 0.1), z: T + 10.5 + Math.floor(i / 12) * 0.6, radius, material: i % 2 === 0 ? 0 : 1 + (i % 7) });
      return list;
    };
    await page.evaluate(([T]) => window.__engine.setEye(T + 5.5, 2.6, T + 8.2, Math.PI, -0.6), [T]);
    await sleep(500);
    res.pacing = {};
    for (const [name, radius, n] of [
      ['r15cm', 0.15, 60],
      ['r30cm', 0.3, 60],
      ['r60cm', 0.6, 48],
      ['r80cm', 0.8, 36],
    ]) {
      res.pacing[name] = await page.evaluate((list) => window.__engine.editRun(list), editList(n, radius));
      console.log('edit pacing', name, JSON.stringify(res.pacing[name]));
    }
    const worstFrame = Math.max(...Object.values(res.pacing).map((p) => p.maxFrameMs));
    check('no frame above 16.7 ms while editing every frame', worstFrame <= 16.7, Object.fromEntries(Object.entries(res.pacing).map(([k, p]) => [k, { maxFrameMs: r3(p.maxFrameMs), maxEditMs: r3(p.maxEditMs), meanEditMs: r3(p.meanEditMs), over16: p.over16 }])));
    await shot('edit_pacing', true);
    res.physicsAfter = await page.evaluate(() => window.__engine.physics.stats());
    res.console = problems(logs);
    check('console clean (edit)', problems(logs).length === 0, problems(logs).slice(0, 5));
    report.edit = res;
    save();
  }

  // ------------------------------------------------------------------------------------------
  if (want('rays')) {
    await open(RES);
    const res = {};
    res.voxel = await page.evaluate(
      ([T]) => {
        const e = window.__engine;
        const down = e.pickVoxel(T + 3.0, 1.65, T + 4.4, 0, -1, 0, 20);
        // toward the brick wall, above the flowers of the border (the wall face is at z = 0.225 m, ivy on it up to 5 cm thick)
        const wall = e.pickVoxel(T + 5.0, 2.5, T + 1.5, 0, 0, -1, 20);
        const sky = e.pickVoxel(T + 3.0, 1.65, T + 4.4, 0, 1, 0, 20);
        const short = e.pickVoxel(T + 3.0, 1.65, T + 4.4, 0, -1, 0, 1.0);
        return { down, wall, sky, short };
      },
      [T],
    );
    const v = res.voxel;
    check(
      'voxel DDA ray',
      v.down && Math.abs(v.down.t - 1.25) < 0.001 && v.down.ny === 1 && v.down.material !== 0 && v.wall && v.wall.nz === 1 && v.wall.t > 1.2 && v.wall.t < 1.3 && v.sky === null && v.short === null,
      { down: v.down && { t: r3(v.down.t), n: [v.down.nx, v.down.ny, v.down.nz], material: v.down.material, voxel: [v.down.vx, v.down.vy, v.down.vz] }, wall: v.wall && { t: r3(v.wall.t), n: [v.wall.nx, v.wall.ny, v.wall.nz], material: v.wall.material }, sky: v.sky, beyondReach: v.short },
    );

    const slot = await page.evaluate(
      ([T, GROUND]) => window.__engine.physics.spawn([{ x: T + 4.0, y: GROUND + 0.175 + 0.02, z: T + 4.4, hx: 0.175, hy: 0.175, hz: 0.175, look: 256 + 35 }])[0],
      [T, GROUND],
    );
    await settle(15000, 600);
    res.body = await page.evaluate(
      async ([slot, T]) => {
        const e = window.__engine;
        const b = e.physics.bodyState(slot);
        const top = await e.pickBody(b.x, 1.65, b.z, 0, -1, 0, 20);
        const side = await e.pickBody(b.x - 2, b.y, b.z, 1, 0, 0, 20);
        const miss = await e.pickBody(b.x + 1, 1.65, b.z, 0, -1, 0, 20);
        // merged: over the crate the body wins, beside it the ground does, through a wall the wall does
        const mTop = await e.pick(b.x, 1.65, b.z, 0, -1, 0, 20);
        const mBeside = await e.pick(b.x + 1, 1.65, b.z, 0, -1, 0, 20);
        const mBehindWall = await e.pick(b.x, b.y, T - 2, 0, 0, 1, 20);
        const groundUnder = e.pickVoxel(b.x, 1.65, b.z, 0, -1, 0, 20);
        // the per-frame crosshair path: look at the crate from 2 m away and wait a few frames
        e.setEye(b.x - 2, b.y + 0.05, b.z, -Math.PI / 2, 0);
        await new Promise((r) => setTimeout(r, 300));
        const cross = e.pickCrosshair();
        return { body: b, top, side, miss, mTop, mBeside, mBehindWall, groundUnder, cross };
      },
      [slot, T],
    );
    const b = res.body;
    check(
      'Rapier body ray',
      b.top && b.top.slot === slot && Math.abs(b.top.t - (1.65 - (b.body.y + 0.175))) < 0.005 && b.top.ny > 0.99 && b.side && b.side.slot === slot && Math.abs(b.side.t - (2 - 0.175)) < 0.005 && b.side.nx < -0.99 && b.miss === null,
      { slot, top: b.top && { t: r3(b.top.t), slot: b.top.slot, ny: r3(b.top.ny) }, expectedTopT: r3(1.65 - (b.body.y + 0.175)), side: b.side && { t: r3(b.side.t), nx: r3(b.side.nx) }, miss: b.miss },
    );
    check(
      'merged pick takes the nearest hit',
      b.mTop && b.mTop.kind === 'body' && b.mTop.slot === slot && b.groundUnder && b.groundUnder.t > b.mTop.t && b.mBeside && b.mBeside.kind === 'voxel' && b.mBehindWall && b.mBehindWall.kind === 'voxel' && b.cross && b.cross.kind === 'body' && b.cross.slot === slot,
      {
        overCrate: b.mTop && { kind: b.mTop.kind, t: r3(b.mTop.t) },
        groundUnderCrateT: b.groundUnder && r3(b.groundUnder.t),
        beside: b.mBeside && { kind: b.mBeside.kind, t: r3(b.mBeside.t) },
        crateBehindWall: b.mBehindWall && { kind: b.mBehindWall.kind, t: r3(b.mBehindWall.t) },
        crosshair: b.cross && { kind: b.cross.kind, slot: b.cross.slot, t: r3(b.cross.t) },
      },
    );
    await shot('rays_crosshair', true);
    res.console = problems(logs);
    check('console clean (rays)', problems(logs).length === 0, problems(logs).slice(0, 5));
    report.rays = res;
    save();
  }

  // ------------------------------------------------------------------------------------------
  if (want('velocity')) {
    // The velocity buffer (uv per frame) that temporal anti-aliasing will read: the marched world under
    // camera motion, and a rigid body that moved between two frames.
    await open(RES);
    const res = await page.evaluate(
      async ([T, W, H]) => {
        const e = window.__engine;
        const p = e.physics;
        const tan = Math.tan((60 * Math.PI) / 360);
        const centre = () => {
          e.setOption('debug', 4);
          const b = e.renderRead(W / 2 - 1, H / 2 - 1, 2, 2);
          e.setOption('debug', 0);
          return { vx: (b[0] / 255 - 0.5) / 32, vy: (b[1] / 255 - 0.5) / 32, surface: b[2] };
        };
        e.setManual(true);
        // world: walk forward while looking 0.5 rad down at the paving
        e.place(T + 3.0, T + 4.4, -Math.PI / 2, -0.5);
        for (let i = 0; i < 30; i++) e.step(1 / 120, { forward: 1 });
        e.renderOnce();
        const s0 = e.state();
        e.step(1 / 120, { forward: 1 });
        const s1 = e.state();
        const hit = e.pickCrosshair();
        const world = centre();
        const delta = s1.x - s0.x;
        const worldExpected = (-0.5 * (delta * Math.sin(0.5))) / ((hit.t + delta * Math.cos(0.5)) * tan);
        const still = (e.renderOnce(), centre());

        // body: a crate in front of a resting camera, moved by 6 paused physics steps between two frames
        p.pause(true);
        e.setEye(T + 3.0, 1.65, T + 4.4, -Math.PI / 2, 0);
        const slot = p.spawn([{ x: T + 6.0, y: 1.65, z: T + 4.4, hx: 0.125, hy: 0.125, hz: 0.125, look: 256 + 35 }])[0];
        await new Promise((r) => setTimeout(r, 150));
        e.renderOnce();
        const b0 = p.bodyState(slot);
        const bodyStill = (e.renderOnce(), centre());
        await p.step(6);
        await new Promise((r) => setTimeout(r, 80));
        const b1 = p.bodyState(slot);
        const body = centre();
        const bodyExpected = (0.5 * (b1.y - b0.y)) / ((3.0 - 0.125) * tan);
        const bodyNext = (e.renderOnce(), centre());
        p.pause(false);
        e.setManual(false);
        return { world, worldExpected, cameraStepMetres: delta, hitDistance: hit.t, worldStill: still, bodyStill, body, bodyExpected, bodyDropMetres: b0.y - b1.y, bodyNext };
      },
      [T, W, H],
    );
    const tol = 1.5 / 255 / 32;
    check('velocity buffer: marched world under camera motion', Math.abs(res.world.vy - res.worldExpected) < tol && Math.abs(res.world.vx) < tol && Math.abs(res.worldStill.vy) < tol && res.world.surface === 255, {
      measured: [res.world.vx, res.world.vy],
      expectedVy: res.worldExpected,
      cameraStepMetres: r3(res.cameraStepMetres),
      hitDistance: r3(res.hitDistance),
      afterStopping: [res.worldStill.vx, res.worldStill.vy],
      toleranceUv: tol,
    });
    check('velocity buffer: rigid body that moved between two frames', Math.abs(res.body.vy - res.bodyExpected) < tol && Math.abs(res.body.vx) < tol && Math.abs(res.bodyStill.vy) < tol && Math.abs(res.bodyNext.vy) < tol && res.body.surface === 255, {
      measured: [res.body.vx, res.body.vy],
      expectedVy: res.bodyExpected,
      bodyDropMetres: r3(res.bodyDropMetres),
      beforeMoving: [res.bodyStill.vx, res.bodyStill.vy],
      frameAfter: [res.bodyNext.vx, res.bodyNext.vy],
    });
    res.console = problems(logs);
    check('console clean (velocity)', problems(logs).length === 0, problems(logs).slice(0, 5));
    report.velocity = res;
    save();
  }

  // ------------------------------------------------------------------------------------------
  if (want('bodies')) {
    await open(RES);
    const res = { smiBefore: smi() };
    await page.evaluate(([T]) => window.__engine.setEye(T + 0.6, 3.4, T + 5.2, -2.25, -0.3), [T]);
    await sleep(400);
    res.idleFrame = await page.evaluate(() => window.__engine.measure(120));
    res.statsBeforeSpawn = await page.evaluate(() => window.__engine.physics.stats());
    const n = await page.evaluate(
      ([T, GROUND]) => {
        const e = window.__engine;
        e.physics.resetStats();
        return e.spawnCrates(1000, T + 5.5, GROUND + 0.8, T + 10.0).length;
      },
      [T, GROUND],
    );
    res.spawned = n;
    const t0 = Date.now();
    await sleep(900);
    await shot('bodies_falling', true);
    res.fallingFrame = await page.evaluate(() => window.__engine.measure(240));
    res.fallingStats = await page.evaluate(() => window.__engine.physics.stats());
    console.log('while falling', JSON.stringify({ frame: res.fallingFrame, stats: res.fallingStats }));
    const timeline = [];
    let st = res.fallingStats;
    while (st.awake > 0 && Date.now() - t0 < 90000) {
      await sleep(500);
      st = await page.evaluate(() => window.__engine.physics.stats());
      timeline.push([r3((Date.now() - t0) / 1000), st.awake, r3(st.stepMs)]);
    }
    res.timeline = timeline.filter((_, i) => i % 4 === 0);
    res.restSeconds = (Date.now() - t0) / 1000;
    res.finalStats = st;
    res.census = await page.evaluate(() => window.__engine.physics.census(0.04));
    res.restFrame = await page.evaluate(() => window.__engine.measure(240));
    res.smiAfter = smi();
    console.log('at rest', JSON.stringify({ seconds: res.restSeconds, stats: res.finalStats, census: res.census, frame: res.restFrame }));
    await shot('bodies_rest', true);
    await page.evaluate(([T]) => window.__engine.setEye(T + 8.6, 2.9, T + 6.6, 2.4, -0.39), [T]);
    await sleep(300);
    await shot('bodies_close', false);
    check('1000 crates: all simulated, none lost', res.spawned === 1000 && res.census.live === 1000 && res.census.below === 0 && res.finalStats.bodies === 1000, {
      spawned: res.spawned,
      live: res.census.live,
      belowFloor: res.census.below,
      lowestCentreY: r3(res.census.minY),
      highestCentreY: r3(res.census.maxY),
      rescues: res.finalStats.rescues,
    });
    check('1000 crates come to rest', res.finalStats.awake === 0, { awake: res.finalStats.awake, seconds: r3(res.restSeconds) });
    // real time needs the mean step well under the 8.33 ms period; single steps may exceed it
    check('physics keeps real time (mean step under half the step period)', res.finalStats.statMeanMs < 4.17, {
      steps: res.finalStats.statSteps,
      meanMs: r3(res.finalStats.statMeanMs),
      worstMs: r3(res.finalStats.statMaxMs),
      stepsOver8_33ms: res.finalStats.over,
      timeSlips: res.finalStats.late,
      outsideRapierMeanMs: r3(res.finalStats.outsideRapierMeanMs),
      spawnCommandMs: r3(res.finalStats.spawnMaxMs),
      cellBuildWorstStepMs: r3(res.finalStats.cellMaxMs),
      cellBuildTotalMs: r3(res.finalStats.cellSumMs),
      collisionVoxels: res.finalStats.voxels,
      cells: res.finalStats.cells,
      startupWorstStepMs: r3(res.statsBeforeSpawn.statMaxMs),
    });
    check('frame pacing with 1000 crates', res.fallingFrame.maxFrameMs <= 16.7, {
      falling: { fps: r3(res.fallingFrame.fps), low1: r3(res.fallingFrame.low1Fps), maxFrameMs: r3(res.fallingFrame.maxFrameMs), cpuMs: r3(res.fallingFrame.cpuMs), maxCpuMs: r3(res.fallingFrame.maxCpuMs), gpuMs: r3(res.fallingFrame.gpuMs), passes: res.fallingFrame.passes },
      rest: { fps: r3(res.restFrame.fps), low1: r3(res.restFrame.low1Fps), maxFrameMs: r3(res.restFrame.maxFrameMs), cpuMs: r3(res.restFrame.cpuMs), gpuMs: r3(res.restFrame.gpuMs), passes: res.restFrame.passes },
      idleBefore: { gpuMs: r3(res.idleFrame.gpuMs), cpuMs: r3(res.idleFrame.cpuMs) },
    });
    // the crates are really drawn: the image changes when they are removed
    res.visible = await page.evaluate(
      async ([W, H]) => {
        const e = window.__engine;
        e.setManual(true);
        const a = e.renderRead(0, 0, W, H);
        e.physics.clear();
        await new Promise((r) => setTimeout(r, 200));
        const b = e.renderRead(0, 0, W, H);
        e.setManual(false);
        let n = 0;
        for (let i = 0; i < a.length; i += 4) if (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2]) n++;
        return { pixelsCoveredByCrates: n, share: n / (W * H), bodiesAfterClear: e.physics.stats().bodies };
      },
      [W, H],
    );
    check('crates are drawn and can be cleared', res.visible.share > 0.03 && res.visible.bodiesAfterClear === 0, res.visible);
    res.console = problems(logs);
    check('console clean (bodies)', problems(logs).length === 0, problems(logs).slice(0, 5));
    report.bodies = res;
    save();
  }

  // ------------------------------------------------------------------------------------------
  if (want('input')) {
    // Real mouse / keyboard events through the live frame loop.
    await open(RES);
    const res = {};
    const es = () => page.evaluate(() => ({ edits: window.__engine.editStats(), brush: { ...window.__engine.brush }, bodies: window.__engine.physics.stats().bodies }));
    await page.evaluate(() => {
      const e = window.__engine;
      e.place(e.world.spawn.x, e.world.spawn.z, e.world.spawn.yaw, -0.45);
    });
    await sleep(300);
    const cx = W / 2;
    const cy = H / 2;
    await page.mouse.move(cx, cy);
    await page.mouse.click(cx, cy); // the click that captures the mouse
    await sleep(300);
    res.pointerLocked = await page.evaluate(() => document.pointerLockElement !== null);
    const a = await es();
    const aim = await page.evaluate(() => {
      const p = window.__engine.pickCrosshair();
      return p && { kind: p.kind, t: p.t, voxel: [p.vx, p.vy, p.vz], material: p.material };
    });
    await page.mouse.down({ button: 'left' });
    await sleep(450);
    await page.mouse.up({ button: 'left' });
    await sleep(150);
    const b = await es();
    const aimAfter = await page.evaluate((v) => window.__engine.voxelAt((v[0] + 0.5) * 0.025, (v[1] + 0.5) * 0.025, (v[2] + 0.5) * 0.025), aim.voxel);
    await page.keyboard.press('KeyE');
    await page.mouse.wheel(0, -100);
    await sleep(150);
    await page.mouse.down({ button: 'right' });
    await sleep(120);
    await page.mouse.up({ button: 'right' });
    await sleep(150);
    const c = await es();
    await page.keyboard.press('KeyB');
    await sleep(1500);
    const d = await es();
    await shot('input_crates', true);
    await page.keyboard.press('KeyK');
    await sleep(400);
    const f = await es();
    res.steps = { afterLock: a, afterDigHold: b, afterPlace: c, afterB: d, afterK: f };
    check('left mouse button digs (held = repeated strokes)', b.edits.count - a.edits.count >= 3 && aim.material !== 0 && aimAfter === 0, {
      strokes: b.edits.count - a.edits.count,
      aimedAt: aim,
      materialThereAfter: aimAfter,
      pointerLocked: res.pointerLocked,
    });
    check('E / wheel change the brush, right button places', c.brush.material === a.brush.material + 1 && c.brush.radius === a.brush.radius + 1 && c.edits.count > b.edits.count && c.edits.last.added > 0, { brush: c.brush, last: c.edits.last });
    check('B spawns crates, K clears them', d.bodies === 40 && f.bodies === 0, { afterB: d.bodies, afterK: f.bodies });
    await page.keyboard.press('Escape');
    res.console = problems(logs);
    check('console clean (input)', problems(logs).length === 0, problems(logs).slice(0, 5));
    report.input = res;
    save();
  }

  // ------------------------------------------------------------------------------------------
  if (want('blast')) {
    // Explosion API: voxels gone, bodies pushed, debris; frame cost through the live frame loop.
    await open(RES);
    const res = {};
    await page.evaluate(([T, GROUND]) => {
      const e = window.__engine;
      e.place(T + 5.0, T + 3.4, 0, -0.15);
      e.spawnCrates(36, T + 5.0, GROUND + 0.3, T + 1.25);
    }, [T, GROUND]);
    res.settle = (await settle(15000, 1500)).seconds;
    const before = await page.evaluate(() => {
      const e = window.__engine;
      const aim = e.pickCrosshair();
      const solid = (c, r) => {
        let n = 0;
        const k = 40;
        for (let y = Math.floor((c.y - r) * k); y <= (c.y + r) * k; y++)
          for (let z = Math.floor((c.z - r) * k); z <= (c.z + r) * k; z++)
            for (let x = Math.floor((c.x - r) * k); x <= (c.x + r) * k; x++) {
              const dx = (x + 0.5) / k - c.x;
              const dy = (y + 0.5) / k - c.y;
              const dz = (z + 0.5) / k - c.z;
              if (dx * dx + dy * dy + dz * dz < r * r && y >= 2 && e.voxelAt((x + 0.5) / k, (y + 0.5) / k, (z + 0.5) / k) !== 0) n++;
            }
        return n;
      };
      window.__solid = solid;
      const crates = [];
      for (let s = 0; s < 36; s++) crates.push(e.physics.bodyState(s));
      e.physics.resetStats();
      return { aim: { kind: aim.kind, x: aim.x, y: aim.y, z: aim.z, t: aim.t, material: aim.material }, solid: solid(aim, 0.9), crates };
    });
    await shot('blast_before', true);
    const measuring = page.evaluate(() => window.__engine.measure(150));
    await sleep(500);
    await page.keyboard.press('KeyX');
    await sleep(220);
    await page.screenshot({ path: join(out, 'blast_flying.png') });
    res.frame = await measuring;
    const after = await page.evaluate((aim) => {
      const e = window.__engine;
      const crates = [];
      for (let s = 0; s < 36; s++) crates.push(e.physics.bodyState(s));
      return { solid: window.__solid(aim, 0.9), crates, blast: e.blastStats(), physics: e.physics.stats() };
    }, before.aim);
    const moved = before.crates.map((b, i) => (b && after.crates[i] ? Math.hypot(after.crates[i].x - b.x, after.crates[i].y - b.y, after.crates[i].z - b.z) : -1));
    res.settleAfter = (await settle(20000, 1000)).seconds;
    res.census = await page.evaluate(() => window.__engine.physics.census(0.04));
    res.physicsAfter = await page.evaluate(() => window.__engine.physics.stats());
    await shot('blast_after', true);
    res.before = { aim: before.aim, solidVoxelsInRadius: before.solid };
    res.after = { solidVoxelsInRadius: after.solid, blast: after.blast };
    res.cratesMoved = { over10cm: moved.filter((d) => d > 0.1).length, max: Math.max(...moved) };
    check('explosion removes the voxels within its radius', before.solid > 5000 && after.solid === 0 && after.blast.last.removed > 5000, {
      aim: { kind: before.aim.kind, material: before.aim.material, distance: r3(before.aim.t) },
      solidBefore: before.solid,
      solidAfter: after.solid,
      removed: after.blast.last.removed,
    });
    check('explosion pushes rigid bodies away', res.cratesMoved.over10cm >= 5, { cratesMovedOver10cm: res.cratesMoved.over10cm, of: 36, maxMetres: r3(res.cratesMoved.max), after: '0.7 s' });
    check('explosion throws debris (rigid bodies made of the destroyed materials)', after.blast.last.debris >= 20 && after.blast.debris === after.blast.last.debris, { debris: after.blast.last.debris, liveDebris: after.blast.debris });
    check('explosion: no frame over 16.7 ms, nothing lost', res.frame.maxFrameMs < 16.7 && res.census.below === 0, {
      maxFrameMs: r3(res.frame.maxFrameMs),
      maxCpuMs: r3(res.frame.maxCpuMs),
      blastFrames: after.blast.last.frames,
      blastMainThreadTotalMs: r3(after.blast.last.totalMs),
      blastWorstFrameShareMs: r3(after.blast.last.maxFrameMs),
      physicsWorstStepMs: r3(res.physicsAfter.statMaxMs),
      physicsMeanStepMs: r3(res.physicsAfter.statMeanMs),
      workerEditMaxMs: r3(res.physicsAfter.editMaxMs),
      stepsOverPeriod: res.physicsAfter.over,
      belowFloor: res.census.below,
      rescues: res.physicsAfter.rescues,
    });

    // many explosions in a row along the wall: frame times, and the debris budget recycles the oldest
    await page.evaluate(() => window.__engine.physics.resetStats());
    const run = page.evaluate(() => window.__engine.measure(420));
    await sleep(400);
    for (let i = 0; i < 20; i++) {
      await page.evaluate(([T, i]) => window.__engine.queueBlasts([{ x: T + 0.8 + i * 0.45, y: 1.2 + (i % 3) * 0.5, z: T + 0.12, radius: 0.7 }]), [T, i]);
      await sleep(120);
    }
    res.series = await run;
    res.seriesStats = await page.evaluate(() => ({ blast: window.__engine.blastStats(), physics: window.__engine.physics.stats(), census: window.__engine.physics.census(0.04) }));
    console.log('series physics', JSON.stringify(res.seriesStats.physics));
    await shot('blast_series', true);
    check('20 explosions in 2.4 s: no frame over 16.7 ms, debris stays inside its budget', res.series.maxFrameMs < 16.7 && res.seriesStats.blast.debris <= res.seriesStats.blast.debrisBudget && res.seriesStats.blast.count >= 21 && res.seriesStats.census.below === 0, {
      maxFrameMs: r3(res.series.maxFrameMs),
      maxCpuMs: r3(res.series.maxCpuMs),
      fps: r3(res.series.fps),
      worstBlastMs: r3(res.seriesStats.blast.worstMs),
      debris: res.seriesStats.blast.debris,
      budget: res.seriesStats.blast.debrisBudget,
      bodies: res.seriesStats.physics.bodies,
      physicsWorstStepMs: r3(res.seriesStats.physics.statMaxMs),
      physicsMeanStepMs: r3(res.seriesStats.physics.statMeanMs),
      stepsOverPeriod: res.seriesStats.physics.over,
      slips: res.seriesStats.physics.late,
      workerEditMaxMs: r3(res.seriesStats.physics.editMaxMs),
      belowFloor: res.seriesStats.census.below,
      rescues: res.seriesStats.physics.rescues,
    });
    res.console = problems(logs);
    check('console clean (blast)', res.console.length === 0, res.console.slice(0, 5));
    report.blast = res;
    save();
  }

  // ------------------------------------------------------------------------------------------
  if (want('sizes')) {
    // Physics cost per body by size: 500 boxes dropped on the paving and on the lawn (not a pass / fail check).
    await open(RES);
    const res = {};
    for (const [name, half, onLawn] of [
      ['crates 25 cm on paving', 0.125, false],
      ['chunks 7.5 cm on paving', 0.0375, false],
      ['chunks 7.5 cm on lawn', 0.0375, true],
      ['chunks 5 cm on paving', 0.025, false],
    ]) {
      await page.evaluate(
        ([T, GROUND, half, onLawn]) => {
          const e = window.__engine;
          e.physics.clear();
          const specs = [];
          for (let i = 0; i < 500; i++) {
            const a = i % 25;
            const b = Math.floor(i / 25) % 20;
            specs.push({ x: T + 2.5 + a * 0.3, y: GROUND + 0.6 + (i % 7) * 0.12, z: T + (onLawn ? 8.5 : 3.0) + b * 0.14, hx: half, hy: half * 0.7, hz: half * 0.8, look: 39, wx: (i % 5) - 2, wy: 3, wz: (i % 3) - 1, vy: 2, density: 1500 });
          }
          e.physics.spawn(specs);
        },
        [T, GROUND, half, onLawn],
      );
      await sleep(250);
      await page.evaluate(() => window.__engine.physics.resetStats());
      await sleep(1500);
      const s = await page.evaluate(() => window.__engine.physics.stats());
      res[name] = { awake: s.awake, meanStepMs: r3(s.statMeanMs), worstStepMs: r3(s.statMaxMs), outsideRapierMs: r3(s.outsideRapierMeanMs), cells: s.cells, voxels: s.voxels };
      console.log(name.padEnd(26), JSON.stringify(res[name]));
    }
    report.sizes = res;
    save();
  }

  // ------------------------------------------------------------------------------------------
  if (want('throw')) {
    // Thrown stones: stopped by the wall, land, knock crates apart.
    await open(RES);
    const res = {};
    const track = (slot, ms) =>
      page.evaluate(
        async ([slot, ms]) => {
          const e = window.__engine;
          let minZ = Infinity;
          let maxSpeed = 0;
          let last = null;
          const t0 = performance.now();
          while (performance.now() - t0 < ms) {
            await new Promise((r) => requestAnimationFrame(r));
            const b = e.physics.bodyState(slot);
            if (!b) continue;
            if (last) maxSpeed = Math.max(maxSpeed, Math.hypot(b.x - last.x, b.y - last.y, b.z - last.z));
            last = b;
            if (b.z < minZ) minZ = b.z;
          }
          return { minZ, end: last, asleep: e.physics.asleep(slot) };
        },
        [slot, ms],
      );
    // 1) at the wall, 4.2 m away
    await page.evaluate(([T]) => window.__engine.place(T + 3.0, T + 4.4, 0, 0.02), [T]);
    await sleep(300);
    await page.keyboard.press('KeyG');
    await sleep(40);
    const s1 = await page.evaluate(() => window.__engine.blastStats().shots);
    const slot1 = await page.evaluate(() => {
      const e = window.__engine;
      for (let s = 0; s < 8; s++) if (e.physics.bodyState(s)) return s;
      return -1;
    });
    res.wall = await track(slot1, 3500);
    await shot('throw_wall', true);
    const wallFace = T + 0.225;
    check('thrown stone is stopped by the wall and comes to rest on the ground', s1 === 1 && res.wall.minZ > wallFace + 0.075 - 0.02 && res.wall.end.y > GROUND && res.wall.end.y < GROUND + 0.2 && res.wall.asleep, {
      shots: s1,
      closestToWallCentreZ: r3(res.wall.minZ - T),
      wallFaceZ: 0.225,
      stoneHalf: 0.075,
      endHeightAboveGround: r3(res.wall.end.y - GROUND),
      asleep: res.wall.asleep,
    });

    // 2) into a stack of crates
    await page.keyboard.press('KeyK');
    await sleep(200);
    await page.evaluate(([T, GROUND]) => {
      const e = window.__engine;
      e.place(T + 3.0, T + 4.4, -Math.PI / 2, -0.3);
      e.spawnCrates(48, T + 6.4, GROUND + 0.02, T + 4.4);
    }, [T, GROUND]);
    res.settle = (await settle(15000, 1500)).seconds;
    const b0 = await page.evaluate(() => {
      const e = window.__engine;
      const out = [];
      for (let s = 0; s < 48; s++) out.push(e.physics.bodyState(s));
      return out;
    });
    await page.keyboard.press('KeyG');
    await sleep(350);
    await page.screenshot({ path: join(out, 'throw_hit.png') });
    await sleep(900);
    const b1 = await page.evaluate(() => {
      const e = window.__engine;
      const out = [];
      for (let s = 0; s < 48; s++) out.push(e.physics.bodyState(s));
      return out;
    });
    const moved = b0.map((b, i) => (b && b1[i] ? Math.hypot(b1[i].x - b.x, b1[i].y - b.y, b1[i].z - b.z) : -1));
    res.crates = { movedOver5cm: moved.filter((d) => d > 0.05).length, max: Math.max(...moved) };
    res.settleAfter = (await settle(20000, 500)).seconds;
    res.census = await page.evaluate(() => window.__engine.physics.census(0.04));
    res.physics = await page.evaluate(() => window.__engine.physics.stats());
    await shot('throw_crates', true);
    check('thrown stone knocks crates apart', res.crates.movedOver5cm >= 3 && res.census.below === 0, { cratesMovedOver5cm: res.crates.movedOver5cm, of: 48, maxMetres: r3(res.crates.max), belowFloor: res.census.below, rescues: res.physics.rescues });
    res.console = problems(logs);
    check('console clean (throw)', res.console.length === 0, res.console.slice(0, 5));
    report.throw = res;
    save();
  }

  // ------------------------------------------------------------------------------------------
  if (want('actor')) {
    // The player among rigid bodies, driven by real key presses through the live frame loop.
    await open(RES);
    const res = {};
    const st = () => page.evaluate(() => window.__engine.state());
    const body = (slot) => page.evaluate((s) => window.__engine.physics.bodyState(s), slot);

    // a) stand on a crate: dropped from fly mode onto a 60 cm crate
    const big = await page.evaluate(([T, GROUND]) => window.__engine.spawnBox(T + 5.0, GROUND + 0.31, T + 4.4, 0.3), [T, GROUND]);
    await settle(8000, 800);
    await page.evaluate(([T, GROUND]) => window.__engine.setEye(T + 5.0, GROUND + 0.6 + 1.6 + 0.25, T + 4.4, 0, -0.5), [T, GROUND]);
    await sleep(150);
    await page.keyboard.press('KeyF');
    await sleep(900);
    const onTop = await st();
    const bigAt = await body(big);
    await shot('actor_on_crate', true);
    // walk off its edge: the player must come down to the ground
    await page.keyboard.down('KeyW');
    await sleep(700);
    await page.keyboard.up('KeyW');
    await sleep(500);
    const off = await st();
    res.stand = { onTop, crateTop: bigAt.y + 0.3, off };
    check('player stands on a crate (and walks off it)', onTop.grounded && onTop.supportBody === big && Math.abs(onTop.y - (bigAt.y + 0.3)) < 0.02 && off.grounded && off.supportBody === -1 && Math.abs(off.y - GROUND) < 0.01, {
      feetY: r3(onTop.y),
      crateTopY: r3(bigAt.y + 0.3),
      supportBody: onTop.supportBody,
      crateSlot: big,
      afterWalkingOff: { feetY: r3(off.y), supportBody: off.supportBody },
    });

    // b) push a small crate: 25 cm, about 6.6 kg
    await page.keyboard.press('KeyK');
    await sleep(200);
    const small = await page.evaluate(([T, GROUND]) => {
      const e = window.__engine;
      e.place(T + 3.0, T + 4.4, -Math.PI / 2, -0.3);
      return e.spawnBox(T + 4.0, GROUND + 0.13, T + 4.4, 0.125);
    }, [T, GROUND]);
    await settle(8000, 800);
    const p0 = await st();
    const c0 = await body(small);
    await page.keyboard.down('KeyW');
    const pushing = await page.evaluate(async () => {
      let most = 0;
      for (let i = 0; i < 70; i++) {
        await new Promise((r) => requestAnimationFrame(r));
        most = Math.max(most, window.__engine.physics.pushed());
      }
      return most;
    });
    await page.screenshot({ path: join(out, 'actor_push.png') });
    await sleep(600);
    await page.keyboard.up('KeyW');
    await sleep(400);
    const p1 = await st();
    const c1 = await body(small);
    res.push = { player: [p0.x, p1.x], crate: [c0.x, c1.x], pushing };
    check('player pushes a small crate ahead', c1.x - c0.x > 1.0 && p1.x - p0.x > 1.0 && c1.x - p1.x > 0.3 + 0.125 - 0.03 && pushing >= 1, {
      crateMovedMetres: r3(c1.x - c0.x),
      playerMovedMetres: r3(p1.x - p0.x),
      gapCentreToCentre: r3(c1.x - p1.x),
      touchingDistance: 0.425,
      bodiesPushedWhileWalking: pushing,
      seconds: 1.2,
    });

    // c) blocked by a large crate: 60 cm, about 90 kg
    await page.keyboard.press('KeyK');
    await sleep(200);
    const heavy = await page.evaluate(([T, GROUND]) => {
      const e = window.__engine;
      e.place(T + 3.0, T + 4.4, -Math.PI / 2, -0.3);
      return e.spawnBox(T + 4.2, GROUND + 0.31, T + 4.4, 0.3);
    }, [T, GROUND]);
    await settle(8000, 800);
    const h0 = await body(heavy);
    await page.keyboard.down('KeyW');
    await sleep(1200);
    const q1 = await st();
    await page.screenshot({ path: join(out, 'actor_blocked.png') });
    await page.keyboard.up('KeyW');
    await sleep(300);
    const h1 = await body(heavy);
    res.block = { playerX: q1.x, crate: [h0.x, h1.x] };
    check('player is blocked by a large crate', Math.abs(h1.x - h0.x) < 0.03 && q1.x < h1.x - 0.3 - 0.3 + 0.02 && q1.x > h1.x - 0.3 - 0.3 - 0.05, {
      crateMovedMetres: r3(h1.x - h0.x),
      playerStoppedAt: r3(q1.x - T),
      crateFaceMinusRadius: r3(h1.x - 0.6 - T),
    });

    // d) a crate dropped on the player does not end up inside the player
    const dropped = await page.evaluate(([T, GROUND]) => window.__engine.spawnBox(window.__engine.state().x + 0.04, GROUND + 1.7 + 0.9, T + 4.43, 0.125), [T, GROUND]);
    await sleep(2200);
    const q2 = await st();
    const d1 = await body(dropped);
    const inside = Math.hypot(d1.x - q2.x, d1.z - q2.z) < 0.3 - 0.125 && d1.y - 0.125 < q2.y + 1.7 - 0.05 && d1.y + 0.125 > q2.y + 0.05;
    res.drop = { crate: d1, player: q2, inside };
    check('a crate dropped on the player does not end up inside the player', !inside, { crateCentre: [r3(d1.x - T), r3(d1.y), r3(d1.z - T)], player: [r3(q2.x - T), r3(q2.y), r3(q2.z - T)], horizontalDistance: r3(Math.hypot(d1.x - q2.x, d1.z - q2.z)) });
    res.physics = await page.evaluate(() => window.__engine.physics.stats());
    res.console = problems(logs);
    check('console clean (actor)', res.console.length === 0, res.console.slice(0, 5));
    report.actor = res;
    save();
  }

  // ------------------------------------------------------------------------------------------
  if (want('wire')) {
    // Collision wireframes and the statistics lines.
    await open(RES);
    const res = {};
    await page.evaluate(([T, GROUND]) => {
      const e = window.__engine;
      e.place(T + 3.0, T + 4.4, -Math.PI / 2, -0.25);
      e.spawnCrates(40, T + 6.0, GROUND + 0.5, T + 4.4);
    }, [T, GROUND]);
    await sleep(700);
    const grab = () =>
      page.evaluate(([W, H]) => {
        const e = window.__engine;
        e.setManual(true);
        const px = e.renderRead(0, 0, W, H);
        e.setManual(false);
        let sum = 0;
        for (let i = 0; i < px.length; i += 97) sum = (sum * 31 + px[i]) >>> 0;
        window.__grab = px;
        return sum;
      }, [W, H]);
    await settle(15000, 1500);
    await grab();
    await page.evaluate(() => (window.__plain = window.__grab));
    await page.keyboard.press('F4');
    await sleep(900);
    await grab();
    res.diff = await page.evaluate(() => {
      const a = window.__plain;
      const b = window.__grab;
      let n = 0;
      for (let i = 0; i < a.length; i += 4) if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) > 24) n++;
      return n;
    });
    res.info = await page.evaluate(() => window.__engine.wireInfo());
    res.cells = await page.evaluate(() => window.__engine.physics.cells());
    res.frame = await page.evaluate(() => window.__engine.measure(120));
    await shot('wire', true);
    res.panel = await page.evaluate(() => document.querySelector('.p1-stats').textContent);
    await page.keyboard.press('F4');
    await sleep(300);
    res.off = await page.evaluate(() => window.__engine.wireInfo());
    check('collision wireframes: cells, bodies and player are drawn (F4)', res.info.on && res.info.lines > 40 * 12 && res.info.cells > 0 && res.info.cells === res.cells && res.diff > 2000 && !res.off.on && res.off.lines === 0, {
      lines: res.info.lines,
      collisionCells: res.info.cells,
      changedPixels: res.diff,
      gpuMs: r3(res.frame.gpuMs),
      wirePassMs: r3(res.frame.passes.wire ?? 0),
      cpuMs: r3(res.frame.cpuMs),
    });
    const need = ['物理 120 Hz', '碰撞体素', '碎片', '碰撞线框'];
    check('statistics panel shows physics, collision and debris lines', need.every((s) => res.panel.includes(s)), { missing: need.filter((s) => !res.panel.includes(s)) });
    res.console = problems(logs);
    check('console clean (wire)', res.console.length === 0, res.console.slice(0, 5));
    report.wire = res;
    save();
  }

  // ------------------------------------------------------------------------------------------
  if (want('shadow')) {
    // A big crate on the sunlit paving: the ground behind it (seen from the sun) must get darker
    // when body shadows are on, the ground on the sunny side must not change.
    await open(RES);
    const res = await page.evaluate(
      async ([T, GROUND, W, H]) => {
        const e = window.__engine;
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        let s = e.sun();
        for (const h of [15.4, 16.2, 9.5, 8.5, 14.5]) {
          e.setSunTime(h);
          s = e.sun();
          if (s[1] > 0.5 && s[1] < 0.8) break;
        }
        const half = 0.3;
        const cx = T + 6.0;
        const cz = T + 4.3;
        const slot = e.spawnBox(cx, GROUND + half + 0.02, cz, half);
        await sleep(1500);
        const b = e.physics.bodyState(slot);
        // shadow of a point 5 cm below the middle of the top face, and its mirror image on the sunny side
        const reach = (2 * half - 0.05) / s[1];
        const inside = [b.x - s[0] * reach, GROUND, b.z - s[2] * reach];
        const sunny = [b.x + s[0] * reach, GROUND, b.z + s[2] * reach];
        const lum = (px) => {
          let sum = 0;
          for (let i = 0; i < px.length; i += 4) sum += 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2];
          return sum / (px.length / 4);
        };
        const look = (p) => {
          // eye 2.2 m above the point, a little to the side (across the sun direction)
          const sl = Math.hypot(s[0], s[2]);
          const eye = [p[0] - (s[2] / sl) * 0.35, GROUND + 2.2, p[2] + (s[0] / sl) * 0.35];
          const d = [p[0] - eye[0], p[1] - eye[1], p[2] - eye[2]];
          const dl = Math.hypot(d[0], d[1], d[2]);
          e.setEye(eye[0], eye[1], eye[2], Math.atan2(-d[0], -d[2]), Math.asin(d[1] / dl));
          e.setManual(true);
          const out = {};
          for (const on of [true, false]) {
            e.options.bodyShadows = on;
            out[on ? 'on' : 'off'] = lum(e.renderRead((W >> 1) - 4, (H >> 1) - 4, 9, 9));
          }
          e.options.bodyShadows = true;
          e.setManual(false);
          const hit = e.pickCrosshair();
          out.aimError = hit ? Math.hypot(hit.x - p[0], hit.y - p[1], hit.z - p[2]) : null;
          out.aimKind = hit ? hit.kind : null;
          return out;
        };
        const a = look(inside);
        const c = look(sunny);
        // a wider look for the screenshot, with a pile of crates next to the big one
        e.spawnCrates(60, cx + 1.6, GROUND + 0.6, cz + 0.6);
        return { sun: s, crate: [b.x, b.y, b.z], inside, sunny, shadowed: a, lit: c };
      },
      [T, GROUND, W, H],
    );
    await settle(20000, 2500);
    // seen across the sun direction, so the shadows lie sideways on the paving
    await page.evaluate(
      ([c, s, GROUND]) => {
        const e = window.__engine;
        const sl = Math.hypot(s[0], s[2]);
        const hx = s[0] / sl;
        const hz = s[2] / sl;
        const aim = [c[0] - hx * 0.9 + 0.8, GROUND + 0.3, c[2] - hz * 0.9 + 0.3];
        let px = -hz;
        let pz = hx;
        if (pz > 0) {
          px = -px;
          pz = -pz;
        }
        const eye = [aim[0] + px * 4.2 + hx * 1.2, GROUND + 2.3, aim[2] + pz * 4.2 + hz * 1.2];
        const d = [aim[0] - eye[0], aim[1] - eye[1], aim[2] - eye[2]];
        const dl = Math.hypot(d[0], d[1], d[2]);
        e.setEye(eye[0], eye[1], eye[2], Math.atan2(-d[0], -d[2]), Math.asin(d[1] / dl));
      },
      [res.crate, res.sun, GROUND],
    );
    await sleep(300);
    res.frame = await page.evaluate(() => window.__engine.measure(120));
    await shot('shadow', false);
    await page.evaluate(() => (window.__engine.options.bodyShadows = false));
    await sleep(300);
    await shot('shadow_off', false);
    await page.evaluate(() => (window.__engine.options.bodyShadows = true));
    check('rigid bodies cast shadows on the world (4-cascade shadow map)', res.shadowed.off > 40 && res.shadowed.on < 0.75 * res.shadowed.off && Math.abs(res.lit.on - res.lit.off) < 0.02 * res.lit.off + 0.5, {
      sunElevationDeg: r3((Math.asin(res.sun[1]) * 180) / Math.PI),
      shadowedPoint: { withShadows: r3(res.shadowed.on), without: r3(res.shadowed.off), aimErrorM: res.shadowed.aimError === null ? null : r3(res.shadowed.aimError) },
      sunnyPoint: { withShadows: r3(res.lit.on), without: r3(res.lit.off), aimErrorM: res.lit.aimError === null ? null : r3(res.lit.aimError) },
      shadowPassMs: r3(res.frame.passes.shadow ?? 0),
      gpuMs: r3(res.frame.gpuMs),
      bodies: 61,
    });
    res.console = problems(logs);
    check('console clean (shadow)', res.console.length === 0, res.console.slice(0, 5));
    report.shadow = res;
    save();
  }

  // ------------------------------------------------------------------------------------------
  if (want('snap')) {
    // The production build, copied to snap-p2 and served by `vite preview` (its own port).
    const snapDir = join(OUT_DIR, 'snap-p2');
    if (!existsSync(join(snapDir, 'index.html'))) throw new Error(`no build in ${snapDir}`);
    const pv = await preview({ root, logLevel: 'warn', build: { outDir: snapDir }, preview: { port: SNAP_PORT, strictPort: true, host: '127.0.0.1' } });
    try {
      requests.length = 0;
      const before = logs.length;
      const info = await open(RES, SNAP_PORT);
      const res = { info };
      res.requests = requests.slice();
      const foreign = res.requests.filter((u) => !u.startsWith(`http://127.0.0.1:${SNAP_PORT}/`) && !u.startsWith('data:') && !u.startsWith('blob:'));
      res.workerRequests = res.requests.filter((u) => /worker/i.test(u));
      // a crate must fall and land: the worker, Rapier's wasm and the shared memory all work
      res.fall = await page.evaluate(
        async ([T, GROUND]) => {
          const e = window.__engine;
          const slot = e.physics.spawn([{ x: T + 4.0, y: GROUND + 1.5, z: T + 4.4, hx: 0.125, hy: 0.125, hz: 0.125, look: 256 + 35 }])[0];
          await new Promise((r) => setTimeout(r, 2500));
          const b = e.physics.bodyState(slot);
          const dig = e.edit(T + 6, GROUND, T + 4.4, 0.3, 0);
          return { restY: b ? b.y : null, expected: GROUND + 0.125, stats: e.physics.stats(), digVoxels: dig.changed };
        },
        [T, GROUND],
      );
      const snapLogs = logs.slice(before);
      res.console = problems(snapLogs);
      await shot('snap_p2', true);
      check('build: worker and Rapier load from the local server', info.physics && info.physics.ready && foreign.length === 0 && res.workerRequests.length > 0, {
        physics: info.physics,
        workerRequests: res.workerRequests,
        requests: res.requests.length,
        foreignRequests: foreign,
      });
      check('build: a crate falls and lands, editing works', res.fall.restY !== null && Math.abs(res.fall.restY - res.fall.expected) < 0.02 && res.fall.digVoxels > 0, {
        restY: res.fall.restY && r3(res.fall.restY),
        expected: r3(res.fall.expected),
        digVoxels: res.fall.digVoxels,
      });
      check('build: console clean', res.console.length === 0, res.console.slice(0, 5));
      report.snap = res;
      save();
    } finally {
      await new Promise((r) => pv.httpServer.close(r));
    }
  }

  // ------------------------------------------------------------------------------------------
  if (want('perf')) {
    const res = { res: `${W}x${H}`, smiBefore: smi() };
    const info = await open(RES);
    res.gpu = info.gpu;
    await sleep(1500);
    res.spawnView = await page.evaluate(() => window.__engine.measure(360));
    console.log('spawn view', JSON.stringify(res.spawnView));
    await page.evaluate(([T]) => window.__engine.setEye(T + 0.6, 3.4, T + 5.2, -2.25, -0.3), [T]);
    await sleep(400);
    res.crateViewEmpty = await page.evaluate(() => window.__engine.measure(240));
    await page.evaluate(([T, GROUND]) => window.__engine.spawnCrates(1000, T + 5.5, GROUND + 0.8, T + 10.0), [T, GROUND]);
    await sleep(1000);
    res.crateViewFalling = await page.evaluate(() => window.__engine.measure(360));
    res.smiDuring = smi();
    await settle(60000, 2000);
    res.crateViewRest = await page.evaluate(() => window.__engine.measure(240));
    res.physics = await page.evaluate(() => window.__engine.physics.stats());
    await shot(`perf_${W}x${H}`, true);
    res.smiAfter = smi();
    for (const k of ['spawnView', 'crateViewEmpty', 'crateViewFalling', 'crateViewRest']) {
      const m = res[k];
      console.log(k.padEnd(18), `fps ${m.fps.toFixed(1)} | 1% low ${m.low1Fps.toFixed(1)} | max frame ${m.maxFrameMs.toFixed(2)} ms | cpu ${m.cpuMs.toFixed(2)} ms | gpu ${m.gpuMs.toFixed(2)} ms`, JSON.stringify(Object.fromEntries(Object.entries(m.passes).map(([p, v]) => [p, r3(v)]))));
    }
    console.log('smi', JSON.stringify({ before: res.smiBefore, during: res.smiDuring, after: res.smiAfter }));
    res.console = problems(logs);
    report[`perf_${W}x${H}`] = res;
    save();
  }
} catch (err) {
  console.error('FAILED', err);
  console.log('console problems', JSON.stringify(problems(logs).slice(0, 12)));
  process.exitCode = 1;
} finally {
  const failed = checks.filter((c) => !c.ok);
  console.log(`\n${checks.length - failed.length} / ${checks.length} checks passed${failed.length ? `; FAILED: ${failed.map((c) => c.name).join(' | ')}` : ''}`);
  if (failed.length) process.exitCode = 1;
  report.checks = { ...(report.checks || {}), ...Object.fromEntries(checks.map((c) => [c.name, c.ok])) };
  save();
  await browser.close();
  if (server) await server.close();
}
