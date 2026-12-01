// Settings sheet: preset selector, every host control grouped by `group` (list order), then every host action
// grouped by `group`. The sheet is docked to the left so the scene (and the stats panel) stay visible while tuning.

import type { ActionDesc, ControlDesc, SelectControl, SliderControl, ToggleControl, UiHost } from './host';
import { button, clear, closeButton, h, TextSlot } from './dom';
import { stepDecimals } from './format';
import { createPresetSelector } from './presets';

export interface SettingsView {
  readonly el: HTMLElement;
  /** Rebuilds the rows if the host descriptors changed, then re-reads every value. Call when the panel opens. */
  prepare(): void;
  /** Re-reads the preset and every control value from the host; writes only differences. */
  syncValues(): void;
}

interface Binding {
  read(): void;
}

/** Segmented buttons are used for a select when its options fit on one line; otherwise a native select. */
const SEGMENT_BUDGET = 20;

function signatureOf(controls: ControlDesc[], actions: ActionDesc[]): string {
  let s = '';
  for (const c of controls) {
    s += `${c.type}\u0001${c.key}\u0001${c.label}\u0001${c.group}\u0001${c.hint ?? ''}`;
    if (c.type === 'slider') s += `\u0001${c.min}\u0001${c.max}\u0001${c.step}`;
    else if (c.type === 'select') for (const o of c.options) s += `\u0001${o.value}=${o.label}`;
    s += '\u0002';
  }
  s += '\u0003';
  for (const a of actions) s += `${a.id}\u0001${a.label}\u0001${a.group}\u0001${a.hint ?? ''}\u0001${a.primary ? 1 : 0}\u0002`;
  return s;
}

/** Rough width of a label in ems: CJK glyphs are full width, Latin ones about half. */
function labelWidth(text: string): number {
  let width = 0;
  for (let i = 0; i < text.length; i++) width += text.charCodeAt(i) > 0x2e7f ? 1 : 0.56;
  return width;
}

export function createSettings(host: UiHost, onClose: () => void): SettingsView {
  const presets = createPresetSelector(host, 'compact');
  const groups = h('div', 'vx-groups');
  const body = h(
    'div',
    'vx-panel-body',
    h('section', 'vx-group', h('h3', 'vx-cap', '画质预设'), presets.el),
    groups,
  );
  const head = h(
    'header',
    'vx-panel-head',
    h('h2', 'vx-panel-title', '设置'),
    h('span', 'vx-panel-hint', h('kbd', 'vx-key', 'Esc'), '返回'),
    closeButton(onClose),
  );
  const sheet = h('section', 'vx-panel vx-sheet vx-glass vx-fade vx-slide', head, body);
  const dim = h('div', 'vx-dim vx-fade');
  dim.addEventListener('click', onClose);
  const el = h('div', 'vx-screen vx-settings', dim, sheet);

  let signature: string | null = null;
  let bindings: Binding[] = [];

  function shell(control: ControlDesc, widget: HTMLElement): HTMLElement {
    const row = h(
      'div',
      `vx-row vx-row--${control.type}`,
      h(
        'div',
        'vx-row-text',
        h('div', 'vx-row-label', control.label),
        control.hint ? h('div', 'vx-row-hint', control.hint) : null,
      ),
      h('div', 'vx-row-control', widget),
    );
    if (control.hint) row.title = control.hint;
    return row;
  }

  function toggleRow(control: ToggleControl): HTMLElement {
    const widget = button('vx-switch');
    widget.setAttribute('role', 'switch');
    widget.setAttribute('aria-label', control.label);
    let last: boolean | null = null;
    const read = (): void => {
      const value = host.getValue(control.key) === true;
      if (value === last) return;
      last = value;
      widget.classList.toggle('is-on', value);
      widget.setAttribute('aria-checked', value ? 'true' : 'false');
    };
    const row = shell(control, widget);
    // The whole row is the hit target; a click on the switch itself bubbles up to the same handler.
    row.addEventListener('click', () => {
      host.setValue(control.key, host.getValue(control.key) !== true);
      read();
    });
    bindings.push({ read });
    return row;
  }

  function sliderRow(control: SliderControl): HTMLElement {
    const input = h('input', 'vx-range');
    input.type = 'range';
    input.min = String(control.min);
    input.max = String(control.max);
    input.step = String(control.step);
    input.setAttribute('aria-label', control.label);
    const text = new TextSlot();
    const digits = stepDecimals(control.step);
    const span = control.max - control.min;
    let last = Number.NaN;
    const read = (): void => {
      const raw = host.getValue(control.key);
      const value = typeof raw === 'number' ? raw : Number(raw);
      if (value === last) return;
      last = value;
      if (input.valueAsNumber !== value) input.value = String(value);
      const t = span > 0 ? Math.min(1, Math.max(0, (value - control.min) / span)) : 0;
      // --t drives the filled part of the track (see .vx-range in ui.css).
      input.style.setProperty('--t', t.toFixed(4));
      text.set(control.format ? control.format(value) : value.toFixed(digits));
    };
    input.addEventListener('input', () => {
      host.setValue(control.key, input.valueAsNumber);
      // Force a full re-read so the thumb snaps back if the host clamped or rejected the value.
      last = Number.NaN;
      read();
    });
    bindings.push({ read });
    return shell(control, h('div', 'vx-slider', input, h('span', 'vx-row-value', text.node)));
  }

  function selectRow(control: SelectControl): HTMLElement {
    let budget = 0;
    for (const option of control.options) budget += labelWidth(option.label) + 1.7;

    if (budget <= SEGMENT_BUDGET) {
      const widget = h('div', 'vx-seg');
      widget.setAttribute('role', 'radiogroup');
      widget.setAttribute('aria-label', control.label);
      const nodes: HTMLButtonElement[] = [];
      let last: string | null = null;
      const read = (): void => {
        const value = String(host.getValue(control.key));
        if (value === last) return;
        last = value;
        for (let i = 0; i < nodes.length; i++) {
          const on = control.options[i].value === value;
          nodes[i].classList.toggle('is-on', on);
          nodes[i].setAttribute('aria-checked', on ? 'true' : 'false');
        }
      };
      for (const option of control.options) {
        const node = button('vx-seg-item', option.label);
        node.setAttribute('role', 'radio');
        node.addEventListener('click', () => {
          host.setValue(control.key, option.value);
          read();
        });
        nodes.push(node);
        widget.append(node);
      }
      bindings.push({ read });
      return shell(control, widget);
    }

    const widget = h('select', 'vx-select');
    widget.setAttribute('aria-label', control.label);
    for (const option of control.options) {
      const node = h('option', null, option.label);
      node.value = option.value;
      widget.append(node);
    }
    let last: string | null = null;
    const read = (): void => {
      const value = String(host.getValue(control.key));
      if (value === last) return;
      last = value;
      if (widget.value !== value) widget.value = value;
    };
    widget.addEventListener('change', () => {
      host.setValue(control.key, widget.value);
      last = null;
      read();
    });
    bindings.push({ read });
    return shell(control, widget);
  }

  function rebuild(controls: ControlDesc[], actions: ActionDesc[]): void {
    clear(groups);
    bindings = [];

    // Controls: one section per group, groups in order of first appearance, rows in list order.
    const controlSections = new Map<string, HTMLElement>();
    for (const control of controls) {
      let list = controlSections.get(control.group);
      if (!list) {
        list = h('div', 'vx-rows');
        controlSections.set(control.group, list);
        groups.append(h('section', 'vx-group', h('h3', 'vx-cap', control.group), list));
      }
      list.append(
        control.type === 'toggle' ? toggleRow(control) : control.type === 'slider' ? sliderRow(control) : selectRow(control),
      );
    }

    // Actions: same grouping, rendered as buttons.
    const actionSections = new Map<string, HTMLElement>();
    for (const action of actions) {
      let list = actionSections.get(action.group);
      if (!list) {
        list = h('div', 'vx-actions');
        actionSections.set(action.group, list);
        groups.append(h('section', 'vx-group', h('h3', 'vx-cap', action.group), list));
      }
      const node = button(action.primary ? 'vx-btn vx-btn--accent' : 'vx-btn', action.label);
      if (action.hint) node.title = action.hint;
      node.addEventListener('click', () => host.runAction(action.id));
      list.append(node);
    }
  }

  function syncValues(): void {
    presets.sync();
    for (let i = 0; i < bindings.length; i++) bindings[i].read();
  }

  function prepare(): void {
    const controls = host.getControls();
    const actions = host.getActions();
    const next = signatureOf(controls, actions);
    if (next !== signature) {
      signature = next;
      rebuild(controls, actions);
    }
    syncValues();
  }

  return { el, prepare, syncValues };
}
