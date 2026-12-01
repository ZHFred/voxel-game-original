// Help overlay: the host key help laid out in 2-3 balanced columns with keycap-styled keys.

import type { KeyHelpGroup, UiHost } from './host';
import { appendKeys, clear, closeButton, h } from './dom';

export interface HelpView {
  readonly el: HTMLElement;
  /** Rebuilds the columns if the host key help changed. Call when the panel opens. */
  prepare(): void;
}

function signatureOf(groups: KeyHelpGroup[]): string {
  let s = '';
  for (const group of groups) {
    s += `${group.title}\u0003`;
    for (const row of group.rows) s += `${row[0]}\u0001${row[1]}\u0002`;
  }
  return s;
}

export function createHelp(host: UiHost, onClose: () => void): HelpView {
  const columns = h('div', 'vx-help-cols');
  const head = h(
    'header',
    'vx-panel-head',
    h('h2', 'vx-panel-title', '操作帮助'),
    h('span', 'vx-panel-hint', h('kbd', 'vx-key', 'Esc'), '返回'),
    closeButton(onClose),
  );
  const dialog = h('section', 'vx-panel vx-dialog vx-help-dialog vx-glass vx-fade vx-pop', head, h('div', 'vx-panel-body', columns));
  const dim = h('div', 'vx-dim vx-fade');
  dim.addEventListener('click', onClose);
  const el = h('div', 'vx-screen vx-help', dim, dialog);

  let signature: string | null = null;

  function prepare(): void {
    const groups = host.getKeyHelp();
    const next = signatureOf(groups);
    if (next === signature) return;
    signature = next;
    clear(columns);
    for (const group of groups) {
      const rows = h('div', 'vx-help-rows');
      for (const row of group.rows) {
        const keys = h('div', 'vx-keys');
        appendKeys(keys, row[0]);
        rows.append(keys, h('div', 'vx-help-desc', row[1]));
      }
      columns.append(h('section', 'vx-help-group', h('h3', 'vx-cap', group.title), rows));
    }
  }

  return { el, prepare };
}
