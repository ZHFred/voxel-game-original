// P1 verification on the real GPU (headless Chrome, 2560x1440). Starts and stops its own Vite server.
//   node tools/p1/run.mjs smoke      load, console check, screenshots
//   node tools/p1/run.mjs player     scripted walking / jumping / stairs / wall sliding checks
//   node tools/p1/run.mjs perf       frame cost per view and option, densities 1 / 2 / 4, G-buffer cost
//   node tools/p1/run.mjs dense      sparse bricks vs dense 3D texture on one 16 m tile
//   node tools/p1/run.mjs flicker    temporal stability of small voxels with and without LOD
// Results and images go to %TEMP%\voxel-game-verify\p1\.
import { createServer } from 'vite';
import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, OUT_DIR, problems, sleep } from '../lib/browser.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const out = join(OUT_DIR, 'p1');
mkdirSync(out, { recursive: true });
const stages = process.argv.slice(2);
const want = (s) => stages.length === 0 || stages.includes(s) || stages.includes('all');
const PORT = 5199;
// P1_RES=1280x720 runs at a lower resolution (enough for the scripted player checks).
const [PW, PH] = (process.env.P1_RES || '2560x1440').split('x').map(Number);
const RES = `res=${PW}x${PH}`;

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

const server = await createServer({ root, logLevel: 'warn', server: { port: PORT, strictPort: true, host: '127.0.0.1' } });
await server.listen();
const { browser, page, logs } = await launch({ headless: true, uncapped: false, width: PW, height: PH });
const report = existsSync(join(out, 'results.json')) ? JSON.parse(readFileSync(join(out, 'results.json'), 'utf8')) : {};
const save = () => writeFileSync(join(out, 'results.json'), JSON.stringify(report, null, 2));

async function open(query) {
  const t0 = Date.now();
  await page.goto(`http://127.0.0.1:${PORT}/?${query}`, { waitUntil: 'load', timeout: 300000 });
  await page.waitForFunction(() => window.__engine && window.__engine.ready, null, { timeout: 300000 });
  await sleep(800);
  const info = await page.evaluate(() => window.__engine.info());
  info.loadMs = Date.now() - t0;
  info.smi = smi();
  return info;
}

// Camera poses (eye in metres, yaw, pitch) relative to the origin of the centre tile.
const VIEWS = {
  border: [2.0, 1.2, 3.6, -1.2, -0.25],
  path: [1.5, 1.65, 4.4, -1.45, -0.12],
  crown: [9.0, 1.6, 9.0, -2.42, 0.9],
  canopy: [10.75, 6.6, 3.6, Math.PI, 0.0],
  cloud: [0.6, 4.0, 11.0, -Math.PI / 2, 0.0],
  cloudIn: [8.0, 4.5, 11.0, -Math.PI / 2, 0.0],
  lawn: [3.0, 1.65, 15.5, -0.9, -0.1],
};
const WORLD_VIEWS = {
  across: [1.2, 1.7, 36.3, -1.75, -0.04],
  over: [24.0, 14.0, 45.0, 0.0, -0.45],
};

async function setView(name, tileOrigin) {
  if (name === 'spawn') {
    await page.evaluate(() => {
      const e = window.__engine;
      e.place(e.world.spawn.x, e.world.spawn.z, e.world.spawn.yaw, -0.06);
    });
    return;
  }
  const v = VIEWS[name] ? [VIEWS[name][0] + tileOrigin, VIEWS[name][1], VIEWS[name][2] + tileOrigin, VIEWS[name][3], VIEWS[name][4]] : WORLD_VIEWS[name];
  await page.evaluate((p) => window.__engine.setEye(p[0], p[1], p[2], p[3], p[4]), v);
}

const setOptions = (opts) =>
  page.evaluate((o) => {
    for (const [k, v] of Object.entries(o)) window.__engine.setOption(k, v);
  }, opts);

const BASE = { shadows: true, aoRays: 4, lodPx: 1, lodDither: 0.25, direct: false, debug: 0 };

async function burst(opts, frames = 240) {
  await setOptions({ ...BASE, ...opts });
  const r = await page.evaluate((f) => window.__engine.burst(f, 60), frames);
  return { ms: +r.msPerFrame.toFixed(3), passes: Object.fromEntries(Object.entries(r.passes).map(([k, v]) => [k, +v.toFixed(3)])) };
}

async function shot(name, panels = true) {
  await page.evaluate((p) => window.__engine.setPanels(p), panels);
  await sleep(300);
  await page.screenshot({ path: join(out, `${name}.png`) });
  await page.evaluate(() => window.__engine.setPanels(true));
}

try {
  // ------------------------------------------------------------------------------------------
  if (want('smoke')) {
    const info = await open(RES);
    report.smoke = { info };
    console.log('info', JSON.stringify(info));
    const m = await page.evaluate(() => window.__engine.measure(240));
    report.smoke.measure = m;
    console.log('measure (refresh-capped)', JSON.stringify(m));
    await sleep(2200); // let the start-up frames leave the overlay's 240-frame window
    await shot('spawn');
    for (const v of ['border', 'crown', 'across', 'over']) {
      await setView(v, 16);
      await shot(`view_${v}`, false);
    }
    // eye inside a shrub (foliage does not stop the player): must look through the leaves it is in
    await page.evaluate(() => window.__engine.setEye(2.0, 1.7, 46.0, -Math.PI / 4, -0.05));
    await shot('view_inside_shrub', false);
    report.smoke.eyeInsideWall = await page.evaluate(() => {
      const e = window.__engine;
      // noclip eye in the middle of the 22.5 cm brick wall, looking out of it: the solid voxels
      // around the eye must be skipped, so the garden beyond is visible
      const pos = [21.0125, 1.0125, 16.1125];
      e.setManual(true);
      e.setEye(pos[0], pos[1], pos[2], Math.PI, 0);
      e.setOption('debug', 3);
      const buf = e.renderRead(1280 - 128, 720 - 128, 256, 256, 0, 0);
      e.setOption('debug', 0);
      e.setManual(false);
      let zero = 0;
      let min = 255;
      for (let i = 0; i < 256 * 256; i++) {
        if (buf[i * 4] === 0) zero++;
        min = Math.min(min, buf[i * 4]);
      }
      return { eye: pos, material: e.voxelAt(pos[0], pos[1], pos[2]), pixelsCloserThan12cm: zero / 65536, nearestHitMetres: min * 0.25 };
    });
    console.log('eye inside the wall', JSON.stringify(report.smoke.eyeInsideWall));
    await shot('view_inside_wall', false);
    await setView('across', 16);
    await setOptions({ ...BASE, debug: 1 });
    await shot('debug_steps', false);
    await setOptions({ ...BASE, debug: 2 });
    await shot('debug_lod', false);
    await setOptions(BASE);
    report.smoke.console = problems(logs);
    console.log('console problems', JSON.stringify(problems(logs)));
    save();
  }

  // ------------------------------------------------------------------------------------------
  if (want('player')) {
    await open(RES);
    const r = await page.evaluate(() => {
      const e = window.__engine;
      const dt = 1 / 120;
      const tile = 16 * (e.world.tiles >> 1);
      const res = {};
      const run = (ticks, inp, each) => {
        let s = e.state();
        let maxOverlap = 0;
        let airTicks = 0;
        for (let i = 0; i < ticks; i++) {
          s = e.step(dt, typeof inp === 'function' ? inp(i, s) : inp);
          if (s.overlap > maxOverlap) maxOverlap = s.overlap;
          if (!s.grounded) airTicks++;
          if (each) each(s, i);
        }
        return { ...s, maxOverlap, airTicks };
      };
      const r3 = (v) => Math.round(v * 1000) / 1000;

      // 1. walk 2 s along the path
      let s0 = e.place(tile + 3.0, tile + 4.4, -Math.PI / 2);
      let s = run(240, { forward: 1 });
      res.walk = { from: [r3(s0.x), r3(s0.y), r3(s0.z)], to: [r3(s.x), r3(s.y), r3(s.z)], metres: r3(s.x - s0.x), speed: r3(s.vx), maxOverlap: s.maxOverlap, airTicks: s.airTicks };
      s0 = e.state();
      s = run(240, { forward: 1, sprint: true });
      res.sprint = { metres: r3(s.x - s0.x), speed: r3(s.vx), maxOverlap: s.maxOverlap };

      // 2. standing jump
      s0 = e.place(tile + 3.0, tile + 4.4, -Math.PI / 2);
      let peak = 0;
      let landedAt = -1;
      s = run(120, (i) => ({ jump: i === 0 }), (st, i) => {
        peak = Math.max(peak, st.y - s0.y);
        if (landedAt < 0 && i > 2 && st.grounded) landedAt = i;
      });
      res.jump = { peakMetres: r3(peak), expected: r3((5.2 * 5.2) / 40), airSeconds: r3((landedAt + 1) * dt), endY: r3(s.y), startY: r3(s0.y), maxOverlap: s.maxOverlap };

      // 3. stairs: five 15 cm x 30 cm steps up to the terrace, then back down
      s0 = e.place(e.world.stair.x, e.world.stair.z, -Math.PI / 2);
      const heights = new Set();
      s = run(105, { forward: 1 }, (st) => heights.add(r3(st.y)));
      res.stairsUp = { startY: r3(s0.y), endY: r3(s.y), expectedTopY: r3(e.world.stair.topY), startX: r3(s0.x), endX: r3(s.x), heights: [...heights].sort((a, b) => a - b), airTicks: s.airTicks, maxOverlap: s.maxOverlap };
      const down = new Set();
      s = run(150, { forward: 1, yaw: Math.PI / 2 }, (st) => down.add(r3(st.y)));
      res.stairsDown = { endY: r3(s.y), endX: r3(s.x), heights: [...down].sort((a, b) => a - b), airTicks: s.airTicks, maxOverlap: s.maxOverlap };

      // 4. into the brick wall at 45 degrees: must stop at the wall and slide along it
      s0 = e.place(tile + 5.0, tile + 1.5, -Math.PI / 4);
      let minZ = 1e9;
      s = run(200, { forward: 1 }, (st) => (minZ = Math.min(minZ, st.z)));
      res.wallSlide = { wallFaceZ: r3(tile + 9 * 0.025), minCentreZ: r3(minZ), gapToFace: r3(minZ - (tile + 9 * 0.025)), radius: 0.3, slidMetres: r3(s.x - s0.x), speedAlongWall: r3(s.vx), maxOverlap: s.maxOverlap };

      // 5. straight into the wall
      s0 = e.place(tile + 5.0, tile + 1.5, 0);
      s = run(240, { forward: 1, sprint: true });
      res.wallHeadOn = { centreZ: r3(s.z), gapToFace: r3(s.z - (tile + 9 * 0.025)), speed: r3(Math.hypot(s.vx, s.vz)), maxOverlap: s.maxOverlap };

      // 6. into the clipped hedge (leaves are collidable there)
      s0 = e.place(tile + 2.6, tile + 11.0, Math.PI / 2);
      s = run(240, { forward: 1 });
      res.hedge = { startX: r3(s0.x), endX: r3(s.x), hedgeFaceX: r3(tile + 40 * 0.025), maxOverlap: s.maxOverlap };

      // 7. the 0.75 m terrace is too high to step or jump onto
      s0 = e.place(tile + 8.0, tile + 8.6, 0);
      s = run(360, (i) => ({ forward: 1, jump: i % 90 === 10 }));
      res.terraceBlocked = { startY: r3(s0.y), endY: r3(s.y), endZ: r3(s.z), terraceFaceZ: r3(tile + 315 * 0.025), maxOverlap: s.maxOverlap };

      // 8. walk off the terrace edge and land
      s0 = e.place(tile + 8.0, tile + 7.0, Math.PI);
      let maxFall = 0;
      s = run(360, { forward: 1 }, (st) => (maxFall = Math.min(maxFall, st.vy)));
      res.dropOff = { startY: r3(s0.y), endY: r3(s.y), endZ: r3(s.z), fastestFall: r3(maxFall), airTicks: s.airTicks, grounded: s.grounded, maxOverlap: s.maxOverlap };

      // 9. flowers, grass and shrubs do not block
      s0 = e.place(tile + 3.0, tile + 2.0, -Math.PI / 2);
      s = run(240, { forward: 1 });
      res.throughFlowers = { metres: r3(s.x - s0.x), maxOverlap: s.maxOverlap };

      // 10. random walk: 40 000 ticks of random input must never end inside a collidable voxel
      s0 = e.place(e.world.spawn.x, e.world.spawn.z, 0);
      let seed = 12345;
      const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
      let inp = { forward: 1 };
      let worst = 0;
      let minY = 1e9;
      let maxY = -1e9;
      let dist = 0;
      let px = s0.x;
      let pz = s0.z;
      const t0 = performance.now();
      const ticks = 40000;
      for (let i = 0; i < ticks; i++) {
        if (i % 45 === 0) inp = { forward: rnd() < 0.85 ? 1 : -1, right: Math.floor(rnd() * 3) - 1, sprint: rnd() < 0.4, yaw: rnd() * Math.PI * 2 };
        const st = e.step(1 / 60, { ...inp, jump: rnd() < 0.02 });
        worst = Math.max(worst, st.overlap);
        minY = Math.min(minY, st.y);
        maxY = Math.max(maxY, st.y);
        dist += Math.hypot(st.x - px, st.z - pz);
        px = st.x;
        pz = st.z;
        inp.yaw = undefined;
      }
      const ms = performance.now() - t0;
      res.randomWalk = { ticks, maxOverlap: worst, minY: r3(minY), maxY: r3(maxY), metresTravelled: r3(dist), msPerTickIncludingOverlapCheck: r3(ms / ticks) };

      // cost of one player update: open ground, and pressed diagonally into the wall (most pushes)
      e.place(tile + 3.0, tile + 4.4, -Math.PI / 2);
      const open = e.timePlayer(600, 1 / 120, { forward: 1 });
      e.place(tile + 2.0, tile + 0.6, -Math.PI / 4);
      const wall = e.timePlayer(400, 1 / 120, { forward: 1, sprint: true });
      const idle = e.timePlayer(2000, 1 / 120, {});
      res.updateCostMs = { walkingOpenGround: r3(open), slidingAlongWall: r3(wall), standingAtWall: r3(idle) };
      return res;
    });
    report.player = r;
    for (const [k, v] of Object.entries(r)) console.log(k, JSON.stringify(v));
    report.playerConsole = problems(logs);
    save();
  }

  // ------------------------------------------------------------------------------------------
  if (want('input')) {
    // Real keyboard / mouse events through the live frame loop (not the scripted ticks above).
    await open(RES);
    const st = () => page.evaluate(() => window.__engine.state());
    const r = {};
    const a = await st();
    await page.keyboard.down('KeyW');
    await sleep(1000);
    await page.keyboard.up('KeyW');
    await sleep(250);
    const b = await st();
    r.walkW = { metres: +Math.hypot(b.x - a.x, b.z - a.z).toFixed(3), seconds: 1 };
    await page.mouse.click(1280, 720);
    await sleep(300);
    r.pointerLocked = await page.evaluate(() => document.pointerLockElement !== null);
    await page.mouse.move(1480, 760, { steps: 8 });
    await sleep(200);
    const c = await st();
    r.mouseLook = { dYaw: +(c.yaw - b.yaw).toFixed(4), dPitch: +(c.pitch - b.pitch).toFixed(4), expectedYaw: -200 * 0.0022, expectedPitch: -40 * 0.0022 };
    await page.keyboard.press('Space', { delay: 30 });
    let peak = 0;
    for (let i = 0; i < 12; i++) {
      await sleep(50);
      peak = Math.max(peak, (await st()).y - c.y);
    }
    r.jumpSpace = { peakMetresSampled: +peak.toFixed(3) };
    await page.keyboard.press('KeyF');
    await sleep(100);
    r.flyToggle = (await st()).fly;
    await page.keyboard.press('KeyF');
    await page.keyboard.press('Escape');
    report.input = r;
    console.log('input', JSON.stringify(r));
    report.inputConsole = problems(logs);
    save();
  }

  // ------------------------------------------------------------------------------------------
  if (want('mrt')) {
    // Interleaved A/B (G-buffer + deferred lighting vs inline shading into one target), so that
    // clock or thermal drift during a run cannot favour one variant.
    await open(RES);
    const med = (a) => [...a].sort((x, y) => x - y)[a.length >> 1];
    report.mrt = {};
    for (const view of ['spawn', 'over']) {
      await setView(view, 16);
      await burst({}, 120);
      const g = [];
      const d = [];
      for (let i = 0; i < 7; i++) {
        g.push((await burst({ direct: false }, 180)).ms);
        d.push((await burst({ direct: true }, 180)).ms);
      }
      report.mrt[view] = { gbufferMs: med(g), directMs: med(d), deltaMs: +(med(g) - med(d)).toFixed(3), gbufferRuns: g, directRuns: d };
      console.log('mrt', view, JSON.stringify(report.mrt[view]));
    }
    save();
  }

  // ------------------------------------------------------------------------------------------
  if (want('perf')) {
    report.perf = {};
    for (const density of [1, 2, 4]) {
      const info = await open(`${RES}&density=${density}`);
      const d = { info, views: {} };
      console.log(`density ${density}`, JSON.stringify(info));
      for (const view of ['spawn', 'border', 'crown', 'canopy', 'across', 'over']) {
        await setView(view, 16);
        const row = {
          full: await burst({}),
          primary: await burst({ shadows: false, aoRays: 0 }),
          shadow: await burst({ aoRays: 0 }),
          lodOff: await burst({ lodPx: 0 }),
          lod2: await burst({ lodPx: 2 }),
          direct: await burst({ direct: true }),
        };
        d.views[view] = row;
        console.log(
          `  ${view.padEnd(7)} full ${row.full.ms} (march ${row.full.passes.march} light ${row.full.passes.light} tone ${row.full.passes.tonemap}) | primary ${row.primary.ms} | +shadow ${row.shadow.ms} | lodOff ${row.lodOff.ms} | lod2 ${row.lod2.ms} | direct ${row.direct.ms} (march ${row.direct.passes.march})`,
        );
        if (density !== 1 && (view === 'border' || view === 'canopy' || view === 'crown')) {
          await setOptions(BASE);
          await shot(`d${density}_${view}`, false);
        }
      }
      d.smiAfter = smi();
      await setOptions(BASE);
      await setView('spawn', 16);
      d.capped = await page.evaluate(() => window.__engine.measure(240));
      console.log('  capped at spawn', JSON.stringify(d.capped));
      report.perf[`density${density}`] = d;
      save();
    }
    report.perfConsole = problems(logs);
  }

  // ------------------------------------------------------------------------------------------
  if (want('stress')) {
    report.stress = {};
    const cases = [
      ['thinCrowns', `${RES}&density=4&leafFill=0.12`, ['crown', 'canopy', 'over']],
      ['cloud1pct', `${RES}&cloud=0.01`, ['cloud', 'cloudIn', 'over']],
      ['cloud02pct', `${RES}&cloud=0.002`, ['cloud', 'cloudIn', 'over']],
    ];
    for (const [name, query, views] of cases) {
      const info = await open(query);
      const d = { info, views: {} };
      console.log(name, JSON.stringify({ solid: info.solidVoxels, bricks: info.atlasBricks, MB: info.voxelTextureMB, timings: info.timings }));
      for (const view of views) {
        await setView(view, 16);
        const row = {
          full: await burst({}),
          primary: await burst({ shadows: false, aoRays: 0 }),
          shadow: await burst({ aoRays: 0 }),
          lodOff: await burst({ lodPx: 0 }),
          steps768: await burst({ maxSteps: 768 }),
        };
        await setOptions({ ...BASE, maxSteps: 384 });
        d.views[view] = row;
        console.log(`  ${view.padEnd(8)} full ${row.full.ms} | primary ${row.primary.ms} | +shadow ${row.shadow.ms} | lodOff ${row.lodOff.ms} | maxSteps 768 ${row.steps768.ms}`);
        if (view !== 'over') {
          await shot(`stress_${name}_${view}`, false);
          await setOptions({ ...BASE, debug: 1 });
          await shot(`stress_${name}_${view}_steps`, false);
          await setOptions(BASE);
        }
      }
      report.stress[name] = d;
      save();
    }
    report.stressConsole = problems(logs);
  }

  // ------------------------------------------------------------------------------------------
  if (want('dense')) {
    report.dense = {};
    for (const mode of ['sparse', 'dense']) {
      const info = await open(`${RES}&tiles=1${mode === 'dense' ? '&dense=1' : ''}`);
      const d = { info, views: {} };
      console.log(mode, JSON.stringify(info));
      for (const view of ['border', 'path', 'crown', 'canopy', 'lawn']) {
        await setView(view, 0);
        const row = {
          primary: await burst({ shadows: false, aoRays: 0, lodPx: 0 }),
          shadow: await burst({ aoRays: 0, lodPx: 0 }),
          full: await burst({ lodPx: 0 }),
        };
        d.views[view] = row;
        console.log(`  ${view.padEnd(7)} primary ${row.primary.ms} (march ${row.primary.passes.march}) | +shadow ${row.shadow.ms} (${row.shadow.passes.march}) | full ${row.full.ms} (${row.full.passes.march})`);
      }
      if (mode === 'sparse') {
        await setView('path', 0);
        await setOptions({ ...BASE, lodPx: 0 });
        await shot('tile_sparse_path', false);
      } else {
        await setView('path', 0);
        await setOptions({ ...BASE, lodPx: 0 });
        await shot('tile_dense_path', false);
      }
      report.dense[mode] = d;
      save();
    }
    report.denseConsole = problems(logs);
  }

  // ------------------------------------------------------------------------------------------
  if (want('flicker')) {
    // Temporal stability of the un-antialiased image, split by how large a voxel is on screen.
    //   jitterStd   static camera, 8 sub-pixel offsets: standard deviation of each pixel's luma (0..255).
    //               This is the frame-to-frame noise a slowly moving camera produces, and also exactly
    //               what temporal accumulation has to average away.
    //   reversal    camera walking forward 1.5 cm per frame: the part of a pixel's change that is undone
    //               one frame later (flicker rather than motion), mean per pixel, for single-sample
    //               frames ("raw") and for frames that each average 8 sub-pixel samples ("x8", what an
    //               ideal temporal accumulation converges to).
    await open(RES);
    report.flicker = {};
    const configs = {
      lodOff: { lodPx: 0 },
      lod1: { lodPx: 1, lodDither: 0 },
      lod1dither: { lodPx: 1, lodDither: 0.25 },
      lod2: { lodPx: 2, lodDither: 0.25 },
    };
    for (const view of ['across', 'lawn', 'over']) {
      await setView(view, 16);
      report.flicker[view] = {};
      for (const [name, opts] of Object.entries(configs)) {
        await setOptions({ ...BASE, ...opts });
        const r = await page.evaluate(
          ([wantImages]) => {
            const e = window.__engine;
            e.setManual(true);
            const W = 1024;
            const H = 576;
            const X = (2560 - W) / 2;
            const Y = (1440 - H) / 2;
            const NP = W * H;
            const luma = (buf, into) => {
              const l = into ?? new Float32Array(NP);
              for (let i = 0; i < NP; i++) l[i] = 0.2126 * buf[i * 4] + 0.7152 * buf[i * 4 + 1] + 0.0722 * buf[i * 4 + 2];
              return l;
            };
            const halton = (i, b) => {
              let f = 1;
              let r = 0;
              while (i > 0) {
                f /= b;
                r += f * (i % b);
                i = Math.floor(i / b);
              }
              return r;
            };
            const png = (buf) => {
              const c = document.createElement('canvas');
              c.width = W;
              c.height = H;
              const ctx = c.getContext('2d');
              const img = ctx.createImageData(W, H);
              for (let y = 0; y < H; y++) img.data.set(buf.subarray((H - 1 - y) * W * 4, (H - y) * W * 4), y * W * 4);
              ctx.putImageData(img, 0, 0);
              return c.toDataURL('image/png');
            };

            // bands by projected voxel size: 0 sky, 1 >= 4 px, 2 = 2..4 px, 3 = 1..2 px, 4 < 1 px
            const focal = 1440 / (2 * Math.tan((60 * Math.PI) / 360));
            const lodPx = e.options.lodPx;
            e.setOption('debug', 3);
            const dbuf = e.renderRead(X, Y, W, H, 0, 0);
            e.setOption('debug', 0);
            const band = new Uint8Array(NP);
            const bandCount = [0, 0, 0, 0, 0];
            for (let p = 0; p < NP; p++) {
              const v = dbuf[p * 4];
              let b = 0;
              if (v < 255) {
                const px = (focal * 0.025) / Math.max(0.125, v * 0.25);
                b = px >= 4 ? 1 : px >= 2 ? 2 : px >= 1 ? 3 : 4;
              }
              band[p] = b;
              bandCount[b]++;
            }

            // (a) static camera, 8 sub-pixel offsets
            const N = 8;
            const frames = [];
            let first = null;
            for (let i = 0; i < N; i++) {
              const buf = e.renderRead(X, Y, W, H, halton(i + 1, 2) - 0.5, halton(i + 1, 3) - 0.5);
              if (i === 0) first = buf;
              frames.push(luma(buf));
            }
            const std = new Float32Array(NP);
            const stdSum = [0, 0, 0, 0, 0];
            const over20 = [0, 0, 0, 0, 0];
            for (let p = 0; p < NP; p++) {
              let m = 0;
              for (let i = 0; i < N; i++) m += frames[i][p];
              m /= N;
              let v = 0;
              for (let i = 0; i < N; i++) v += (frames[i][p] - m) * (frames[i][p] - m);
              const s = Math.sqrt(v / N);
              std[p] = s;
              stdSum[band[p]] += s;
              if (s > 20) over20[band[p]]++;
            }

            // (b) walking forward 1.5 cm per frame
            const s0 = e.state();
            const eyeY = s0.y + 1.6;
            const cp = Math.cos(s0.pitch);
            const dir = [-Math.sin(s0.yaw) * cp, Math.sin(s0.pitch), -Math.cos(s0.yaw) * cp];
            const M = 8;
            const raw = [];
            const ss = [];
            for (let i = 0; i < M; i++) {
              e.setEye(s0.x + dir[0] * 0.015 * i, eyeY + dir[1] * 0.015 * i, s0.z + dir[2] * 0.015 * i, s0.yaw, s0.pitch);
              raw.push(luma(e.renderRead(X, Y, W, H, 0, 0)));
              const acc = new Float32Array(NP);
              const tmp = new Float32Array(NP);
              for (let k = 0; k < N; k++) {
                luma(e.renderRead(X, Y, W, H, halton(k + 1, 2) - 0.5, halton(k + 1, 3) - 0.5), tmp);
                for (let p = 0; p < NP; p++) acc[p] += tmp[p] / N;
              }
              ss.push(acc);
            }
            e.setEye(s0.x, eyeY, s0.z, s0.yaw, s0.pitch);
            const reversal = (seq) => {
              const sum = [0, 0, 0, 0, 0];
              for (let i = 2; i < M; i++) {
                for (let p = 0; p < NP; p++) {
                  const a = seq[i - 1][p] - seq[i - 2][p];
                  const b = seq[i][p] - seq[i - 1][p];
                  if (a * b < 0) sum[band[p]] += Math.min(Math.abs(a), Math.abs(b));
                }
              }
              return sum.map((v, b) => (bandCount[b] > 0 ? v / (bandCount[b] * (M - 2)) : 0));
            };
            const revRaw = reversal(raw);
            const revSS = reversal(ss);

            const names = ['sky', 'voxel>=4px', '2-4px', '1-2px', '<1px'];
            const bands = {};
            let all = 0;
            let allRaw = 0;
            let allSS = 0;
            for (let b = 1; b < 5; b++) {
              if (bandCount[b] === 0) continue;
              bands[names[b]] = {
                share: bandCount[b] / NP,
                jitterStd: stdSum[b] / bandCount[b],
                fracOver20: over20[b] / bandCount[b],
                reversalRaw: revRaw[b],
                reversalX8: revSS[b],
              };
              all += stdSum[b];
              allRaw += revRaw[b] * bandCount[b];
              allSS += revSS[b] * bandCount[b];
            }
            const solid = NP - bandCount[0];
            const total = { jitterStd: all / solid, reversalRaw: allRaw / solid, reversalX8: allSS / solid };

            let images = null;
            if (wantImages) {
              const diff = new Uint8Array(NP * 4);
              for (let p = 0; p < NP; p++) {
                const v = Math.min(255, std[p] * 6);
                diff[p * 4] = v;
                diff[p * 4 + 1] = v;
                diff[p * 4 + 2] = v;
                diff[p * 4 + 3] = 255;
              }
              images = { frame: png(first), std: png(diff) };
            }
            e.setManual(false);
            return { lodPx, total, bands, images };
          },
          [name === 'lodOff' || name === 'lod2'],
        );
        if (r.images) {
          for (const [k, url] of Object.entries(r.images)) writeFileSync(join(out, `flicker_${view}_${name}_${k}.png`), Buffer.from(url.split(',')[1], 'base64'));
        }
        report.flicker[view][name] = { total: r.total, bands: r.bands };
        const f = (v) => v.toFixed(2);
        console.log(`${view} ${name}: all  std ${f(r.total.jitterStd)} | reversal raw ${f(r.total.reversalRaw)} x8 ${f(r.total.reversalX8)}`);
        for (const [bn, b] of Object.entries(r.bands)) {
          console.log(`    ${bn.padEnd(11)} ${(b.share * 100).toFixed(0).padStart(3)}% of crop | std ${f(b.jitterStd)} | >20: ${(b.fracOver20 * 100).toFixed(1)}% | reversal raw ${f(b.reversalRaw)} x8 ${f(b.reversalX8)}`);
        }
      }
    }
    await setOptions(BASE);
    report.flickerConsole = problems(logs);
    save();
  }
} catch (err) {
  console.error('FAILED', err);
  console.log('console problems', JSON.stringify(problems(logs).slice(0, 12)));
  process.exitCode = 1;
} finally {
  save();
  await browser.close();
  await server.close();
}
