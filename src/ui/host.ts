// Contract between the engine and the DOM UI layer.
// The engine implements UiHost; the UI layer implements createUi() in ./index.ts and returns a UiHandle.
// The UI never touches engine internals: everything it shows comes from these descriptors.

export type PresetId = 'low' | 'high' | 'extreme';

export interface PresetInfo {
  id: PresetId;
  /** Display name: 低 / 高 / 极限 */
  label: string;
  /** One-line description shown under the preset button. */
  summary: string;
}

export interface Recommendation {
  preset: PresetId;
  /** navigator.hardwareConcurrency */
  cores: number;
  /** Unmasked WebGL renderer string (may be long). */
  gpu: string;
  /** Human readable reason, e.g. "16 线程 + 独立显卡 RTX 5080". */
  reason: string;
}

export type ControlValue = number | boolean | string;

interface ControlBase {
  /** Unique key used with getValue / setValue. */
  key: string;
  label: string;
  /** Group title, e.g. "画质细项" / "环境" / "操控" / "调试". Controls with the same group are shown together, in list order. */
  group: string;
  /** Optional tooltip / secondary text. */
  hint?: string;
}

export interface ToggleControl extends ControlBase {
  type: 'toggle';
}

export interface SliderControl extends ControlBase {
  type: 'slider';
  min: number;
  max: number;
  step: number;
  /** Formats the numeric value for display (e.g. "75°", "07:30", "1.5×"). */
  format?: (v: number) => string;
}

export interface SelectControl extends ControlBase {
  type: 'select';
  options: { value: string; label: string }[];
}

export type ControlDesc = ToggleControl | SliderControl | SelectControl;

export interface ActionDesc {
  id: string;
  label: string;
  group: string;
  hint?: string;
  /** Visual emphasis for primary actions such as "运行基准测试". */
  primary?: boolean;
}

export interface StatSection {
  title: string;
  rows: [label: string, value: string][];
}

export interface FrameHistory {
  /** Ring buffer of frame intervals in milliseconds. */
  frameMs: Float32Array;
  /** Ring buffer of GPU frame times in milliseconds (0 when unknown). */
  gpuMs: Float32Array;
  /** Ring buffer of main-thread CPU times in milliseconds. */
  cpuMs: Float32Array;
  /** Index of the next slot to be written (oldest sample). */
  head: number;
}

export interface HotbarItem {
  /** Short label, e.g. "石砖", "木箱", "炸药". */
  label: string;
  /** CSS color used to draw the item swatch. */
  color: string;
  /** Secondary CSS color for a simple two-tone swatch (optional). */
  color2?: string;
  /** Category glyph hint: block = placeable voxel, throw = physics object, bomb = explosive. */
  kind: 'block' | 'throw' | 'bomb';
}

export interface HudState {
  fps: number;
  presetLabel: string;
  /** "07:24" */
  timeText: string;
  /** "晴" / "多云" / "雨" / "暴雨" / "雪" */
  weatherText: string;
  /** "x 12  y 64  z -30" */
  positionText: string;
  /** Extra status chips, e.g. "飞行", "线框", "压力测试 ×4". */
  chips: string[];
  hotbar: HotbarItem[];
  selected: number;
  /** null when no block is targeted. */
  targetText: string | null;
}

export interface KeyHelpGroup {
  title: string;
  rows: [keys: string, description: string][];
}

export interface BenchmarkProgress {
  /** 0..1 */
  progress: number;
  /** Current route segment name, e.g. "湖岸步行". */
  segment: string;
  liveFps: number;
  elapsedS: number;
  totalS: number;
}

export interface BenchmarkSegment {
  name: string;
  avgFps: number;
  low1Fps: number;
}

export interface BenchmarkReport {
  presetLabel: string;
  width: number;
  height: number;
  durationS: number;
  frames: number;
  avgFps: number;
  /** 1000 / (mean of the slowest 1% of frame times). */
  low1Fps: number;
  /** 1000 / (mean of the slowest 0.1% of frame times). */
  low01Fps: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  cpuMsAvg: number;
  /** null when the timer-query extension is unavailable. */
  gpuMsAvg: number | null;
  /** 0..1, null when unknown. */
  gpuLoadAvg: number | null;
  renderer: string;
  /** True when the frame rate looks capped by the display refresh rate. */
  vsyncLimited: boolean;
  /** Estimated refresh cap in Hz when vsyncLimited. */
  vsyncHz: number;
  segments: BenchmarkSegment[];
  /** Free-form notes (measurement conditions, hints), already localized. */
  notes: string[];
  /** Pass/fail against the target (avg >= 120, 1% low >= 60); null when not applicable (e.g. vsync capped). */
  pass: boolean | null;
}

export interface StressState {
  /** Load multiplier currently applied (frames rendered per display frame). */
  multiplier: number;
  /** Internal resolution label, e.g. "5120×2880". */
  resolution: string;
  gpuMs: number;
  /** 0..1 */
  gpuLoad: number;
  fps: number;
  bodies: number;
}

export type UiEvent = 'preset' | 'values' | 'play' | 'bench' | 'stress';

export interface UiHost {
  readonly title: string;
  readonly presets: PresetInfo[];
  getPreset(): PresetId;
  applyPreset(id: PresetId): void;
  /** True until the user explicitly picked a preset (then the recommendation banner can be hidden). */
  isFirstRun(): boolean;
  getRecommendation(): Recommendation;

  getControls(): ControlDesc[];
  getValue(key: string): ControlValue;
  setValue(key: string, value: ControlValue): void;

  getActions(): ActionDesc[];
  runAction(id: string): void;

  getKeyHelp(): KeyHelpGroup[];

  /** Cheap; may be polled every frame. */
  getHud(): HudState;
  selectHotbar(index: number): void;

  /** Not cheap; poll at <= 5 Hz and only while the stats panel is visible. */
  getStats(): StatSection[];
  getFrameHistory(): FrameHistory;

  /** True while the pointer is locked and gameplay input is live. */
  isPlaying(): boolean;
  /** Ask the engine to (re)enter play mode (requests pointer lock). Must be called from a user gesture. */
  requestPlay(): void;

  /** null when no benchmark is running. */
  getBenchmarkProgress(): BenchmarkProgress | null;
  /** null when the stress test is off. */
  getStressState(): StressState | null;

  /** Subscribe to coarse change notifications. Returns an unsubscribe function. */
  subscribe(listener: (event: UiEvent) => void): () => void;
}

export interface UiHandle {
  /** Called once per rendered frame; must be allocation-free and throttle its own DOM writes. */
  update(nowMs: number): void;
  toast(text: string, durationMs?: number): void;
  showBenchmarkReport(report: BenchmarkReport): void;
  /** Hide / show the whole UI (used for clean screenshots). */
  setVisible(visible: boolean): void;
  /** True while a modal panel (menu, settings, help, report) is open and should swallow gameplay input. */
  isModalOpen(): boolean;
  /** Open or close panels programmatically (null closes everything and returns to the HUD). */
  openPanel(panel: 'menu' | 'settings' | 'help' | null): void;
  setStatsVisible(visible: boolean): void;
  dispose(): void;
}
