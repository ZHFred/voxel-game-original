// GPU pass timing with EXT_disjoint_timer_query_webgl2. Results arrive a few frames late; each
// pass keeps a smoothed value for display and an accumulator for measurement windows.

interface Pending {
  query: WebGLQuery;
  name: string;
}

interface PassStat {
  smooth: number;
  sum: number;
  count: number;
}

export class GpuTimer {
  readonly available: boolean;
  enabled = true;
  private gl: WebGL2RenderingContext;
  private ext: { TIME_ELAPSED_EXT: number; GPU_DISJOINT_EXT: number } | null;
  private pool: WebGLQuery[] = [];
  private pending: Pending[] = [];
  private open = false;
  private stats = new Map<string, PassStat>();

  constructor(gl: WebGL2RenderingContext) {
    this.gl = gl;
    this.ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
    this.available = this.ext !== null;
  }

  begin(name: string): void {
    if (!this.ext || !this.enabled || this.open || this.pending.length > 240) return;
    const gl = this.gl;
    const query = this.pool.pop() ?? gl.createQuery();
    if (!query) return;
    gl.beginQuery(this.ext.TIME_ELAPSED_EXT, query);
    this.pending.push({ query, name });
    this.open = true;
  }

  end(): void {
    if (!this.ext || !this.open) return;
    this.gl.endQuery(this.ext.TIME_ELAPSED_EXT);
    this.open = false;
  }

  /** Collect finished queries. Call once per frame, outside begin/end. */
  poll(): void {
    if (!this.ext) return;
    const gl = this.gl;
    const disjoint = gl.getParameter(this.ext.GPU_DISJOINT_EXT) as boolean;
    while (this.pending.length > 0) {
      const p = this.pending[0];
      if (!gl.getQueryParameter(p.query, gl.QUERY_RESULT_AVAILABLE)) break;
      const ms = (gl.getQueryParameter(p.query, gl.QUERY_RESULT) as number) / 1e6;
      this.pending.shift();
      this.pool.push(p.query);
      if (disjoint) continue;
      let s = this.stats.get(p.name);
      if (!s) {
        s = { smooth: ms, sum: 0, count: 0 };
        this.stats.set(p.name, s);
      }
      s.smooth += (ms - s.smooth) * 0.1;
      s.sum += ms;
      s.count++;
    }
  }

  get pendingCount(): number {
    return this.pending.length;
  }

  /** Smoothed milliseconds of one pass (0 if it never ran). */
  smooth(name: string): number {
    return this.stats.get(name)?.smooth ?? 0;
  }

  resetWindow(): void {
    for (const s of this.stats.values()) {
      s.sum = 0;
      s.count = 0;
    }
  }

  /** Mean milliseconds per pass since resetWindow(). */
  window(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [name, s] of this.stats) if (s.count > 0) out[name] = s.sum / s.count;
    return out;
  }
}
