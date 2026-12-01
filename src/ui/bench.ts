// Top-centre cards shown while a benchmark or the stress test is running.
// They sit over live gameplay, so they use no backdrop blur and only write values that changed.

import type { BenchmarkProgress, StressState } from './host';
import { h, TextSlot } from './dom';

export interface BenchCard {
  readonly el: HTMLElement;
  refresh(progress: BenchmarkProgress): void;
}

export interface StressCard {
  readonly el: HTMLElement;
  refresh(state: StressState): void;
}

export function createBenchCard(): BenchCard {
  const segment = new TextSlot();
  const fpsNode = document.createTextNode('0');
  const elapsedNode = document.createTextNode('0');
  const totalNode = document.createTextNode('0');
  const fill = h('i');
  const el = h(
    'div',
    'vx-card vx-bench',
    h(
      'div',
      'vx-bench-row',
      h('span', 'vx-card-tag', '基准测试'),
      h('span', 'vx-bench-seg', segment.node),
      h('span', 'vx-bench-fps', h('b', null, fpsNode), 'FPS'),
      h('span', 'vx-bench-time', h('b', null, elapsedNode), ' / ', totalNode, ' 秒'),
    ),
    h('div', 'vx-bench-bar', fill),
  );

  let lastPermille = -1;
  let lastFps = 0;
  let lastElapsed = 0;
  let lastTotal = 0;

  function refresh(progress: BenchmarkProgress): void {
    segment.set(progress.segment);
    // Integer rounding with `| 0` never boxes a number in any JIT tier, and maps NaN / Infinity to 0.
    let permille = (progress.progress * 1000 + 0.5) | 0;
    if (permille < 0) permille = 0;
    else if (permille > 1000) permille = 1000;
    if (permille !== lastPermille) {
      lastPermille = permille;
      fill.style.transform = `scaleX(${permille / 1000})`;
    }
    const fps = (progress.liveFps + 0.5) | 0;
    if (fps !== lastFps) {
      lastFps = fps;
      fpsNode.data = String(fps);
    }
    const elapsed = progress.elapsedS | 0;
    if (elapsed !== lastElapsed) {
      lastElapsed = elapsed;
      elapsedNode.data = String(elapsed);
    }
    const total = (progress.totalS + 0.5) | 0;
    if (total !== lastTotal) {
      lastTotal = total;
      totalNode.data = String(total);
    }
  }

  return { el, refresh };
}

function metric(label: string, value: Text, suffix?: string): HTMLElement {
  return h(
    'div',
    'vx-metric',
    h('span', 'vx-metric-label', label),
    h('span', 'vx-metric-value', value, suffix ? h('small', null, suffix) : null),
  );
}

export function createStressCard(): StressCard {
  const multiplierNode = document.createTextNode('×1');
  const resolution = new TextSlot();
  const gpuMsNode = document.createTextNode('0.0');
  const gpuLoadNode = document.createTextNode('0');
  const fpsNode = document.createTextNode('0');
  const bodiesNode = document.createTextNode('0');

  const el = h(
    'div',
    'vx-card vx-stress',
    h(
      'div',
      'vx-stress-row',
      h('div', 'vx-stress-title', h('span', 'vx-card-tag', '压力测试'), h('span', 'vx-stress-mult', multiplierNode)),
      metric('分辨率', resolution.node),
      metric('GPU 耗时', gpuMsNode, 'ms'),
      metric('GPU 占用估算', gpuLoadNode, '%'),
      metric('FPS', fpsNode),
      metric('刚体数', bodiesNode),
    ),
    h('p', 'vx-stress-hint', '用 nvidia-smi 观察功耗与占用'),
  );

  let lastMultiplier = 1;
  let lastGpuTenths = 0;
  let lastGpuLoad = 0;
  let lastFps = 0;
  let lastBodies = 0;

  function refresh(state: StressState): void {
    const multiplier = state.multiplier;
    if (multiplier !== lastMultiplier) {
      lastMultiplier = multiplier;
      multiplierNode.data = `×${Number.isInteger(multiplier) ? multiplier : multiplier.toFixed(1)}`;
    }
    resolution.set(state.resolution);
    // Same integer rounding as above: nothing here allocates while the numbers hold still.
    const gpuTenths = (state.gpuMs * 10 + 0.5) | 0;
    if (gpuTenths !== lastGpuTenths) {
      lastGpuTenths = gpuTenths;
      gpuMsNode.data = (gpuTenths / 10).toFixed(1);
    }
    let gpuLoad = (state.gpuLoad * 100 + 0.5) | 0;
    if (gpuLoad < 0) gpuLoad = 0;
    else if (gpuLoad > 100) gpuLoad = 100;
    if (gpuLoad !== lastGpuLoad) {
      lastGpuLoad = gpuLoad;
      gpuLoadNode.data = String(gpuLoad);
    }
    const fps = (state.fps + 0.5) | 0;
    if (fps !== lastFps) {
      lastFps = fps;
      fpsNode.data = String(fps);
    }
    const bodies = (state.bodies + 0.5) | 0;
    if (bodies !== lastBodies) {
      lastBodies = bodies;
      bodiesNode.data = String(bodies);
    }
  }

  return { el, refresh };
}
