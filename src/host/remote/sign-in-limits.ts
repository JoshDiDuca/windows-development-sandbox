// How fast passwords may be tried (docs/design/remote-access.md): per name, and for the whole server. Separate from the
// token login's counter, so password tries never lock the owner out. In memory: a restart of the web UI clears it.

export const MAX_WRONG_PER_NAME = 5;
export const WRONG_WINDOW_MS = 15 * 60_000;
export const MAX_SIGN_INS_PER_MINUTE = 30;
const MINUTE_MS = 60_000;
const MAX_NAMES = 1000;

/** Why a sign-in is not tried now: a few words for the audit log, and the text the person sees. */
export interface Blocked {
  readonly reason: string;
  readonly text: string;
}

export class SignInLimits {
  private readonly wrong = new Map<string, number[]>();
  private recent: number[] = [];

  constructor(private readonly now: () => number = Date.now) {}

  /**
   * Null when this name may be tried now (and the try is counted for the server); else why not. `resetAfter`: wrong
   * tries before this time (the owner set a new password) no longer count.
   */
  blocked(name: string, resetAfter: number = 0): Blocked | null {
    const t = this.now();
    this.recent = this.recent.filter((at) => t - at < MINUTE_MS);
    const fails = (this.wrong.get(name) ?? []).filter((at) => t - at < WRONG_WINDOW_MS && at > resetAfter);
    if (fails.length) this.wrong.set(name, fails);
    else this.wrong.delete(name);
    if (fails.length >= MAX_WRONG_PER_NAME)
      return {
        reason: 'locked after ' + MAX_WRONG_PER_NAME + ' wrong passwords',
        text:
          'Too many wrong passwords for ' +
          name.replace(/[^a-z0-9._-]/g, '?').slice(0, 32) +
          '. Try again in 15 minutes, or ask the owner of this PC for a new password.',
      };
    if (this.recent.length >= MAX_SIGN_INS_PER_MINUTE)
      return { reason: 'too many sign-ins a minute', text: 'Too many sign-ins on this PC just now. Wait a minute.' };
    this.recent.push(t);
    return null;
  }

  failed(name: string): void {
    this.wrong.set(name, [...(this.wrong.get(name) ?? []), this.now()]);
    if (this.wrong.size > MAX_NAMES) this.wrong.delete(this.wrong.keys().next().value as string);
  }

  succeeded(name: string): void {
    this.wrong.delete(name);
  }
}
