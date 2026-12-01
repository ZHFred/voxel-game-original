// Keyboard and mouse state, pointer-locked mouse look.
// Mouse buttons appear as the codes 'Mouse0' (left), 'Mouse1' (middle), 'Mouse2' (right).

export class Input {
  /** Keys and mouse buttons currently held (KeyboardEvent.code / 'Mouse0'...). */
  readonly down = new Set<string>();
  /** Mouse movement accumulated since the last frame, pixels. */
  dx = 0;
  dy = 0;
  /** Wheel notches since the last frame (positive = away from the user). */
  wheel = 0;
  locked = false;
  private pressed = new Set<string>();
  /** Automated browsers have no pointer lock; there the mouse buttons work without it. */
  private readonly automated = navigator.webdriver === true;

  constructor(canvas: HTMLCanvasElement) {
    window.addEventListener('keydown', (e) => {
      if (e.code === 'Space' || e.code === 'Tab' || e.code === 'F3' || e.code === 'F1') e.preventDefault();
      if (e.repeat) return;
      this.down.add(e.code);
      this.pressed.add(e.code);
    });
    window.addEventListener('keyup', (e) => this.down.delete(e.code));
    window.addEventListener('blur', () => this.down.clear());
    canvas.addEventListener('click', () => {
      if (this.locked) return;
      try {
        const p = canvas.requestPointerLock() as Promise<void> | undefined;
        if (p && typeof p.catch === 'function') p.catch(() => undefined);
      } catch {
        // pointer lock unavailable (automation); keyboard still works
      }
    });
    document.addEventListener('pointerlockchange', () => {
      this.locked = document.pointerLockElement === canvas;
      if (!this.locked) this.down.clear();
    });
    document.addEventListener('mousemove', (e) => {
      if (!this.locked) return;
      this.dx += e.movementX;
      this.dy += e.movementY;
    });
    // The click that captures the mouse must not act on the world: buttons count only once locked.
    canvas.addEventListener('mousedown', (e) => {
      if (!this.locked && !this.automated) return;
      e.preventDefault();
      const code = `Mouse${e.button}`;
      this.down.add(code);
      this.pressed.add(code);
    });
    window.addEventListener('mouseup', (e) => this.down.delete(`Mouse${e.button}`));
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    canvas.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        if (!this.locked && !this.automated) return;
        this.wheel += e.deltaY < 0 ? 1 : e.deltaY > 0 ? -1 : 0;
      },
      { passive: false },
    );
  }

  /** True once per key / button press. */
  hit(code: string): boolean {
    return this.pressed.delete(code);
  }

  endFrame(): void {
    this.pressed.clear();
    this.dx = 0;
    this.dy = 0;
    this.wheel = 0;
  }

  axis(neg: string, pos: string): number {
    return (this.down.has(pos) ? 1 : 0) - (this.down.has(neg) ? 1 : 0);
  }
}
