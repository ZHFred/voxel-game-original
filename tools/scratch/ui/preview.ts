// Preview harness for the DOM UI layer: a complete mock UiHost with state that changes over time,
// so every component can be exercised without the engine. Not part of the app.
//
// Scripts drive it through window.__ui (the UiHandle) and window.__mock (see MockApi below).

import { createUi } from '../../../src/ui/index';
import type {
  ActionDesc,
  BenchmarkProgress,
  BenchmarkReport,
  ControlDesc,
  ControlValue,
  FrameHistory,
  HudState,
  KeyHelpGroup,
  PresetId,
  PresetInfo,
  Recommendation,
  StatSection,
  StressState,
  UiEvent,
  UiHandle,
  UiHost,
} from '../../../src/ui/host';

type Outcome = 'pass' | 'fail' | 'vsync';

interface MockApi {
  /** Every host method the UI called that changes state, in order. */
  calls: { name: string; args: unknown[] }[];
  /** How often the pollable getters were called, and how often the mock engine saw Escape. */
  counters: Record<string, number>;
  host: UiHost;
  hud: HudState;
  setPlaying(playing: boolean): void;
  setFirstRun(firstRun: boolean): void;
  setRecommendation(preset: PresetId): void;
  startBench(totalS?: number, outcome?: Outcome): void;
  setStress(on: boolean, multiplier?: number): void;
  makeReport(outcome: Outcome): BenchmarkReport;
  /** Freezes every time-varying value (HUD, stats, frame history) for deterministic checks. */
  freeze(frozen: boolean): void;
  /** Adds extra stat rows to test the multi-column fallback of the stats panel. */
  setStatsLoad(extraRows: number): void;
  emit(event: UiEvent): void;
}

declare global {
  interface Window {
    __ui: UiHandle;
    __mock: MockApi;
  }
}

// ---------------------------------------------------------------------------------------------------------
// Backdrop: blocky hills, trees and clouds painted over the CSS gradient of #view.
// ---------------------------------------------------------------------------------------------------------

function hash(x: number, y: number): number {
  const s = Math.sin(x * 127.1 + y * 311.7) * 43758.5453;
  return s - Math.floor(s);
}

function paintBackdrop(canvas: HTMLCanvasElement): void {
  const dpr = window.devicePixelRatio || 1;
  const width = Math.round(window.innerWidth * dpr);
  const height = Math.round(window.innerHeight * dpr);
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const cell = Math.max(6, Math.round(height / 60));
  const columns = Math.ceil(width / cell) + 1;
  const horizon = Math.round((height * 0.66) / cell);

  const layer = (
    amplitude: number,
    lift: number,
    frequency: number,
    seed: number,
    top: string,
    body: [number, number, number],
    trees: boolean,
  ): void => {
    for (let cx = 0; cx < columns; cx++) {
      const n =
        Math.sin(cx * frequency + seed) * 0.55 +
        Math.sin(cx * frequency * 2.3 + seed * 1.7) * 0.3 +
        Math.sin(cx * frequency * 5.1 + seed * 0.3) * 0.15;
      const rise = Math.max(0, Math.round(lift + (n * 0.5 + 0.5) * amplitude));
      const topRow = horizon - rise;
      for (let row = topRow; row < horizon; row++) {
        const shade = 0.86 + hash(cx + seed, row) * 0.22;
        ctx.fillStyle =
          row === topRow
            ? top
            : `rgb(${Math.round(body[0] * shade)}, ${Math.round(body[1] * shade)}, ${Math.round(body[2] * shade)})`;
        ctx.fillRect(cx * cell, row * cell, cell, cell);
      }
      if (trees && rise > 2 && hash(cx, seed) > 0.86) {
        ctx.fillStyle = '#5b4028';
        ctx.fillRect(cx * cell, (topRow - 3) * cell, cell, cell * 3);
        ctx.fillStyle = hash(cx, seed + 5) > 0.5 ? '#2f7d3b' : '#3f9a48';
        ctx.fillRect((cx - 1) * cell, (topRow - 6) * cell, cell * 3, cell * 3);
        ctx.fillStyle = 'rgba(255, 255, 255, 0.12)';
        ctx.fillRect((cx - 1) * cell, (topRow - 6) * cell, cell * 3, cell);
      }
    }
  };

  ctx.clearRect(0, 0, width, height);

  // Clouds
  for (let i = 0; i < 9; i++) {
    const cx = Math.round(hash(i, 3) * columns);
    const cy = 3 + Math.round(hash(i, 9) * 14);
    const len = 5 + Math.round(hash(i, 17) * 9);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.82)';
    ctx.fillRect(cx * cell, cy * cell, len * cell, cell * 2);
    ctx.fillRect((cx + 2) * cell, (cy - 1) * cell, (len - 4) * cell, cell);
    ctx.fillStyle = 'rgba(190, 205, 225, 0.75)';
    ctx.fillRect(cx * cell, (cy + 2) * cell, len * cell, Math.round(cell / 2));
  }

  layer(13, 4, 0.045, 1.3, '#93a6cc', [112, 128, 170], false); // far range
  layer(10, 2, 0.08, 4.1, '#6f9c78', [78, 118, 96], false); // mid hills
  layer(8, 0, 0.13, 7.7, '#63b04c', [116, 84, 52], true); // near bank

  // Lake reflections and a few sparkles below the horizon.
  for (let row = horizon; row < Math.ceil(height / cell); row++) {
    for (let cx = 0; cx < columns; cx++) {
      const r = hash(cx * 0.37, row * 1.9);
      if (r > 0.93) {
        ctx.fillStyle = `rgba(255, 236, 190, ${0.1 + (r - 0.93) * 6})`;
        ctx.fillRect(cx * cell, row * cell, cell * 3, Math.max(1, Math.round(cell / 3)));
      }
    }
  }
  // Foreground shore on the left and right.
  const shore = (from: number, to: number, seed: number): void => {
    for (let cx = from; cx < to; cx++) {
      const edge = Math.min(cx - from, to - cx);
      const rise = Math.round(Math.min(edge * 0.55, 9) + hash(cx, seed) * 2);
      const topRow = Math.ceil(height / cell) - rise;
      for (let row = topRow; row < Math.ceil(height / cell); row++) {
        const shade = 0.82 + hash(cx + seed, row) * 0.3;
        ctx.fillStyle =
          row === topRow
            ? '#4f9c3f'
            : `rgb(${Math.round(104 * shade)}, ${Math.round(74 * shade)}, ${Math.round(46 * shade)})`;
        ctx.fillRect(cx * cell, row * cell, cell, cell);
      }
    }
  };
  shore(-4, Math.round(columns * 0.3), 11);
  shore(Math.round(columns * 0.72), columns + 4, 23);
}

// ---------------------------------------------------------------------------------------------------------
// Mock host
// ---------------------------------------------------------------------------------------------------------

const presets: PresetInfo[] = [
  { id: 'low', label: '低', summary: '核显与轻薄本：720p 渲染，关闭体积光与反射' },
  { id: 'high', label: '高', summary: '主流独立显卡：原生分辨率，完整光照与阴影' },
  { id: 'extreme', label: '极限', summary: '高端显卡：超采样、体积云与全部后处理' },
];

const clock = (hours: number): string => {
  const total = Math.round(hours * 60) % 1440;
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
};

const controls: ControlDesc[] = [
  { key: 'renderScale', type: 'slider', label: '渲染比例', group: '画质细项', hint: '内部渲染分辨率相对窗口的比例', min: 0.5, max: 2, step: 0.05, format: (v) => `${Math.round(v * 100)}%` },
  { key: 'viewDistance', type: 'slider', label: '视距', group: '画质细项', min: 8, max: 48, step: 1, format: (v) => `${v} 区块` },
  { key: 'shadows', type: 'select', label: '阴影质量', group: '画质细项', options: [{ value: 'off', label: '关' }, { value: 'low', label: '低' }, { value: 'high', label: '高' }, { value: 'ultra', label: '极致' }] },
  { key: 'shadowDistance', type: 'slider', label: '阴影距离', group: '画质细项', min: 40, max: 400, step: 10, format: (v) => `${v} 米` },
  { key: 'ao', type: 'toggle', label: '环境光遮蔽', group: '画质细项', hint: '屏幕空间环境光遮蔽，让方块接缝更有层次' },
  { key: 'volumetric', type: 'toggle', label: '体积光与雾', group: '画质细项' },
  { key: 'reflections', type: 'select', label: '反射', group: '画质细项', hint: '水面与光滑方块的反射方式', options: [{ value: 'off', label: '关闭' }, { value: 'ssr', label: '屏幕空间反射' }, { value: 'planar', label: '平面反射（水面）' }, { value: 'both', label: '屏幕空间 + 平面反射' }] },
  { key: 'bloom', type: 'toggle', label: '泛光', group: '画质细项' },
  { key: 'aa', type: 'select', label: '抗锯齿', group: '画质细项', options: [{ value: 'off', label: '关' }, { value: 'fxaa', label: 'FXAA' }, { value: 'taa', label: 'TAA' }] },
  { key: 'foliage', type: 'slider', label: '植被密度', group: '画质细项', min: 0, max: 1, step: 0.05, format: (v) => `${Math.round(v * 100)}%` },
  { key: 'particles', type: 'slider', label: '粒子数量', group: '画质细项', min: 0, max: 2, step: 0.1, format: (v) => `${v.toFixed(1)}×` },
  { key: 'timeOfDay', type: 'slider', label: '时间', group: '环境', min: 0, max: 24, step: 0.05, format: clock },
  { key: 'timeSpeed', type: 'slider', label: '时间流速', group: '环境', hint: '设为 0 可冻结时间', min: 0, max: 60, step: 1, format: (v) => `${v}×` },
  { key: 'weather', type: 'select', label: '天气', group: '环境', options: [{ value: 'clear', label: '晴' }, { value: 'cloudy', label: '多云' }, { value: 'rain', label: '雨' }, { value: 'storm', label: '暴雨' }, { value: 'snow', label: '雪' }] },
  { key: 'wind', type: 'slider', label: '风力', group: '环境', min: 0, max: 1, step: 0.05 },
  { key: 'sensitivity', type: 'slider', label: '鼠标灵敏度', group: '操控', min: 0.1, max: 3, step: 0.05 },
  { key: 'fov', type: 'slider', label: '视野', group: '操控', min: 60, max: 110, step: 1, format: (v) => `${v}°` },
  { key: 'invertY', type: 'toggle', label: '反转 Y 轴', group: '操控' },
  { key: 'flySpeed', type: 'slider', label: '飞行速度', group: '操控', min: 4, max: 60, step: 1, format: (v) => `${v} 米/秒` },
  { key: 'wireframe', type: 'toggle', label: '线框模式', group: '调试' },
  { key: 'chunkBorders', type: 'toggle', label: '显示区块边界', group: '调试' },
  { key: 'freezeCulling', type: 'toggle', label: '冻结剔除', group: '调试', hint: '固定当前视锥，便于观察被剔除的区块' },
  { key: 'physicsDebug', type: 'toggle', label: '显示碰撞体', group: '调试' },
];

const presetValues: Record<PresetId, Record<string, ControlValue>> = {
  low: { renderScale: 0.65, viewDistance: 12, shadows: 'low', shadowDistance: 80, ao: false, volumetric: false, reflections: 'off', bloom: false, aa: 'fxaa', foliage: 0.3, particles: 0.5 },
  high: { renderScale: 1, viewDistance: 24, shadows: 'high', shadowDistance: 200, ao: true, volumetric: true, reflections: 'ssr', bloom: true, aa: 'taa', foliage: 0.7, particles: 1 },
  extreme: { renderScale: 1.5, viewDistance: 40, shadows: 'ultra', shadowDistance: 360, ao: true, volumetric: true, reflections: 'both', bloom: true, aa: 'taa', foliage: 1, particles: 2 },
};

const values: Record<string, ControlValue> = {
  ...presetValues.high,
  timeOfDay: 7.4,
  timeSpeed: 1,
  weather: 'clear',
  wind: 0.35,
  sensitivity: 1,
  fov: 75,
  invertY: false,
  flySpeed: 18,
  wireframe: false,
  chunkBorders: false,
  freezeCulling: false,
  physicsDebug: false,
};

const keyHelp: KeyHelpGroup[] = [
  { title: '移动', rows: [['W / A / S / D', '移动'], ['空格', '跳跃，飞行时上升'], ['Shift', '奔跑，飞行时下降'], ['F', '切换飞行'], ['鼠标', '环顾四周']] },
  { title: '交互', rows: [['鼠标左键', '破坏方块'], ['鼠标右键', '放置方块或投掷物品'], ['1 / 2 / 3', '直接选择物品栏'], ['滚轮', '切换物品'], ['G', '投掷炸药'], ['Ctrl + 鼠标左键', '连续破坏']] },
  { title: '环境', rows: [['T', '加快时间'], ['[ / ]', '切换天气'], ['R', '重新生成世界']] },
  { title: '界面', rows: [['Esc', '打开菜单'], ['F1', '操作帮助'], ['F2', '隐藏界面'], ['F3', '性能面板'], ['O', '设置']] },
  { title: '性能测试', rows: [['B', '运行基准测试'], ['P', '开关压力测试'], ['Shift + P', '提高压力倍数']] },
];

const weatherLabels: Record<string, string> = { clear: '晴', cloudy: '多云', rain: '雨', storm: '暴雨', snow: '雪' };

let preset: PresetId = 'high';
let firstRun = true;
let playing = false;
let frozen = false;
let statsLoad = 0;
let bench: (BenchmarkProgress & { startedAt: number; outcome: Outcome }) | null = null;
let stress: StressState | null = null;

const recommendation: Recommendation = {
  preset: 'extreme',
  cores: 16,
  gpu: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 5080 (0x00002C02) Direct3D11 vs_5_0 ps_5_0, D3D11)',
  reason: '16 线程 + RTX 5080',
};

const hud: HudState = {
  fps: 144,
  presetLabel: '高',
  timeText: '07:24',
  weatherText: '晴',
  positionText: 'x 12  y 64  z -30',
  chips: ['飞行'],
  hotbar: [
    { label: '草方块', color: '#5fae48', color2: '#7a5636', kind: 'block' },
    { label: '石砖', color: '#9aa1ab', kind: 'block' },
    { label: '木板', color: '#c69a5e', color2: '#a9773f', kind: 'block' },
    { label: '玻璃', color: '#bfe6f5', color2: '#8fc7dd', kind: 'block' },
    { label: '沙子', color: '#e3d08c', kind: 'block' },
    { label: '发光石', color: '#ffd76a', color2: '#f0a53a', kind: 'block' },
    { label: '木箱', color: '#b98548', color2: '#8a5a2b', kind: 'throw' },
    { label: '铁球', color: '#c9d1da', color2: '#7f8a96', kind: 'throw' },
    { label: '炸药', color: '#e2574c', color2: '#f1ede4', kind: 'bomb' },
  ],
  selected: 1,
  targetText: '石砖',
};

const HISTORY = 240;
const history: FrameHistory = {
  frameMs: new Float32Array(HISTORY),
  gpuMs: new Float32Array(HISTORY),
  cpuMs: new Float32Array(HISTORY),
  head: 0,
};

const listeners = new Set<(event: UiEvent) => void>();
const calls: MockApi['calls'] = [];
const counters: Record<string, number> = {
  getStats: 0,
  getHud: 0,
  getFrameHistory: 0,
  frames: 0,
  // What the mock engine's window-level (bubble phase) listeners got to see.
  engineEsc: 0,
  engineMouseDown: 0,
  engineClick: 0,
  engineWheel: 0,
};
const record = (name: string, ...args: unknown[]): void => {
  calls.push({ name, args });
};
const emit = (event: UiEvent): void => {
  for (const listener of [...listeners]) listener(event);
};

let ui: UiHandle;

const benchSegments = ['湖岸步行', '森林穿行', '山顶俯瞰', '爆破现场'];

function makeReport(outcome: Outcome): BenchmarkReport {
  const base: BenchmarkReport = {
    presetLabel: presets.find((p) => p.id === preset)?.label ?? preset,
    width: Math.round(window.innerWidth * (window.devicePixelRatio || 1)),
    height: Math.round(window.innerHeight * (window.devicePixelRatio || 1)),
    durationS: 60.02,
    frames: 9812,
    avgFps: 163.4,
    low1Fps: 121.7,
    low01Fps: 98.2,
    p50Ms: 6.02,
    p95Ms: 7.41,
    p99Ms: 8.95,
    maxMs: 14.2,
    cpuMsAvg: 2.31,
    gpuMsAvg: 5.12,
    gpuLoadAvg: 0.61,
    renderer: recommendation.gpu,
    vsyncLimited: false,
    vsyncHz: 0,
    segments: [
      { name: '湖岸步行', avgFps: 171.2, low1Fps: 130.4 },
      { name: '森林穿行', avgFps: 148.6, low1Fps: 112.3 },
      { name: '山顶俯瞰', avgFps: 181.9, low1Fps: 139.8 },
      { name: '爆破现场', avgFps: 152.1, low1Fps: 104.6 },
    ],
    notes: [
      '浏览器以解除帧率上限的方式启动，结果不受垂直同步影响。',
      'GPU 耗时来自 EXT_disjoint_timer_query_webgl2，占用为按帧时间估算的结果。',
      '测试期间窗口保持前台，未运行其他高负载程序。',
    ],
    pass: true,
  };
  if (outcome === 'fail') {
    return {
      ...base,
      avgFps: 96.8,
      low1Fps: 41.3,
      low01Fps: 28.9,
      p50Ms: 9.87,
      p95Ms: 14.6,
      p99Ms: 24.2,
      maxMs: 48.7,
      frames: 5810,
      cpuMsAvg: 3.84,
      gpuMsAvg: 9.42,
      gpuLoadAvg: 0.97,
      segments: [
        { name: '湖岸步行', avgFps: 108.4, low1Fps: 61.2 },
        { name: '森林穿行', avgFps: 84.9, low1Fps: 38.5 },
        { name: '山顶俯瞰', avgFps: 112.3, low1Fps: 66.1 },
        { name: '爆破现场', avgFps: 81.6, low1Fps: 30.2 },
      ],
      notes: ['GPU 占用接近 100%，建议降低渲染比例或切换到“高”预设。', ...base.notes.slice(1)],
      pass: false,
    };
  }
  if (outcome === 'vsync') {
    return {
      ...base,
      avgFps: 59.9,
      low1Fps: 58.7,
      low01Fps: 51.2,
      p50Ms: 16.67,
      p95Ms: 16.9,
      p99Ms: 17.4,
      maxMs: 33.4,
      frames: 3596,
      gpuMsAvg: null,
      gpuLoadAvg: null,
      vsyncLimited: true,
      vsyncHz: 60,
      segments: base.segments.map((s) => ({ name: s.name, avgFps: 59.9, low1Fps: 58.1 })),
      notes: ['帧率被显示器刷新率限制，请使用解除帧率上限的启动方式重新测试。', '当前浏览器不支持 GPU 计时扩展。'],
      pass: null,
    };
  }
  return base;
}

const host: UiHost = {
  title: '体素世界引擎演示',
  presets,
  getPreset: () => preset,
  applyPreset(id) {
    record('applyPreset', id);
    preset = id;
    firstRun = false;
    Object.assign(values, presetValues[id]);
    hud.presetLabel = presets.find((p) => p.id === id)?.label ?? id;
    emit('preset');
    emit('values');
  },
  isFirstRun: () => firstRun,
  getRecommendation: () => recommendation,

  getControls: () => controls,
  getValue: (key) => values[key],
  setValue(key, value) {
    record('setValue', key, value);
    values[key] = value;
    if (key === 'weather') hud.weatherText = weatherLabels[String(value)] ?? String(value);
    if (key === 'timeOfDay') hud.timeText = clock(Number(value));
    if (key === 'wireframe') hud.chips = value === true ? [...hud.chips, '线框'] : hud.chips.filter((c) => c !== '线框');
    emit('values');
  },

  getActions(): ActionDesc[] {
    return [
      { id: 'benchmark', label: '运行基准测试', group: '性能测试', hint: '沿固定路线飞行并统计帧时间', primary: true },
      { id: 'stress', label: stress ? '停止压力测试' : '压力测试', group: '性能测试', hint: '成倍渲染以拉满显卡', primary: true },
      { id: 'regen', label: '重新生成世界', group: '世界' },
      { id: 'spawn', label: '生成 200 个刚体', group: '世界' },
      { id: 'clearBodies', label: '清除刚体', group: '世界' },
      { id: 'screenshot', label: '保存截图', group: '其他' },
      { id: 'reset', label: '恢复默认设置', group: '其他', hint: '所有设置回到当前预设的默认值' },
    ];
  },
  runAction(id) {
    record('runAction', id);
    if (id === 'benchmark') api.startBench();
    else if (id === 'stress') api.setStress(stress === null);
    else if (id === 'reset') {
      Object.assign(values, presetValues[preset]);
      emit('values');
      ui.toast('已恢复默认设置');
    } else if (id === 'screenshot') ui.toast('截图已保存');
    else if (id === 'regen') ui.toast('正在重新生成世界');
    else if (id === 'spawn') ui.toast('已生成 200 个刚体');
    else if (id === 'clearBodies') ui.toast('已清除全部刚体');
  },

  getKeyHelp: () => keyHelp,

  getHud() {
    counters.getHud++;
    return hud;
  },
  selectHotbar(index) {
    record('selectHotbar', index);
    hud.selected = index;
  },

  getStats(): StatSection[] {
    counters.getStats++;
    const t = frozen ? 0 : performance.now() / 1000;
    const wobble = (base: number, amount: number, speed: number): number => base + Math.sin(t * speed) * amount;
    const sections: StatSection[] = [
      {
        title: '帧',
        rows: [
          ['FPS', hud.fps.toFixed(0)],
          ['帧间隔', `${(1000 / Math.max(1, hud.fps)).toFixed(2)} ms`],
          ['CPU', `${wobble(2.3, 0.2, 1.3).toFixed(2)} ms`],
          ['GPU', `${wobble(5.1, 0.3, 0.9).toFixed(2)} ms`],
          ['GPU 占用估算', `${Math.round(wobble(62, 4, 0.7))}%`],
        ],
      },
      {
        title: '渲染',
        rows: [
          ['分辨率', `${Math.round(window.innerWidth * Number(values.renderScale))}×${Math.round(window.innerHeight * Number(values.renderScale))}`],
          ['绘制调用', Math.round(wobble(412, 18, 0.5)).toLocaleString('en-US')],
          ['三角形', `${wobble(2.41, 0.08, 0.4).toFixed(2)} M`],
          ['可见区块', `${Math.round(wobble(318, 12, 0.6))} / 1,024`],
          ['阴影级联', '4 × 2048'],
          ['后处理', 'TAA · 泛光 · 体积雾'],
        ],
      },
      {
        title: '世界',
        rows: [
          ['已加载区块', '1,024'],
          ['网格化队列', String(Math.max(0, Math.round(wobble(2, 3, 1.1))))],
          ['工作线程', '12'],
          ['体素总数', '268.4 M'],
        ],
      },
      {
        title: '物理',
        rows: [
          ['刚体', String(Math.round(wobble(184, 6, 0.3)))],
          ['活跃', String(Math.round(wobble(42, 9, 0.8)))],
          ['步进耗时', `${wobble(0.62, 0.08, 1.7).toFixed(2)} ms`],
        ],
      },
      {
        title: '内存',
        rows: [
          ['JS 堆', `${wobble(214, 3, 0.2).toFixed(0)} MB`],
          ['几何体', '386 MB'],
          ['纹理', '142 MB'],
        ],
      },
    ];
    if (statsLoad > 0) {
      const rows: [string, string][] = [];
      for (let i = 0; i < statsLoad; i++) rows.push([`调试计数器 ${i + 1}`, String(1000 + i * 37)]);
      sections.push({ title: '调试', rows });
    }
    return sections;
  },
  getFrameHistory() {
    counters.getFrameHistory++;
    return history;
  },

  isPlaying: () => playing,
  requestPlay() {
    record('requestPlay');
    // No real pointer lock in the preview: playing starts immediately.
    api.setPlaying(true);
  },

  getBenchmarkProgress: () => bench,
  getStressState: () => stress,

  subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

const api: MockApi = {
  calls,
  counters,
  host,
  hud,
  setPlaying(next) {
    if (next === playing) return;
    playing = next;
    emit('play');
  },
  setFirstRun(next) {
    firstRun = next;
    emit('preset');
  },
  setRecommendation(id) {
    recommendation.preset = id;
    emit('preset');
  },
  startBench(totalS = 8, outcome = 'pass') {
    bench = { progress: 0, segment: benchSegments[0], liveFps: 160, elapsedS: 0, totalS, startedAt: performance.now(), outcome };
    emit('bench');
  },
  setStress(on, multiplier = 4) {
    stress = on
      ? { multiplier, resolution: `${window.innerWidth * 2}×${window.innerHeight * 2}`, gpuMs: 6.2, gpuLoad: 0.74, fps: 143, bodies: 512 }
      : null;
    hud.chips = on ? [...hud.chips.filter((c) => !c.startsWith('压力测试')), `压力测试 ×${multiplier}`] : hud.chips.filter((c) => !c.startsWith('压力测试'));
    emit('stress');
  },
  makeReport,
  freeze(next) {
    frozen = next;
  },
  setStatsLoad(extraRows) {
    statsLoad = extraRows;
  },
  emit,
};

// ---------------------------------------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------------------------------------

const canvas = document.getElementById('view') as HTMLCanvasElement;
paintBackdrop(canvas);
window.addEventListener('resize', () => paintBackdrop(canvas));

// Seed the frame history so the graph is populated from the first frame.
for (let i = 0; i < HISTORY; i++) {
  const spike = hash(i, 4) > 0.97 ? 5 + hash(i, 8) * 9 : 0;
  history.frameMs[i] = 6.9 + hash(i, 1) * 0.9 + spike;
  history.gpuMs[i] = 5.0 + hash(i, 2) * 0.6 + spike * 0.4;
  history.cpuMs[i] = 2.2 + hash(i, 3) * 0.5 + spike * 0.2;
}

ui = createUi(document.getElementById('ui') as HTMLElement, host);
window.__ui = ui;
window.__mock = api;

// Mock engine hotkeys (bubble phase on window, like the real engine).
let statsVisible = false;
let uiVisible = true;
window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    counters.engineEsc++;
    if (playing) api.setPlaying(false); // stands in for the browser dropping pointer lock
    return;
  }
  if (event.key === 'F1') {
    event.preventDefault();
    ui.openPanel('help');
  } else if (event.key === 'F2') {
    event.preventDefault();
    uiVisible = !uiVisible;
    ui.setVisible(uiVisible);
  } else if (event.key === 'F3') {
    event.preventDefault();
    statsVisible = !statsVisible;
    ui.setStatsVisible(statsVisible);
  } else if (ui.isModalOpen()) {
    return;
  } else if (event.key === 'o') ui.openPanel('settings');
  else if (event.key === 'b') api.startBench();
  else if (event.key === 'p') api.setStress(stress === null);
  else if (event.key === 't') ui.toast(`已切换天气：${hud.weatherText}`);
  else if (event.key >= '1' && event.key <= '9') hud.selected = Number(event.key) - 1;
});

window.addEventListener('mousedown', () => counters.engineMouseDown++);
window.addEventListener('click', () => counters.engineClick++);
window.addEventListener('wheel', () => counters.engineWheel++, { passive: true });

let lastFrame = performance.now();
function frame(now: number): void {
  const dt = Math.min(100, now - lastFrame);
  lastFrame = now;
  counters.frames++;

  if (!frozen) {
    const t = now / 1000;
    hud.fps = 144 + Math.sin(t * 0.9) * 6 + Math.sin(t * 3.7) * 2;
    const hours = (Number(values.timeOfDay) + (dt / 1000) * (Number(values.timeSpeed) / 60)) % 24;
    values.timeOfDay = hours;
    hud.timeText = clock(hours);
    if (playing) {
      hud.positionText = `x ${Math.round(12 + Math.sin(t * 0.2) * 40)}  y 64  z ${Math.round(-30 + Math.cos(t * 0.2) * 40)}`;
      hud.targetText = Math.floor(t / 3) % 3 === 2 ? null : hud.hotbar[Math.floor(t / 3) % 6].label;
    }
    const spike = Math.random() > 0.985 ? 4 + Math.random() * 10 : 0;
    const load = stress ? 1.6 : 1;
    history.frameMs[history.head] = (6.9 + Math.random() * 0.9) * load + spike;
    history.gpuMs[history.head] = (5.0 + Math.random() * 0.6) * load + spike * 0.4;
    history.cpuMs[history.head] = 2.2 + Math.random() * 0.5 + spike * 0.2;
    history.head = (history.head + 1) % HISTORY;
    if (stress) {
      stress.gpuMs = 6.2 + Math.sin(t * 1.3) * 0.4;
      stress.gpuLoad = 0.74 + Math.sin(t * 0.7) * 0.05;
      stress.fps = 143 + Math.sin(t * 0.9) * 5;
    }
  }

  if (bench) {
    const elapsed = (now - bench.startedAt) / 1000;
    bench.elapsedS = Math.min(bench.totalS, elapsed);
    bench.progress = Math.min(1, elapsed / bench.totalS);
    bench.segment = benchSegments[Math.min(benchSegments.length - 1, Math.floor(bench.progress * benchSegments.length))];
    bench.liveFps = 160 + Math.sin(elapsed * 2.1) * 14;
    if (elapsed >= bench.totalS) {
      const outcome = bench.outcome;
      bench = null;
      emit('bench');
      ui.showBenchmarkReport(makeReport(outcome));
    }
  }

  ui.update(now);
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
