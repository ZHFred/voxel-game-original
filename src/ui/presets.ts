// Quality preset selector (低 / 高 / 极限), shared by the menu (large) and the settings panel (compact).

import type { PresetId, UiHost } from './host';
import { button, h } from './dom';

export interface PresetSelector {
  readonly el: HTMLElement;
  /** Re-reads the current and the recommended preset from the host; touches the DOM only on change. */
  sync(): void;
}

export function createPresetSelector(host: UiHost, variant: 'large' | 'compact'): PresetSelector {
  const group = h('div', `vx-presets vx-presets--${variant}`);
  group.setAttribute('role', 'radiogroup');
  group.setAttribute('aria-label', '画质预设');

  const ids: PresetId[] = [];
  const buttons: HTMLButtonElement[] = [];
  const summaries: string[] = [];

  for (const preset of host.presets) {
    const node = button(
      'vx-preset',
      h('span', 'vx-preset-top', h('span', 'vx-preset-name', preset.label), h('span', 'vx-preset-tag', '推荐')),
      variant === 'large' ? h('span', 'vx-preset-summary', preset.summary) : null,
    );
    node.setAttribute('role', 'radio');
    node.setAttribute('aria-checked', 'false');
    if (variant === 'compact') node.title = preset.summary;
    node.addEventListener('click', () => {
      host.applyPreset(preset.id);
      sync();
    });
    ids.push(preset.id);
    buttons.push(node);
    summaries.push(preset.summary);
    group.append(node);
  }

  // The compact variant shows the summary of the active preset on one line under the segments.
  const note = variant === 'compact' ? h('p', 'vx-presets-note') : null;
  const el = note ? h('div', 'vx-presets-wrap', group, note) : group;

  let current: PresetId | null = null;
  let recommended: PresetId | null = null;

  function sync(): void {
    const cur = host.getPreset();
    const rec = host.getRecommendation().preset;
    if (cur === current && rec === recommended) return;
    current = cur;
    recommended = rec;
    for (let i = 0; i < ids.length; i++) {
      const on = ids[i] === cur;
      buttons[i].classList.toggle('is-on', on);
      buttons[i].classList.toggle('is-rec', ids[i] === rec);
      buttons[i].setAttribute('aria-checked', on ? 'true' : 'false');
      if (on && note) note.textContent = summaries[i];
    }
  }

  sync();
  return { el, sync };
}
