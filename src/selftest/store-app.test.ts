// The Perplexity desktop app, a Microsoft Store package: the catalogue entry, the sign-in kind (sandbox only, like
// Comet), the package manifest, the PC's fetch and staging with a fake Store tool (no download, nothing run), the
// sandbox's check of the kept files and the shortcut's command line. Temp folders only.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULTS } from '../core/config/index.js';
import { OFF_IS_SAFER } from '../core/local-config/index.js';
import { HOST_SOURCES } from '../host/accounts/index.js';
import { prepareStorePackages, stagedPackageDir, StorePackages, type StoreRunner } from '../host/apps/index.js';
import { prepareServiceAccounts } from '../host/accounts/index.js';
import { checkedPackage } from '../guest/apps/store-check.js';
import { perplexityAppAdapter, setCredVaultRunner } from '../guest/accounts/kinds/perplexityapp.js';
import { perplexityAppShortcutArgs } from '../guest/browser/perplexity-app.js';
import { vaultFromToolOutput } from '../host/accounts/kinds/perplexityapp.js';
import { choosePerplexityApp, PC_SIGNED_OUT_NOTE } from '../host/accounts/kinds/perplexityapp-precedence.js';
import { AccountLeases } from '../host/accounts/leases.js';
import { ServiceAccountStore } from '../host/accounts/store.js';
import { serviceRow } from '../app/features/accounts/index.js';
import {
  appsToInstall,
  appById,
  isStorePackageFile,
  PERPLEXITY_DESKTOP_FAMILY,
  PERPLEXITY_DESKTOP_PACKAGE,
  PERPLEXITY_DESKTOP_PRODUCT_ID,
  assignStoreRoles,
  storeApps,
  StorePackageManifestSchema,
  storePackageFitsX64,
  storePackageRole,
} from '../shared/apps/index.js';
import {
  appsNeededFor,
  appUsersOn,
  fingerprint,
  handoffSchema,
  MAX_VAULT_BLOB_BYTES,
  MAX_VAULT_ENTRIES,
  PAYLOADS,
  PERPLEXITY_APP_ACCOUNT_PREFIX,
  PERPLEXITY_APP_FIXED_KEYS,
  PERPLEXITY_APP_SERVICE,
  PERPLEXITY_UUID,
  perplexityTargetAllowed,
  type PerplexityAppVault,
  SERVICE_SPECS,
  serviceWanted,
  usedByText,
  type UsedBy,
} from '../shared/accounts/index.js';
import type { Suite } from './support/suite.js';

const MAIN = 'PerplexityAI.PerplexityApp_1.2.3.0_x64__3jh4kjrg4dzr2.msix';
const FRAMEWORK = 'Microsoft.VCLibs.140.00_14.0.33519.0_x64__8wekyb3d8bbwe.appx';
const sha = (text: string): string => crypto.createHash('sha256').update(text).digest('hex');

/** A fake Store tool: writes the given files into -OutDir and answers like get-store-package.ps1. */
function fakeStore(files: Record<string, string>, ok = true): { run: StoreRunner; calls: () => number } {
  let calls = 0;
  const run: StoreRunner = (_exe, args) => {
    calls++;
    if (!ok)
      return Promise.resolve({
        status: 0,
        stdout: JSON.stringify({ ok: false, message: 'no Store access', files: [] }),
        stderr: '',
      });
    const out = args[args.indexOf('-OutDir') + 1];
    fs.mkdirSync(out, { recursive: true });
    for (const [name, text] of Object.entries(files))
      if (path.basename(name) === name) fs.writeFileSync(path.join(out, name), text);
    return Promise.resolve({
      status: 0,
      stdout: 'progress\n' + JSON.stringify({ ok: true, message: 'ok', files: Object.keys(files) }),
      stderr: '',
    });
  };
  return { run, calls: () => calls };
}

export const storeAppSuite: Suite = {
  name: 'store-app',
  title: 'Perplexity desktop app: Store package fetched on the PC, installed in the sandbox, sign-in kept like Comet',
  run: async (t) => {
    t.section('the catalogue entry');
    const entry = appById('perplexity-desktop');
    t.check(
      entry !== undefined &&
        'store' in entry.source &&
        entry.source.store.productId === PERPLEXITY_DESKTOP_PRODUCT_ID &&
        entry.source.store.family === PERPLEXITY_DESKTOP_FAMILY &&
        PERPLEXITY_DESKTOP_FAMILY.startsWith(PERPLEXITY_DESKTOP_PACKAGE + '_') &&
        entry.userOnly === true,
      'a Store source with the product and the package family, yours only',
    );
    t.equal(
      storeApps(['rtk', 'perplexity-desktop']).map((a) => a.productId),
      ['9P9XG917PWCJ'],
      'only Store apps are fetched',
    );
    t.check(
      appsToInstall({ ...DEFAULTS.apps, install: ['perplexity-desktop'] }, 'none').entries.length === 1,
      'it needs no 7-Zip and no other app',
    );

    t.section('the sign-in kind');
    const spec = SERVICE_SPECS.perplexityapp;
    t.check(
      spec.sources.join() === 'pc,sandbox' &&
        spec.returns &&
        spec.singleHolder &&
        DEFAULTS.accounts.perplexityapp.share === false &&
        DEFAULTS.accounts.perplexityapp.fromPc === false &&
        OFF_IS_SAFER.includes('accounts.perplexityapp.share') &&
        OFF_IS_SAFER.includes('accounts.perplexityapp.fromPc'),
      'from this PC or a sandbox, handed back, both settings off by default, a project file can only turn them off',
    );
    t.check(
      appUsersOn(['perplexity-desktop']).join() === 'perplexityapp' &&
        serviceWanted('perplexityapp', new Set<UsedBy>(['perplexityapp'])) &&
        !serviceWanted('perplexityapp', new Set<UsedBy>(['comet'])) &&
        usedByText(['perplexityapp']) === 'the Perplexity desktop app',
      'handed over only where the app is on',
    );

    t.section("the allow-list: only the app's own Credential Manager entries");
    const uuid = 'bea3bbd9-7403-46a2-ae51-264713d95e04';
    const S = '.perplexity-windows';
    for (const ok of ['auth/session', 'device/identity', 'auth/accounts', 'auth/account/' + uuid])
      t.check(perplexityTargetAllowed(ok + S), 'allowed: ' + (ok.includes(uuid) ? 'auth/account/<uuid>' : ok));
    for (const bad of [
      'local-mode-sqlcipher-key.ai.perplexity.desktop',
      'auth/session.ai.perplexity.PerplexityPersonalComputer',
      'auth/session.perplexity-windows.evil',
      'auth/account/' + uuid.slice(1) + S,
      'auth/account/not-a-uuid' + S,
      'auth/account/' + uuid + '/x' + S,
      'auth/other' + S,
      '../auth/session' + S,
      'auth/session',
      S,
      '',
    ])
      t.check(!perplexityTargetAllowed(bad), 'refused: ' + (bad || '(empty)'));
    const vEntry = (target: string, blob = 'AAAA', lastWritten = 1000): object => ({
      target,
      user: 'u',
      blob,
      lastWritten,
    });
    const sessionEntry = vEntry('auth/session' + S);
    t.check(
      PAYLOADS.perplexityapp.safeParse({ vault: [sessionEntry] }).success &&
        !PAYLOADS.perplexityapp.safeParse({ vault: [vEntry('other.ai.perplexity.desktop')] }).success &&
        !PAYLOADS.perplexityapp.safeParse({ vault: [] }).success &&
        !PAYLOADS.perplexityapp.safeParse({
          vault: Array.from({ length: 33 }, (_, n) =>
            vEntry('auth/account/' + uuid.slice(0, 8) + '-0000-0000-0000-' + String(n).padStart(12, '0') + S),
          ),
        }).success &&
        !PAYLOADS.perplexityapp.safeParse({ vault: [sessionEntry], extra: 1 }).success,
      'the payload takes only allow-listed entries, 1 to 32 of them',
    );
    const blobOf = (bytes: number): string => Buffer.alloc(bytes, 7).toString('base64');
    t.check(
      PAYLOADS.perplexityapp.safeParse({ vault: [vEntry('auth/session' + S, blobOf(2560))] }).success &&
        !PAYLOADS.perplexityapp.safeParse({ vault: [vEntry('auth/session' + S, blobOf(2561))] }).success &&
        !PAYLOADS.perplexityapp.safeParse({ vault: [sessionEntry], accountsFile: 'x'.repeat(64 * 1024 + 1) }).success,
      'a blob over 2560 bytes and an accounts file over 64 KB are refused',
    );
    const cookie = { name: 's', value: 'v', domain: '.perplexity.ai', path: '/', secure: true, httpOnly: true };
    t.check(
      PAYLOADS.perplexityapp.safeParse({ cookies: [cookie] }).success &&
        handoffSchema('perplexityapp').safeParse({
          kind: 'perplexityapp',
          launchId: 'L-1',
          payload: { vault: [sessionEntry] },
        }).success,
      'a store saved by 1.37 (cookies) still parses, and a vault handoff does too',
    );
    const csText = (file: string): string => fs.readFileSync(path.join(process.cwd(), ...file.split('/')), 'utf8');
    for (const file of ['native/csharp/HostTools/PerplexityVault.cs', 'sandbox/csharp/CredVault.cs']) {
      const cs = csText(file);
      t.check(
        cs.includes('"' + PERPLEXITY_APP_SERVICE + '"') &&
          PERPLEXITY_APP_FIXED_KEYS.every((k) => cs.includes('"' + k + '"')) &&
          cs.includes('"' + PERPLEXITY_APP_ACCOUNT_PREFIX + '"') &&
          cs.includes(PERPLEXITY_UUID.source) &&
          cs.includes('MaxBlobBytes = ' + MAX_VAULT_BLOB_BYTES) &&
          cs.includes('MaxEntries = ' + MAX_VAULT_ENTRIES),
        file + ' carries the same allow-list and limits',
      );
    }
    t.check(
      !/CredWriteW|CredDeleteW/.test(csText('native/csharp/HostTools/PerplexityVault.cs')),
      'the PC-side tool never writes or deletes a credential',
    );

    t.section('what this PC gives (the tool output is checked, nothing live)');
    const toolOut = (entries: object[]): string => JSON.stringify({ entries });
    const full = vaultFromToolOutput(
      toolOut([
        vEntry('device/identity' + S),
        vEntry('auth/session' + S),
        vEntry('local-mode-sqlcipher-key.ai.perplexity.desktop'),
        vEntry('auth/account/' + uuid + S),
      ]),
      '{"a":1}',
    );
    t.check(
      full?.vault.map((e) => e.target.split('.')[0]).join() ===
        'auth/account/' + uuid + ',auth/session,device/identity' && full.accountsFile === '{"a":1}',
      'other entries are dropped, the rest sorted, the account file kept',
    );
    t.check(
      vaultFromToolOutput(toolOut([vEntry('auth/accounts' + S)]), null) === null &&
        vaultFromToolOutput('not json', null) === null &&
        vaultFromToolOutput('x'.repeat(300 * 1024), null) === null &&
        vaultFromToolOutput(toolOut([vEntry('auth/session' + S, blobOf(3000))]), null) === null,
      'no session entry (signed out), junk, oversized output or a too-big entry: nothing taken',
    );
    t.check(
      HOST_SOURCES.perplexityapp.summary(full!) === '3 Credential Manager entries' &&
        !JSON.stringify(HOST_SOURCES.perplexityapp.summary(full!)).includes(uuid),
      'the summary is a count, never a target',
    );

    const big = vaultFromToolOutput(
      toolOut([vEntry('auth/session' + S), vEntry('auth/accounts' + S, blobOf(3000))]),
      null,
    );
    t.check(
      big?.vault.length === 1 && big.vault[0].target.startsWith('auth/session'),
      'one oversized entry is skipped, the rest are kept',
    );

    t.section("the Accounts list never reads this PC's tokens");
    let vaultReads = 0;
    const listPc = {
      localAppData: t.dir('list-pc'),
      appData: '',
      programData: '',
      readVault: (): string => {
        vaultReads++;
        return toolOut([vEntry('auth/session' + S)]);
      },
    };
    const accountsFile = path.join(
      listPc.localAppData,
      'Packages',
      PERPLEXITY_DESKTOP_FAMILY,
      'LocalCache',
      'Roaming',
      'Perplexity',
      'auth-accounts.json',
    );
    t.check(
      (await HOST_SOURCES.perplexityapp.presentOnPc!(listPc)) === false,
      'no account file: not signed in on this PC',
    );
    t.write(accountsFile, '{}');
    t.check((await HOST_SOURCES.perplexityapp.presentOnPc!(listPc)) === true, 'an account file: signed in');
    const listStore = new ServiceAccountStore(t.dir('list-store'));
    const row = serviceRow('perplexityapp', DEFAULTS, listStore, new AccountLeases(t.dir('list-store')), listPc);
    const rowOn = serviceRow(
      'perplexityapp',
      DEFAULTS,
      listStore,
      new AccountLeases(t.dir('list-store')),
      listPc,
      true,
    );
    t.check(
      vaultReads === 0 && row.onPc === null && rowOn.onPc === true && !JSON.stringify(rowOn).includes('AAAA'),
      'neither the check nor the list row reads the vault, and a row holds no secret',
    );

    t.section('which sign-in a launch uses (fromPc on)');
    const vault = (blob: string, lastWritten: number): PerplexityAppVault => ({
      vault: [{ target: 'auth/session' + S, user: 'u', blob, lastWritten }],
    });
    const pcA = vault('AAAA', 5000);
    const fpA = fingerprint(pcA.vault);
    const saved = vault('BBBB', 9000);
    const at = (ms: number): string => new Date(ms).toISOString();
    const none = choosePerplexityApp({ saved: null, savedInfo: null, pc: pcA });
    t.check(
      none.origin === 'pc' && none.save?.pcFingerprint === fpA,
      "nothing kept: this PC's copy is taken and saved",
    );
    const renewed = choosePerplexityApp({ saved, savedInfo: { savedAt: at(2000), pcFingerprint: fpA }, pc: pcA });
    t.check(
      renewed.payload === saved && !renewed.save && !renewed.recordFingerprint,
      'the PC copy is unchanged: a sandbox renewal stands, even when it is older by the clock',
    );
    const newer = choosePerplexityApp({ saved, savedInfo: { savedAt: at(1000), pcFingerprint: 'old' }, pc: pcA });
    t.check(newer.origin === 'pc' && newer.save?.payload === pcA, 'the PC copy changed and is newer: it is taken');
    const older = choosePerplexityApp({ saved, savedInfo: { savedAt: at(8000), pcFingerprint: 'old' }, pc: pcA });
    t.check(
      older.payload === saved && !older.save && older.recordFingerprint === fpA,
      'the PC copy changed but is older: the kept one stands and the fingerprint is recorded',
    );
    const out = choosePerplexityApp({ saved, savedInfo: { savedAt: at(1000) }, pc: null });
    t.check(
      out.payload === saved && out.note === PC_SIGNED_OUT_NOTE,
      'the PC app is signed out: the kept one, with the note',
    );
    const nothing = choosePerplexityApp({ saved: null, savedInfo: null, pc: null });
    t.check(nothing.payload === null && nothing.origin === 'none', 'signed out and nothing kept: nothing');

    t.section('the launch: the setting, the store and the secrets path');
    const launchDir = (n: string): { storage: string; data: string; store: ServiceAccountStore } => {
      const storage = t.dir(n, 'storage');
      return { storage, data: t.dir(n, 'storage', 'data', 'set'), store: new ServiceAccountStore(storage) };
    };
    const configWith = (fromPc: boolean): typeof DEFAULTS => ({
      ...DEFAULTS,
      accounts: { ...DEFAULTS.accounts, perplexityapp: { share: true, fromPc } },
    });
    const run = (
      n: string,
      fromPc: boolean,
      pcVault: PerplexityAppVault | null,
    ): { delivery: ReturnType<typeof prepareServiceAccounts>; store: ServiceAccountStore; reads: () => number } => {
      const l = launchDir(n);
      let reads = 0;
      const delivery = prepareServiceAccounts({
        config: configWith(fromPc),
        others: [],
        on: new Set<UsedBy>(['perplexityapp']),
        storageRoot: l.storage,
        dataPath: l.data,
        launchId: 'L-1',
        isRunning: () => false,
        store: l.store,
        pc: {
          localAppData: '',
          appData: '',
          programData: '',
          readVault: () => {
            reads++;
            return pcVault ? toolOut(pcVault.vault) : null;
          },
        },
      });
      return { delivery, store: l.store, reads: () => reads };
    };
    const off = run('pc-off', false, pcA);
    t.check(
      !('perplexityapp' in off.delivery.payloads) &&
        off.reads() === 0 &&
        !off.delivery.notes.some((n) => n.includes('(from this PC)') || n.includes('is signed out')),
      'fromPc off: this PC is never read and the notes say nothing about it',
    );
    const on = run('pc-on', true, pcA);
    const handed = on.delivery.payloads.perplexityapp as PerplexityAppVault | undefined;
    t.check(
      handed?.vault.length === 1 &&
        on.store.info('perplexityapp')?.source === 'pc' &&
        on.delivery.notes.some((n) => n.includes('(from this PC)')) &&
        !JSON.stringify(on.delivery.notes).includes('AAAA'),
      "fromPc on: this PC's sign-in is saved and handed over (for the one-shot secrets file only); the notes hold no secret",
    );
    const again = run('pc-on', true, pcA);
    t.check(
      again.delivery.notes.some((n) => n.includes('(kept from your last sandbox)')),
      'the next launch with the same PC copy uses the kept one',
    );
    const signedOut = run('pc-on', true, null);
    t.check(
      signedOut.delivery.notes.includes(PC_SIGNED_OUT_NOTE) && signedOut.delivery.payloads.perplexityapp !== undefined,
      'the PC app signed out: the kept sign-in is handed over with the note',
    );

    t.section('the sandbox side');
    const written: string[] = [];
    let current: PerplexityAppVault['vault'] = [];
    let reads = 0;
    let opened = false;
    setCredVaultRunner({
      write: (entries) => {
        written.push(...entries.map((e) => e.target));
        return Promise.resolve();
      },
      read: () => {
        reads++;
        return Promise.resolve(current);
      },
      appOpened: () => opened,
    });
    try {
      const legacy = await perplexityAppAdapter.apply({ cookies: [cookie] });
      t.check(written.length === 0 && legacy.summary.includes('not used'), 'the old cookie sign-in writes nothing');
      const applied = await perplexityAppAdapter.apply(pcA);
      t.check(
        written.join() === 'auth/session' + S &&
          !applied.summary.includes('AAAA') &&
          perplexityAppAdapter.current?.() === pcA,
        'a vault sign-in is written to Credential Manager before the app starts, and held',
      );
      await perplexityAppAdapter.refresh?.();
      t.check(reads === 0, 'the app was never opened: no process is started to read');
      opened = true;
      current = [{ ...pcA.vault[0], lastWritten: 99999 }];
      await perplexityAppAdapter.refresh?.();
      t.check(perplexityAppAdapter.current?.() === pcA, 'the same blobs written later are not a renewal');
      current = [{ ...pcA.vault[0], blob: 'CCCC' }];
      await perplexityAppAdapter.refresh?.();
      t.check(
        (perplexityAppAdapter.current?.() as PerplexityAppVault).vault[0].blob === 'CCCC',
        'a renewed sign-in is picked up for the hand-back',
      );
      current = [];
      await perplexityAppAdapter.refresh?.();
      t.check(
        (perplexityAppAdapter.current?.() as PerplexityAppVault).vault[0].blob === 'CCCC',
        'signed out in the sandbox: the last sign-in seen stands',
      );
    } finally {
      setCredVaultRunner(null);
    }

    t.section('the package manifest');
    const file = (name: string, role: 'main' | 'dependency'): object => ({ name, role, sha256: sha(name), bytes: 10 });
    const manifest = (files: object[]): unknown => ({
      productId: '9P9XG917PWCJ',
      fetchedAt: '2026-01-01T00:00:00Z',
      files,
    });
    t.check(
      StorePackageManifestSchema.safeParse(manifest([file(MAIN, 'main'), file(FRAMEWORK, 'dependency')])).success &&
        !StorePackageManifestSchema.safeParse(manifest([file(FRAMEWORK, 'dependency')])).success &&
        !StorePackageManifestSchema.safeParse(
          manifest([file(MAIN, 'main'), file(MAIN.toUpperCase().replace('.MSIX', '.msix'), 'main')]),
        ).success &&
        !StorePackageManifestSchema.safeParse(manifest([file('..\\evil.msix', 'main')])).success &&
        !StorePackageManifestSchema.safeParse(manifest([file('x.exe', 'main')])).success,
      'exactly one app file, and only .msix/.appx names (no paths, no programs)',
    );
    t.check(
      storePackageRole(MAIN, PERPLEXITY_DESKTOP_PACKAGE) === 'main' &&
        storePackageRole(FRAMEWORK, PERPLEXITY_DESKTOP_PACKAGE) === 'dependency' &&
        isStorePackageFile(MAIN) &&
        !isStorePackageFile('a/b.msix'),
      'the app is told from its frameworks by name',
    );

    t.section('this PC fetches and stages the package');
    const storageRoot = t.dir('pc', 'storage');
    const dataPath = t.dir('pc', 'storage', 'data', 'set');
    const app = {
      id: 'perplexity-desktop',
      productId: PERPLEXITY_DESKTOP_PRODUCT_ID,
      packageName: PERPLEXITY_DESKTOP_PACKAGE,
    };
    const store = fakeStore({
      [MAIN]: 'app-bytes',
      [FRAMEWORK]: 'framework-bytes',
      '..evil.txt': 'x',
      '../escape.msix': 'x',
    });
    let now = Date.parse('2026-06-01T00:00:00Z');
    const packages = new StorePackages({ storageRoot, dataPath, run: store.run, now: () => now });
    const first = await packages.ensure(app);
    t.check(
      first.note === 'downloaded' &&
        first.manifest.files.length === 2 &&
        first.manifest.files.find((f) => f.role === 'main')?.sha256 === sha('app-bytes') &&
        packages.cached(app.productId) !== null &&
        !fs.existsSync(packages.cacheDir(app.productId) + '.new'),
      "the files are hashed here, not taken on the script's word; names that are not packages are ignored",
    );
    const second = await packages.ensure(app);
    t.check(store.calls() === 1 && second.note.startsWith('kept'), 'a fresh cache is not fetched again');
    const staged = packages.stage(app, first.manifest);
    t.check(
      staged === stagedPackageDir(dataPath, app.id) &&
        fs.readFileSync(path.join(staged, MAIN), 'utf8') === 'app-bytes' &&
        fs.existsSync(path.join(staged, 'store-package.json')),
      'the package is copied into the data folder with its manifest',
    );
    fs.writeFileSync(path.join(staged, 'stale.msix'), 'old');
    packages.stage(app, first.manifest);
    t.check(!fs.existsSync(path.join(staged, 'stale.msix')), 'a file the manifest does not list is removed');

    t.section('an old cache and a failing Store');
    now += 40 * 24 * 3600 * 1000;
    const failing = new StorePackages({ storageRoot, dataPath, run: fakeStore({}, false).run, now: () => now });
    const kept = await failing.ensure(app);
    t.check(
      kept.note.includes('could not be fetched') && kept.note.includes('no Store access'),
      'the old package stands, and says why',
    );
    const emptyRoot = t.dir('pc2', 'storage');
    const emptyData = t.dir('pc2', 'storage', 'data', 'set');
    const outcome = await prepareStorePackages([app], {
      storageRoot: emptyRoot,
      dataPath: emptyData,
      run: fakeStore({}, false).run,
    });
    t.check(
      outcome.notes.length === 1 &&
        outcome.notes[0].includes('NOT installed in this sandbox') &&
        outcome.notes[0].includes('no Store access') &&
        outcome.notes[0].startsWith('perplexity-desktop:') &&
        outcome.notes[0].includes('fe3.delivery.mp.microsoft.com'),
      'with nothing kept the launch goes on, with a note that says what to fix',
    );
    const good = await prepareStorePackages([app], {
      storageRoot: emptyRoot,
      dataPath: emptyData,
      run: fakeStore({ [MAIN]: 'a' }).run,
    });
    t.check(
      good.notes[0].includes('downloaded') && fs.existsSync(path.join(stagedPackageDir(emptyData, app.id), MAIN)),
      'and a working Store stages it',
    );

    t.section('frameworks: the right builds, and the app told from them');
    const VCLIBS_X86 = 'Microsoft.VCLibs.140.00_14.0.33519.0_x86__8wekyb3d8bbwe.appx';
    const VCLIBS_ARM = 'Microsoft.VCLibs.140.00_14.0.33519.0_arm64__8wekyb3d8bbwe.appx';
    t.check(
      storePackageFitsX64(FRAMEWORK) &&
        !storePackageFitsX64(VCLIBS_X86) &&
        !storePackageFitsX64(VCLIBS_ARM) &&
        storePackageFitsX64('Microsoft.WindowsAppRuntime.1.6_6000.311.0_neutral__8wekyb3d8bbwe.msix'),
      '32-bit and ARM frameworks are left out, x64 and neutral ones stay',
    );
    t.equal(
      assignStoreRoles(['Perplexity_x64.msixbundle', FRAMEWORK], PERPLEXITY_DESKTOP_PACKAGE, [FRAMEWORK]).map(
        (f) => f.role,
      ),
      ['main', 'dependency'],
      'an app winget names another way is still found: it is the file outside Dependencies',
    );
    t.check(
      (() => {
        try {
          assignStoreRoles([FRAMEWORK], PERPLEXITY_DESKTOP_PACKAGE, [FRAMEWORK]);
          return false;
        } catch (e) {
          return String(e).includes('only frameworks');
        }
      })(),
      'frameworks without the app are refused with a plain reason',
    );
    const rich = await new StorePackages({
      storageRoot: t.dir('pc3', 'storage'),
      dataPath: t.dir('pc3', 'storage', 'data', 'set'),
      run: (_exe, args) => {
        const out = args[args.indexOf('-OutDir') + 1];
        fs.mkdirSync(out, { recursive: true });
        for (const n of ['Perplexity_1.2_x64.msixbundle', FRAMEWORK, VCLIBS_X86, VCLIBS_ARM])
          fs.writeFileSync(path.join(out, n), n);
        return Promise.resolve({
          status: 0,
          stdout: JSON.stringify({
            ok: true,
            message: 'ok',
            files: ['Perplexity_1.2_x64.msixbundle', FRAMEWORK, VCLIBS_X86, VCLIBS_ARM],
            dependencies: [FRAMEWORK, VCLIBS_X86, VCLIBS_ARM],
          }),
          stderr: '',
        });
      },
    }).fetch(app);
    t.check(
      rich.files.map((f) => f.role).join() === 'main,dependency' &&
        rich.files.every((f) => storePackageFitsX64(f.name)),
      'a fetch keeps the app and only the x64 framework, with the roles the script reported',
    );

    t.section('a sign-in for an app that is not installed says so');
    t.equal(appsNeededFor('perplexityapp'), ['perplexity-desktop'], 'the app a sign-in needs');
    t.equal(appsNeededFor('epic'), [], 'a sign-in a toolchain uses needs no app');
    const sharing = { ...DEFAULTS, accounts: { ...DEFAULTS.accounts, perplexityapp: { share: true, fromPc: false } } };
    const deliverFor = (on: UsedBy[]): ReturnType<typeof prepareServiceAccounts> =>
      prepareServiceAccounts({
        config: sharing,
        others: [],
        on: new Set<UsedBy>(on),
        storageRoot: t.dir('pc4', 'storage'),
        dataPath: t.dir('pc4', 'storage', 'data', 'set'),
        launchId: 'L-1',
        isRunning: () => false,
      });
    const missing = deliverFor([]);
    t.check(
      missing.notes.some(
        (n) => n.includes('accounts.perplexityapp.share') && n.includes('Fix: turn the app on in Apps'),
      ) && !missing.leased.length,
      'share on with the app off: a launch note names the setting and the app to turn on',
    );
    t.check(
      !deliverFor(['perplexityapp']).notes.some((n) => n.includes('is not installed')),
      'with the app on there is no such note',
    );

    t.section('the sandbox checks the kept files');
    const checked = await checkedPackage(staged);
    t.check(
      path.basename(checked.main) === MAIN && checked.dependencies.map((d) => path.basename(d)).join() === FRAMEWORK,
      'the app and its frameworks, in order',
    );
    fs.writeFileSync(path.join(staged, FRAMEWORK), 'tampered');
    t.check(
      (await t.thrownMessage(() => checkedPackage(staged))).includes('missing or changed'),
      'a changed file stops the install',
    );
    t.check(
      (await t.thrownMessage(() => checkedPackage(t.dir('nothing')))).includes('did not hand over its package'),
      'no package says so',
    );

    t.section('the shortcut');
    const args = perplexityAppShortcutArgs(
      'C:\\AgentLaunch\\sandbox\\scripts\\start-store-app.ps1',
      'C:\\Users\\X\\profile',
    );
    t.check(
      args.includes('-File "C:\\AgentLaunch\\sandbox\\scripts\\start-store-app.ps1"') &&
        args.includes('-PackageName PerplexityAI.PerplexityApp') &&
        args.includes('-UserDataDir "C:\\Users\\X\\profile"') &&
        args.includes('-Port 0') &&
        args.includes('-WindowStyle Hidden'),
      'a hidden PowerShell start with the package, its own profile and a free DevTools port',
    );
  },
};
