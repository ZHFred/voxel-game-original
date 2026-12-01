// Root menu: title, start / continue, preset selector, hardware recommendation and secondary actions.

import type { UiHost } from './host';
import { appendKeys, button, clear, h, icon, TextSlot } from './dom';
import { createPresetSelector } from './presets';

export interface MenuView {
  readonly el: HTMLElement;
  /** Re-reads preset, recommendation, primary actions and key hints from the host; writes only differences. */
  sync(): void;
  /** Switches the primary button from "开始" to "继续" once the player has been in the world. */
  setResumed(resumed: boolean): void;
}

export interface MenuCallbacks {
  /** Runs inside the click handler of the primary button (a user gesture, required for pointer lock). */
  onStart(): void;
  onSettings(): void;
  onHelp(): void;
}

const SUBTITLE = 'WebGL2 实时渲染 · 物理模拟 · 昼夜与天气';
/** How many rows of the key help are surfaced as the hint line under the menu card. */
const HINT_ROWS = 5;

export function createMenu(host: UiHost, callbacks: MenuCallbacks): MenuView {
  const head = h(
    'header',
    'vx-menu-head vx-fade',
    h('h1', 'vx-title', host.title),
    h('div', 'vx-title-rule'),
    h('p', 'vx-subtitle', SUBTITLE),
  );

  const startLabel = new TextSlot('开始');
  const start = button('vx-btn vx-btn--primary vx-start', startLabel.node);
  start.addEventListener('click', callbacks.onStart);

  const presets = createPresetSelector(host, 'large');

  // Recommendation line: "建议画质：极限 — 16 线程 + RTX 5080" (+ 一键应用 when it differs from the current preset).
  const recName = new TextSlot();
  const recReason = new TextSlot();
  const recApply = button('vx-btn vx-btn--accent vx-btn--sm vx-rec-apply', '一键应用');
  const recDone = h('span', 'vx-rec-done', icon('check'), '已应用');
  const rec = h(
    'div',
    'vx-rec',
    icon('spark', 'vx-icon vx-rec-icon'),
    h('p', 'vx-rec-text', '建议画质：', h('strong', 'vx-rec-name', recName.node), recReason.node),
    recApply,
    recDone,
  );
  recApply.addEventListener('click', () => {
    host.applyPreset(host.getRecommendation().preset);
    sync();
  });

  const settingsButton = button('vx-btn', '设置');
  settingsButton.addEventListener('click', callbacks.onSettings);
  const helpButton = button('vx-btn', '帮助');
  helpButton.addEventListener('click', callbacks.onHelp);
  // Host actions flagged `primary` are appended after these two.
  const actions = h('div', 'vx-menu-actions', settingsButton, helpButton);

  const card = h(
    'section',
    'vx-menu-card vx-glass vx-fade vx-pop',
    start,
    h('div', 'vx-menu-section', h('h2', 'vx-cap', '画质预设'), presets.el, rec),
    actions,
  );

  const hint = h('footer', 'vx-menu-hint vx-fade');
  const el = h('div', 'vx-screen vx-menu', h('div', 'vx-dim vx-fade'), head, card, hint);

  let lastDiffers: boolean | null = null;
  let lastFirst: boolean | null = null;
  let lastGpu: string | null = null;
  let actionSignature: string | null = null;
  let hintSignature: string | null = null;

  function presetLabel(id: string): string {
    for (const preset of host.presets) if (preset.id === id) return preset.label;
    return id;
  }

  function syncActions(): void {
    const list = host.getActions();
    let signature = '';
    for (const action of list) {
      if (action.primary) signature += `${action.id}\u0001${action.label}\u0001${action.hint ?? ''}\u0002`;
    }
    if (signature === actionSignature) return;
    actionSignature = signature;
    while (actions.lastChild && actions.lastChild !== helpButton) actions.removeChild(actions.lastChild);
    for (const action of list) {
      if (!action.primary) continue;
      const node = button('vx-btn vx-btn--accent', action.label);
      if (action.hint) node.title = action.hint;
      node.addEventListener('click', () => host.runAction(action.id));
      actions.append(node);
    }
  }

  function syncHints(): void {
    const groups = host.getKeyHelp();
    let signature = '';
    let count = 0;
    for (const group of groups) {
      for (const row of group.rows) {
        if (count >= HINT_ROWS) break;
        signature += `${row[0]}\u0001${row[1]}\u0002`;
        count++;
      }
    }
    if (signature === hintSignature) return;
    hintSignature = signature;
    clear(hint);
    count = 0;
    for (const group of groups) {
      for (const row of group.rows) {
        if (count >= HINT_ROWS) return;
        const keys = h('span', 'vx-keys');
        appendKeys(keys, row[0]);
        hint.append(h('span', 'vx-hint-item', keys, h('span', 'vx-hint-text', row[1])));
        count++;
      }
    }
  }

  function sync(): void {
    presets.sync();

    const recommendation = host.getRecommendation();
    recName.set(presetLabel(recommendation.preset));
    recReason.set(recommendation.reason ? ` — ${recommendation.reason}` : '');
    if (recommendation.gpu !== lastGpu) {
      lastGpu = recommendation.gpu;
      rec.title = recommendation.gpu ? `显卡：${recommendation.gpu}` : '';
    }
    const differs = recommendation.preset !== host.getPreset();
    if (differs !== lastDiffers) {
      lastDiffers = differs;
      recApply.hidden = !differs;
      recDone.hidden = differs;
    }
    const first = host.isFirstRun();
    if (first !== lastFirst) {
      lastFirst = first;
      rec.classList.toggle('is-first', first);
    }

    syncActions();
    syncHints();
  }

  sync();

  return {
    el,
    sync,
    setResumed(resumed: boolean): void {
      startLabel.set(resumed ? '继续' : '开始');
    },
  };
}
