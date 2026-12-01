// Ad-hoc inspection helper: reports which platform fonts actually render a few UI elements.
//   node tools/scratch/ui/debug.mjs
import { launch, problems, sleep } from '../../lib/browser.mjs';
import { previewUrl } from './lib.mjs';

const { browser, context, page, logs } = await launch({ headless: true, width: 1280, height: 720 });
try {
  await page.goto(await previewUrl());
  await page.waitForFunction(() => window.__ui && window.__mock);
  await page.evaluate(() => window.__ui.openPanel('help'));
  await sleep(400);
  const cdp = await context.newCDPSession(page);
  await cdp.send('DOM.enable');
  await cdp.send('CSS.enable');
  const { root } = await cdp.send('DOM.getDocument');
  for (const selector of ['.vx-help .vx-key:nth-child(1)', '.vx-help-rows .vx-keys:nth-child(3) .vx-key', '.vx-help-desc', '.vx-panel-title', '.vx-help .vx-cap']) {
    const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
    if (!nodeId) {
      console.log(selector, '-> not found');
      continue;
    }
    const { fonts } = await cdp.send('CSS.getPlatformFontsForNode', { nodeId });
    const style = await page.evaluate((sel) => {
      const cs = getComputedStyle(document.querySelector(sel));
      return { text: document.querySelector(sel).textContent, weight: cs.fontWeight, size: cs.fontSize, family: cs.fontFamily };
    }, selector);
    console.log(selector, JSON.stringify(style), fonts.map((f) => `${f.familyName}(${f.glyphCount})`).join(', '));
  }
  for (const l of problems(logs)) console.log(`[console.${l.type}] ${l.text}`);
} finally {
  await browser.close();
}
