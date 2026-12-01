// Terrain generation worker: one chunk column per request (see vox/terrainGen.ts).
import { genColumn } from '../vox/terrainGen';

const scope = self as unknown as { onmessage: ((e: MessageEvent) => void) | null; postMessage(m: unknown, t: Transferable[]): void };
scope.onmessage = (e: MessageEvent): void => {
  const { seed, L, ci, ck } = e.data as { seed: number; L: number; ci: number; ck: number };
  const c = genColumn(seed, L, ci, ck);
  const t: Transferable[] = [c.top.buffer, c.bricks.buffer, c.occ.buffer];
  if (c.uni && c.chunks) t.push(c.uni.buffer, c.chunks.buffer);
  scope.postMessage(c, t);
};
