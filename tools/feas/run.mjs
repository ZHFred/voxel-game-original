// Runs the feasibility benchmark in headless Chrome on the real GPU (2560x1440, uncapped frame rate)
// and writes results + screenshots to %TEMP%\voxel-game-verify\feas\.
// Starts and stops its own Vite dev server, so nothing is left running.
//   node tools/feas/run.mjs [quick]
import { createServer } from 'vite';
import { execSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, OUT_DIR, problems, sleep } from '../lib/browser.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const out = join(OUT_DIR, 'feas');
mkdirSync(out, { recursive: true });
const quick = process.argv.includes('quick');
const PORT = 5199;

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

function procMem() {
  try {
    const txt = execSync(`powershell -NoProfile -ExecutionPolicy Bypass -File "${join(here, 'procmem.ps1')}"`).toString();
    const res = {};
    for (const line of txt.split(/\r?\n/)) {
      const m = line.match(/^(\S+)\s+(\d+)\s+(\d+)$/);
      if (!m) continue;
      const v = { workingSetMB: Math.round(Number(m[2]) / 1048576), privateMB: Math.round(Number(m[3]) / 1048576) };
      if (!res[m[1]] || res[m[1]].privateMB < v.privateMB) res[m[1]] = v; // keep the largest process of each type
    }
    for (const k of Object.keys(res)) {
      if (k !== 'renderer' && k !== 'gpu-process' && k !== 'browser') delete res[k];
    }
    return res;
  } catch (e) {
    return { error: String(e) };
  }
}

const server = await createServer({ root, logLevel: 'warn', server: { port: PORT, strictPort: true, host: '127.0.0.1' } });
await server.listen();
const { browser, page, logs } = await launch({ headless: true, uncapped: true, width: 2560, height: 1440 });
const results = [];
const memory = {};
try {
  memory.beforeLoad = { smi: smi(), proc: procMem() };
  const tLoad = Date.now();
  await page.goto(`http://127.0.0.1:${PORT}/tools/feas/index.html`, { waitUntil: 'load', timeout: 300000 });
  await page.waitForFunction(() => window.__feas !== undefined, null, { timeout: 300000 });
  const loadMs = Date.now() - tLoad;
  await sleep(1500);
  memory.afterLoad = { smi: smi(), proc: procMem() };

  const run = async (name, cfg, opts = {}) => {
    await page.evaluate((c) => window.__feas.setConfig(c), cfg);
    await sleep(opts.settle ?? 500);
    const r = await page.evaluate(([f, ms]) => window.__feas.measure(f, ms), [opts.frames ?? 240, opts.maxMs ?? 4000]);
    r.name = name;
    r.smi = smi();
    if (opts.shot) await page.screenshot({ path: join(out, `${name}.png`) });
    results.push(r);
    const fmt = (o) =>
      Object.entries(o)
        .map(([k, v]) => `${k}=${v.toFixed(2)}`)
        .join(' ');
    console.log(
      `${name.padEnd(30)} ${r.frameMs.toFixed(2).padStart(8)} ms ${r.fps.toFixed(1).padStart(7)} fps  1%low ${r.low1Fps.toFixed(1).padStart(6)}  pass[${fmt(r.pass)}]  timer[${fmt(r.gpu)}]  faces ${(r.faces / 1e6).toFixed(2)}M  shadowFaces ${r.shadowFaces.map((v) => (v / 1e6).toFixed(2)).join('/')}M  draws ${r.draws}  smi ${r.smi ? `${r.smi.util}% ${r.smi.powerW}W ${r.smi.memMiB}MiB` : 'n/a'}`,
    );
    return r;
  };

  const P = { mode: 'pull', cull: true, cascades: 4, lodPx: 1, showSteps: false };
  await run('pull-t1-eye-lod0-noshadow', { ...P, tiles: 1, view: 'eye', lodPx: 0, cascades: 0 });
  await run('pull-t1-eye-lod0', { ...P, tiles: 1, view: 'eye', lodPx: 0 }, { shot: true });
  await run('pull-t1-bed-lod0', { ...P, tiles: 1, view: 'bed', lodPx: 0 }, { shot: true });
  if (!quick) {
    await run('pull-t1-tree-lod0', { ...P, tiles: 1, view: 'tree', lodPx: 0 }, { shot: true });
    await run('pull-t1-over-lod0-nocull', { ...P, tiles: 1, view: 'over', lodPx: 0, cull: false, cascades: 0 }, { shot: true });
    await run('inst-t1-over-lod0', { ...P, mode: 'inst', tiles: 1, view: 'over', lodPx: 0 });
    memory.afterInst = { smi: smi(), proc: procMem() };
    for (const px of [1, 2, 4]) {
      for (const view of ['eye', 'across', 'over']) {
        await run(`pull-t4-${view}-px${px}`, { ...P, tiles: 4, view, lodPx: px }, { shot: true, maxMs: 5000 });
      }
    }
  }

  const M = { mode: 'march', maxSteps: 256, showSteps: false };
  await run('march-t1-eye-primary', { ...M, tiles: 1, view: 'eye', shadowRays: 0, aoRays: 0 }, { settle: 6000 });
  memory.afterMarch = { smi: smi(), proc: procMem() };
  await run('march-t1-eye-shadow', { ...M, tiles: 1, view: 'eye', shadowRays: 1, aoRays: 0 }, { shot: true });
  await run('march-t1-bed-shadow', { ...M, tiles: 1, view: 'bed', shadowRays: 1, aoRays: 0 }, { shot: true });
  if (!quick) {
    await run('march-t1-tree-shadow', { ...M, tiles: 1, view: 'tree', shadowRays: 1, aoRays: 0 }, { shot: true });
    for (const view of ['eye', 'across', 'over']) {
      await run(`march-t4-${view}-primary`, { ...M, tiles: 4, view, shadowRays: 0, aoRays: 0 });
      await run(`march-t4-${view}-shadow`, { ...M, tiles: 4, view, shadowRays: 1, aoRays: 0 }, { shot: true });
      await run(`march-t4-${view}-shadow-ao4`, { ...M, tiles: 4, view, shadowRays: 1, aoRays: 4 }, { shot: true });
    }
    await run('march-t4-eye-steps', { ...M, tiles: 4, view: 'eye', shadowRays: 1, aoRays: 0, showSteps: true }, { shot: true, frames: 30 });
    await run('march-t4-across-steps', { ...M, tiles: 4, view: 'across', shadowRays: 1, aoRays: 0, showSteps: true }, { shot: true, frames: 30 });
  }

  const info = await page.evaluate(() => window.__feas.info);
  info.loadMs = loadMs;
  const bad = problems(logs);
  writeFileSync(join(out, 'results.json'), JSON.stringify({ info, memory, results, console: logs }, null, 2));
  console.log('\nINFO', JSON.stringify(info, null, 1));
  console.log('\nMEMORY', JSON.stringify(memory));
  console.log(`\nconsole problems: ${bad.length}`);
  for (const b of bad.slice(0, 12)) console.log(`  [${b.type}] ${b.text.slice(0, 600)}`);
} catch (e) {
  console.error('RUN FAILED', e);
  for (const l of logs.slice(-20)) console.log(`  [${l.type}] ${l.text.slice(0, 1500)}`);
} finally {
  await browser.close();
  await server.close();
}
