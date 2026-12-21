// Which saved service sign-ins a launch hands to its sandbox: only kinds you share (accounts.<kind>.share), that a
// toolchain (or app) on for this boot uses, and that no other project in the boot turned off. A one-holder kind (Epic,
// Steam, Unity) also needs its lease, and a kind several sandboxes share that comes back (Comet) gets one of its own;
// the lease is claimed even when nothing is saved yet, so a first sign-in made in the sandbox can come back. With
// nothing saved, this PC's own sign-in (Epic launcher, Unity licence, SteamCMD, ...) is taken and saved once. What a
// sandbox left behind earlier is taken first, so the newest one travels. The payloads are returned for
// generateSandbox's one-shot file only; the notes never hold a secret.
import type { BootWant } from '../../core/local-config/index.js';
import type { Config } from '../../core/types.js';
import {
  appsNeededFor,
  fingerprint,
  SERVICE_KINDS,
  SERVICE_SPECS,
  serviceWanted,
  type PerplexityAppVault,
  type Payloads,
  type ServiceKind,
  type ServiceSpec,
  type UsedBy,
  usedByText,
} from '../../shared/accounts/index.js';
import { choosePerplexityApp } from './kinds/perplexityapp-precedence.js';
import { setNameOf } from '../storage/index.js';
import { takeHandoffs } from './handoff.js';
import { AccountLeases } from './leases.js';
import type { PcEnv } from './source.js';
import { HOST_SOURCES } from './sources.js';
import { ServiceAccountStore } from './store.js';

export interface AccountDelivery {
  readonly payloads: Payloads;
  /** The kinds whose lease this launch holds (the sandbox may hand them back). */
  readonly leased: readonly ServiceKind[];
  readonly notes: readonly string[];
}

export interface DeliveryInput {
  readonly config: Config;
  /** The other projects this sandbox boots with (each one's own settings). */
  readonly others: readonly BootWant[];
  /** The toolchains on for this boot. */
  readonly on: ReadonlySet<UsedBy>;
  readonly storageRoot: string;
  readonly dataPath: string;
  readonly launchId: string;
  /** Whether a sandbox still runs with that data set (a lease held there is not taken over). */
  readonly isRunning: (dataSet: string) => boolean;
  readonly store?: ServiceAccountStore;
  readonly leases?: AccountLeases;
  /** This PC's folders: a shared kind with nothing saved takes this PC's own sign-in (left out: never). */
  readonly pc?: PcEnv;
}

/** How to get a first sign-in of a kind, for the note when none is saved. */
function howToSave(spec: ServiceSpec): string {
  if (spec.kind === 'epic')
    return "sign in to the Epic Games Launcher in this sandbox once, or take this PC's: sandbox account import epic";
  if (spec.kind === 'steam') return 'sign in once in this sandbox with sbx-steam login';
  if (spec.kind === 'unity')
    return 'sign in to Unity once in this sandbox (Unity page: Sign in to Unity), or: sandbox account login unity';
  if (spec.kind === 'comet') return 'sign in to Comet once in this sandbox, and it is kept for the next ones';
  if (spec.kind === 'perplexityapp')
    return "turn on accounts.perplexityapp.fromPc to copy this PC's, or sign in to the Perplexity app once in this sandbox and it is kept for the next ones (sandbox account forget perplexityapp makes the next launch take this PC's again)";
  if (spec.returns) return 'sign in once in this sandbox, or: sandbox account import ' + spec.kind;
  return spec.sources.includes('typed')
    ? 'save one: sandbox account login ' + spec.kind
    : 'save one: sandbox account import ' + spec.kind + ' --from <file>';
}

/**
 * This PC's own sign-in, saved like `sandbox account import`: when nothing is saved, and when the saved one was taken
 * from this PC and the PC's has changed since (Epic replaces its token whenever the launcher here renews it, so the
 * old copy no longer signs in). One a sandbox handed back is newer than the PC's and is kept.
 */
function takeFromPc(kind: ServiceKind, pc: PcEnv | undefined, store: ServiceAccountStore, saved: unknown): unknown {
  const source = HOST_SOURCES[kind];
  if (!pc || !source.fromPc) return saved;
  if (saved && store.info(kind)?.source !== 'pc') return saved;
  let payload: unknown = null;
  try {
    payload = source.fromPc(pc);
  } catch {
    return saved; // This PC's program has no usable sign-in: the saved one (or the note) stands.
  }
  if (!payload) return saved;
  if (!saved || fingerprint(payload) !== fingerprint(saved))
    store.save(kind, payload as never, 'pc', source.summary(payload as never));
  return payload;
}

interface PerplexityTaken {
  readonly payload: PerplexityAppVault | null;
  /** Where it came from when fromPc is on; null when it is off (the launch notes then say nothing about this PC). */
  readonly origin: 'pc' | 'kept' | null;
  readonly notes: readonly string[];
}

/**
 * The Perplexity app's sign-in: with accounts.perplexityapp.fromPc on (and on in every project of the boot), this PC's
 * copy and the kept one are chosen between by choosePerplexityApp; off, the kept one only and this PC is never read.
 * The old cookie shape is not a sign-in for this app version.
 */
function takePerplexityApp(i: DeliveryInput, store: ServiceAccountStore, saved: unknown): PerplexityTaken {
  const kept = saved && typeof saved === 'object' && 'vault' in saved ? (saved as PerplexityAppVault) : null;
  if (!i.config.accounts.perplexityapp.fromPc) return { payload: kept, origin: null, notes: [] };
  const off = i.others.find((o) => !o.config.accounts.perplexityapp.fromPc);
  if (off || !i.pc)
    return {
      payload: kept,
      origin: null,
      notes: off
        ? ["This PC's Perplexity app sign-in was not copied: " + off.name + ' (also in this sandbox) turns it off.']
        : [],
    };
  let pc: PerplexityAppVault | null = null;
  try {
    pc = (HOST_SOURCES.perplexityapp.fromPc?.(i.pc) as PerplexityAppVault | null | undefined) ?? null;
  } catch {
    pc = null; // Unreadable: the kept sign-in stands.
  }
  const choice = choosePerplexityApp({ saved: kept, savedInfo: store.info('perplexityapp'), pc });
  if (choice.save)
    store.save(
      'perplexityapp',
      choice.save.payload,
      'pc',
      HOST_SOURCES.perplexityapp.summary(choice.save.payload),
      choice.save.pcFingerprint,
    );
  else if (choice.recordFingerprint) store.recordPcFingerprint('perplexityapp', choice.recordFingerprint);
  return {
    payload: choice.payload as PerplexityAppVault | null,
    origin: choice.origin === 'none' ? null : choice.origin,
    notes: [
      ...(choice.note ? [choice.note] : []),
      ...(choice.save
        ? [
            "Warning: this sandbox starts with a copy of this PC's Perplexity sign-in. While it runs, signing in to the app on this PC may stop the sandbox's copy (or the other way round); if the PC app is signed out afterwards: sandbox account forget perplexityapp, sign in again on the PC.",
          ]
        : []),
    ],
  };
}

export function prepareServiceAccounts(i: DeliveryInput): AccountDelivery {
  const store = i.store ?? new ServiceAccountStore(i.storageRoot);
  const leases = i.leases ?? new AccountLeases(i.storageRoot);
  const dataSet = setNameOf(i.dataPath);
  const payloads: Record<string, unknown> = {};
  const leased: ServiceKind[] = [];
  const notes: string[] = [];
  // A sign-in the last sandbox renewed but did not get to hand over (it did not stop cleanly) comes first.
  try {
    takeHandoffs(i.dataPath, false, store, leases);
  } catch {
    // Never stops a launch: the saved sign-in stays as it was.
  }
  for (const kind of SERVICE_KINDS) {
    const spec: ServiceSpec = SERVICE_SPECS[kind];
    if (!i.config.accounts[kind].share) continue;
    if (!serviceWanted(kind, i.on)) {
      const apps = appsNeededFor(kind);
      if (apps.length)
        notes.push(
          'Your ' +
            spec.label +
            ' sign-in is on (accounts.' +
            kind +
            '.share) but ' +
            usedByText(spec.usedBy) +
            ' is not installed, so there is nothing to hand it to. Fix: turn the app on in Apps (apps.install: ' +
            apps.join(', ') +
            ').',
        );
      continue;
    }
    const off = i.others.find((o) => !o.config.accounts[kind].share);
    if (off) {
      notes.push(
        'Your ' + spec.label + ' sign-in was not handed over: ' + off.name + ' (also in this sandbox) turns it off.',
      );
      continue;
    }
    try {
      let payload: unknown = null;
      let unreadable = false;
      try {
        payload = store.read(kind);
      } catch {
        unreadable = true;
      }
      let origin: 'pc' | 'kept' | null = null;
      if (kind === 'perplexityapp') {
        if (!unreadable) {
          const taken = takePerplexityApp(i, store, payload);
          payload = taken.payload;
          origin = taken.origin;
          notes.push(...taken.notes);
        }
      } else if (!unreadable) payload = takeFromPc(kind, i.pc, store, payload);
      if (spec.singleHolder) {
        const claim = leases.claim(kind, dataSet, i.launchId, payload ? fingerprint(payload) : null, i.isRunning);
        if (!claim.ok) {
          notes.push(
            'Your ' + spec.label + ' sign-in is in use by sandbox ' + claim.heldBy + ': this one starts without it.',
          );
          continue;
        }
        if (spec.returns) leased.push(kind);
      } else if (spec.returns) {
        // Several sandboxes may use it at once: each gets its own lease, so each may hand a renewed one back.
        leases.claimShared(kind, dataSet, i.launchId, payload ? fingerprint(payload) : null);
        leased.push(kind);
      }
      if (unreadable) {
        notes.push(
          'Your saved ' +
            spec.label +
            ' sign-in could not be read (only the Windows user that saved it can): ' +
            howToSave(spec) +
            '.',
        );
        continue;
      }
      if (!payload) {
        notes.push('No ' + spec.label + ' sign-in is saved yet: ' + howToSave(spec) + '.');
        continue;
      }
      payloads[kind] = payload;
      notes.push(
        'Your ' +
          spec.label +
          ' sign-in is handed to this sandbox' +
          (origin ? (origin === 'pc' ? ' (from this PC)' : ' (kept from your last sandbox)') : '') +
          ': ' +
          spec.warnings[0],
      );
    } catch {
      // A store or lease file that cannot be written: this kind is left out, the launch goes on.
      notes.push('Your ' + spec.label + ' sign-in could not be prepared, so it was not handed over.');
    }
  }
  return { payloads: payloads as Payloads, leased, notes };
}
