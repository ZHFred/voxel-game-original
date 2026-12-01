// Steady-state cost of the UI layer, measured on the real requestAnimationFrame loop of the preview harness.
//
// Allocation is measured with the V8 sampling heap profiler at a 1-byte interval with collected objects included,
// so every allocation made during the window is counted and attributed to the function that made it (a live-heap
// delta cannot do that: garbage that was already scavenged is invisible to it). Only functions served from
// /src/ui/ count as "UI"; the mock host in preview.ts and the browser's own per-frame timestamp are listed apart.
//
//   node tools/scratch/ui/perf.mjs [--size=2560x1440] [--seconds=5]
import { launch, problems, sleep } from '../../lib/browser.mjs';
import { previewUrl } from './lib.mjs';

const args = process.argv.slice(2);
const sizeArg = args.find((a) => a.startsWith('--size='));
const secondsArg = args.find((a) => a.startsWith('--seconds='));
const [width, height] = sizeArg ? sizeArg.slice(7).split('x').map(Number) : [1280, 720];
const seconds = secondsArg ? Number(secondsArg.slice(10)) : 5;

let failures = 0;
function check(name, ok, detail = '') {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `  -> ${detail}` : ''}`);
}

const { browser, context, page, logs } = await launch({ headless: true, width, height });
const cdp = await context.newCDPSession(page);

/** Flattens the sampling profile into [{ fn, url, line, bytes }] sorted by size. */
function flatten(profile) {
  const byKey = new Map();
  const walk = (node) => {
    if (node.selfSize > 0) {
      const f = node.callFrame;
      const file = f.url ? f.url.replace(/^https?:\/\/[^/]+/, '').replace(/\?.*$/, '') : '(native)';
      const key = `${file}\u0001${f.functionName || '(anonymous)'}\u0001${f.lineNumber + 1}`;
      byKey.set(key, (byKey.get(key) ?? 0) + node.selfSize);
    }
    for (const child of node.children ?? []) walk(child);
  };
  walk(profile.head);
  return [...byKey.entries()]
    .map(([key, bytes]) => {
      const [url, fn, line] = key.split('\u0001');
      return { url, fn, line: Number(line), bytes };
    })
    .sort((a, b) => b.bytes - a.bytes);
}

/**
 * Runs `setup`, warms the JIT, then profiles `seconds` of the real frame loop.
 * Returns bytes per second allocated by UI functions and by everything else, plus DOM mutation counts.
 * `settleMs` is how long the real loop runs before the profile starts; scenarios with changing data need a few
 * seconds so that code paths the synchronous warm-up never took are optimized too. With `warm: false` there is no
 * warm-up at all: the profile then shows what the JIT tiers cost right after a component first appears.
 */
async function measure(label, setup, settleMs = 2500, warm = true) {
  await page.goto(await previewUrl());
  await page.waitForFunction(() => window.__ui && window.__mock);
  await page.evaluate(() => window.__mock.freeze(true));
  await setup();
  if (warm) {
    await sleep(500);
    // Warm up: many synchronous frames whose timestamps end at "now", so the real loop continues seamlessly.
    await page.evaluate(() => {
      const ui = window.__ui;
      const n = 150000;
      let t = performance.now() - n * 6.94;
      for (let i = 0; i < n; i++) ui.update((t += 6.94));
    });
  }
  await sleep(settleMs);
  await cdp.send('HeapProfiler.collectGarbage');

  await page.evaluate(() => {
    const kinds = { childList: 0, attributes: 0, characterData: 0 };
    const observer = new MutationObserver((list) => {
      for (const m of list) kinds[m.type]++;
    });
    observer.observe(document.getElementById('ui'), { subtree: true, childList: true, attributes: true, characterData: true });
    window.__perf = { kinds, observer, frames: window.__mock.counters.frames, t0: performance.now() };
  });
  await cdp.send('HeapProfiler.startSampling', {
    samplingInterval: 1,
    includeObjectsCollectedByMajorGC: true,
    includeObjectsCollectedByMinorGC: true,
  });
  await sleep(seconds * 1000);
  const { profile } = await cdp.send('HeapProfiler.stopSampling');
  const run = await page.evaluate(() => {
    const p = window.__perf;
    p.observer.disconnect();
    return { kinds: p.kinds, frames: window.__mock.counters.frames - p.frames, elapsed: (performance.now() - p.t0) / 1000 };
  });

  const rows = flatten(profile);
  const ui = rows.filter((r) => r.url.includes('/src/ui/'));
  const other = rows.filter((r) => !r.url.includes('/src/ui/'));
  const sum = (list) => list.reduce((s, r) => s + r.bytes, 0);
  const uiBytesPerSecond = sum(ui) / run.elapsed;
  const otherBytesPerSecond = sum(other) / run.elapsed;
  const fps = run.frames / run.elapsed;

  console.log(`\n== ${label}: ${run.frames} frames in ${run.elapsed.toFixed(2)} s (${fps.toFixed(1)} FPS) ==`);
  console.log(`   UI layer (/src/ui/): ${uiBytesPerSecond.toFixed(1)} bytes/s = ${(sum(ui) / Math.max(1, run.frames)).toFixed(2)} bytes/frame`);
  for (const r of ui.slice(0, 12)) console.log(`     ${(r.bytes / run.elapsed).toFixed(1).padStart(10)} B/s  ${r.url}:${r.line}  ${r.fn}`);
  console.log(`   everything else:     ${otherBytesPerSecond.toFixed(1)} bytes/s`);
  for (const r of other.slice(0, 6)) console.log(`     ${(r.bytes / run.elapsed).toFixed(1).padStart(10)} B/s  ${r.url}:${r.line}  ${r.fn}`);
  console.log(`   DOM mutations: ${JSON.stringify(run.kinds)}`);
  return { uiBytesPerSecond, otherBytesPerSecond, fps, frames: run.frames, kinds: run.kinds, ui };
}

/** Wall-clock cost of update() in a tight loop (the JIT is warm; timestamps advance one 144 Hz frame per call). */
async function timeUpdate(label) {
  const micros = await page.evaluate(() => {
    const ui = window.__ui;
    const n = 400000;
    let t = performance.now();
    const t0 = performance.now();
    for (let i = 0; i < n; i++) ui.update((t += 6.94));
    return ((performance.now() - t0) / n) * 1000;
  });
  console.log(`   update() ${label}: ${micros.toFixed(3)} us per call (simulated 144 Hz, includes the periodic refreshes)`);
  return micros;
}

try {
  // A. Steady HUD: nothing on screen changes.
  const hud = await measure('HUD, steady values', () => page.evaluate(() => window.__mock.setPlaying(true)));
  check('steady HUD: UI functions allocate nothing', hud.uiBytesPerSecond === 0, `${hud.uiBytesPerSecond.toFixed(1)} B/s`);
  check('steady HUD: zero DOM mutations', hud.kinds.childList + hud.kinds.attributes + hud.kinds.characterData === 0, JSON.stringify(hud.kinds));
  const hudMicros = await timeUpdate('HUD only');
  check('update() with HUD only costs < 1 us', hudMicros < 1, `${hudMicros.toFixed(3)} us`);

  // B. Steady HUD + stats panel (4 Hz poll, 15 Hz graph).
  const stats = await measure('HUD + stats panel, steady values', () =>
    page.evaluate(() => {
      window.__mock.setPlaying(true);
      window.__ui.setStatsVisible(true);
    }),
  );
  check('steady stats: UI functions allocate nothing (4 Hz poll + 15 Hz graph redraw)', stats.uiBytesPerSecond === 0, `${stats.uiBytesPerSecond.toFixed(1)} B/s`);
  check('steady stats: zero DOM mutations', stats.kinds.childList + stats.kinds.attributes + stats.kinds.characterData === 0, JSON.stringify(stats.kinds));
  const statsMicros = await timeUpdate('HUD + stats');
  check('update() with stats visible costs < 10 us on average', statsMicros < 10, `${statsMicros.toFixed(3)} us`);

  // C. Menu open (not playing): the frame loop still calls update().
  const menu = await measure('menu open', async () => {});
  check('menu open: UI functions allocate nothing', menu.uiBytesPerSecond === 0, `${menu.uiBytesPerSecond.toFixed(1)} B/s`);
  check('menu open: zero DOM mutations', menu.kinds.childList + menu.kinds.attributes + menu.kinds.characterData === 0, JSON.stringify(menu.kinds));

  // D. Live values: FPS, clock, position, target, the stats rows and the frame history all change.
  const live = await measure(
    'HUD + stats panel, live values',
    () =>
      page.evaluate(() => {
        window.__mock.setPlaying(true);
        window.__ui.setStatsVisible(true);
        window.__mock.freeze(false);
      }),
    12000,
  );
  check('live values: no nodes are created or removed', live.kinds.childList === 0, JSON.stringify(live.kinds));
  const writesPerSecond = (live.kinds.characterData + live.kinds.attributes) / (live.frames / live.fps);
  console.log(`   DOM writes with everything changing: ${writesPerSecond.toFixed(1)} per second`);
  // New text needs new strings; the graph itself must stay free even though every sample changes.
  const graphFunctions = ['draw', 'trace', 'peakHundredths', 'recentMeanTenths'];
  const graphBytes = live.ui.filter((r) => graphFunctions.includes(r.fn)).reduce((s, r) => s + r.bytes, 0) / (live.frames / live.fps);
  check(`live values: graph redraws allocate < 500 B/s (measured ${graphBytes.toFixed(1)} B/s)`, graphBytes < 500);
  check(`live values: UI total stays < 4 KB/s (measured ${live.uiBytesPerSecond.toFixed(1)} B/s, strings for changed text)`, live.uiBytesPerSecond < 4096);

  // D2. The same without any warm-up, for information: garbage made by the cold JIT tiers during the first
  // seconds after the stats panel appears (interpreted code boxes every float).
  const cold = await measure(
    'HUD + stats panel, live values, COLD (first seconds, informational)',
    () =>
      page.evaluate(() => {
        window.__mock.setPlaying(true);
        window.__ui.setStatsVisible(true);
        window.__mock.freeze(false);
      }),
    0,
    false,
  );
  console.log(`   cold start: ${(cold.uiBytesPerSecond / 1024).toFixed(1)} KB/s from the UI during the first ${seconds} s`);

  // E. Benchmark + stress cards over the HUD.
  const cards = await measure('HUD + stress card, steady values', () =>
    page.evaluate(() => {
      window.__mock.setPlaying(true);
      window.__mock.setStress(true);
    }),
  );
  check('steady stress card: UI functions allocate nothing', cards.uiBytesPerSecond === 0, `${cards.uiBytesPerSecond.toFixed(1)} B/s`);

  const bad = problems(logs);
  for (const l of bad) console.log(`[console.${l.type}] ${l.text}`);
  check('zero console errors / warnings / page errors', bad.length === 0, `${bad.length} problems`);
} catch (error) {
  failures++;
  console.log(`FAIL  script error: ${error && error.stack ? error.stack : error}`);
} finally {
  await browser.close();
}

console.log(failures === 0 ? `\nALL CHECKS PASSED (${width}x${height})` : `\n${failures} CHECK(S) FAILED (${width}x${height})`);
process.exit(failures === 0 ? 0 : 1);
