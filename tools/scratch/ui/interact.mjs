// Click-through verification of the UI layer against the mock host of the preview harness:
// host calls, panel / Esc behaviour, event isolation from the engine, throttling, clipboard, dispose.
//
//   node tools/scratch/ui/interact.mjs [--size=2560x1440]
import { launch, problems, sleep } from '../../lib/browser.mjs';
import { previewUrl } from './lib.mjs';

const sizeArg = process.argv.slice(2).find((a) => a.startsWith('--size='));
const [width, height] = sizeArg ? sizeArg.slice(7).split('x').map(Number) : [1280, 720];

let failures = 0;
function check(name, ok, detail = '') {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `  -> ${detail}` : ''}`);
}
function eq(name, actual, expected) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  check(name, a === e, `got ${a}, expected ${e}`);
}

const { browser, context, page, logs } = await launch({ headless: true, width, height });

const settle = () => sleep(380);
const state = () =>
  page.evaluate(() => ({
    panel: document.getElementById('ui').dataset.panel,
    modal: window.__ui.isModalOpen(),
    hud: document.querySelector('.vx-hud').classList.contains('is-on'),
    playing: window.__mock.host.isPlaying(),
  }));
const calls = () => page.evaluate(() => window.__mock.calls.map((c) => [c.name, ...c.args]));
const lastCall = async () => (await calls()).at(-1);
const counter = (name) => page.evaluate((n) => window.__mock.counters[n], name);
const row = (label) => page.locator('.vx-settings .vx-row', { has: page.locator('.vx-row-label', { hasText: new RegExp(`^${label}$`) }) });
const menuButton = (label) => page.locator('.vx-menu .vx-btn', { hasText: new RegExp(`^${label}$`) });

try {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto(await previewUrl());
  await page.waitForFunction(() => window.__ui && window.__mock);
  await page.evaluate(() => window.__mock.freeze(true));
  await settle();

  // ---- Menu, first run -------------------------------------------------------------------------------
  eq('initial: menu is open and modal', await state(), { panel: 'menu', modal: true, hud: false, playing: false });
  eq('initial: primary button says 开始', await page.locator('.vx-start').textContent(), '开始');
  check('first run: recommendation banner is prominent', await page.locator('.vx-rec.is-first').isVisible());
  eq('recommendation text', await page.locator('.vx-rec-text').textContent(), '建议画质：极限 — 16 线程 + RTX 5080');
  check('一键应用 visible while the recommendation differs', await page.locator('.vx-rec-apply').isVisible());
  eq('title comes from the host', await page.locator('.vx-title').textContent(), '体素世界引擎演示');
  eq('preset labels', await page.locator('.vx-menu .vx-preset-name').allTextContents(), ['低', '高', '极限']);
  eq('current preset highlighted', await page.locator('.vx-menu .vx-preset.is-on .vx-preset-name').allTextContents(), ['高']);
  eq(
    'menu buttons: 设置, 帮助 + primary actions',
    await page.locator('.vx-menu-actions .vx-btn').allTextContents(),
    ['设置', '帮助', '运行基准测试', '压力测试'],
  );
  check('hint line built from key help', (await page.locator('.vx-menu-hint .vx-hint-item').count()) === 5);

  await page.locator('.vx-menu .vx-preset', { hasText: '低' }).click();
  eq('preset click -> host.applyPreset', await lastCall(), ['applyPreset', 'low']);
  eq('preset highlight follows', await page.locator('.vx-menu .vx-preset.is-on .vx-preset-name').allTextContents(), ['低']);
  check('banner calms down after the first pick', (await page.locator('.vx-rec.is-first').count()) === 0);

  await page.locator('.vx-rec-apply').click();
  eq('一键应用 -> host.applyPreset(recommended)', await lastCall(), ['applyPreset', 'extreme']);
  check('一键应用 hidden once applied', !(await page.locator('.vx-rec-apply').isVisible()));
  check('已应用 shown instead', await page.locator('.vx-rec-done').isVisible());

  // ---- Settings --------------------------------------------------------------------------------------
  await menuButton('设置').click();
  await settle();
  eq('设置 opens the settings panel', (await state()).panel, 'settings');
  check('menu hidden behind settings', !(await page.locator('.vx-menu').isVisible()));
  eq('settings preset selector reflects host', await page.locator('.vx-settings .vx-preset.is-on .vx-preset-name').allTextContents(), ['极限']);
  eq(
    'control groups in list order, then action groups',
    await page.locator('.vx-settings .vx-cap').allTextContents(),
    ['画质预设', '画质细项', '环境', '操控', '调试', '性能测试', '世界', '其他'],
  );
  eq('every control rendered', await page.locator('.vx-settings .vx-row').count(), 23);
  eq('every action rendered', await page.locator('.vx-settings .vx-actions .vx-btn').count(), 7);

  await row('环境光遮蔽').locator('.vx-row-label').click();
  eq('toggle (row click) -> setValue', await lastCall(), ['setValue', 'ao', false]);
  eq('switch state follows', await row('环境光遮蔽').locator('.vx-switch').getAttribute('aria-checked'), 'false');
  const before = (await calls()).length;
  await row('泛光').locator('.vx-switch').click();
  eq('toggle (switch click) -> exactly one setValue', (await calls()).slice(before), [['setValue', 'bloom', false]]);

  const range = row('视距').locator('.vx-range');
  const box = await range.boundingBox();
  await page.mouse.click(box.x + box.width * 0.25, box.y + box.height / 2);
  const sliderCall = await lastCall();
  check(
    'slider click -> setValue(number)',
    sliderCall[0] === 'setValue' && sliderCall[1] === 'viewDistance' && typeof sliderCall[2] === 'number' && sliderCall[2] > 14 && sliderCall[2] < 22,
    JSON.stringify(sliderCall),
  );
  eq('slider value formatted through format()', await row('视距').locator('.vx-row-value').textContent(), `${sliderCall[2]} 区块`);
  await range.press('ArrowRight');
  eq('slider keyboard step -> setValue', await lastCall(), ['setValue', 'viewDistance', sliderCall[2] + 1]);

  await row('天气').locator('.vx-seg-item', { hasText: /^雨$/ }).click();
  eq('segmented select -> setValue(string)', await lastCall(), ['setValue', 'weather', 'rain']);
  eq('segment highlight follows', await row('天气').locator('.vx-seg-item.is-on').allTextContents(), ['雨']);
  await row('反射').locator('.vx-select').selectOption('planar');
  eq('native select -> setValue(string)', await lastCall(), ['setValue', 'reflections', 'planar']);
  check('hint shown as secondary text', (await row('反射').locator('.vx-row-hint').textContent()) === '水面与光滑方块的反射方式');

  await page.evaluate(() => window.__mock.host.setValue('fov', 90));
  eq("'values' event re-reads values", await row('视野').locator('.vx-row-value').textContent(), '90°');
  eq('range input follows external change', await row('视野').locator('.vx-range').inputValue(), '90');

  await page.locator('.vx-settings .vx-preset', { hasText: '高' }).click();
  eq('preset click in settings -> applyPreset', await lastCall(), ['applyPreset', 'high']);
  eq("'preset' event re-reads controls (switch)", await row('环境光遮蔽').locator('.vx-switch').getAttribute('aria-checked'), 'true');
  eq("'preset' event re-reads controls (slider)", await row('渲染比例').locator('.vx-row-value').textContent(), '100%');
  eq("'preset' event re-reads controls (select)", await row('阴影质量').locator('.vx-seg-item.is-on').allTextContents(), ['高']);

  // Values that drift without events (time of day) are picked up by the low-rate poll.
  const clockBefore = await row('时间').locator('.vx-row-value').textContent();
  await page.evaluate(() => {
    window.__mock.freeze(false);
    window.__mock.host.setValue('timeSpeed', 60);
  });
  await sleep(1600);
  await page.evaluate(() => window.__mock.freeze(true));
  const clockAfter = await row('时间').locator('.vx-row-value').textContent();
  check('settings poll follows drifting values', clockBefore !== clockAfter, `${clockBefore} -> ${clockAfter}`);

  const actionButton = page.locator('.vx-settings .vx-actions .vx-btn', { hasText: '保存截图' });
  await actionButton.scrollIntoViewIfNeeded();
  await actionButton.click();
  eq('action button -> host.runAction', await lastCall(), ['runAction', 'screenshot']);
  eq('toast from the host appears', await page.locator('.vx-toast').allTextContents(), ['截图已保存']);
  eq('settings stays open after an action', (await state()).panel, 'settings');

  await page.mouse.move(width * 0.2, height * 0.5);
  await page.mouse.wheel(0, 300);
  await sleep(150);
  eq('wheel inside a panel does not reach the engine', await counter('engineWheel'), 0);
  eq('mouse down / click inside panels do not reach the engine', [await counter('engineMouseDown'), await counter('engineClick')], [0, 0]);

  await page.keyboard.press('Escape');
  await settle();
  eq('Esc in settings (not playing) -> back to the menu', (await state()).panel, 'menu');
  eq('Esc was swallowed (engine did not see it)', await counter('engineEsc'), 0);

  // ---- Help ------------------------------------------------------------------------------------------
  await menuButton('帮助').click();
  await settle();
  eq('帮助 opens the help panel', (await state()).panel, 'help');
  eq('help groups', await page.locator('.vx-help .vx-cap').allTextContents(), ['移动', '交互', '环境', '界面', '性能测试']);
  eq('keys split into keycaps', await page.locator('.vx-help-rows .vx-keys').first().locator('.vx-key').allTextContents(), ['W', 'A', 'S', 'D']);
  await page.keyboard.press('Escape');
  await settle();
  eq('Esc in help -> menu', (await state()).panel, 'menu');
  await menuButton('帮助').click();
  await settle();
  await page.locator('.vx-help .vx-close').click();
  await settle();
  eq('close button in help -> menu', (await state()).panel, 'menu');
  await menuButton('帮助').click();
  await settle();
  await page.mouse.click(8, height - 8);
  await settle();
  eq('click on the backdrop closes help', (await state()).panel, 'menu');
  eq('engine still saw no Escape', await counter('engineEsc'), 0);

  // ---- Play / pause ----------------------------------------------------------------------------------
  await page.locator('.vx-start').click();
  await settle();
  eq('开始 -> host.requestPlay', await lastCall(), ['requestPlay']);
  eq('playing: no modal, HUD visible', await state(), { panel: 'none', modal: false, hud: true, playing: true });
  check('menu removed from rendering while playing', !(await page.locator('.vx-menu').isVisible()));
  check('nothing in the UI keeps keyboard focus', await page.evaluate(() => document.activeElement === document.body));

  await page.mouse.click(width * 0.5, height * 0.3);
  eq('clicks on the scene pass through to the engine', [await counter('engineMouseDown'), await counter('engineClick')], [1, 1]);

  await page.locator('.vx-slot').nth(4).click();
  eq('hotbar click -> host.selectHotbar', await lastCall(), ['selectHotbar', 4]);
  eq('selected slot highlighted', await page.locator('.vx-slot.is-on .vx-slot-label').allTextContents(), ['沙子']);
  eq('hotbar click does not reach the engine', [await counter('engineMouseDown'), await counter('engineClick')], [1, 1]);
  const slotBox = await page.locator('.vx-slot').nth(2).boundingBox();
  await page.mouse.move(slotBox.x + slotBox.width / 2, slotBox.y + slotBox.height / 2);
  await page.mouse.wheel(0, 100);
  await sleep(150);
  eq('wheel over the hotbar still reaches the engine', await counter('engineWheel'), 1);

  await page.keyboard.press('Escape');
  await settle();
  eq('Esc while playing belongs to the engine', await counter('engineEsc'), 1);
  eq('host stopped playing -> menu', await state(), { panel: 'menu', modal: true, hud: false, playing: false });
  eq('primary button now says 继续', await page.locator('.vx-start').textContent(), '继续');

  await page.locator('.vx-start').click();
  await settle();
  await page.evaluate(() => window.__ui.openPanel('settings'));
  await settle();
  eq('openPanel(settings) while playing', await state(), { panel: 'settings', modal: true, hud: false, playing: true });
  await page.keyboard.press('Escape');
  await settle();
  eq('Esc in settings while playing -> closes to the HUD', await state(), { panel: 'none', modal: false, hud: true, playing: true });
  eq('...and the engine did not see that Escape', await counter('engineEsc'), 1);

  await page.evaluate(() => window.__ui.openPanel('help'));
  await settle();
  await page.locator('.vx-help .vx-close').click();
  await settle();
  eq('close button while playing -> HUD', (await state()).panel, 'none');

  await page.evaluate(() => window.__ui.openPanel('menu'));
  await settle();
  eq('openPanel(menu) while playing shows the menu', await state(), { panel: 'menu', modal: true, hud: false, playing: true });
  await page.locator('.vx-start').click();
  await settle();
  eq('继续 closes an explicit menu when already playing', await state(), { panel: 'none', modal: false, hud: true, playing: true });
  await page.evaluate(() => window.__ui.openPanel('settings'));
  await settle();
  await page.evaluate(() => window.__ui.openPanel(null));
  await settle();
  eq('openPanel(null) closes everything', await state(), { panel: 'none', modal: false, hud: true, playing: true });

  // ---- HUD content -----------------------------------------------------------------------------------
  // The mock is frozen here, so the HUD must show exactly what the host reports right now.
  const hostLine = await page.evaluate(() => {
    const hud = window.__mock.hud;
    return `${Math.round(hud.fps)}FPS·${hud.presetLabel}·${hud.timeText}·${hud.weatherText}`;
  });
  eq('HUD status line mirrors the host', await page.locator('.vx-hud-line').textContent(), hostLine);
  eq('HUD preset / weather follow earlier changes', [await page.locator('.vx-hud-preset').textContent(), await page.locator('.vx-hud-weather').textContent()], ['高', '雨']);
  eq('HUD position', await page.locator('.vx-hud-pos').textContent(), 'x 12  y 64  z -30');
  eq('HUD chips', await page.locator('.vx-chip').allTextContents(), ['飞行']);
  eq('HUD hotbar slots', await page.locator('.vx-slot').count(), 9);
  eq('HUD number keys', await page.locator('.vx-slot-key').allTextContents(), ['1', '2', '3', '4', '5', '6', '7', '8', '9']);
  check('target label shown', await page.locator('.vx-target.is-on').isVisible());
  await page.evaluate(() => {
    window.__mock.hud.targetText = null;
    window.__mock.hud.chips = ['飞行', '线框'];
  });
  await sleep(300);
  check('target label hidden when null', (await page.locator('.vx-target.is-on').count()) === 0);
  eq('chips follow the host', await page.locator('.vx-chip').allTextContents(), ['飞行', '线框']);
  const centre = await page.evaluate(() => {
    const r = document.querySelector('.vx-cross i').getBoundingClientRect();
    return [r.left + r.width / 2, r.top + r.height / 2, r.width, r.height];
  });
  eq('crosshair dot sits on the exact window centre', centre, [width / 2, height / 2, 2, 2]);

  // ---- Steady state: no DOM writes, no allocations ---------------------------------------------------
  const steady = await page.evaluate(async () => {
    await new Promise((r) => setTimeout(r, 400));
    let count = 0;
    const observer = new MutationObserver((list) => {
      count += list.length;
    });
    observer.observe(document.getElementById('ui'), { subtree: true, childList: true, attributes: true, characterData: true });
    const startFrames = window.__mock.counters.frames;
    await new Promise((r) => setTimeout(r, 1500));
    observer.disconnect();
    return { mutations: count, frames: window.__mock.counters.frames - startFrames };
  });
  check(`steady HUD: zero DOM mutations over ${steady.frames} frames`, steady.mutations === 0 && steady.frames > 30, JSON.stringify(steady));

  const hudRate = await page.evaluate(async () => {
    const start = window.__mock.counters.getHud;
    await new Promise((r) => setTimeout(r, 2000));
    return (window.__mock.counters.getHud - start) / 2;
  });
  check(`HUD polled at ~8 Hz (measured ${hudRate.toFixed(1)} Hz)`, hudRate >= 5 && hudRate <= 8.5);

  // (Allocation and timing of update() are measured separately by perf.mjs with the sampling heap profiler.)

  // ---- Stats -----------------------------------------------------------------------------------------
  await page.evaluate(() => window.__ui.setStatsVisible(true));
  await settle();
  check('stats panel visible', await page.locator('.vx-stats.is-on').isVisible());
  eq('stats sections', await page.locator('.vx-stats-title').allTextContents(), ['帧', '渲染', '世界', '物理', '内存']);
  const statsRate = await page.evaluate(async () => {
    const start = window.__mock.counters.getStats;
    await new Promise((r) => setTimeout(r, 3000));
    return (window.__mock.counters.getStats - start) / 3;
  });
  check(`stats polled at <= 4 Hz (measured ${statsRate.toFixed(2)} Hz)`, statsRate > 2.5 && statsRate <= 4.01);
  const graphRate = await page.evaluate(async () => {
    const start = window.__mock.counters.getFrameHistory;
    const startStats = window.__mock.counters.getStats;
    await new Promise((r) => setTimeout(r, 3000));
    // getFrameHistory is called once per graph redraw and once per stats poll (legend).
    return (window.__mock.counters.getFrameHistory - start - (window.__mock.counters.getStats - startStats)) / 3;
  });
  check(`graph redrawn at <= 15 Hz (measured ${graphRate.toFixed(2)} Hz)`, graphRate > 8 && graphRate <= 15.2);
  const graph = await page.evaluate(() => {
    const canvas = document.querySelector('.vx-graph-canvas');
    const rect = canvas.getBoundingClientRect();
    const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    let painted = 0;
    for (let i = 3; i < data.length; i += 4) if (data[i] > 0) painted++;
    return {
      backing: [canvas.width, canvas.height],
      css: [rect.width * devicePixelRatio, rect.height * devicePixelRatio],
      cssSize: [Math.round(rect.width), Math.round(rect.height)],
      painted,
    };
  });
  // The backing store is the browser's device-pixel content box. That is the CSS size x DPR after the box has
  // been snapped to the pixel grid, so it may differ from the unsnapped product by a fraction of a pixel.
  check(
    `graph backing store ${graph.backing.join('x')} is the device-pixel box of ${graph.css.map((v) => v.toFixed(2)).join('x')}`,
    Math.abs(graph.backing[0] - graph.css[0]) < 1 && Math.abs(graph.backing[1] - graph.css[1]) < 1,
  );
  check(`graph has content (${graph.painted} px painted, ${graph.cssSize.join('x')} CSS px)`, graph.painted > 500);
  const legendTexts = await page.locator('.vx-legend').allTextContents();
  check(
    'legend: three series with live numbers',
    legendTexts.length === 3 && /^帧间隔\d+\.\d$/.test(legendTexts[0]) && /^GPU\d+\.\d$/.test(legendTexts[1]) && /^CPU\d+\.\d$/.test(legendTexts[2]),
    JSON.stringify(legendTexts),
  );

  const steadyStats = await page.evaluate(async () => {
    let count = 0;
    const observer = new MutationObserver((list) => {
      count += list.length;
    });
    observer.observe(document.getElementById('ui'), { subtree: true, childList: true, attributes: true, characterData: true });
    await new Promise((r) => setTimeout(r, 1500));
    observer.disconnect();
    return count;
  });
  eq('steady HUD + stats: zero DOM mutations', steadyStats, 0);

  await page.evaluate(() => window.__mock.freeze(false));
  const live = await page.evaluate(async () => {
    const kinds = { childList: 0, attributes: 0, characterData: 0 };
    const observer = new MutationObserver((list) => {
      for (const m of list) kinds[m.type]++;
    });
    observer.observe(document.getElementById('ui'), { subtree: true, childList: true, attributes: true, characterData: true });
    const frames = window.__mock.counters.frames;
    await new Promise((r) => setTimeout(r, 2000));
    observer.disconnect();
    return { ...kinds, frames: window.__mock.counters.frames - frames };
  });
  console.log(`INFO  live values over ${live.frames} frames: ${JSON.stringify(live)}`);
  check('live values only rewrite text nodes (no node churn)', live.childList === 0 && live.characterData > 0, JSON.stringify(live));
  await page.evaluate(() => window.__mock.freeze(true));

  await page.evaluate(() => window.__ui.setStatsVisible(false));
  await settle();
  const idleStats = await page.evaluate(async () => {
    const start = window.__mock.counters.getStats;
    const startHistory = window.__mock.counters.getFrameHistory;
    await new Promise((r) => setTimeout(r, 1000));
    return [window.__mock.counters.getStats - start, window.__mock.counters.getFrameHistory - startHistory];
  });
  eq('hidden stats panel does no work', idleStats, [0, 0]);

  // ---- Benchmark -------------------------------------------------------------------------------------
  await page.evaluate(() => window.__ui.openPanel('settings'));
  await settle();
  await page.evaluate(() => window.__mock.startBench(2.5, 'pass'));
  await sleep(900);
  eq('benchmark start closes open panels', await state(), { panel: 'none', modal: false, hud: true, playing: true });
  check('benchmark card visible', await page.locator('.vx-bench.is-on').isVisible());
  const benchText = await page.locator('.vx-bench-row').textContent();
  check('benchmark card shows segment, FPS and time', /^基准测试(湖岸步行|森林穿行)\d+FPS\d+ \/ 3 秒$/.test(benchText), benchText);
  const fill = await page.evaluate(() => {
    const m = new DOMMatrix(getComputedStyle(document.querySelector('.vx-bench-bar i')).transform);
    return m.a;
  });
  check(`progress bar advances (scaleX ${fill.toFixed(2)})`, fill > 0.15 && fill < 0.75);
  await page.waitForFunction(() => document.getElementById('ui').dataset.panel === 'report', null, { timeout: 8000 });
  await settle();
  eq('showBenchmarkReport opens the report', await state(), { panel: 'report', modal: true, hud: false, playing: true });
  check('benchmark card gone after the run', !(await page.locator('.vx-bench').isVisible()));
  eq('report headline numbers', await page.locator('.vx-big-value').allTextContents(), ['163.4', '121.7']);
  eq('report headline labels', await page.locator('.vx-big-label').allTextContents(), ['平均 FPS', '1% low']);
  eq('report badge (pass)', await page.locator('.vx-badge').textContent(), '通过');
  eq('report target', await page.locator('.vx-verdict-target').textContent(), '目标：平均 ≥ 120 FPS，1% low ≥ 60 FPS');
  eq(
    'report detail labels',
    await page.locator('.vx-kv-label').allTextContents(),
    ['0.1% low', 'CPU 耗时', 'p50 帧时间', 'GPU 耗时', 'p95 帧时间', 'GPU 占用估算', 'p99 帧时间', '分辨率', '最大帧时间', '画质预设', '帧数', '时长', '渲染器'],
  );
  eq(
    'report detail values',
    await page.locator('.vx-kv-value').allTextContents(),
    ['98.2 FPS', '2.31 ms', '6.02 ms', '5.12 ms', '7.41 ms', '61%', '8.95 ms', `${width}×${height}`, '14.20 ms', '高', '9,812', '60.0 秒', 'ANGLE (NVIDIA, NVIDIA GeForce RTX 5080 (0x00002C02) Direct3D11 vs_5_0 ps_5_0, D3D11)'],
  );
  eq('report segment rows', await page.locator('.vx-table tbody tr').count(), 4);
  eq('report first segment', await page.locator('.vx-table tbody tr').first().locator('td').allTextContents(), ['湖岸步行', '', '171.2', '130.4']);
  eq('report notes', await page.locator('.vx-notes li').count(), 3);

  await page.locator('.vx-report .vx-btn', { hasText: '复制结果' }).click();
  await sleep(300);
  const clip = await page.evaluate(() => navigator.clipboard.readText()).catch((e) => `ERR ${e}`);
  check('复制结果 writes a plain-text summary to the clipboard', clip.includes('平均 FPS：163.4') && clip.includes('1% low：121.7 FPS') && clip.includes('湖岸步行：平均 171.2 FPS') && clip.includes('结论：通过'), clip.slice(0, 200));
  console.log('INFO  clipboard text:\n' + clip.split('\n').map((l) => '        ' + l).join('\n'));
  eq('copy confirmation toast', await page.locator('.vx-toast').allTextContents(), ['基准测试结果已复制到剪贴板']);
  eq('copy button confirms', await page.locator('.vx-report .vx-panel-foot .vx-btn').first().textContent(), '已复制');

  // Clipboard API denied and the legacy command unavailable -> the text is revealed and selected.
  await page.evaluate(() => {
    navigator.clipboard.writeText = () => Promise.reject(new DOMException('denied', 'NotAllowedError'));
    document.execCommand = () => false;
  });
  await page.locator('.vx-report .vx-panel-foot .vx-btn').first().click();
  await sleep(300);
  const fallback = await page.evaluate(() => {
    const area = document.querySelector('.vx-copy-area');
    return {
      visible: !area.hidden && area.getBoundingClientRect().height > 0,
      focused: document.activeElement === area,
      selected: area.selectionStart === 0 && area.selectionEnd === area.value.length && area.value.length > 100,
    };
  });
  eq('clipboard fallback selects a textarea', fallback, { visible: true, focused: true, selected: true });
  check('fallback toast explains what to do', (await page.locator('.vx-toast').allTextContents()).some((t) => t.includes('Ctrl+C')));

  await page.keyboard.press('Escape');
  await settle();
  eq('Esc in the report while playing -> HUD', await state(), { panel: 'none', modal: false, hud: true, playing: true });
  eq('...swallowed', await counter('engineEsc'), 1);

  await page.evaluate(() => window.__ui.showBenchmarkReport(window.__mock.makeReport('fail')));
  await settle();
  eq('report badge (fail)', await page.locator('.vx-badge').textContent(), '未通过');
  check('failed numbers flagged', (await page.locator('.vx-big.is-bad').count()) === 2);
  await page.evaluate(() => window.__ui.showBenchmarkReport(window.__mock.makeReport('vsync')));
  await settle();
  eq('report badge (vsync capped)', await page.locator('.vx-badge').textContent(), '受垂直同步限制，无法判定');
  check('neutral badge style', (await page.locator('.vx-badge--neutral').count()) === 1);
  check('unknown GPU numbers say 不可用', (await page.locator('.vx-kv-value').allTextContents()).filter((t) => t === '不可用').length === 2);
  check('textarea hidden again for a new report', !(await page.locator('.vx-copy-area').isVisible()));
  await page.mouse.click(8, height - 8);
  await settle();
  eq('backdrop click does not discard a report', (await state()).panel, 'report');
  await page.locator('.vx-report .vx-btn', { hasText: '关闭' }).click();
  await settle();
  eq('关闭 closes the report', (await state()).panel, 'none');

  // Benchmark started from the menu (not playing): no menu during the run, menu again after the report.
  await page.evaluate(() => window.__mock.setPlaying(false));
  await settle();
  await menuButton('运行基准测试').click();
  await sleep(700);
  eq('menu action -> runAction(benchmark)', await lastCall(), ['runAction', 'benchmark']);
  eq('no menu during a benchmark', await state(), { panel: 'none', modal: false, hud: true, playing: false });
  await page.evaluate(() => window.__ui.openPanel('menu'));
  await sleep(200);
  eq('openPanel(menu) is deferred during a benchmark', (await state()).panel, 'none');
  await page.evaluate(() => window.__ui.openPanel(null));
  await page.waitForFunction(() => document.getElementById('ui').dataset.panel === 'report', null, { timeout: 15000 });
  await settle();
  await page.keyboard.press('Escape');
  await settle();
  eq('Esc in the report (not playing) -> menu', await state(), { panel: 'menu', modal: true, hud: false, playing: false });

  // ---- Stress ----------------------------------------------------------------------------------------
  await menuButton('压力测试').click();
  await settle();
  eq('menu action -> runAction(stress)', await lastCall(), ['runAction', 'stress']);
  check('stress card visible over the menu', await page.locator('.vx-stress.is-on').isVisible());
  eq('menu stays open during the stress test', (await state()).panel, 'menu');
  eq('stress card content', await page.locator('.vx-stress-row').textContent(), `压力测试×4分辨率${width * 2}×${height * 2}GPU 耗时6.2msGPU 占用估算74%FPS143刚体数512`);
  eq('stress hint', await page.locator('.vx-stress-hint').textContent(), '用 nvidia-smi 观察功耗与占用');
  eq('action labels are re-read on host events', await page.locator('.vx-menu-actions .vx-btn').allTextContents(), ['设置', '帮助', '运行基准测试', '停止压力测试']);
  const overlap = await page.evaluate(() => {
    const a = document.querySelector('.vx-stress').getBoundingClientRect();
    const b = document.querySelector('.vx-menu-head').getBoundingClientRect();
    return a.bottom > b.top;
  });
  check('menu makes room for the top card', !overlap);
  await page.locator('.vx-start').click();
  await settle();
  check('stress card stays while playing', await page.locator('.vx-stress.is-on').isVisible());
  eq('HUD chips include the stress chip', await page.locator('.vx-chip').allTextContents(), ['飞行', '线框', '压力测试 ×4']);
  await page.evaluate(() => window.__mock.setStress(false));
  await settle();
  check('stress card hides when the test stops', !(await page.locator('.vx-stress').isVisible()));

  // ---- Toasts ----------------------------------------------------------------------------------------
  await page.waitForFunction(() => document.querySelectorAll('.vx-toast').length === 0, null, { timeout: 8000 });
  await page.evaluate(() => {
    window.__ui.toast('短消息', 500);
    window.__ui.toast('短消息', 500);
  });
  eq('identical consecutive toasts collapse', await page.locator('.vx-toast').count(), 1);
  await sleep(1100);
  eq('toast auto-dismisses and leaves the DOM', await page.locator('.vx-toast').count(), 0);
  await page.evaluate(() => {
    for (let i = 1; i <= 6; i++) window.__ui.toast(`消息 ${i}`, 800);
  });
  await sleep(350);
  eq('toast stack is capped', await page.locator('.vx-toast:not(.is-out)').allTextContents(), ['消息 3', '消息 4', '消息 5', '消息 6']);
  await sleep(1300);
  eq('default duration applies', await page.evaluate(async () => {
    window.__ui.toast('默认时长');
    await new Promise((r) => setTimeout(r, 2000));
    const alive = document.querySelectorAll('.vx-toast:not(.is-out)').length;
    await new Promise((r) => setTimeout(r, 900));
    return [alive, document.querySelectorAll('.vx-toast').length];
  }), [1, 0]);

  // ---- Visibility ------------------------------------------------------------------------------------
  await page.evaluate(() => {
    window.__ui.openPanel('help');
    window.__ui.setVisible(false);
  });
  await sleep(200);
  check('setVisible(false) hides everything', await page.evaluate(() => getComputedStyle(document.getElementById('ui')).display === 'none'));
  eq('hidden UI is not modal', await page.evaluate(() => window.__ui.isModalOpen()), false);
  await page.keyboard.press('Escape');
  await sleep(200);
  eq('hidden UI does not swallow Escape', await counter('engineEsc'), 2);
  await page.evaluate(() => {
    window.__ui.setVisible(true);
    window.__mock.setPlaying(true);
  });
  await settle();
  eq('setVisible(true) restores the open panel', await state(), { panel: 'help', modal: true, hud: false, playing: true });
  await page.keyboard.press('Escape');
  await settle();

  // ---- Dispose ---------------------------------------------------------------------------------------
  const escBefore = await counter('engineEsc');
  await page.evaluate(() => {
    window.__ui.openPanel('settings');
    window.__ui.dispose();
  });
  await sleep(200);
  eq(
    'dispose removes DOM, classes and state',
    await page.evaluate(() => {
      const root = document.getElementById('ui');
      return [root.childElementCount, root.className, root.dataset.panel ?? null];
    }),
    [0, '', null],
  );
  await page.keyboard.press('Escape');
  eq('dispose removes the key listener', (await counter('engineEsc')) - escBefore, 1);
  await page.evaluate(() => {
    // Late calls on a disposed handle must be harmless.
    window.__ui.update(performance.now());
    window.__ui.toast('x');
    window.__ui.openPanel('menu');
    window.__ui.setStatsVisible(true);
    window.__mock.emit('preset');
  });
  eq('disposed handle stays inert', await page.evaluate(() => document.getElementById('ui').childElementCount), 0);
  await sleep(300);

  const bad = problems(logs);
  for (const l of bad) console.log(`[console.${l.type}] ${l.text}`);
  check('zero console errors / warnings / page errors', bad.length === 0, `${bad.length} problems`);
} catch (error) {
  failures++;
  console.log(`FAIL  script error: ${error && error.stack ? error.stack : error}`);
  for (const l of problems(logs)) console.log(`[console.${l.type}] ${l.text}`);
} finally {
  await browser.close();
}

console.log(failures === 0 ? `\nALL CHECKS PASSED (${width}x${height})` : `\n${failures} CHECK(S) FAILED (${width}x${height})`);
process.exit(failures === 0 ? 0 : 1);
