// Turns a finger dragging over the terminal into whole lines of scrollback (xterm has no touch scrolling of its own).
// Pure: no DOM, so the web terminal and the self-test share it.

export class TouchScroll {
  private lastY: number | null = null;
  private carry = 0;

  /** A touch began: only a single finger scrolls. */
  start(touches: number, y: number): void {
    this.lastY = touches === 1 ? y : null;
    this.carry = 0;
  }

  /** The finger moved to `y`; returns the lines to scroll (positive = towards newer output), 0 while under a line. */
  move(touches: number, y: number, rowPx: number): number {
    if (this.lastY === null || touches !== 1 || !(rowPx > 0)) return 0;
    this.carry += this.lastY - y;
    this.lastY = y;
    const lines = Math.trunc(this.carry / rowPx);
    this.carry -= lines * rowPx;
    return lines;
  }

  end(): void {
    this.lastY = null;
    this.carry = 0;
  }
}
