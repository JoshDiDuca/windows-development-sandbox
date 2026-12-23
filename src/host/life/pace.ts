// When a state that is looked at again and again is worth a line: when it changes, and as a rare sign of life while it
// does not. The sandbox's recorder has the same rule (sandbox/csharp/SandboxTools/Pace.cs).
const OFTEN_MS = 60_000;
const OFTEN_FOR_MS = 10 * OFTEN_MS;
const RARE_MS = 10 * 60_000;

export class Pace {
  private state: string | null = null;
  private since = 0;
  private told = 0;

  /**
   * Whether to write now. `state`: what matters of it, without numbers that only count up. `now`: a clock nobody sets;
   * the time of day going back an hour would keep it quiet for that hour.
   */
  due(state: string, now: number): boolean {
    if (state !== this.state) {
      this.state = state;
      this.since = now;
    } else if (now - this.told < (now - this.since < OFTEN_FOR_MS ? OFTEN_MS : RARE_MS)) return false;
    this.told = now;
    return true;
  }

  /** It is over: the next one is new, also when it looks the same. */
  reset(): void {
    this.state = null;
  }
}
