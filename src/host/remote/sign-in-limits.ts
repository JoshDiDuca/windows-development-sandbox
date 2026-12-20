// How fast passwords may be tried (docs/design/remote-access.md): per name (and Windows account), and for the
// server. Separate from the
// token login's counter, so password tries never lock the owner out. In memory: a restart of the web UI clears it.

export const MAX_WRONG_PER_NAME = 5;
export const WRONG_WINDOW_MS = 15 * 60_000;
export const MAX_SIGN_INS_PER_MINUTE = 60;
/** Per Windows account (when the helper tells which): one account cannot use up everyone's tries. */
export const MAX_SIGN_INS_PER_ACCOUNT_MINUTE = 10;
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
  private readonly recentBy = new Map<string, number[]>();

  constructor(private readonly now: () => number = Date.now) {}

  /**
   * Null when this name may be tried now (and the try is counted for the server); else why not. `resetAfter`: wrong
   * tries before this time (the owner set a new password) no longer count.
   */
  blocked(name: string, resetAfter: number = 0, account?: string): Blocked | null {
    const t = this.now();
    const key = this.key(name, account);
    this.recent = this.recent.filter((at) => t - at < MINUTE_MS);
    const mine = (account ? (this.recentBy.get(account) ?? []) : []).filter((at) => t - at < MINUTE_MS);
    if (account && mine.length) this.recentBy.set(account, mine);
    else if (account) this.recentBy.delete(account);
    const fails = (this.wrong.get(key) ?? []).filter((at) => t - at < WRONG_WINDOW_MS && at > resetAfter);
    if (fails.length) this.wrong.set(key, fails);
    else this.wrong.delete(key);
    if (fails.length >= MAX_WRONG_PER_NAME)
      return {
        reason: 'locked after ' + MAX_WRONG_PER_NAME + ' wrong passwords',
        text:
          'Too many wrong passwords for ' +
          name.replace(/[^a-z0-9._-]/g, '?').slice(0, 32) +
          '. Try again in 15 minutes, or ask the owner of this PC for a new password.',
      };
    if (account && mine.length >= MAX_SIGN_INS_PER_ACCOUNT_MINUTE)
      return {
        reason: 'too many sign-ins a minute from one account',
        text: 'Too many sign-ins just now. Wait a minute.',
      };
    if (this.recent.length >= MAX_SIGN_INS_PER_MINUTE)
      return { reason: 'too many sign-ins a minute', text: 'Too many sign-ins on this PC just now. Wait a minute.' };
    this.recent.push(t);
    if (account) {
      this.recentBy.set(account, [...mine, t]);
      if (this.recentBy.size > MAX_NAMES) this.recentBy.delete(this.recentBy.keys().next().value as string);
    }
    return null;
  }

  /** Tries are counted per name, and per Windows account when it is known. */
  private key(name: string, account?: string): string {
    return account ? name + '\n' + account.toUpperCase() : name;
  }

  failed(name: string, account?: string): void {
    const key = this.key(name, account);
    this.wrong.set(key, [...(this.wrong.get(key) ?? []), this.now()]);
    if (this.wrong.size > MAX_NAMES) this.wrong.delete(this.wrong.keys().next().value as string);
  }

  succeeded(name: string, account?: string): void {
    this.wrong.delete(this.key(name, account));
  }
}
