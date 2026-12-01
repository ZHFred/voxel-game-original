// Minimal DOM helpers shared by the UI modules: element factories, inline SVG and a cached text node.
// No framework and no global state; everything here is only used while building or (rarely) rebuilding DOM.

const SVG_NS = 'http://www.w3.org/2000/svg';

export type Child = Node | string | null | undefined | false;

/** Creates an HTML element with an optional class name and children (strings become text nodes). */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string | null,
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  for (const child of children) {
    if (child !== null && child !== undefined && child !== false) node.append(child);
  }
  return node;
}

/** `<button type="button">` so it never submits anything and always behaves like a plain button. */
export function button(className: string, ...children: Child[]): HTMLButtonElement {
  const node = h('button', className, ...children);
  node.type = 'button';
  return node;
}

/** Creates an SVG element with attributes. */
export function svg<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number>,
): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag);
  for (const key in attrs) node.setAttribute(key, String(attrs[key]));
  return node;
}

// Stroke icons on a 20x20 grid (see .vx-icon in ui.css).
const ICON_PATHS = {
  close: 'M5.5 5.5l9 9M14.5 5.5l-9 9',
  check: 'M4.5 10.4l3.6 3.6 7.4-8',
  spark: 'M10 2.6l1.8 5.6 5.6 1.8-5.6 1.8L10 17.4l-1.8-5.6L2.6 10l5.6-1.8z',
} as const;

export type IconName = keyof typeof ICON_PATHS;

export function icon(name: IconName, className = 'vx-icon'): SVGSVGElement {
  const root = svg('svg', { class: className, viewBox: '0 0 20 20', 'aria-hidden': 'true', focusable: 'false' });
  root.append(svg('path', { d: ICON_PATHS[name] }));
  return root;
}

export function clear(node: Node): void {
  while (node.lastChild) node.removeChild(node.lastChild);
}

/** A text node that touches the DOM only when its value actually changes. */
export class TextSlot {
  readonly node: Text;
  private last: string;

  constructor(initial = '') {
    this.node = document.createTextNode(initial);
    this.last = initial;
  }

  set(value: string): void {
    if (value !== this.last) {
      this.last = value;
      this.node.data = value;
    }
  }
}

/** Standard close button (inline SVG cross) used by the panel headers. */
export function closeButton(onClick: () => void): HTMLButtonElement {
  const node = button('vx-close', icon('close'));
  node.title = '关闭';
  node.setAttribute('aria-label', '关闭');
  node.addEventListener('click', onClick);
  return node;
}

/**
 * Renders a key description such as "W / A / S / D" or "Shift + 滚轮" as keycaps.
 * Tokens are separated by " / " (alternatives) or " + " (chords); the separators stay visible but dim.
 */
export function appendKeys(into: HTMLElement, keys: string): void {
  const parts = keys.split(/( \/ | \+ )/);
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i].trim();
    if (part === '') continue;
    into.append(i % 2 === 1 ? h('span', 'vx-key-sep', part) : h('kbd', 'vx-key', part));
  }
}
