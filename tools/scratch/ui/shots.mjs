// Screenshots of every UI component / state at 2560x1440 and 1280x720, taken from the preview harness.
//
//   node tools/scratch/ui/shots.mjs                 all scenarios, both sizes
//   node tools/scratch/ui/shots.mjs menu report     only scenarios whose name contains "menu" or "report"
//   node tools/scratch/ui/shots.mjs --size=1280x720 only one size
//   node tools/scratch/ui/shots.mjs --dpr=2 hud     device pixel ratio 2 (file names get an "@2x" suffix)
//
// Output: %TEMP%\voxel-game-verify\ui\<scenario>-<width>x<height>.png (plus a few close-up crops).
import { join } from 'node:path';
import { launch, problems, sleep } from '../../lib/browser.mjs';
import { previewUrl, uiOutDir } from './lib.mjs';

const URL = await previewUrl();
const outDir = uiOutDir();

const args = process.argv.slice(2);
const sizeArg = args.find((a) => a.startsWith('--size='));
const dprArg = args.find((a) => a.startsWith('--dpr='));
const dpr = dprArg ? Number(dprArg.slice(6)) : 1;
const tag = dpr === 1 ? '' : `@${dpr}x`;
const filters = args.filter((a) => !a.startsWith('--'));
const sizes = sizeArg
  ? [sizeArg.slice(7).split('x').map(Number)]
  : [
      [2560, 1440],
      [1280, 720],
    ];

/** Close-up crops: [suffix, (width, height) => clip rectangle]. */
const crop = {
  topLeft: ['tl', (w, h) => ({ x: 0, y: 0, width: Math.round(w * 0.36), height: Math.round(h * 0.3) })],
  topRight: ['tr', (w, h) => ({ x: Math.round(w * 0.6), y: 0, width: Math.round(w * 0.4), height: Math.round(h * 0.75) })],
  topCenter: ['tc', (w, h) => ({ x: Math.round(w * 0.2), y: 0, width: Math.round(w * 0.6), height: Math.round(h * 0.22) })],
  bottom: ['bottom', (w, h) => ({ x: Math.round(w * 0.25), y: Math.round(h * 0.72), width: Math.round(w * 0.5), height: Math.round(h * 0.28) })],
  center: ['center', (w, h) => ({ x: Math.round(w * 0.3), y: Math.round(h * 0.18), width: Math.round(w * 0.4), height: Math.round(h * 0.7) })],
  middle: ['mid', (w, h) => ({ x: Math.round(w * 0.4), y: Math.round(h * 0.4), width: Math.round(w * 0.2), height: Math.round(h * 0.2) })],
  left: ['left', (w, h) => ({ x: 0, y: 0, width: Math.round(w * 0.38), height: h })],
  right: ['right', (w, h) => ({ x: Math.round(w * 0.35), y: 0, width: Math.round(w * 0.65), height: h })],
};

/** [name, setup(page), crops?] - every scenario starts from a freshly loaded preview with frozen mock data. */
const scenarios = [
  ['menu-first', async () => {}, [crop.center]],
  [
    'menu-return',
    async (page) => {
      await page.evaluate(() => {
        window.__mock.host.applyPreset('extreme');
        window.__mock.setPlaying(true);
        window.__mock.setPlaying(false);
      });
    },
    [crop.center],
  ],
  [
    'menu-stress-stats',
    async (page) => {
      await page.evaluate(() => {
        window.__mock.setStress(true);
        window.__ui.setStatsVisible(true);
      });
    },
  ],
  [
    'menu-hover',
    async (page) => {
      await page.hover('.vx-menu .vx-preset:nth-child(1)');
    },
    [crop.center],
  ],
  ['settings-top', async (page) => page.evaluate(() => window.__ui.openPanel('settings')), [crop.left]],
  [
    'settings-mid',
    async (page) => {
      await page.evaluate(() => window.__ui.openPanel('settings'));
      await sleep(300);
      await page.evaluate(() => {
        const body = document.querySelector('.vx-settings .vx-panel-body');
        body.scrollTop = body.scrollHeight * 0.38;
      });
    },
    [crop.left],
  ],
  [
    'settings-bottom',
    async (page) => {
      await page.evaluate(() => {
        window.__ui.openPanel('settings');
        window.__ui.setStatsVisible(true);
      });
      await sleep(300);
      await page.evaluate(() => {
        const body = document.querySelector('.vx-settings .vx-panel-body');
        body.scrollTop = body.scrollHeight;
      });
    },
    [crop.left],
  ],
  ['help', async (page) => page.evaluate(() => window.__ui.openPanel('help'))],
  [
    'hud',
    async (page) => page.evaluate(() => window.__mock.setPlaying(true)),
    [crop.topLeft, crop.bottom, crop.middle],
  ],
  [
    'hud-stats',
    async (page) =>
      page.evaluate(() => {
        window.__mock.setPlaying(true);
        window.__ui.setStatsVisible(true);
      }),
    [crop.topRight],
  ],
  [
    'bench',
    async (page) => {
      await page.evaluate(() => {
        window.__mock.setPlaying(true);
        window.__mock.startBench(5);
      });
      await sleep(2200);
    },
    [crop.topCenter],
  ],
  ['report-pass', async (page) => page.evaluate(() => window.__ui.showBenchmarkReport(window.__mock.makeReport('pass')))],
  ['report-fail', async (page) => page.evaluate(() => window.__ui.showBenchmarkReport(window.__mock.makeReport('fail')))],
  ['report-vsync', async (page) => page.evaluate(() => window.__ui.showBenchmarkReport(window.__mock.makeReport('vsync')))],
  [
    'report-bottom',
    async (page) => {
      await page.evaluate(() => window.__ui.showBenchmarkReport(window.__mock.makeReport('fail')));
      await sleep(300);
      await page.evaluate(() => {
        const body = document.querySelector('.vx-report .vx-panel-body');
        body.scrollTop = body.scrollHeight;
      });
    },
  ],
  [
    // More stat rows than fit in one column: the panel widens to two columns.
    'stats-many',
    async (page) => {
      await page.evaluate(() => {
        window.__mock.setPlaying(true);
        window.__mock.setStatsLoad(22);
        window.__ui.setStatsVisible(true);
      });
      await sleep(700);
    },
    [crop.right],
  ],
  [
    // ...and to three when two are not enough.
    'stats-huge',
    async (page) => {
      await page.evaluate(() => {
        window.__mock.setPlaying(true);
        window.__mock.setStatsLoad(58);
        window.__ui.setStatsVisible(true);
      });
      await sleep(700);
    },
    [crop.right],
  ],
  [
    'stress',
    async (page) =>
      page.evaluate(() => {
        window.__mock.setPlaying(true);
        window.__mock.setStress(true);
        window.__ui.setStatsVisible(true);
      }),
    [crop.topCenter],
  ],
  [
    'toasts',
    async (page) => {
      await page.evaluate(() => {
        window.__mock.setPlaying(true);
        window.__ui.toast('天气已切换：暴雨', 60000);
        window.__ui.toast('飞行模式：开', 60000);
        window.__ui.toast('截图已保存到下载目录', 60000);
      });
    },
    [crop.bottom],
  ],
  [
    'hidden',
    async (page) =>
      page.evaluate(() => {
        window.__mock.setPlaying(true);
        window.__ui.setVisible(false);
      }),
  ],
];

const selected = filters.length ? scenarios.filter(([name]) => filters.some((f) => name.includes(f))) : scenarios;
let failed = false;

for (const [width, height] of sizes) {
  const launched = await launch({ headless: true, width, height });
  const { browser, logs } = launched;
  let { page } = launched;
  try {
    if (dpr !== 1) {
      // The shared launcher pins the device pixel ratio to 1; open a second context for other ratios.
      const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: dpr });
      page = await context.newPage();
      page.on('console', (msg) => logs.push({ type: msg.type(), text: msg.text() }));
      page.on('pageerror', (err) => logs.push({ type: 'pageerror', text: String(err && err.stack ? err.stack : err) }));
    }
    for (const [name, setup, crops = []] of selected) {
      await page.goto(URL);
      await page.waitForFunction(() => window.__ui && window.__mock, null, { timeout: 20000 });
      await page.evaluate(() => window.__mock.freeze(true));
      await page.mouse.move(2, 2);
      await setup(page);
      await sleep(450); // let the 160-240 ms transitions settle
      const file = join(outDir, `${name}-${width}x${height}${tag}.png`);
      await page.screenshot({ path: file });
      console.log(file);
      for (const [suffix, rect] of crops) {
        const cropFile = join(outDir, `${name}-${width}x${height}${tag}-${suffix}.png`);
        await page.screenshot({ path: cropFile, clip: rect(width, height) });
        console.log(cropFile);
      }
    }
    const bad = problems(logs);
    if (bad.length) {
      failed = true;
      for (const l of bad) console.log(`[console.${l.type}] ${l.text}`);
    }
  } finally {
    await browser.close();
  }
}

console.log(failed ? 'FAILED: console problems found' : 'OK: no console errors or warnings');
process.exit(failed ? 1 : 0);
