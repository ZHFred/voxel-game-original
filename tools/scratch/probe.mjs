// Ad-hoc measurements: opens the dev build in headless Chrome (capped at the refresh rate) and runs a
// snippet in the page.
//   node tools/scratch/probe.mjs <snippet.js> [1280x720]
// The snippet is the body of an async function; `e` is window.__engine, T the origin of the centre
// tile (metres), GROUND the ground height. Whatever it returns is printed as JSON.
import { createServer } from 'vite';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, problems, sleep } from '../lib/browser.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const code = readFileSync(process.argv[2], 'utf8');
const [W, H] = (process.argv[3] || '1280x720').split('x').map(Number);
const PORT = 5197;
const server = await createServer({ root, logLevel: 'warn', server: { port: PORT, strictPort: true, host: '127.0.0.1' } });
await server.listen();
const { browser, page, logs } = await launch({ headless: true, uncapped: false, width: W, height: H });
try {
  await page.goto(`http://127.0.0.1:${PORT}/?res=${W}x${H}`, { waitUntil: 'load', timeout: 300000 });
  await page.waitForFunction(() => window.__engine && window.__engine.ready, null, { timeout: 300000 });
  await page.evaluate(() => (window.__engine.physics ? window.__engine.physics.ready() : null));
  await sleep(500);
  const result = await page.evaluate(`(async () => { const e = window.__engine; const T = 16; const GROUND = 0.4; const sleep = (ms) => new Promise((r) => setTimeout(r, ms)); ${code}\n })()`);
  console.log(JSON.stringify(result, null, 1));
  const bad = problems(logs);
  if (bad.length) console.log('console problems', JSON.stringify(bad.slice(0, 8)));
} finally {
  await browser.close();
  await server.close();
}
