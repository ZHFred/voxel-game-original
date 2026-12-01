// Stats panel: frame-time graph (2D canvas) plus the host stat sections as compact label / value rows.
// It only works while active: sections are polled at 4 Hz and the graph is redrawn at ~15 Hz.
//
// The graph is drawn in whole device pixels, so every stroke lands exactly on the pixel grid. Its state is kept
// in integers (pixels, hundredths of a millisecond): no float crosses a call, a closure variable or a branch
// merge, which is what makes V8 box numbers. A redraw therefore allocates nothing; the per-sample loops live in
// small functions of their own so they are optimized quickly (measured with tools/scratch/ui/perf.mjs).

import type { StatSection, UiHost } from './host';
import { clear, h, TextSlot } from './dom';
import { DASH } from './format';

export interface StatsView {
  readonly el: HTMLElement;
  setActive(active: boolean): void;
  update(nowMs: number): void;
  dispose(): void;
}

const STATS_INTERVAL_MS = 250;
const GRAPH_INTERVAL_MS = 66;
/** Nominal CSS height of the graph; strokes and labels on the canvas scale relative to it. */
const GRAPH_HEIGHT = 90;
/** Vertical ranges the graph steps through so the two guides stay readable, in hundredths of a millisecond. */
const RANGES = [2000, 2500, 3340, 5000, 6670, 10000, 15000, 25000, 50000, 100000];
/** Frame times are clamped to this many hundredths of a millisecond when the range is picked (10 s). */
const PEAK_LIMIT = 1000000;
/** Samples averaged for the numbers in the legend. */
const LEGEND_WINDOW = 30;

const COLOR_FRAME = '#eef1f5';
const COLOR_FRAME_FILL = 'rgba(238, 241, 245, 0.07)';
const COLOR_GPU = '#6cc5f4';
const COLOR_CPU = '#eab968';
const COLOR_GUIDE = 'rgba(255, 255, 255, 0.17)';
const COLOR_GUIDE_TEXT = 'rgba(255, 255, 255, 0.46)';
const NO_DASH: number[] = [];

// Slots of the timestamp array (see `at` below).
const AT_STATS = 0;
const AT_GRAPH = 1;

/** Odd line widths are centred on pixel centres, even ones on pixel edges; either way a stroke covers whole pixels. */
function align(ctx: CanvasRenderingContext2D, lineWidth: number): void {
  if (lineWidth & 1) ctx.setTransform(1, 0, 0, 1, 0.5, 0.5);
  else ctx.setTransform(1, 0, 0, 1, 0, 0);
}

/**
 * Traces one ring buffer (oldest sample at `head`) as a polyline; the caller strokes or fills it.
 * There is at most one vertex per pixel column and the slowest sample of a column wins, so spikes survive
 * when the buffer holds more samples than the graph is wide.
 *
 * All arguments are integers: `base` is the y of 0 ms and `rangePx` the height of the vertical range in whole
 * pixels, `range` is that range in hundredths of a millisecond. Samples are converted to whole pixels first and
 * clamped afterwards: a conditional that merges a float sample with an argument (`v < limit ? v : limit`) makes
 * V8 box the sample, which measured at 12 bytes per sample (tools/scratch/ui/alloc-probe.mjs).
 */
function trace(
  ctx: CanvasRenderingContext2D,
  buffer: Float32Array,
  head: number,
  width: number,
  base: number,
  rangePx: number,
  range: number,
): void {
  const n = buffer.length;
  const last = n - 1;
  const span = width - 1;
  const limit = range / 100; // ms
  const scaleY = (rangePx * 100) / range; // pixels per ms
  let index = (((head | 0) % n) + n) % n;
  let column = 0;
  let top = 0; // tallest sample of the current column, in pixels above the baseline
  let started = false;
  ctx.beginPath();
  // One extra iteration (column -1) flushes the final vertex.
  for (let i = 0; i <= n; i++) {
    const x = i < n ? ((i * span) / last) | 0 : -1;
    if (x !== column) {
      if (started) {
        ctx.lineTo(column, base - top);
      } else {
        ctx.moveTo(column, base - top);
        started = true;
      }
      column = x;
      top = 0;
    }
    if (i < n) {
      const v = buffer[index];
      // NaN and negative samples end up at 0 here and never raise `top`.
      const rise = v >= limit ? rangePx : (v * scaleY + 0.5) | 0;
      if (rise > top) top = rise;
      if (++index === n) index = 0;
    }
  }
}

/** Slowest sample of a buffer in hundredths of a millisecond: an integer between 0 and PEAK_LIMIT. */
function peakHundredths(buffer: Float32Array): number {
  let peak = 0;
  for (let i = 0; i < buffer.length; i++) {
    const v = buffer[i];
    if (v > peak) peak = v; // also skips NaN
  }
  return peak * 100 >= PEAK_LIMIT ? PEAK_LIMIT : (peak * 100 + 0.5) | 0;
}

/** Mean of the newest `count` samples of a ring buffer in tenths of a millisecond (an integer, never boxed). */
function recentMeanTenths(buffer: Float32Array, head: number, count: number): number {
  const n = buffer.length;
  if (n === 0) return 0;
  const m = count < n ? count : n;
  let index = ((head % n) + n) % n;
  let sum = 0;
  for (let i = 0; i < m; i++) {
    index = index === 0 ? n - 1 : index - 1;
    sum += buffer[index];
  }
  return ((sum / m) * 10 + 0.5) | 0;
}

export function createStats(host: UiHost): StatsView {
  const canvas = h('canvas', 'vx-graph-canvas');
  const ctx = canvas.getContext('2d');

  const frameText = new TextSlot(DASH);
  const gpuText = new TextSlot(DASH);
  const cpuText = new TextSlot(DASH);
  const legend = h(
    'div',
    'vx-graph-legend',
    h('span', 'vx-legend vx-legend--frame', h('i'), '帧间隔', h('b', null, frameText.node)),
    h('span', 'vx-legend vx-legend--gpu', h('i'), 'GPU', h('b', null, gpuText.node)),
    h('span', 'vx-legend vx-legend--cpu', h('i'), 'CPU', h('b', null, cpuText.node)),
    h('span', 'vx-legend-unit', 'ms'),
  );

  const sectionsEl = h('div', 'vx-stats-sections');
  const el = h('aside', 'vx-stats', h('div', 'vx-graph', canvas, legend), sectionsEl);

  let active = false;
  let needsFit = false;
  // Time of the last poll / redraw. A typed array keeps these per-tick writes free of boxed doubles.
  const at = new Float64Array([-Infinity, -Infinity]);

  // Structure cache (flat, in display order) so a poll only writes values that changed.
  const titles: string[] = [];
  const rowCounts: number[] = [];
  const labels: string[] = [];
  const values: string[] = [];
  const nodes: Text[] = [];

  // Graph metrics in whole device pixels, recomputed when the canvas is resized.
  let lineWidth = 1; // guides, CPU and GPU lines
  let frameWidth = 1; // frame interval line
  let pad = 4;
  let labelGap = 11; // distance the two guides need for both labels to fit
  let font = '10px ui-monospace, Consolas, monospace';
  let dash: number[] = [3, 3];
  /** Current vertical range in hundredths of a millisecond; eases from one RANGES step to the next. */
  let range = 0;
  // Rows of the two guides, cached for the range (and canvas size) they were computed for.
  let guidesFor = -1;
  let y16 = 0;
  let y8 = 0;
  let lastFrameTenths = -1;
  let lastGpuTenths = -1;
  let lastCpuTenths = -1;

  function draw(): void {
    if (!ctx) return;
    const width = canvas.width;
    const height = canvas.height;
    const history = host.getFrameHistory();
    const frame = history.frameMs;
    const head = history.head;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, width, height);
    if (frame.length < 2) return;

    // Pick the smallest range that contains the slowest visible frame (with 6% headroom) and ease towards it,
    // a quarter of the remaining distance per redraw.
    const peak = peakHundredths(frame);
    let goal = RANGES[RANGES.length - 1];
    for (let i = 0; i < RANGES.length - 1; i++) {
      if (peak * 100 <= RANGES[i] * 94) {
        goal = RANGES[i];
        break;
      }
    }
    if (range !== goal) {
      const delta = goal - range;
      range = range === 0 || (delta > -8 && delta < 8) ? goal : range + (delta >> 2);
    }

    const base = height - lineWidth;
    const rangePx = base - pad;

    // Guides at one 60 Hz and one 120 Hz frame.
    if (guidesFor !== range) {
      guidesFor = range;
      y16 = base - (((1667 * rangePx) / range + 0.5) | 0);
      y8 = base - (((833 * rangePx) / range + 0.5) | 0);
    }
    ctx.lineJoin = 'round';
    ctx.lineWidth = lineWidth;
    ctx.strokeStyle = COLOR_GUIDE;
    ctx.setLineDash(dash);
    align(ctx, lineWidth);
    ctx.beginPath();
    ctx.moveTo(0, y16);
    ctx.lineTo(width, y16);
    ctx.moveTo(0, y8);
    ctx.lineTo(width, y8);
    ctx.stroke();
    ctx.setLineDash(NO_DASH);

    // Labels are drawn without the half-pixel offset so the glyphs stay sharp.
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.font = font;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'bottom';
    ctx.fillStyle = COLOR_GUIDE_TEXT;
    ctx.fillText('16.67', width - pad, y16 - 1);
    if (y8 - y16 > labelGap) ctx.fillText('8.33', width - pad, y8 - 1);

    align(ctx, lineWidth);
    const cpu = history.cpuMs;
    if (cpu.length > 1) {
      trace(ctx, cpu, head, width, base, rangePx, range);
      ctx.strokeStyle = COLOR_CPU;
      ctx.stroke();
    }
    // The host reports 0 when GPU timing is unavailable; a flat line at the bottom would only be noise.
    const gpu = history.gpuMs;
    if (gpu.length > 1 && lastGpuTenths > 0) {
      trace(ctx, gpu, head, width, base, rangePx, range);
      ctx.strokeStyle = COLOR_GPU;
      ctx.stroke();
    }

    // Frame interval on top, with a faint fill underneath.
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    trace(ctx, frame, head, width, base, rangePx, range);
    ctx.lineTo(width - 1, base);
    ctx.lineTo(0, base);
    ctx.closePath();
    ctx.fillStyle = COLOR_FRAME_FILL;
    ctx.fill();
    align(ctx, frameWidth);
    trace(ctx, frame, head, width, base, rangePx, range);
    ctx.strokeStyle = COLOR_FRAME;
    ctx.lineWidth = frameWidth;
    ctx.stroke();
  }

  function resizeBackingStore(width: number, height: number): void {
    if (width < 2 || height < 2) return; // hidden (display: none) reports 0x0
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    // Device pixels per nominal CSS pixel: covers both the device pixel ratio and the UI scale.
    const unit = height / GRAPH_HEIGHT;
    const dpr = window.devicePixelRatio || 1;
    lineWidth = Math.max(1, Math.round(unit));
    frameWidth = Math.max(1, Math.round(unit * 1.25));
    pad = Math.round(4 * unit);
    const fontPx = Math.round(Math.max(9 * dpr, 9.5 * unit));
    font = `${fontPx}px ui-monospace, Consolas, monospace`;
    labelGap = fontPx + 2;
    const d = Math.max(2, Math.round(3 * unit));
    dash = [d, d];
    guidesFor = -1;
    // Resizing cleared the canvas: repaint right away (this runs before the browser paints) so it never flashes.
    if (active) draw();
    else at[AT_GRAPH] = -Infinity;
  }

  // The observer reports the exact device-pixel size, so the graph stays crisp at any DPR / zoom level
  // without a single layout read from this module. Under device-scale emulation (DevTools device mode,
  // Playwright's deviceScaleFactor) Chrome reports that box in CSS pixels instead; the CSS box times the
  // pixel ratio is used whenever the two disagree by more than the pixel snapping can explain.
  const observer = new ResizeObserver((entries) => {
    const entry = entries[entries.length - 1];
    const dpr = window.devicePixelRatio || 1;
    const width = entry.contentRect.width * dpr;
    const height = entry.contentRect.height * dpr;
    const device = entry.devicePixelContentBoxSize?.[0];
    if (device && Math.abs(device.inlineSize - width) < 1.5 && Math.abs(device.blockSize - height) < 1.5) {
      resizeBackingStore(device.inlineSize, device.blockSize);
    } else {
      resizeBackingStore(Math.round(width), Math.round(height));
    }
  });
  try {
    observer.observe(canvas, { box: 'device-pixel-content-box' });
  } catch {
    observer.observe(canvas);
  }

  function syncLegend(): void {
    const history = host.getFrameHistory();
    const frameTenths = recentMeanTenths(history.frameMs, history.head, LEGEND_WINDOW);
    if (frameTenths !== lastFrameTenths) {
      lastFrameTenths = frameTenths;
      frameText.set((frameTenths / 10).toFixed(1));
    }
    const gpuTenths = recentMeanTenths(history.gpuMs, history.head, LEGEND_WINDOW);
    if (gpuTenths !== lastGpuTenths) {
      lastGpuTenths = gpuTenths;
      gpuText.set(gpuTenths > 0 ? (gpuTenths / 10).toFixed(1) : DASH);
    }
    const cpuTenths = recentMeanTenths(history.cpuMs, history.head, LEGEND_WINDOW);
    if (cpuTenths !== lastCpuTenths) {
      lastCpuTenths = cpuTenths;
      cpuText.set((cpuTenths / 10).toFixed(1));
    }
  }

  function rebuild(sections: StatSection[]): void {
    clear(sectionsEl);
    titles.length = 0;
    rowCounts.length = 0;
    labels.length = 0;
    values.length = 0;
    nodes.length = 0;
    for (const section of sections) {
      const rows = h('div', 'vx-stats-rows');
      for (const row of section.rows) {
        const node = document.createTextNode(row[1]);
        rows.append(h('div', 'vx-stats-row', h('span', 'vx-stats-label', row[0]), h('span', 'vx-stats-value', node)));
        labels.push(row[0]);
        values.push(row[1]);
        nodes.push(node);
      }
      titles.push(section.title);
      rowCounts.push(section.rows.length);
      sectionsEl.append(h('section', 'vx-stats-section', h('h3', 'vx-stats-title', section.title), rows));
    }
    needsFit = true;
  }

  function sameStructure(sections: StatSection[]): boolean {
    if (sections.length !== titles.length) return false;
    let k = 0;
    for (let s = 0; s < sections.length; s++) {
      const section = sections[s];
      if (section.title !== titles[s] || section.rows.length !== rowCounts[s]) return false;
      for (let r = 0; r < section.rows.length; r++) {
        if (section.rows[r][0] !== labels[k++]) return false;
      }
    }
    return true;
  }

  function syncSections(sections: StatSection[]): void {
    if (!sameStructure(sections)) rebuild(sections);
    let k = 0;
    for (let s = 0; s < sections.length; s++) {
      const rows = sections[s].rows;
      for (let r = 0; r < rows.length; r++) {
        const value = rows[r][1];
        if (value !== values[k]) {
          values[k] = value;
          nodes[k].data = value;
        }
        k++;
      }
    }
  }

  /**
   * Keeps the panel inside the window: when the sections do not fit in one column the panel widens to two
   * (then three) columns. This reads layout, so it only runs after a rebuild, on activation or on window resize.
   */
  function fit(): void {
    el.classList.remove('vx-stats--c2', 'vx-stats--c3');
    if (el.scrollHeight <= el.clientHeight + 1) return;
    el.classList.add('vx-stats--c2');
    if (el.scrollHeight <= el.clientHeight + 1) return;
    el.classList.replace('vx-stats--c2', 'vx-stats--c3');
  }

  const onResize = (): void => {
    needsFit = true;
  };
  window.addEventListener('resize', onResize);

  return {
    el,
    setActive(next: boolean): void {
      if (next === active) return;
      active = next;
      el.classList.toggle('is-on', next);
      if (next) {
        at[AT_STATS] = -Infinity;
        at[AT_GRAPH] = -Infinity;
        needsFit = true;
      }
    },
    update(nowMs: number): void {
      if (!active) return;
      const statsAt = at[AT_STATS];
      if (nowMs - statsAt >= STATS_INTERVAL_MS || nowMs < statsAt) {
        at[AT_STATS] = nowMs;
        syncSections(host.getStats());
        syncLegend();
        if (needsFit) {
          needsFit = false;
          fit();
        }
      }
      const graphAt = at[AT_GRAPH];
      if (nowMs - graphAt >= GRAPH_INTERVAL_MS || nowMs < graphAt) {
        at[AT_GRAPH] = nowMs;
        draw();
      }
    },
    dispose(): void {
      observer.disconnect();
      window.removeEventListener('resize', onResize);
    },
  };
}
