// Toast stack: short status messages that fade in, stay for a while and fade out.
// Driven by timers (not by update()) so messages still expire when the engine is not rendering.

import { h } from './dom';

export interface Toasts {
  readonly el: HTMLElement;
  push(text: string, durationMs?: number): void;
  dispose(): void;
}

interface ToastItem {
  el: HTMLElement;
  text: string;
  timer: number;
  leaving: boolean;
}

const MAX_VISIBLE = 4;
const DEFAULT_DURATION_MS = 2500;
/** Must cover the fade-out transition of .vx-toast in ui.css. */
const FADE_MS = 220;

export function createToasts(): Toasts {
  const el = h('div', 'vx-toasts');
  el.setAttribute('role', 'status');
  el.setAttribute('aria-live', 'polite');

  const items: ToastItem[] = [];
  const removals = new Set<number>();
  let disposed = false;

  function dismiss(item: ToastItem): void {
    if (item.leaving) return;
    item.leaving = true;
    window.clearTimeout(item.timer);
    const index = items.indexOf(item);
    if (index >= 0) items.splice(index, 1);
    item.el.classList.add('is-out');
    const removal = window.setTimeout(() => {
      removals.delete(removal);
      item.el.remove();
    }, FADE_MS);
    removals.add(removal);
  }

  function push(text: string, durationMs: number = DEFAULT_DURATION_MS): void {
    if (disposed) return;
    const duration = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : DEFAULT_DURATION_MS;

    // The same message again (e.g. a key held down): keep one toast and restart its timer.
    const newest = items[items.length - 1];
    if (newest && newest.text === text) {
      window.clearTimeout(newest.timer);
      newest.timer = window.setTimeout(() => dismiss(newest), duration);
      return;
    }

    const item: ToastItem = { el: h('div', 'vx-toast', text), text, timer: 0, leaving: false };
    item.timer = window.setTimeout(() => dismiss(item), duration);
    items.push(item);
    el.append(item.el);
    while (items.length > MAX_VISIBLE) dismiss(items[0]);
  }

  return {
    el,
    push,
    dispose(): void {
      disposed = true;
      for (const item of items) window.clearTimeout(item.timer);
      for (const removal of removals) window.clearTimeout(removal);
      items.length = 0;
      removals.clear();
    },
  };
}
