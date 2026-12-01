// Verification of the streaming terrain mode (?world=terrain) on the real GPU, headless Chrome, refresh-capped.
//   node tools/terrain/run.mjs smoke    terrain loads, player stands on it, console clean; garden still loads
//   node tools/terrain/run.mjs travel   2 km flight (frame times, memory), then walk / jump / dig / place / crates there
//   node tools/terrain/run.mjs perf     frame cost at the spawn point (TERRAIN_RES=2560x1440 for the 1440p run)
//   node tools/terrain/run.mjs snap     opens the production build in %TEMP%\voxel-game-verify\snap-terrain
// Results and images: %TEMP%\voxel-game-verify\terrain\.
import { createServer, preview } from 'vite';
import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, OUT_DIR, problems, sleep } from '../lib/browser.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const out = join(OUT_DIR, 'terrain');
mkdirSync(out, { recursive: true });
const stages = process.argv.slice(2);
const want = (s) => stages.includes(s);
const PORT = 5196;
const SNAP_PORT = 4191;
const [W, H] = (process.env.TERRAIN_RES || '1280x720').split('x').map(Number);
const Q = `world=terrain&seed=${process.env.TERRAIN_SEED || 1}&res=${W}x${H}`;

function smi() {
  try {
    const [util, mem, power] = execSync('nvidia-smi --query-gpu=utilization.gpu,memory.used,power.draw --format=csv,noheader,nounits').toString().trim().split(',').map(Number);
    return { util, memMiB: mem, powerW: power };
  } catch {
    return null;
  }
}

const snapOnly = stages.length === 1 && stages[0] === 'snap';
const server = snapOnly ? null : await createServer({ root, logLevel: 'warn', server: { port: PORT, strictPort: true, host: '127.0.0.1' } });
if (server) await server.listen();
const base = smi();
const { browser, page, logs } = await launch({ headless: true, uncapped: false, width: W, height: H });
const requests = [];
page.on('request', (req) => requests.push(req.url()));
const report = existsSync(join(out, 'results.json')) ? JSON.parse(readFileSync(join(out, 'results.json'), 'utf8')) : {};
const save = () => writeFileSync(join(out, 'results.json'), JSON.stringify(report, null, 2));
let failed = 0;
function check(name, ok, detail) {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${JSON.stringify(detail)}`);
}
async function open(query, port = PORT) {
  const t0 = Date.now();
  await page.goto(`http://127.0.0.1:${port}/?${query}`, { waitUntil: 'load', timeout: 300000 });
  await page.waitForFunction(() => window.__engine && window.__engine.ready, null, { timeout: 300000 });
  await page.evaluate(() => (window.__engine.physics ? window.__engine.physics.ready() : null));
  await sleep(500);
  const info = await page.evaluate(() => window.__engine.info());
  info.loadMs = Date.now() - t0;
  return info;
}
async function shot(name) {
  await sleep(300);
  await page.screenshot({ path: join(out, `${name}.png`) });
}
/** Walk, jump, dig, place, crates at the player's current position. */
async function playChecks(tag) {
  const r = await page.evaluate(async () => {
    const e = window.__engine;
    const raf = () => new Promise((r) => requestAnimationFrame(r));
    const res = {};
    const s0 = e.state();
    // walk 3 s, then jump while walking
    let maxOverlap = 0;
    let airTicks = 0;
    let s = s0;
    for (let i = 0; i < 360; i++) {
      s = e.step(1 / 120, { forward: 1, yaw: -Math.PI / 2 });
      maxOverlap = Math.max(maxOverlap, s.overlap);
      if (!s.grounded) airTicks++;
    }
    res.walk = { from: [s0.x, s0.y, s0.z], to: [s.x, s.y, s.z], moved: Math.hypot(s.x - s0.x, s.z - s0.z), ground: e.groundAt(s.x, s.z, 52), airTicks, maxOverlap };
    let peak = -1e9;
    const y0 = s.y;
    s = e.step(1 / 120, { jump: true });
    for (let i = 0; i < 150; i++) {
      s = e.step(1 / 120, {});
      peak = Math.max(peak, s.y - y0);
      maxOverlap = Math.max(maxOverlap, s.overlap);
    }
    res.jump = { peak, landed: s.grounded, feet: s.y, ground: e.groundAt(s.x, s.z, 52), maxOverlap };
    // dig a pit 1.2 m ahead, walk into it
    const px = s.x + 1.2;
    const gy = e.groundAt(px, s.z, 52);
    const dig = e.edit(px, gy, s.z, 0.45, 0);
    res.dig = { changed: dig.changed, ms: dig.totalMs, centre: e.voxelAt(px, gy - 0.2, s.z), groundAfter: e.groundAt(px, s.z, 52), groundBefore: gy };
    for (let i = 0; i < 4; i++) await raf();
    for (let i = 0; i < 120; i++) s = e.step(1 / 120, { forward: 1, yaw: -Math.PI / 2 });
    res.pit = { feet: s.y, x: s.x, overlap: s.overlap, grounded: s.grounded };
    // place a mound 1.5 m further on
    const mx = s.x + 1.5;
    const my = e.groundAt(mx, s.z, 52);
    const put = e.edit(mx, my + 0.1, s.z, 0.3, 1);
    res.place = { changed: put.changed, ms: put.totalMs, groundAfter: e.groundAt(mx, s.z, 52), groundBefore: my, overlap: e.state().overlap };
    // crates
    const cx = s.x;
    const cz = s.z + 2.5;
    const cg = e.groundAt(cx, cz, 52);
    const slots = e.spawnCrates(12, cx, cg + 1.2, cz);
    await new Promise((r) => setTimeout(r, 4000));
    const st = e.physics.stats();
    const ys = slots.map((q) => e.physics.bodyState(q)).filter(Boolean);
    res.crates = { spawned: slots.length, stats: { bodies: st.bodies, awake: st.awake, rescues: st.rescues, stepMs: st.stepMs }, groundY: cg, minY: Math.min(...ys.map((b) => b.y)), maxY: Math.max(...ys.map((b) => b.y)) };
    res.state = e.state();
    return res;
  });
  report[tag] = r;
  console.log(tag, JSON.stringify(r));
  check(`${tag}: walks on the ground`, r.walk.moved > 3 && r.walk.maxOverlap === 0 && Math.abs(r.walk.to[1] - r.walk.ground) < 0.4, r.walk);
  check(`${tag}: jump`, r.jump.peak > 0.5 && r.jump.landed && r.jump.maxOverlap === 0, r.jump);
  check(`${tag}: dig`, r.dig.changed > 1000 && r.dig.centre === 0 && r.dig.groundAfter < r.dig.groundBefore - 0.2 && r.pit.overlap === 0, { dig: r.dig, pit: r.pit });
  check(`${tag}: place`, r.place.changed > 1000 && r.place.groundAfter > r.place.groundBefore + 0.2 && r.place.overlap === 0, r.place);
  check(`${tag}: crates rest on the ground`, r.crates.spawned === 12 && r.crates.stats.bodies === 12 && r.crates.minY > r.crates.groundY - 0.6 && r.crates.maxY < r.crates.groundY + 2.5, r.crates);
}

try {
  if (want('smoke')) {
    const info = await open(Q);
    const st = await page.evaluate(() => window.__engine.state());
    report.smoke = { info, state: st, smiBase: base };
    console.log('info', JSON.stringify(info));
    check('terrain loaded', info.terrain && info.terrain.pending === 0 && info.terrain.overflow === 0, info.terrain);
    check('player stands on terrain', st.grounded && st.y > 9.9 && st.overlap === 0, st);
    await sleep(1500);
    await shot('spawn');
    await playChecks('spawnPlay');
    await shot('spawn-edits');
    check('console clean (terrain)', problems(logs).length === 0, problems(logs).slice(0, 5));
    logs.length = 0;
    const g = await open(`res=${W}x${H}`);
    const gs = await page.evaluate(() => window.__engine.state());
    check('garden unchanged', g.terrain === null && Math.abs(g.sizeMetres[0] - 48) < 1e-6 && gs.grounded && Math.abs(gs.y - 0.4) < 0.01, { size: g.sizeMetres, state: gs, bricks: g.atlasBricks });
    await sleep(800);
    check('console clean (garden)', problems(logs).length === 0, problems(logs).slice(0, 5));
    save();
  }

  if (want('travel')) {
    logs.length = 0;
    const info = await open(Q);
    const smiStart = smi();
    const smis = [];
    const timer = setInterval(() => smis.push(smi()?.memMiB), 10000);
    const r = await page.evaluate(
      async ([speed, dist, y]) => {
        const e = window.__engine;
        const raf = () => new Promise((r) => requestAnimationFrame(r));
        const s0 = e.state();
        let x = s0.x;
        const z = s0.z;
        const iv = [];
        const samples = [];
        let next = 0;
        let noGround = 0;
        let frames = 0;
        let last = await raf();
        while (x - s0.x < dist) {
          const now = await raf();
          iv.push(now - last);
          x += speed * Math.min(0.05, (now - last) / 1000);
          last = now;
          e.setEye(x, y, z, -Math.PI / 2, -0.3);
          frames++;
          if (!(e.groundAt(x, z, 52) > 0)) noGround++;
          if (x - s0.x >= next) {
            next += 100;
            const i = e.info();
            samples.push({ d: Math.round(x - s0.x), loaded: i.terrain.loaded.join('/'), pending: i.terrain.pending + i.terrain.flying, atlas: i.terrain.atlasUsed, chunks: i.terrain.chunks, r0: Math.round(i.terrain.loadedR[0]), r3: Math.round(i.terrain.loadedR[3]), heapMB: Math.round(i.jsHeapMB) });
          }
        }
        iv.splice(0, 5);
        const sorted = iv.slice().sort((a, b) => b - a);
        const i = e.info();
        return { frames, seconds: iv.reduce((s, v) => s + v, 0) / 1000, maxMs: sorted[0], over33: iv.filter((v) => v > 33).length, over17: iv.filter((v) => v > 17).length, worst5: sorted.slice(0, 5), meanMs: iv.reduce((s, v) => s + v, 0) / iv.length, noGround, samples, end: [x, y, z], terrain: i.terrain };
      },
      [16, 2050, 50],
    );
    clearInterval(timer);
    report.travel = { ...r, smiBase: base, smiStart, smiDuring: smis, smiEnd: smi(), startTerrain: info.terrain };
    console.log('travel', JSON.stringify(report.travel));
    const a = r.samples.map((s) => s.atlas);
    const c = r.samples.map((s) => s.chunks);
    check('2 km: ground everywhere', r.noGround === 0, { noGround: r.noGround, frames: r.frames });
    check('2 km: no frame over 33 ms', r.over33 === 0, { maxMs: r.maxMs, over33: r.over33, over17: r.over17, worst5: r.worst5 });
    check('2 km: columns / atlas / chunks bounded', r.samples.every((s) => s.loaded.split('/').every((n) => Number(n) <= 4096)) && Math.max(...a) < info.terrain.atlasCapacity && r.terrain.overflow === 0, { atlasMin: Math.min(...a), atlasMax: Math.max(...a), chunksMin: Math.min(...c), chunksMax: Math.max(...c), heap: r.samples.map((s) => s.heapMB).join(','), smi: smis.join(',') });
    await shot('travel-2km-air');
    // land: wait for the streaming to settle, then stand on the ground below
    const landed = await page.evaluate(async () => {
      const e = window.__engine;
      for (let i = 0; i < 600; i++) {
        const t = e.info().terrain;
        if (t.pending + t.flying === 0) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      const s = e.state();
      return e.place(s.x, s.z, -Math.PI / 2, -0.1);
    });
    check('landed 2 km out', landed.grounded && landed.overlap === 0, landed);
    await playChecks('farPlay');
    // jitter: standing still, consecutive frames must be identical
    const jit = await page.evaluate(([w, h]) => {
      const e = window.__engine;
      e.setManual(true);
      const a = e.renderRead(0, 0, w, h);
      const b = e.renderRead(0, 0, w, h);
      let n = 0;
      for (let i = 0; i < a.length; i += 4) if (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2]) n++;
      e.setManual(false);
      return n;
    }, [W, H]);
    report.travel.stillDiffPixels = jit;
    check('2 km out: still frames identical', jit === 0, { differingPixels: jit });
    await shot('travel-2km-ground');
    check('console clean (travel)', problems(logs).length === 0, problems(logs).slice(0, 5));
    save();
  }

  if (want('perf')) {
    const b0 = smi();
    await open(Q);
    await sleep(1500);
    const m = await page.evaluate(() => window.__engine.measure(480));
    const during = smi();
    const info = await page.evaluate(() => window.__engine.info());
    report[`perf_${W}x${H}`] = { smiBefore: base, smiLoaded: b0, smiDuring: during, measure: m, voxelTextureMB: info.voxelTextureMB, targetMB: info.targetMB, terrain: info.terrain, heapMB: info.jsHeapMB };
    console.log('perf', JSON.stringify(report[`perf_${W}x${H}`]));
    await shot(`perf-${W}x${H}`);
    save();
  }

  if (want('snap')) {
    logs.length = 0;
    requests.length = 0;
    const dir = join(OUT_DIR, 'snap-terrain');
    const pv = await preview({ root, logLevel: 'warn', build: { outDir: dir }, preview: { port: SNAP_PORT, strictPort: true, host: '127.0.0.1' } });
    try {
      const info = await open(Q, SNAP_PORT);
      const st = await page.evaluate(() => window.__engine.state());
      await sleep(1000);
      const foreign = requests.filter((u) => !u.startsWith(`http://127.0.0.1:${SNAP_PORT}/`) && !u.startsWith('blob:') && !u.startsWith('data:'));
      report.snap = { terrain: info.terrain, state: st, requests: requests.length, foreign };
      check('snapshot build: terrain loads, player grounded, local requests only', info.terrain && info.terrain.pending === 0 && st.grounded && foreign.length === 0 && problems(logs).length === 0, { requests: requests.length, foreign, problems: problems(logs).slice(0, 3), state: st });
      await shot('snap');
    } finally {
      await new Promise((r) => pv.httpServer.close(r));
    }
    save();
  }
} catch (err) {
  failed++;
  console.error('ERROR', err);
  console.log(JSON.stringify(problems(logs).slice(0, 8)));
} finally {
  await browser.close();
  if (server) await server.close();
}
console.log(failed === 0 ? 'ALL PASS' : `${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
