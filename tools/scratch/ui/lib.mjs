// Shared bits for the UI scratch scripts.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { OUT_DIR } from '../../lib/browser.mjs';

const PAGE = '/tools/scratch/ui/preview.html';

/** Finds the dev server that serves the preview: the shared one on 5173, or the fallback on 5174. */
export async function previewUrl() {
  if (process.env.UI_PREVIEW_URL) return process.env.UI_PREVIEW_URL;
  for (const port of [5173, 5174]) {
    const url = `http://localhost:${port}${PAGE}`;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
      if (res.ok) return url;
    } catch {
      // try the next port
    }
  }
  throw new Error('No Vite dev server found on :5173 or :5174 (start one with `npx vite --port 5174 --strictPort`)');
}

/** %TEMP%\voxel-game-verify\ui */
export function uiOutDir() {
  const dir = join(OUT_DIR, 'ui');
  mkdirSync(dir, { recursive: true });
  return dir;
}
