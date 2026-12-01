// Shared launcher for the verification / benchmark scripts.
// Drives the locally installed Chrome through playwright-core (no browser download).
import { chromium } from 'playwright-core';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

export const CHROME_PATHS = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
];

export const OUT_DIR = process.env.VOXEL_VERIFY_DIR || join(tmpdir(), 'voxel-game-verify');

export function ensureOutDir() {
  if (!existsSync(OUT_DIR)) mkdirSync(OUT_DIR, { recursive: true });
  return OUT_DIR;
}

export function findChrome() {
  const fromEnv = process.env.CHROME_PATH;
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  for (const p of CHROME_PATHS) if (existsSync(p)) return p;
  throw new Error('Chrome/Edge executable not found; set CHROME_PATH');
}

/**
 * @param {{ headless?: boolean, uncapped?: boolean, width?: number, height?: number, extraArgs?: string[] }} opts
 */
export async function launch(opts = {}) {
  const { headless = true, uncapped = false, width = 2560, height = 1440, extraArgs = [] } = opts;
  const args = [
    '--ignore-gpu-blocklist',
    '--enable-gpu',
    '--use-angle=d3d11',
    '--force_high_performance_gpu',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-features=CalculateNativeWinOcclusion',
    '--autoplay-policy=no-user-gesture-required',
    `--window-size=${width},${height}`,
    ...extraArgs,
  ];
  if (uncapped) args.push('--disable-frame-rate-limit', '--disable-gpu-vsync');
  const browser = await chromium.launch({ executablePath: findChrome(), headless, args });
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  /** @type {{type: string, text: string}[]} */
  const logs = [];
  page.on('console', (msg) => logs.push({ type: msg.type(), text: msg.text() }));
  page.on('pageerror', (err) => logs.push({ type: 'pageerror', text: String(err && err.stack ? err.stack : err) }));
  page.on('crash', () => logs.push({ type: 'crash', text: 'page crashed' }));
  page.on('requestfailed', (req) => logs.push({ type: 'requestfailed', text: `${req.url()} ${req.failure()?.errorText ?? ''}` }));
  return { browser, context, page, logs };
}

export function printLogs(logs, filter = () => true) {
  for (const l of logs) if (filter(l)) console.log(`[console.${l.type}] ${l.text}`);
}

export function problems(logs) {
  return logs.filter((l) => l.type === 'error' || l.type === 'warning' || l.type === 'pageerror' || l.type === 'crash' || l.type === 'requestfailed');
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
