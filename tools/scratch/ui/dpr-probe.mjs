// What the graph canvas gets at other device pixel ratios: backing store size versus the CSS box, and what a
// ResizeObserver reports for the device-pixel content box under Playwright's device-scale emulation.
//
//   node tools/scratch/ui/dpr-probe.mjs
import { launch, sleep } from '../../lib/browser.mjs';
import { previewUrl } from './lib.mjs';

const { browser } = await launch({ headless: true, width: 1280, height: 720 });
try {
  for (const dpr of [1, 1.25, 1.5, 2, 3]) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: dpr });
    const page = await context.newPage();
    await page.goto(await previewUrl());
    await page.waitForFunction(() => window.__ui && window.__mock);
    await page.evaluate(() => {
      window.__mock.setPlaying(true);
      window.__ui.setStatsVisible(true);
    });
    await sleep(600);
    const info = await page.evaluate(
      () =>
        new Promise((resolve) => {
          const canvas = document.querySelector('.vx-graph-canvas');
          const observer = new ResizeObserver((entries) => {
            const entry = entries[0];
            observer.disconnect();
            const device = entry.devicePixelContentBoxSize?.[0];
            const rect = canvas.getBoundingClientRect();
            resolve({
              devicePixelRatio: window.devicePixelRatio,
              backingStore: `${canvas.width}x${canvas.height}`,
              cssBox: `${rect.width.toFixed(2)}x${rect.height.toFixed(2)}`,
              cssBoxTimesDpr: `${(rect.width * window.devicePixelRatio).toFixed(2)}x${(rect.height * window.devicePixelRatio).toFixed(2)}`,
              devicePixelContentBox: device ? `${device.inlineSize}x${device.blockSize}` : 'n/a',
            });
          });
          observer.observe(canvas, { box: 'device-pixel-content-box' });
        }),
    );
    console.log(`dpr ${dpr}: ${JSON.stringify(info)}`);
    await context.close();
  }
} finally {
  await browser.close();
}
