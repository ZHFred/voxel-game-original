// Quality presets, user options and persistence.
import type { PresetId, Recommendation } from './ui/host';

export interface Quality {
  /** Internal render resolution relative to the drawing buffer. */
  renderScale: number;
  /** Streaming radius in columns (32 m each). */
  viewRadius: number;
  /** Number of shadow cascades (0 disables sun shadows). */
  shadowCascades: number;
  /** Resolution of each cascade (square). */
  shadowMapSize: number;
  /** PCF kernel: 0 = 3x3 (4 taps), 1 = 5x5 (9 taps), 2 = 7x7 (16 taps). */
  shadowPcf: number;
  /** Radius of the last cascade in metres. */
  shadowDistance: number;
  gtao: boolean;
  gtaoSlices: number;
  gtaoSteps: number;
  /** Ray-march steps of the volumetric fog (0 = analytic height fog only). */
  fogSteps: number;
  ssr: boolean;
  ssrSteps: number;
  bloom: boolean;
  bloomMips: number;
  /** Temporal AA; when off a single-pass FXAA is used instead. */
  taa: boolean;
  /** Sky-visibility (height-field AO) taps per pixel. */
  skyTaps: number;
  rainParticles: number;
  snowParticles: number;
  /** Soft cap on simultaneously simulated rigid bodies. */
  maxBodies: number;
  textureSize: 256 | 512;
  anisotropy: number;
  /** Volumetric cloud-shadow / cloud detail level (0..2). */
  cloudDetail: number;
}

export const PRESET_ORDER: PresetId[] = ['low', 'high', 'extreme'];

export const PRESET_LABEL: Record<PresetId, string> = {
  low: '低',
  high: '高',
  extreme: '极限',
};

export const PRESET_SUMMARY: Record<PresetId, string> = {
  low: '集显可跑：2 级阴影、无 SSAO / SSR / 体积雾，FXAA，视距 224 m',
  high: '主流独显：4 级 2048 阴影、GTAO、体积雾、SSR、TAA，视距 352 m',
  extreme: '高端独显：4 级 4096 阴影、高采样 GTAO / 体积光 / SSR，视距 512 m',
};

export const PRESETS: Record<PresetId, Quality> = {
  low: {
    renderScale: 0.75,
    viewRadius: 7,
    shadowCascades: 2,
    shadowMapSize: 2048,
    shadowPcf: 0,
    shadowDistance: 110,
    gtao: false,
    gtaoSlices: 2,
    gtaoSteps: 3,
    fogSteps: 0,
    ssr: false,
    ssrSteps: 16,
    bloom: true,
    bloomMips: 5,
    taa: false,
    skyTaps: 4,
    rainParticles: 5000,
    snowParticles: 4000,
    maxBodies: 300,
    textureSize: 256,
    anisotropy: 4,
    cloudDetail: 0,
  },
  high: {
    renderScale: 1,
    viewRadius: 11,
    shadowCascades: 4,
    shadowMapSize: 2048,
    shadowPcf: 1,
    shadowDistance: 260,
    gtao: true,
    gtaoSlices: 2,
    gtaoSteps: 5,
    fogSteps: 20,
    ssr: true,
    ssrSteps: 28,
    bloom: true,
    bloomMips: 6,
    taa: true,
    skyTaps: 6,
    rainParticles: 16000,
    snowParticles: 12000,
    maxBodies: 1200,
    textureSize: 512,
    anisotropy: 8,
    cloudDetail: 1,
  },
  extreme: {
    renderScale: 1,
    viewRadius: 16,
    shadowCascades: 4,
    shadowMapSize: 4096,
    shadowPcf: 2,
    shadowDistance: 320,
    gtao: true,
    gtaoSlices: 4,
    gtaoSteps: 8,
    fogSteps: 48,
    ssr: true,
    ssrSteps: 56,
    bloom: true,
    bloomMips: 7,
    taa: true,
    skyTaps: 8,
    rainParticles: 40000,
    snowParticles: 30000,
    maxBodies: 2500,
    textureSize: 512,
    anisotropy: 16,
    cloudDetail: 2,
  },
};

/** Per-effect switches layered on top of the preset (all default to "follow the preset"). */
export interface EffectToggles {
  shadows: boolean;
  gtao: boolean;
  fog: boolean;
  ssr: boolean;
  bloom: boolean;
  taa: boolean;
}

export interface UserOptions {
  fov: number;
  sensitivity: number;
  toggles: EffectToggles;
}

export const DEFAULT_OPTIONS: UserOptions = {
  fov: 75,
  sensitivity: 1,
  toggles: { shadows: true, gtao: true, fog: true, ssr: true, bloom: true, taa: true },
};

const KEY_PRESET = 'voxel-engine.preset';
const KEY_OPTIONS = 'voxel-engine.options';

export function loadPreset(): { preset: PresetId; firstRun: boolean } {
  try {
    const v = localStorage.getItem(KEY_PRESET);
    if (v === 'low' || v === 'high' || v === 'extreme') return { preset: v, firstRun: false };
  } catch {
    // storage unavailable: fall through to the default
  }
  // The default is always "extreme"; hardware detection only produces a suggestion.
  return { preset: 'extreme', firstRun: true };
}

export function savePreset(preset: PresetId): void {
  try {
    localStorage.setItem(KEY_PRESET, preset);
  } catch {
    // ignore
  }
}

export function loadOptions(): UserOptions {
  const out: UserOptions = { ...DEFAULT_OPTIONS, toggles: { ...DEFAULT_OPTIONS.toggles } };
  try {
    const raw = localStorage.getItem(KEY_OPTIONS);
    if (raw) {
      const v = JSON.parse(raw) as Partial<UserOptions>;
      if (typeof v.fov === 'number') out.fov = Math.min(110, Math.max(50, v.fov));
      if (typeof v.sensitivity === 'number') out.sensitivity = Math.min(3, Math.max(0.2, v.sensitivity));
    }
  } catch {
    // ignore
  }
  return out;
}

export function saveOptions(o: UserOptions): void {
  try {
    localStorage.setItem(KEY_OPTIONS, JSON.stringify({ fov: o.fov, sensitivity: o.sensitivity }));
  } catch {
    // ignore
  }
}

/** Apply the effect toggles to a preset, returning the effective quality. */
export function effectiveQuality(preset: PresetId, toggles: EffectToggles): Quality {
  const q: Quality = { ...PRESETS[preset] };
  if (!toggles.shadows) q.shadowCascades = 0;
  if (!toggles.gtao) q.gtao = false;
  if (!toggles.fog) q.fogSteps = 0;
  if (!toggles.ssr) q.ssr = false;
  if (!toggles.bloom) q.bloom = false;
  if (!toggles.taa) q.taa = false;
  return q;
}

/** 0 = software / integrated, 1 = discrete or unknown capable GPU, 2 = high-end discrete. */
export function gpuTier(renderer: string): number {
  const r = renderer.toLowerCase();
  if (/swiftshader|llvmpipe|software|basic render/.test(r)) return 0;
  const rtx = /rtx\s*(\d{4})/.exec(r);
  if (rtx) {
    const model = Number(rtx[1]);
    const cls = model % 100; // xx60 / xx70 / xx80 / xx90
    const gen = Math.floor(model / 1000);
    if (cls >= 80 && gen >= 3) return 2;
    if (cls >= 70 && gen >= 4) return 2;
    return 1;
  }
  const rx = /rx\s*(\d{4})/.exec(r);
  if (rx) {
    const model = Number(rx[1]);
    if (model >= 7800 || (model >= 6900 && model < 7000) || (model >= 9070 && model < 9100)) return 2;
    return 1;
  }
  if (/gtx|quadro|titan|arc\(tm\)\s*a[57]|arc a[57]|radeon pro/.test(r)) return 1;
  if (/apple m\d (max|ultra)/.test(r)) return 1;
  if (/intel|uhd|iris|radeon\(tm\) graphics|radeon graphics|vega|adreno|mali|apple/.test(r)) return 0;
  return 1;
}

function shortGpuName(renderer: string): string {
  const m = /(nvidia geforce [^(,]+|amd radeon [^(,]+|intel\(r\) [^(,]+|apple [^(,]+)/i.exec(renderer);
  if (m) return m[1].replace(/nvidia geforce /i, '').replace(/\s+$/, '');
  return renderer.length > 40 ? renderer.slice(0, 40) + '…' : renderer;
}

export function recommend(renderer: string, cores: number): Recommendation {
  const tier = gpuTier(renderer);
  let preset: PresetId = 'low';
  if (tier === 2 && cores >= 8) preset = 'extreme';
  else if (tier >= 1 && cores >= 4) preset = 'high';
  const kind = tier === 2 ? '高端独显' : tier === 1 ? '独立显卡' : '集成 / 软件渲染';
  return {
    preset,
    cores,
    gpu: renderer,
    reason: `${cores} 线程 + ${kind} ${shortGpuName(renderer)}`,
  };
}
