// Benchmark report modal: headline numbers, verdict against the target, detail table, per-segment table,
// notes and a plain-text export.

import type { BenchmarkReport, UiHost } from './host';
import { button, clear, closeButton, h, TextSlot } from './dom';
import { fixed, integer, percent } from './format';

export interface ReportView {
  readonly el: HTMLElement;
  show(report: BenchmarkReport): void;
  dispose(): void;
}

export interface ReportCallbacks {
  onClose(): void;
  toast(text: string, durationMs?: number): void;
}

const TARGET_AVG_FPS = 120;
const TARGET_LOW1_FPS = 60;
const TARGET_TEXT = `目标：平均 ≥ ${TARGET_AVG_FPS} FPS，1% low ≥ ${TARGET_LOW1_FPS} FPS`;
const UNAVAILABLE = '不可用';

interface Verdict {
  kind: 'pass' | 'fail' | 'neutral';
  label: string;
}

function verdictOf(report: BenchmarkReport): Verdict {
  if (report.pass === true) return { kind: 'pass', label: '通过' };
  if (report.pass === false) return { kind: 'fail', label: '未通过' };
  return { kind: 'neutral', label: report.vsyncLimited ? '受垂直同步限制，无法判定' : '无法判定' };
}

function vsyncNote(report: BenchmarkReport): string | null {
  if (!report.vsyncLimited) return null;
  return report.vsyncHz > 0
    ? `帧率被显示器刷新率限制在约 ${Math.round(report.vsyncHz)} Hz`
    : '帧率被显示器刷新率限制';
}

/** Plain-text summary for 复制结果. */
function toPlainText(title: string, report: BenchmarkReport): string {
  const lines = [
    `${title} · 基准测试报告`,
    `结论：${verdictOf(report).label}（${TARGET_TEXT}）`,
    `平均 FPS：${fixed(report.avgFps, 1)}`,
    `1% low：${fixed(report.low1Fps, 1)} FPS`,
    `0.1% low：${fixed(report.low01Fps, 1)} FPS`,
    `帧时间 p50 / p95 / p99 / 最大：${fixed(report.p50Ms, 2)} / ${fixed(report.p95Ms, 2)} / ${fixed(report.p99Ms, 2)} / ${fixed(report.maxMs, 2)} ms`,
    `CPU 耗时：${fixed(report.cpuMsAvg, 2)} ms`,
    `GPU 耗时：${report.gpuMsAvg === null ? UNAVAILABLE : `${fixed(report.gpuMsAvg, 2)} ms`}`,
    `GPU 占用估算：${report.gpuLoadAvg === null ? UNAVAILABLE : percent(report.gpuLoadAvg)}`,
    `分辨率：${report.width}×${report.height}`,
    `画质预设：${report.presetLabel}`,
    `帧数：${Math.round(report.frames)}`,
    `时长：${fixed(report.durationS, 1)} 秒`,
    `渲染器：${report.renderer}`,
  ];
  const vsync = vsyncNote(report);
  if (vsync) lines.push(`垂直同步：${vsync}`);
  if (report.segments.length > 0) {
    lines.push('分段成绩：');
    for (const segment of report.segments) {
      lines.push(`  ${segment.name}：平均 ${fixed(segment.avgFps, 1)} FPS，1% low ${fixed(segment.low1Fps, 1)} FPS`);
    }
  }
  if (report.notes.length > 0) {
    lines.push('备注：');
    for (const note of report.notes) lines.push(`  - ${note}`);
  }
  return lines.join('\n');
}

/** Headline number. `ok` is null when the run cannot be judged (e.g. vsync capped). */
function headline(label: string, value: string, ok: boolean | null, target: string): HTMLElement {
  const state = ok === null ? '' : ok ? ' is-ok' : ' is-bad';
  return h(
    'div',
    `vx-big${state}`,
    h('span', 'vx-big-label', label),
    h('span', 'vx-big-value', value),
    h('span', 'vx-big-sub', h('i'), target),
  );
}

function detail(label: string, value: string, wide = false): HTMLElement {
  return h(
    'div',
    wide ? 'vx-kv-item vx-kv-item--wide' : 'vx-kv-item',
    h('span', 'vx-kv-label', label),
    h('span', 'vx-kv-value', value),
  );
}

export function createReport(host: UiHost, callbacks: ReportCallbacks): ReportView {
  const meta = new TextSlot();
  const body = h('div', 'vx-panel-body vx-report-body');
  const copyArea = h('textarea', 'vx-copy-area');
  copyArea.readOnly = true;
  copyArea.rows = 6;
  copyArea.spellcheck = false;
  copyArea.setAttribute('aria-label', '基准测试结果文本');
  copyArea.hidden = true;

  const copyLabel = new TextSlot('复制结果');
  const copyButton = button('vx-btn vx-btn--accent', copyLabel.node);
  const closeAction = button('vx-btn', '关闭');
  closeAction.addEventListener('click', callbacks.onClose);

  const head = h(
    'header',
    'vx-panel-head',
    h('h2', 'vx-panel-title', '基准测试报告'),
    h('span', 'vx-panel-meta', meta.node),
    h('span', 'vx-panel-hint', h('kbd', 'vx-key', 'Esc'), '返回'),
    closeButton(callbacks.onClose),
  );
  const foot = h('footer', 'vx-panel-foot', copyButton, closeAction);
  const dialog = h('section', 'vx-panel vx-dialog vx-report-dialog vx-glass vx-fade vx-pop', head, body, foot);
  const el = h('div', 'vx-screen vx-report', h('div', 'vx-dim vx-fade'), dialog);

  let current: BenchmarkReport | null = null;
  let labelTimer = 0;

  function show(report: BenchmarkReport): void {
    current = report;
    window.clearTimeout(labelTimer);
    copyLabel.set('复制结果');
    copyArea.hidden = true;
    copyArea.value = '';
    meta.set(`${report.presetLabel} · ${report.width}×${report.height} · ${fixed(report.durationS, 1)} 秒`);

    const verdict = verdictOf(report);
    const judged = report.pass !== null;
    const vsync = vsyncNote(report);

    clear(body);
    body.append(
      h(
        'div',
        'vx-report-hero',
        headline('平均 FPS', fixed(report.avgFps, 1), judged ? report.avgFps >= TARGET_AVG_FPS : null, `目标 ≥ ${TARGET_AVG_FPS}`),
        headline('1% low', fixed(report.low1Fps, 1), judged ? report.low1Fps >= TARGET_LOW1_FPS : null, `目标 ≥ ${TARGET_LOW1_FPS}`),
        h(
          'div',
          'vx-verdict',
          h('span', `vx-badge vx-badge--${verdict.kind}`, verdict.label),
          h('p', 'vx-verdict-target', TARGET_TEXT),
          vsync ? h('p', 'vx-verdict-note', vsync) : null,
        ),
      ),
      h('h3', 'vx-cap', '详细数据'),
      h(
        'div',
        'vx-kv',
        // Row-major grid: the left column is frame pacing, the right column is load and run conditions.
        detail('0.1% low', `${fixed(report.low01Fps, 1)} FPS`),
        detail('CPU 耗时', `${fixed(report.cpuMsAvg, 2)} ms`),
        detail('p50 帧时间', `${fixed(report.p50Ms, 2)} ms`),
        detail('GPU 耗时', report.gpuMsAvg === null ? UNAVAILABLE : `${fixed(report.gpuMsAvg, 2)} ms`),
        detail('p95 帧时间', `${fixed(report.p95Ms, 2)} ms`),
        detail('GPU 占用估算', report.gpuLoadAvg === null ? UNAVAILABLE : percent(report.gpuLoadAvg)),
        detail('p99 帧时间', `${fixed(report.p99Ms, 2)} ms`),
        detail('分辨率', `${report.width}×${report.height}`),
        detail('最大帧时间', `${fixed(report.maxMs, 2)} ms`),
        detail('画质预设', report.presetLabel),
        detail('帧数', integer(report.frames)),
        detail('时长', `${fixed(report.durationS, 1)} 秒`),
        detail('渲染器', report.renderer, true),
      ),
    );

    if (report.segments.length > 0) {
      let best = 0;
      for (const segment of report.segments) if (segment.avgFps > best) best = segment.avgFps;
      const rows = h('tbody');
      for (const segment of report.segments) {
        const bar = h('i');
        bar.style.width = `${best > 0 ? Math.max(2, Math.round((segment.avgFps / best) * 100)) : 0}%`;
        rows.append(
          h(
            'tr',
            null,
            h('td', 'vx-table-name', segment.name),
            h('td', 'vx-table-bar', bar),
            h('td', 'vx-table-num', fixed(segment.avgFps, 1)),
            h('td', 'vx-table-num', fixed(segment.low1Fps, 1)),
          ),
        );
      }
      body.append(
        h('h3', 'vx-cap', '分段成绩'),
        h(
          'table',
          'vx-table',
          h(
            'thead',
            null,
            h('tr', null, h('th', null, '路段'), h('th'), h('th', 'vx-table-num', '平均 FPS'), h('th', 'vx-table-num', '1% low')),
          ),
          rows,
        ),
      );
    }

    if (report.notes.length > 0) {
      const list = h('ul', 'vx-notes');
      for (const note of report.notes) list.append(h('li', null, note));
      body.append(h('h3', 'vx-cap', '备注'), list);
    }

    body.append(copyArea);
    body.scrollTop = 0;
  }

  /** Clipboard API unavailable or denied: reveal the text, select it and try the legacy command. */
  function selectFallback(text: string): boolean {
    copyArea.hidden = false;
    copyArea.value = text;
    copyArea.focus();
    copyArea.select();
    copyArea.scrollIntoView({ block: 'nearest' });
    try {
      return document.execCommand('copy');
    } catch {
      return false;
    }
  }

  async function copy(): Promise<void> {
    if (!current) return;
    const text = toPlainText(host.title, current);
    let copied = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        copied = true;
      }
    } catch {
      copied = false;
    }
    if (!copied) {
      copied = selectFallback(text);
      if (copied) copyArea.hidden = true;
    }
    if (copied) {
      copyLabel.set('已复制');
      window.clearTimeout(labelTimer);
      labelTimer = window.setTimeout(() => copyLabel.set('复制结果'), 1600);
      callbacks.toast('基准测试结果已复制到剪贴板');
    } else {
      callbacks.toast('无法写入剪贴板，已选中文本，请按 Ctrl+C 复制', 4000);
    }
  }

  copyButton.addEventListener('click', () => {
    void copy();
  });

  return {
    el,
    show,
    dispose(): void {
      window.clearTimeout(labelTimer);
    },
  };
}
