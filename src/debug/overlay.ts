// Minimal on-screen panels: frame statistics, the help sheet, status messages, the crosshair and
// the brush line. (The full settings menu comes in a later phase.)

const HELP: [string, string][] = [
  ['点击画面', '锁定鼠标并开始操作，Esc 释放'],
  ['W A S D', '移动'],
  ['空格', '跳跃（飞行时上升）'],
  ['Shift', '奔跑'],
  ['F', '行走 / 飞行切换（飞行时可穿墙）'],
  ['C', '飞行时下降'],
  ['R', '回到出生点'],
  ['鼠标左键', '挖：按住可连续挖（准星处的球形笔刷）'],
  ['鼠标右键', '放：按住可连续放（不会埋住自己和箱子）'],
  ['滚轮', '笔刷半径（也可用 - 和 = 键）'],
  ['Q / E', '上一种 / 下一种材质'],
  ['B', '在准星处生成一堆箱子（40 个）'],
  ['Shift + B', '生成 1000 个箱子'],
  ['N', '生成一个大箱子（推不动，可以跳上去）'],
  ['G 或鼠标中键', '朝准星扔出一块石头'],
  ['X', '在准星处爆炸（炸掉方块、推开箱子、飞出碎片）'],
  ['K', '清除全部箱子、石头和碎片'],
  ['[ 和 ]', '调整太阳时间'],
  ['1 / 2 / 3', '太阳阴影 / 环境光遮蔽 / 远处 LOD 开关'],
  ['4', '调试视图：关 → 步进次数 → LOD 层级'],
  ['5', '刚体投下的阴影开关（4 级联阴影贴图）'],
  ['F3', '显示或隐藏性能面板'],
  ['F4', '碰撞线框：碰撞体素块、刚体、玩家'],
  ['H', '显示或隐藏本说明'],
];

export class Overlay {
  private stats: HTMLPreElement;
  private help: HTMLDivElement;
  private message: HTMLDivElement;
  private cross: HTMLDivElement;
  private brush: HTMLDivElement;
  private swatch: HTMLSpanElement;
  private brushText: HTMLSpanElement;
  private lastBrush = '';

  constructor(root: HTMLElement) {
    this.stats = document.createElement('pre');
    this.stats.className = 'p1-panel p1-stats';
    this.help = document.createElement('div');
    this.help.className = 'p1-panel p1-help';
    const title = document.createElement('b');
    title.textContent = '操作说明';
    const table = document.createElement('table');
    for (const [key, text] of HELP) {
      const tr = table.insertRow();
      tr.insertCell().textContent = key;
      tr.insertCell().textContent = text;
    }
    this.help.append(title, table);
    this.message = document.createElement('div');
    this.message.className = 'p1-panel p1-message p1-hidden';
    this.cross = document.createElement('div');
    this.cross.className = 'p1-cross p1-hidden';
    this.brush = document.createElement('div');
    this.brush.className = 'p1-panel p1-brush p1-hidden';
    this.swatch = document.createElement('span');
    this.swatch.className = 'p1-swatch';
    this.brushText = document.createElement('span');
    this.brush.append(this.swatch, this.brushText);
    root.append(this.stats, this.help, this.message, this.cross, this.brush);
  }

  setStats(lines: string[]): void {
    this.stats.textContent = lines.join('\n');
  }

  setMessage(text: string | null): void {
    this.message.textContent = text ?? '';
    this.message.classList.toggle('p1-hidden', text === null);
  }

  setCrosshair(on: boolean): void {
    this.cross.classList.toggle('p1-hidden', !on);
    this.brush.classList.toggle('p1-hidden', !on);
  }

  /** Brush line at the bottom of the screen; `color` is a CSS colour for the material swatch. */
  setBrush(text: string, color: string): void {
    const key = `${text}|${color}`;
    if (key === this.lastBrush) return;
    this.lastBrush = key;
    this.brushText.textContent = text;
    this.swatch.style.background = color;
  }

  toggleHelp(): void {
    this.help.classList.toggle('p1-hidden');
  }

  toggleStats(): void {
    this.stats.classList.toggle('p1-hidden');
  }

  /** Hides every panel (clean screenshots, frame captures). */
  setVisible(on: boolean): void {
    for (const el of [this.stats, this.help, this.brush, this.cross]) el.classList.toggle('p1-hidden', !on);
  }
}
