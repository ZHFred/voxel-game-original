// In-game HUD: crosshair, status line, chips, target label and hotbar.
// refresh() runs at ~8 Hz and compares every value with what is already on screen before touching the DOM,
// so a steady HUD costs a handful of comparisons and no allocations.

import type { HotbarItem, HudState, UiHost } from './host';
import { clear, h, svg } from './dom';

export interface HudView {
  readonly el: HTMLElement;
  refresh(hud: HudState): void;
}

// 12x12 stroke glyphs: placeable voxel, thrown physics object, explosive.
const KIND_GLYPH: Record<HotbarItem['kind'], string> = {
  block: 'M2.5 2.5h7v7h-7z',
  throw: 'M1.8 9.8C3 5.2 6.2 3 10.2 3.2M10.2 3.2L7.8 1.9M10.2 3.2L8.7 5.5',
  bomb: 'M6 1v2.3M6 8.7V11M1 6h2.3M8.7 6H11M2.5 2.5l1.6 1.6M7.9 7.9l1.6 1.6M9.5 2.5L7.9 4.1M4.1 7.9L2.5 9.5',
};

const CUBE_TOP = '16,3 29,9.5 16,16 3,9.5';
const CUBE_LEFT = '3,9.5 16,16 16,29 3,22.5';
const CUBE_RIGHT = '16,16 29,9.5 29,22.5 16,29';

/** Isometric voxel swatch: `color` on the top face, `color2` (or `color`) on the shaded side faces. */
function cube(color: string, color2: string | undefined): SVGSVGElement {
  const root = svg('svg', { class: 'vx-slot-cube', viewBox: '0 0 32 32', 'aria-hidden': 'true', focusable: 'false' });
  const top = svg('polygon', { points: CUBE_TOP });
  const left = svg('polygon', { points: CUBE_LEFT });
  const right = svg('polygon', { points: CUBE_RIGHT });
  // Assigned through the style object so arbitrary host color strings are parsed as CSS colors only.
  top.style.fill = color;
  left.style.fill = color2 ?? color;
  right.style.fill = color2 ?? color;
  root.append(
    left,
    right,
    top,
    svg('polygon', { points: CUBE_LEFT, class: 'vx-cube-shade' }),
    svg('polygon', { points: CUBE_RIGHT, class: 'vx-cube-shade vx-cube-shade--deep' }),
    svg('polygon', { points: CUBE_TOP, class: 'vx-cube-light' }),
    svg('path', { d: 'M3 9.5L16 16l13-6.5M16 16v13', class: 'vx-cube-edge' }),
  );
  return root;
}

export function createHud(host: UiHost): HudView {
  const fpsNode = document.createTextNode('0');
  const presetNode = document.createTextNode('');
  const timeNode = document.createTextNode('');
  const weatherNode = document.createTextNode('');
  const positionNode = document.createTextNode('');
  const targetNode = document.createTextNode('');

  const chipsEl = h('div', 'vx-hud-chips');
  const status = h(
    'div',
    'vx-hud-status',
    h(
      'div',
      'vx-hud-line',
      h('span', 'vx-hud-fps', fpsNode),
      h('span', 'vx-hud-unit', 'FPS'),
      h('span', 'vx-hud-dot', '·'),
      h('span', 'vx-hud-preset', presetNode),
      h('span', 'vx-hud-dot', '·'),
      h('span', 'vx-hud-time', timeNode),
      h('span', 'vx-hud-dot', '·'),
      h('span', 'vx-hud-weather', weatherNode),
    ),
    h('div', 'vx-hud-pos', positionNode),
    chipsEl,
  );

  // Five boxes positioned with whole pixels around the exact window centre (no transforms, so they stay crisp).
  const cross = h('div', 'vx-cross', h('i'), h('i'), h('i'), h('i'), h('i'));
  const target = h('div', 'vx-target', h('span', 'vx-target-pill', targetNode));

  const row = h('div', 'vx-hotbar-row');
  const hotbar = h('div', 'vx-hotbar', row);
  const el = h('div', 'vx-hud', status, cross, target, hotbar);

  let lastFps = 0;
  let lastPreset = '';
  let lastTime = '';
  let lastWeather = '';
  let lastPosition = '';
  let lastTarget: string | null = null;
  let lastSelected = -1;

  const chipCache: string[] = [];
  const slots: HTMLElement[] = [];
  const slotLabel: string[] = [];
  const slotColor: string[] = [];
  const slotColor2: string[] = [];
  const slotKind: string[] = [];

  function rebuildChips(chips: string[]): void {
    clear(chipsEl);
    chipCache.length = chips.length;
    for (let i = 0; i < chips.length; i++) {
      chipCache[i] = chips[i];
      chipsEl.append(h('span', 'vx-chip', chips[i]));
    }
  }

  function rebuildHotbar(items: HotbarItem[]): void {
    clear(row);
    slots.length = items.length;
    slotLabel.length = items.length;
    slotColor.length = items.length;
    slotColor2.length = items.length;
    slotKind.length = items.length;
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const glyph = svg('svg', {
        class: `vx-slot-glyph vx-slot-glyph--${item.kind}`,
        viewBox: '0 0 12 12',
        'aria-hidden': 'true',
        focusable: 'false',
      });
      glyph.append(svg('path', { d: KIND_GLYPH[item.kind] ?? KIND_GLYPH.block }));
      const slot = h(
        'div',
        'vx-slot',
        i < 9 ? h('span', 'vx-slot-key', String(i + 1)) : null,
        glyph,
        cube(item.color, item.color2),
        h('span', 'vx-slot-label', item.label),
      );
      slots[i] = slot;
      slotLabel[i] = item.label;
      slotColor[i] = item.color;
      slotColor2[i] = item.color2 ?? '';
      slotKind[i] = item.kind;
      row.append(slot);
    }
    lastSelected = -1;
  }

  function hotbarChanged(items: HotbarItem[]): boolean {
    if (items.length !== slots.length) return true;
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (
        item.label !== slotLabel[i] ||
        item.color !== slotColor[i] ||
        (item.color2 ?? '') !== slotColor2[i] ||
        item.kind !== slotKind[i]
      ) {
        return true;
      }
    }
    return false;
  }

  function select(index: number): void {
    if (index === lastSelected) return;
    if (lastSelected >= 0 && lastSelected < slots.length) slots[lastSelected].classList.remove('is-on');
    if (index >= 0 && index < slots.length) slots[index].classList.add('is-on');
    lastSelected = index;
  }

  function refresh(hud: HudState): void {
    // Integer rounding with `| 0` never boxes a number in any JIT tier, and maps NaN / Infinity to 0.
    const fps = (hud.fps + 0.5) | 0;
    if (fps !== lastFps) {
      lastFps = fps;
      fpsNode.data = String(fps);
    }
    if (hud.presetLabel !== lastPreset) {
      lastPreset = hud.presetLabel;
      presetNode.data = lastPreset;
    }
    if (hud.timeText !== lastTime) {
      lastTime = hud.timeText;
      timeNode.data = lastTime;
    }
    if (hud.weatherText !== lastWeather) {
      lastWeather = hud.weatherText;
      weatherNode.data = lastWeather;
    }
    if (hud.positionText !== lastPosition) {
      lastPosition = hud.positionText;
      positionNode.data = lastPosition;
    }

    const chips = hud.chips;
    let chipsDirty = chips.length !== chipCache.length;
    for (let i = 0; !chipsDirty && i < chips.length; i++) chipsDirty = chips[i] !== chipCache[i];
    if (chipsDirty) rebuildChips(chips);

    if (hotbarChanged(hud.hotbar)) rebuildHotbar(hud.hotbar);
    select(hud.selected);

    const targetText = hud.targetText;
    if (targetText !== lastTarget) {
      lastTarget = targetText;
      if (targetText === null) {
        target.classList.remove('is-on');
      } else {
        targetNode.data = targetText;
        target.classList.add('is-on');
      }
    }
  }

  row.addEventListener('click', (event) => {
    const slot = event.target instanceof Element ? event.target.closest('.vx-slot') : null;
    if (!slot) return;
    const index = slots.indexOf(slot as HTMLElement);
    if (index < 0) return;
    host.selectHotbar(index);
    select(host.getHud().selected);
  });

  return { el, refresh };
}
