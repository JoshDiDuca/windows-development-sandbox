// Which Perplexity app sign-in a launch hands over when accounts.perplexityapp.fromPc is on (a pure choice, so the
// self-test covers every branch). The rule: an older PC copy never overwrites a newer one a sandbox kept.
//   - this PC's app is signed out or unreadable: the kept sign-in (a note says so);
//   - the PC copy is the one taken last time (same fingerprint): the kept one stands (it is that copy, or a sandbox's
//     renewal of it);
//   - the PC copy changed (signed in again, or renewed there): the newer of the two wins, by PC entry time against the
//     time the kept one was saved; the loser's fingerprint is recorded so the next launch is the case above.
import { fingerprint, type PerplexityAppPayload, type PerplexityAppVault } from '../../../shared/accounts/index.js';

export interface PerplexityChoiceInput {
  /** The kept sign-in (null: none, unreadable or the old cookie shape). */
  readonly saved: PerplexityAppVault | null;
  readonly savedInfo: { readonly savedAt: string; readonly pcFingerprint?: string } | null;
  /** This PC's copy; null when the PC app is signed out or it could not be read. */
  readonly pc: PerplexityAppVault | null;
}

export interface PerplexityChoice {
  readonly payload: PerplexityAppPayload | null;
  /** Save this as the kept sign-in (source pc) with this PC fingerprint. */
  readonly save?: { readonly payload: PerplexityAppVault; readonly pcFingerprint: string };
  /** Record this PC fingerprint on the kept sign-in without changing it. */
  readonly recordFingerprint?: string;
  readonly origin: 'pc' | 'kept' | 'none';
  /** An extra note for the launch, or null. */
  readonly note: string | null;
}

export const PC_SIGNED_OUT_NOTE =
  "This PC's Perplexity app is signed out (or could not be read): the sign-in kept from your last sandbox is used.";

/** The newest write time of an entry, in ms. */
function newest(p: PerplexityAppVault): number {
  return Math.max(...p.vault.map((e) => e.lastWritten));
}

export function choosePerplexityApp(i: PerplexityChoiceInput): PerplexityChoice {
  if (!i.pc) {
    return i.saved
      ? { payload: i.saved, origin: 'kept', note: PC_SIGNED_OUT_NOTE }
      : { payload: null, origin: 'none', note: null };
  }
  const pcFp = fingerprint(i.pc.vault);
  const takePc: PerplexityChoice = {
    payload: i.pc,
    save: { payload: i.pc, pcFingerprint: pcFp },
    origin: 'pc',
    note: null,
  };
  if (!i.saved || !i.savedInfo) return takePc;
  if (i.savedInfo.pcFingerprint === pcFp) return { payload: i.saved, origin: 'kept', note: null };
  const savedAt = Date.parse(i.savedInfo.savedAt);
  if (Number.isFinite(savedAt) && newest(i.pc) <= savedAt)
    return { payload: i.saved, recordFingerprint: pcFp, origin: 'kept', note: null };
  return takePc;
}
