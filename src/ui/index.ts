// DOM UI layer of the voxel engine demo. The engine implements UiHost (see ./host.ts) and drives this module
// through the returned UiHandle; nothing here reaches into engine internals.
//
// Layers inside the root, bottom to top: HUD, stats panel, modal screens (menu / settings / help / report),
// top cards (benchmark / stress), toasts.

import './ui.css';
import type { BenchmarkReport, UiEvent, UiHandle, UiHost } from './host';
import { h } from './dom';
import { createBenchCard, createStressCard } from './bench';
import { createHelp } from './help';
import { createHud } from './hud';
import { createMenu } from './menu';
import { createReport } from './report';
import { createSettings } from './settings';
import { createStats } from './stats';
import { createToasts } from './toast';

type Panel = 'menu' | 'settings' | 'help' | 'report';

/** HUD text, benchmark card and state polling run at ~8 Hz. */
const HUD_INTERVAL_MS = 125;

/** Mouse events that start on interactive UI must not reach the engine's window-level gameplay listeners. */
const SWALLOWED_EVENTS = ['pointerdown', 'mousedown', 'click', 'dblclick', 'contextmenu', 'wheel'] as const;

export function createUi(root: HTMLElement, host: UiHost): UiHandle {
  let disposed = false;
  let visible = true;

  /** Panel explicitly requested (by the engine or by a button); the menu is also shown implicitly, see derive(). */
  let panel: Panel | null = null;
  /** Panel currently on screen. */
  let shown: Panel | null = null;

  // Last known host state.
  let playing = false;
  let benchOn = false;
  let stressOn = false;
  let everPlayed = false;

  let statsWanted = false;
  let hudShown = false;
  let benchShown = false;
  let stressShown = false;

  /** Time of the last 8 Hz refresh, in a typed array so the per-tick write never boxes a double. */
  const hudAt = new Float64Array([-Infinity]);
  let tick = 0;
  let escRepeat = false;

  const toasts = createToasts();
  const toast = (text: string, durationMs?: number): void => toasts.push(text, durationMs);

  /** Leave a sub panel: back to the menu when not playing, straight back to the HUD when playing. */
  const back = (): void => {
    panel = host.isPlaying() ? null : 'menu';
    sync();
  };

  const menu = createMenu(host, {
    onStart: () => {
      host.requestPlay();
      // Hosts without pointer lock (automated runs) are playing right away; otherwise the 'play' event follows.
      if (host.isPlaying()) panel = null;
      pull();
    },
    onSettings: () => openPanel('settings'),
    onHelp: () => openPanel('help'),
  });
  const settings = createSettings(host, back);
  const help = createHelp(host, back);
  const report = createReport(host, { onClose: back, toast });
  const hud = createHud(host);
  const stats = createStats(host);
  const benchCard = createBenchCard();
  const stressCard = createStressCard();

  const screens: Record<Panel, HTMLElement> = {
    menu: menu.el,
    settings: settings.el,
    help: help.el,
    report: report.el,
  };

  const top = h('div', 'vx-top', benchCard.el, stressCard.el);
  const layers = [hud.el, stats.el, menu.el, settings.el, help.el, report.el, top, toasts.el];
  root.classList.add('vx-ui');
  root.dataset.panel = 'none';
  root.append(...layers);

  /** Which panel should be on screen for the current request and host state. */
  function derive(): Panel | null {
    if (panel !== null && panel !== 'menu') return panel;
    if (benchOn) return null; // no menu during a benchmark
    return panel === 'menu' || !playing ? 'menu' : null;
  }

  function releaseFocus(): void {
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && root.contains(focused)) focused.blur();
  }

  /** Applies the derived state to the DOM; every branch is a no-op when nothing changed. */
  function sync(): void {
    const next = derive();
    if (next !== shown) {
      if (shown !== null) screens[shown].classList.remove('is-on');
      shown = next;
      if (next === 'menu') menu.sync();
      else if (next === 'settings') settings.prepare();
      else if (next === 'help') help.prepare();
      if (next !== null) screens[next].classList.add('is-on');
      root.dataset.panel = next ?? 'none';
      // Keyboard focus must never stay on a control that just went away (Space / Enter would re-trigger it).
      releaseFocus();
    }

    // derive() only yields null while playing or benchmarking, which is exactly when the HUD belongs on screen.
    const hudNext = shown === null;
    if (hudNext !== hudShown) {
      hudShown = hudNext;
      hud.el.classList.toggle('is-on', hudNext);
      if (hudNext) hudAt[0] = -Infinity;
    }

    if (benchOn !== benchShown) {
      benchShown = benchOn;
      benchCard.el.classList.toggle('is-on', benchOn);
      root.classList.toggle('vx-has-bench', benchOn);
      hudAt[0] = -Infinity;
    }
    if (stressOn !== stressShown) {
      stressShown = stressOn;
      stressCard.el.classList.toggle('is-on', stressOn);
      root.classList.toggle('vx-has-stress', stressOn);
      const state = stressOn ? host.getStressState() : null;
      if (state !== null) stressCard.refresh(state);
    }

    stats.setActive(statsWanted);
  }

  /** Reads the coarse host state (playing / benchmark / stress) and reacts to transitions. */
  function pull(): void {
    const nowPlaying = host.isPlaying();
    const nowBench = host.getBenchmarkProgress() !== null;
    const nowStress = host.getStressState() !== null;

    if (nowPlaying && !playing) {
      if (panel === 'menu') panel = null;
      if (!everPlayed) {
        everPlayed = true;
        menu.setResumed(true);
      }
    }
    // A benchmark needs a clean view: close whatever panel was open when it starts.
    if (nowBench && !benchOn) panel = null;

    playing = nowPlaying;
    benchOn = nowBench;
    stressOn = nowStress;
    sync();
  }

  function openPanel(next: 'menu' | 'settings' | 'help' | null): void {
    if (disposed) return;
    panel = next;
    sync();
  }

  function onHostEvent(event: UiEvent): void {
    if (disposed) return;
    if (event === 'values') {
      if (shown === 'settings') settings.syncValues();
      return;
    }
    pull();
    // Labels of actions may change with the engine state (e.g. start / stop), so re-read descriptors too.
    if (shown === 'menu') menu.sync();
    else if (shown === 'settings') settings.prepare();
  }

  /**
   * Consumes a key press: the rest of the event path and listeners registered on window after this one never
   * see it, and `defaultPrevented` is set for any listener that was registered earlier.
   */
  function consume(event: KeyboardEvent): void {
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  function onKeyDown(event: KeyboardEvent): void {
    if (event.key !== 'Escape') return;
    if (event.repeat) {
      // Auto-repeat of an Escape press this layer already consumed must not leak to the engine either.
      if (escRepeat) consume(event);
      return;
    }
    escRepeat = false;
    if (!visible || shown === null || shown === 'menu') return;
    escRepeat = true;
    consume(event);
    back();
  }

  function swallow(event: Event): void {
    // Wheel over the hotbar keeps reaching the engine (slot switching); panels keep their wheel for scrolling.
    if (event.type === 'wheel' && shown === null) return;
    event.stopPropagation();
    if (event.type !== 'contextmenu') return;
    // No browser menu over the UI, except on the selectable text of the report where "copy" is useful.
    const target = event.target;
    if (!(target instanceof Element) || target.closest('.vx-report-body') === null) event.preventDefault();
  }

  // Capture phase on window: runs before the engine's bubble-phase window listeners, so a consumed Escape stops here.
  window.addEventListener('keydown', onKeyDown, true);
  for (const type of SWALLOWED_EVENTS) root.addEventListener(type, swallow, { passive: type !== 'contextmenu' });
  const unsubscribe = host.subscribe(onHostEvent);

  pull();

  return {
    update(nowMs: number): void {
      if (!visible || disposed) return;
      if (host.isPlaying() !== playing) pull();

      const last = hudAt[0];
      if (nowMs - last >= HUD_INTERVAL_MS || nowMs < last) {
        hudAt[0] = nowMs;
        tick++;
        const bench = host.getBenchmarkProgress();
        const stress = host.getStressState();
        // Follow the host even if an event was missed.
        if ((bench !== null) !== benchOn || (stress !== null) !== stressOn) pull();
        if (hudShown) hud.refresh(host.getHud());
        if (bench !== null && benchShown) benchCard.refresh(bench);
        if ((tick & 1) === 0) {
          // 4 Hz: the stress numbers jitter, and sliders such as the time of day drift without events.
          if (stress !== null && stressShown) stressCard.refresh(stress);
          if (shown === 'settings') settings.syncValues();
        }
      }

      stats.update(nowMs);
    },

    toast,

    showBenchmarkReport(data: BenchmarkReport): void {
      if (disposed) return;
      report.show(data);
      panel = 'report';
      sync();
    },

    setVisible(next: boolean): void {
      if (disposed || next === visible) return;
      visible = next;
      root.classList.toggle('vx-off', !next);
      if (next) {
        hudAt[0] = -Infinity;
        pull();
      } else {
        releaseFocus();
      }
    },

    isModalOpen(): boolean {
      return visible && shown !== null;
    },

    openPanel,

    setStatsVisible(next: boolean): void {
      if (disposed) return;
      statsWanted = next;
      sync();
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      unsubscribe();
      window.removeEventListener('keydown', onKeyDown, true);
      for (const type of SWALLOWED_EVENTS) root.removeEventListener(type, swallow);
      stats.dispose();
      report.dispose();
      toasts.dispose();
      for (const layer of layers) layer.remove();
      root.classList.remove('vx-ui', 'vx-off', 'vx-has-bench', 'vx-has-stress');
      delete root.dataset.panel;
    },
  };
}
