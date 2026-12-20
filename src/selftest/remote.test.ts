// Remote access (docs/design/remote-access.md): the access list (one-time codes, sealed token hashes, expiry,
// revocation), roles failing closed on every RPC call, web users (password hashes, the table, limits, sign-in and
// sign-out with a fake helper, bound cookies),
// device sign-in on the LAN listener (cookies, limits, what each listener accepts), the LAN address and peer rules, the
// certificate, the firewall script's checks (dry run), the server identity check, and that a repo cannot turn any of
// it on.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import WebSocket from 'ws';
import { OPERATIONS, QUERIES } from '../app/features/defs.js';
import { controlSettingAccess } from '../app/features/settings/index.js';
import { accessNeeded, allows, callerKey, fakeIO, OWNER, type Caller, type RpcHost } from '../app/kernel/index.js';
import {
  addWebUserWork,
  removeWebUserWork,
  setWebPasswordWork,
  signOutWebUserWork,
  webUsersOf,
  type WebUserStores,
} from '../app/features/access/index.js';
import { parseCli } from '../cli/args.js';
import { cliInput, definitionFor } from '../cli/operations/index.js';
import { createRpcHost } from '../app/registry.js';
import { DEFAULTS } from '../core/config/index.js';
import { sleep } from '../core/util/index.js';
import { normalizeOverrides } from '../core/local-config/overrides.js';
import type { WebRemote } from '../core/schema/web.js';
import { AuditLog } from '../host/audit/index.js';
import {
  AccessStore,
  addRuleRequest,
  applyFirewall,
  checkFirewall,
  chooseLanAddress,
  CODE_MAX_WRONG,
  deviceName,
  FIREWALL_RULE_NAME,
  isPrivateIPv4,
  lanPeerProblem,
  makeCertificate,
  networkProblem,
  normalizeCode,
  parseHelperLine,
  type PeerAnswer,
  PasswordHashSchema,
  RemoteGate,
  removeRuleRequest,
  hashPassword,
  MAX_SESSIONS_PER_USER,
  MAX_SIGN_INS_PER_ACCOUNT_MINUTE,
  SignInLimits,
  spawnRunner,
  TlsStore,
  UserStore,
  verifyPassword,
  WRONG_WINDOW_MS,
  type Interfaces,
  type RemoteAuditEntry,
  type RouteIO,
  type WindowsAccount,
  type WindowsHelper,
} from '../host/remote/index.js';
import { SecretStore } from '../host/secrets/index.js';
import { listenerProblem, webTarget } from '../cli/services/web-listener.js';
import { WebControl, WebServer, WebStore, type WebBackend } from '../host/web/index.js';
import { CSRF_HEADER, CSRF_VALUE, normalizeUserName, passwordProblem, userNameProblem } from '../shared/web/index.js';
import type { Suite } from './support/suite.js';

const TOKEN = 'b'.repeat(64);
const OWNER_SID = 'S-1-5-21-1-2-3-1001';
const BOB_SID = 'S-1-5-21-1-2-3-1002';
const MALLORY_SID = 'S-1-5-21-1-2-3-1003';
const BOB: WindowsAccount = { sid: BOB_SID, user: 'PC\\bob' };
const DAY = 86_400_000;
const SET_AT = '2026-01-01T00:00:00.000Z';

/** A Windows helper stand-in: whoever the test says is at the other end of the next connection. */
class FakeHelper implements WindowsHelper {
  current: WindowsAccount | null = null;
  /** The helper gives no answer (busy, too slow): the lookup is unavailable. */
  down = false;
  peer(): Promise<PeerAnswer> {
    if (this.down) return Promise.resolve({ kind: 'unavailable' });
    return Promise.resolve(this.current ? { kind: 'account', account: this.current } : { kind: 'none' });
  }
  onProblem(): void {}
  stop(): void {}
}

const backend: WebBackend = {
  info: () =>
    Promise.resolve({
      sandbox: 'stopped',
      owner: null,
      canUse: false,
      harnesses: [],
      defaultHarness: 'claude',
      projects: [],
    }),
  sessions: () => Promise.resolve([]),
  endpoint: () => null,
};

interface Reply {
  readonly status: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: string;
}

/** One request on its own connection (no keep-alive: the peer check is per connection). */
function send(
  port: number,
  method: string,
  url: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path: url, agent: false, headers: { Host: '127.0.0.1:' + port, ...headers } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }),
        );
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

function sameSite(port: number): Record<string, string> {
  return { Origin: 'http://127.0.0.1:' + port, [CSRF_HEADER]: CSRF_VALUE, 'Content-Type': 'application/json' };
}

function remoteSettings(over: Partial<WebRemote> = {}): WebRemote {
  return { ...structuredClone(DEFAULTS.web.remote), ...over };
}

/** A fake host: one control operation, one owner operation, one query. */
function fakeHost(): { host: RpcHost; ran: string[] } {
  const ran: string[] = [];
  const need = (id: string) =>
    id === 'test.work'
      ? ('control' as const)
      : id === 'test.admin'
        ? ('owner' as const)
        : id === 'test.read'
          ? ('view' as const)
          : undefined;
  return {
    ran,
    host: {
      kind: (id) => (id === 'test.read' ? 'query' : need(id) ? 'operation' : undefined),
      liveMs: () => undefined,
      need,
      run: async (id) => {
        ran.push(id);
        return { ok: true };
      },
    },
  };
}

/** Opens an RPC socket, sends one call, returns the first answer for it (or the close code). */
async function rpcCall(
  port: number,
  cookie: string,
  op: string,
): Promise<{ t?: string; message?: string; closed?: number }> {
  const ws = new WebSocket('ws://127.0.0.1:' + port + '/api/rpc', {
    headers: { Cookie: cookie, Origin: 'http://127.0.0.1:' + port },
  });
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ t: 'timeout' }), 4000);
    ws.on('open', () => ws.send(JSON.stringify({ t: 'call', id: 'c1', op, input: {} })));
    ws.on('message', (data: Buffer) => {
      const m = JSON.parse(data.toString()) as { t: string; error?: { message: string } };
      clearTimeout(timer);
      resolve({ t: m.t, message: m.error?.message });
      ws.close();
    });
    ws.on('unexpected-response', (_req, res) => {
      clearTimeout(timer);
      resolve({ closed: res.statusCode });
    });
    ws.on('error', () => undefined);
  });
}

/** A fake request on the LAN listener (a TLS socket from `address`). */
function lanRequest(address: string, headers: Record<string, string> = {}, method = 'POST'): http.IncomingMessage {
  return {
    method,
    headers: {
      host: '192.168.1.20:47801',
      origin: 'https://192.168.1.20:47801',
      [CSRF_HEADER]: CSRF_VALUE,
      ...headers,
    },
    socket: { encrypted: true, remoteAddress: address, localAddress: '192.168.1.20' },
  } as unknown as http.IncomingMessage;
}

interface Answered {
  status: number;
  body: unknown;
  headers: http.OutgoingHttpHeaders;
}

function routeIO(body: unknown, out: { last?: Answered }): RouteIO {
  return {
    body: () => Promise.resolve(body),
    json: (status, b, headers = {}) => (out.last = { status, body: b, headers }),
    requireSameSite: () => undefined,
  };
}

const IFACES: Interfaces = {
  'Wi-Fi': [
    { address: '192.168.1.20', netmask: '255.255.255.0', family: 'IPv4', mac: '', internal: false, cidr: null },
  ],
  'vEthernet (Default Switch)': [
    { address: '172.30.80.1', netmask: '255.255.240.0', family: 'IPv4', mac: '', internal: false, cidr: null },
  ],
  Ethernet: [{ address: '8.8.4.4', netmask: '255.255.255.0', family: 'IPv4', mac: '', internal: false, cidr: null }],
} as unknown as Interfaces;

export const remoteSuite: Suite = {
  name: 'remote',
  lane: 'timing', // real timers around the firewall and certificate steps
  title: 'remote access: codes, devices, web users, roles, LAN rules, certificate, firewall checks',
  run: async (t) => {
    t.section('defaults and repo files');
    const r = DEFAULTS.web.remote;
    t.check(
      !r.windowsSignIn && r.users.length === 0 && !r.lan.enabled && r.rememberDays === 30 && r.lan.address === '',
      'everything remote is off by default (loopback and the token only, as before)',
    );
    const repo = t.dir('repo');
    t.check(
      (await t.thrownMessage(() => normalizeOverrides({ web: { remote: { lan: { enabled: true } } } }, repo, 'x'))) !==
        '' && (await t.thrownMessage(() => normalizeOverrides({ web: { enabled: true } }, repo, 'x'))) !== '',
      "a repo's .sandbox-config.json cannot turn on the web UI, LAN mode or Windows sign-in",
    );

    t.section('the access list: one-time codes and sealed hashes');
    let clock = Date.parse('2026-10-01T00:00:00Z');
    const dir = t.dir('web');
    const store = new AccessStore(dir, SecretStore.memory(), { now: () => clock });
    t.check(
      !store.codePending() && store.redeem('ABCD-EFGH', 'x', '192.168.1.5', 30).ok === false,
      'no code: nothing to redeem',
    );
    const { code } = store.newDeviceCode('control');
    t.check(/^[0-9A-HJKMNP-TV-Z]{8}$/.test(code), 'a code is 8 characters people can read and type');
    t.check(
      normalizeCode(code.slice(0, 4).toLowerCase() + '-' + code.slice(4)) === code,
      'lower case and a dash are fine',
    );
    t.check(
      normalizeCode('O0IL1234') === '00111234' && normalizeCode('ABC') === null && normalizeCode(42) === null,
      'O, I and L read as 0 and 1; junk is no code',
    );
    const fileText = fs.readFileSync(path.join(dir, 'access.json'), 'utf8');
    t.check(
      !fileText.includes(code) && /"sealed": "mem1:/.test(fileText),
      'only a sealed list is written; the code itself is not in it',
    );
    const wrong = store.redeem('ZZZZ-ZZZZ', 'Phone', '192.168.1.5', 30);
    t.check(!wrong.ok && wrong.reason === 'wrong' && store.codePending(), 'a wrong code is refused and the code stays');
    const paired = store.redeem(code, 'Phone', '192.168.1.5', 30);
    t.check(
      paired.ok && paired.device.role === 'control',
      'the right code gives a device credential with the chosen role',
    );
    const credential = paired.ok ? paired.credential : '';
    t.check(!store.codePending() && !store.redeem(code, 'Again', '192.168.1.6', 30).ok, 'a code works once');
    const token = credential.split('.')[1] ?? '';
    const sealed = SecretStore.memory().openJson(
      JSON.parse(fs.readFileSync(path.join(dir, 'access.json'), 'utf8')).sealed,
    ) as {
      devices: { tokenHash: string }[];
    };
    t.check(
      !JSON.stringify(sealed).includes(token) &&
        sealed.devices[0]?.tokenHash === crypto.createHash('sha256').update(token).digest('hex'),
      'only the SHA-256 of the device token is kept',
    );
    t.check(store.device(credential)?.name === 'Phone', 'the credential finds its device');
    t.check(
      store.device(credential.replace(/.$/, (c) => (c === '0' ? '1' : '0'))) === null && store.device('junk') === null,
      'a changed or malformed credential finds nothing',
    );
    store.newDeviceCode('view');
    clock += 6 * 60_000;
    const late = store.redeem('ABCD-EFGH', 'x', '192.168.1.5', 30);
    t.check(!late.ok && !store.codePending(), 'a code runs out after 5 minutes');
    const second = store.newDeviceCode('view');
    for (let i = 0; i < CODE_MAX_WRONG; i++) store.redeem('ZZZZ-ZZZY', 'x', '192.168.1.' + i, 30);
    t.check(
      !store.codePending() && store.read().codeVoided && !store.redeem(second.code, 'x', '192.168.1.9', 30).ok,
      'a code is void after ' + CODE_MAX_WRONG + ' wrong tries, and the PC is told',
    );
    clock += 31 * DAY;
    t.check(store.device(credential) === null, 'a device is signed out after rememberDays (fixed, not renewed by use)');
    const c2 = store.newDeviceCode('view');
    const d2 = store.redeem(c2.code, 'Tablet', '192.168.1.7', 30);
    const cred2 = d2.ok ? d2.credential : '';
    t.check(d2.ok && store.revoke(d2.device.id) && store.device(cred2) === null, 'revoking a device ends it');
    const c3 = store.newDeviceCode('view');
    const d3 = store.redeem(c3.code, 'Laptop', '192.168.1.8', 30);
    const sess = store.issueSession('0123456789abcdef', 30, undefined, SET_AT);
    store.newDeviceCode('view');
    store.revokeAll();
    t.check(
      d3.ok &&
        store.device(d3.credential) === null &&
        store.session(sess) === null &&
        !store.codePending() &&
        store.read().epoch === 1,
      'revoke all ends every device and web user sign-in, voids the pending code and moves the epoch',
    );
    const foreign = new AccessStore(dir, SecretStore.dpapi());
    t.check(foreign.read().devices.length === 0, 'a list sealed by another box lets nobody in');

    t.section('roles fail closed');
    t.check(
      accessNeeded({ kind: 'query' }, {}) === 'owner' && accessNeeded({ kind: 'operation' }, {}) === 'owner',
      'without a word: a query and an operation need owner',
    );
    t.equal(
      QUERIES.filter((d) => accessNeeded(d, {}) === 'view')
        .map((d) => d.id)
        .sort(),
      ['apps.list', 'engine.status', 'sandbox.status', 'sessions.list', 'updates.status'],
      'a view-only caller reads only the status pages: not accounts, the GitHub login, the activity log or PC paths',
    );
    t.check(
      ['accounts.list', 'github.status', 'audit.list', 'data.show', 'projects.list', 'logs.list'].every(
        (id) =>
          QUERIES.find((d) => d.id === id) &&
          accessNeeded(
            QUERIES.find((d) => d.id === id)!,
            {},
          ) === 'owner',
      ),
      "accounts, GitHub, the activity log, data and project paths and logs are the owner's",
    );
    t.check(
      callerKey(OWNER) === 'owner' &&
        callerKey({ kind: 'windows', user: 'Bob', role: 'view' }) ===
          callerKey({ kind: 'windows', user: 'bob', role: 'control' }) &&
        callerKey({ kind: 'user', id: 'a', name: 'bob', role: 'view' }) ===
          callerKey({ kind: 'user', id: 'a', name: 'bob', role: 'control' }) &&
        callerKey({ kind: 'user', id: 'a', name: 'bob', role: 'view' }) !==
          callerKey({ kind: 'user', id: 'b', name: 'bob', role: 'view' }) &&
        callerKey({ kind: 'device', id: 'a', name: 'x', role: 'view' }) !==
          callerKey({ kind: 'device', id: 'b', name: 'x', role: 'view' }) &&
        callerKey(OWNER) !== callerKey({ kind: 'windows', user: 'owner', role: 'view' }),
      'sockets are counted per person or device, never shared with the owner',
    );
    const control = OPERATIONS.filter((d) => accessNeeded(d, {}) === 'control')
      .map((d) => d.id)
      .sort();
    t.equal(
      control.join(),
      [
        'agents.start',
        'apps.request',
        'health.check',
        'sandbox.hideWindow',
        'sandbox.showWindow',
        'sandbox.stop',
        'sessions.close',
        'sessions.restart',
      ].join(),
      'only an explicit short list of operations is open to control',
    );
    t.check(
      OPERATIONS.filter((d) => d.id.startsWith('access.')).every((d) => accessNeeded(d, {}) === 'owner') &&
        QUERIES.filter((d) => d.id === 'access.status' || d.id === 'files.browse').every(
          (d) => accessNeeded(d, {}) === 'owner',
        ),
      "remote access, its list and the folder picker are the owner's",
    );
    t.check(
      controlSettingAccess({ key: 'attach.auto' }) === 'control' &&
        [
          'web.remote.lan.enabled',
          'web.enabled',
          'mappings',
          'secrets.strip',
          'network.blockPrivateRanges',
          'audit.enabled',
          'sharing.otherUsers',
          'storage.root',
          'harnesses.claude.environment',
          'attach',
        ].every((key) => controlSettingAccess({ key }) === 'owner') &&
        controlSettingAccess({ key: 'attach.auto', scope: 'project' }) === 'owner',
      'control may change only harmless settings in the user file; never web.*, folders, secrets, network, audit or sharing',
    );
    const viewer: Caller = { kind: 'device', id: 'x', name: 'x', role: 'view' };
    const controller: Caller = { kind: 'windows', user: 'bob', role: 'control' };
    t.check(
      allows(OWNER, 'owner') &&
        !allows(controller, 'owner') &&
        allows(controller, 'control') &&
        !allows(viewer, 'control') &&
        allows(viewer, 'view'),
      'owner > control > view',
    );
    const realHost = createRpcHost({} as never);
    t.check(
      realHost.need('settings.set', { key: 'web.remote.users' }) === 'owner' &&
        realHost.need('sandbox.status', {}) === 'view' &&
        realHost.need('accounts.list', {}) === 'owner',
      'the RPC host says what each call needs',
    );
    t.equal(
      await t.thrownMessage(() =>
        realHost.run('settings.set', { key: 'web.remote.users', value: [] }, undefined as never, controller),
      ),
      'Only the owner of this PC can do that, at the PC.',
      'createRpcHost refuses a call the role does not reach, before it runs',
    );

    t.section('web users: password hashes');
    const h = await hashPassword('correct horse 1');
    t.check(
      h.algo === 'scrypt' &&
        h.n === 32768 &&
        h.r === 8 &&
        h.p === 1 &&
        Buffer.from(h.salt, 'base64').length === 16 &&
        Buffer.from(h.hash, 'base64').length === 32 &&
        PasswordHashSchema.safeParse(h).success,
      'a hash is scrypt N=2^15, r=8, p=1 with a 16-byte salt and a 32-byte key',
    );
    const h2 = await hashPassword('correct horse 1');
    t.check(h2.salt !== h.salt && h2.hash !== h.hash, 'every hash has its own salt');
    t.check(
      (await verifyPassword('correct horse 1', h)) &&
        !(await verifyPassword('correct horse 2', h)) &&
        !(await verifyPassword('', h)),
      'the right password matches, others do not',
    );
    t.check(
      await verifyPassword('caf\u00e9-pass1', await hashPassword('cafe\u0301-pass1')),
      'passwords are compared after NFC normalisation',
    );
    t.check(
      !PasswordHashSchema.safeParse({ ...h, n: 3 }).success &&
        !PasswordHashSchema.safeParse({ ...h, n: 2 ** 21 }).success &&
        !PasswordHashSchema.safeParse({ ...h, r: 64 }).success &&
        !(await verifyPassword('correct horse 1', { ...h, n: 2 ** 21 })),
      'a stored hash cannot ask for too much memory',
    );
    t.check(
      passwordProblem('short', 'bob') === 'At least 8 characters.' &&
        passwordProblem('x'.repeat(257), 'bob') === 'At most 256 characters.' &&
        passwordProblem('Bobbybob1', 'bobbybob1') === 'Not the same as the name.' &&
        passwordProblem('long enough', 'bob') === null,
      'password rules: length, and not the name',
    );
    t.check(
      (userNameProblem('owner') ?? '').includes('kept for the system') &&
        userNameProblem('bad name') !== null &&
        userNameProblem('-x') !== null &&
        userNameProblem('sam.lee_1') === null &&
        normalizeUserName('  Bob ') === 'bob',
      'name rules: letters, digits, dots, dashes; reserved names refused',
    );

    t.section('web users: the table');
    const usersDir = t.dir('users');
    const table = new UserStore(usersDir, SecretStore.memory());
    const bob0 = table.add('Bob', 'view', h);
    t.check(
      bob0.name === 'bob' && table.find('BOB')?.id === bob0.id && table.find('a b') === null,
      'names are kept lower case; find never throws',
    );
    t.includes(
      await t.thrownMessage(() => table.add('bob', 'view', h)),
      'There is already a web user called bob.',
      'a name is added once',
    );
    t.check((await t.thrownMessage(() => table.add('owner', 'view', h))) !== '', 'a reserved name is refused');
    const sealedFile = fs.readFileSync(path.join(usersDir, 'users.json'), 'utf8');
    t.check(
      !sealedFile.includes('bob') &&
        !sealedFile.includes(h.hash) &&
        SecretStore.isSealed((JSON.parse(sealedFile) as { sealed: unknown }).sealed),
      'the table is sealed: no names or hashes in the file',
    );
    const table2 = new UserStore(usersDir, SecretStore.memory());
    t.check(table2.find('bob') !== null, 'a second store on the same folder sees the table');
    await sleep(30);
    table2.setPassword('bob', h2);
    t.check(
      table.find('bob')?.password.salt === h2.salt,
      'a new password is seen by the other store (re-read by stamp)',
    );
    table.remove('bob');
    t.check(
      table.list().length === 0 &&
        (await t.thrownMessage(() => table.setPassword('nobody', h))).startsWith('There is no web user called nobody.'),
      'a user is removed; an unknown name is refused',
    );
    fs.writeFileSync(path.join(usersDir, 'users.json'), '{"version":1,"sealed":"mem1:bm9wZQ=="}');
    t.check(new UserStore(usersDir, SecretStore.memory()).list().length === 0, 'a damaged table lets nobody in');

    t.section('web users: limits');
    let lclock = 10_000;
    const lim = new SignInLimits(() => lclock);
    for (let i = 0; i < 4; i++) {
      lim.blocked('bob');
      lim.failed('bob');
    }
    const fifthOk = lim.blocked('bob') === null;
    lim.failed('bob');
    t.check(
      fifthOk && (lim.blocked('bob')?.text ?? '').startsWith('Too many wrong passwords for bob.'),
      '5 wrong passwords lock the name',
    );
    t.check(lim.blocked('kim') === null, 'another name is not locked');
    lclock += 1000;
    t.check(lim.blocked('bob', lclock) === null, 'a new password unlocks it');
    lclock += WRONG_WINDOW_MS + 1;
    t.check(lim.blocked('bob') === null, 'the lock ends after 15 minutes');
    const lim2 = new SignInLimits(() => lclock);
    for (let i = 0; i < 4; i++) lim2.failed('amy');
    lim2.succeeded('amy');
    for (let i = 0; i < 4; i++) lim2.failed('amy');
    t.check(lim2.blocked('amy') === null, 'a right password clears the wrong ones');
    const lim3 = new SignInLimits(() => lclock);
    let allowed = 0;
    for (let i = 0; i < 60; i++) if (lim3.blocked('n' + i) === null) allowed++;
    const thirtyFirst = lim3.blocked('n31');
    lclock += 60_001;
    t.check(
      allowed === 60 &&
        (thirtyFirst?.text ?? '').includes('Too many sign-ins on this PC') &&
        lim3.blocked('n32') === null,
      '60 sign-ins a minute for the whole server, then it waits',
    );

    // Another Windows account cannot lock a web user out: the tries are counted per name and account.
    const lim4 = new SignInLimits(() => lclock);
    for (let i = 0; i < 5; i++) {
      lim4.blocked('bob', 0, MALLORY_SID);
      lim4.failed('bob', MALLORY_SID);
    }
    t.check(
      lim4.blocked('bob', 0, MALLORY_SID) !== null && lim4.blocked('bob', 0, BOB_SID) === null,
      'five wrong passwords from one account lock only that account, not the web user',
    );
    const lim5 = new SignInLimits(() => lclock);
    let fromOne = 0;
    for (let i = 0; i < 12; i++) if (lim5.blocked('n' + i, 0, MALLORY_SID) === null) fromOne++;
    t.check(
      fromOne === MAX_SIGN_INS_PER_ACCOUNT_MINUTE && lim5.blocked('x', 0, BOB_SID) === null,
      'one account has its own sign-ins a minute: it cannot use up the whole server',
    );

    t.section('web users: one user cannot push the others out, a lock keeps writers from undoing each other');
    const capStore = new AccessStore(t.dir('web-cap'), SecretStore.memory());
    const uA = 'a'.repeat(16);
    const uB = 'b'.repeat(16);
    const bSession = capStore.issueSession(uB, 30, undefined, SET_AT);
    for (let i = 0; i < 25; i++) capStore.issueSession(uA, 30, undefined, SET_AT);
    t.check(
      capStore.liveSessionsOf(uA).length === MAX_SESSIONS_PER_USER && capStore.session(bSession) !== null,
      'a user keeps their newest sign-ins only; another user keeps theirs',
    );
    const raceDir = t.dir('web-race');
    const victim = new AccessStore(raceDir, SecretStore.memory());
    const victimSession = victim.issueSession('c'.repeat(16), 30, undefined, SET_AT);
    const victimId = victimSession.split('.')[0];
    const script = path.join(t.dir('web-race-script'), 'writer.mjs');
    const distFile = (rel: string): string => pathToFileURL(fileURLToPath(new URL(rel, import.meta.url))).href;
    fs.writeFileSync(
      script,
      [
        'const [access, secrets, dir, user, count, revoke] = process.argv.slice(2);',
        'const { AccessStore } = await import(access);',
        'const { SecretStore } = await import(secrets);',
        'const box = SecretStore.memory();',
        "// Every write takes a while: without the lock, two writers lose each other's changes.",
        'const slow = Object.create(box);',
        'slow.sealJson = (value) => {',
        '  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);',
        '  return box.sealJson(value);',
        '};',
        'const store = new AccessStore(dir, slow);',
        'if (revoke) store.revoke(revoke);',
        "for (let i = 0; i < Number(count); i++) store.issueSession(user, 30, undefined, '" + SET_AT + "');",
      ].join('\n'),
    );
    const runWriter = (user: string, revoke: string): Promise<number | null> =>
      new Promise((resolve) => {
        const child = spawn(
          process.execPath,
          [
            script,
            distFile('../host/remote/access-store.js'),
            distFile('../host/secrets/index.js'),
            raceDir,
            user,
            '6',
            revoke,
          ],
          { stdio: 'ignore' },
        );
        child.on('exit', (code) => resolve(code));
        child.on('error', () => resolve(null));
      });
    const exits = await Promise.all([runWriter('a'.repeat(16), ''), runWriter('b'.repeat(16), victimId)]);
    const after = new AccessStore(raceDir, SecretStore.memory());
    t.check(
      exits[0] === 0 &&
        exits[1] === 0 &&
        after.session(victimSession) === null &&
        after.liveSessionsOf('a'.repeat(16)).length === 6 &&
        after.liveSessionsOf('b'.repeat(16)).length === 6 &&
        !fs.existsSync(path.join(raceDir, 'access.lock')),
      'two processes writing at once: a revoke is not undone and no sign-in is lost; the lock is gone afterwards',
    );
    const usersRaceDir = t.dir('users-race');
    const usersScript = path.join(t.dir('users-race-script'), 'adder.mjs');
    fs.writeFileSync(
      usersScript,
      [
        'const [users, secrets, passwords, dir, prefix] = process.argv.slice(2);',
        'const { UserStore } = await import(users);',
        'const { SecretStore } = await import(secrets);',
        'const { hashPassword } = await import(passwords);',
        'const box = SecretStore.memory();',
        'const slow = Object.create(box);',
        'slow.sealJson = (value) => {',
        '  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);',
        '  return box.sealJson(value);',
        '};',
        'const store = new UserStore(dir, slow);',
        'const hash = await hashPassword("a password");',
        'for (let i = 0; i < 4; i++) store.add(prefix + i, "view", hash);',
      ].join('\n'),
    );
    const runAdder = (prefix: string): Promise<number | null> =>
      new Promise((resolve) => {
        const child = spawn(
          process.execPath,
          [
            usersScript,
            distFile('../host/remote/users-store.js'),
            distFile('../host/secrets/index.js'),
            distFile('../host/remote/password.js'),
            usersRaceDir,
            prefix,
          ],
          { stdio: 'ignore' },
        );
        child.on('exit', (code) => resolve(code));
        child.on('error', () => resolve(null));
      });
    const addExits = await Promise.all([runAdder('amy'), runAdder('ben')]);
    t.check(
      addExits[0] === 0 && addExits[1] === 0 && new UserStore(usersRaceDir, SecretStore.memory()).list().length === 8,
      'two `sandbox web user-add` at once: both users are in the table',
    );
    const staleDir = t.dir('web-stale-lock');
    fs.writeFileSync(path.join(staleDir, 'access.lock'), JSON.stringify({ pid: 999999, at: Date.now() }));
    const staleStore = new AccessStore(staleDir, SecretStore.memory());
    staleStore.setNetwork('Home');
    t.check(
      staleStore.read().network === 'Home' && !fs.existsSync(path.join(staleDir, 'access.lock')),
      'a lock left by a process that is gone is taken over',
    );

    t.section('web users: the web UI stays up while web users exist; a password change beats a sign-in in flight');
    let rclock = Date.now();
    const raceUsers = new UserStore(t.dir('users-inflight'), SecretStore.memory(), { now: () => rclock });
    const raeOld = await hashPassword('rae-old-password');
    raceUsers.add('rae', 'view', raeOld);
    const raeNew = await hashPassword('rae-new-password');
    let changeNow = false;
    const racing = new Proxy(raceUsers, {
      get(target, prop) {
        if (prop === 'byId')
          return (id: string) => {
            if (changeNow) {
              changeNow = false;
              rclock += 5000;
              target.setPassword('rae', raeNew);
            }
            return target.byId(id);
          };
        const value = Reflect.get(target, prop) as unknown;
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    const raceAccess = new AccessStore(t.dir('web-inflight'), SecretStore.memory(), { now: () => rclock });
    const raceAudit: RemoteAuditEntry[] = [];
    const raceGate = new RemoteGate({
      store: raceAccess,
      users: racing,
      settings: () => remoteSettings(),
      ownerSid: OWNER_SID,
      helper: null,
      audit: (e) => raceAudit.push(e),
      now: () => rclock,
    });
    const loopbackReq = (): http.IncomingMessage =>
      ({
        method: 'POST',
        headers: {},
        socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' },
      }) as unknown as http.IncomingMessage;
    const raceOut: { last?: Answered } = {};
    changeNow = true;
    await raceGate.route(
      loopbackReq(),
      '/api/login/user',
      routeIO({ name: 'rae', password: 'rae-old-password' }, raceOut),
    );
    t.check(
      raceOut.last?.status === 401 &&
        raceAccess.read().sessions.length === 0 &&
        raceAudit.some((a) => a.what === 'sign in (the password changed)'),
      'a sign-in that used the old password finishes after the owner set a new one: it gets no session',
    );
    rclock += 5000;
    await raceGate.route(
      loopbackReq(),
      '/api/login/user',
      routeIO({ name: 'rae', password: 'rae-new-password' }, raceOut),
    );
    const raeCookie = String((raceOut.last?.headers['Set-Cookie'] as string | undefined) ?? '').split(';')[0];
    const raeSession = raceAccess.session(raeCookie.split('=')[1]);
    const withCookie = (cookie: string): http.IncomingMessage =>
      ({ ...loopbackReq(), headers: { cookie } }) as unknown as http.IncomingMessage;
    t.check(
      raceOut.last?.status === 200 &&
        raeSession?.passwordSetAt === raceUsers.find('rae')?.passwordSetAt &&
        (await raceGate.caller(withCookie(raeCookie), false))?.kind === 'user',
      'the new password signs in, and the session is tied to it',
    );
    rclock += 5000;
    raceUsers.setPassword('rae', raeOld);
    t.check(
      (await raceGate.caller(withCookie(raeCookie), false)) === null,
      'a sign-in made before a new password stops working (even one written after the old sign-outs)',
    );
    t.check(
      raceGate.keepsServer() &&
        new RemoteGate({
          store: raceAccess,
          users: new UserStore(t.dir('users-none'), SecretStore.memory()),
          settings: () => remoteSettings(),
          ownerSid: OWNER_SID,
          helper: null,
          audit: () => undefined,
        }).keepsServer() === false,
      'the gate keeps the web UI running while a web user exists, and not when there is none and LAN is off',
    );
    raceUsers.remove('rae');
    t.check(!raceGate.keepsServer(), '...and it lets it end again once the last web user is removed (LAN off)');

    t.section("sandbox remote only sends a password to the owner's web UI");
    const alice: WindowsAccount = { sid: OWNER_SID, user: 'PC\\alice' };
    t.check(
      listenerProblem(alice, OWNER_SID) === null &&
        listenerProblem(alice, OWNER_SID.toLowerCase()) === null &&
        listenerProblem({ sid: MALLORY_SID, user: 'PC\\mallory' }, OWNER_SID)?.includes('PC\\mallory') === true &&
        listenerProblem(null, OWNER_SID) !== null &&
        listenerProblem(alice, null) !== null,
      "only the owner's account may hold the port; unknown owner or unknown account is refused",
    );
    const record = {
      user: 'PC\\alice',
      sid: OWNER_SID,
      windowsSession: 2,
      dataPath: 'C:\\data',
      shared: true,
      webPort: 47900,
      startedAt: '2026-01-01T00:00:00Z',
      version: '1',
      projects: [],
    };
    const target = webTarget({ kind: 'other', user: 'PC\\alice', shared: true, record }, 47800, () => BOB_SID);
    const ownTarget = webTarget({ kind: 'mine' }, 47800, () => BOB_SID);
    const nobody = webTarget({ kind: 'none' }, 47800, () => BOB_SID);
    t.check(
      target.port === 47900 &&
        target.ownerSid === OWNER_SID &&
        ownTarget.port === 47800 &&
        ownTarget.ownerSid === BOB_SID &&
        nobody.ownerSid === null,
      "the port and owner come from the owner's record, not from the caller's own settings",
    );

    t.section('devices on the LAN listener (routes on a fake TLS request)');
    const helper = new FakeHelper();
    let wclock = Date.now();
    const tick = (ms = 2000): void => {
      wclock += ms;
    };
    const audit: RemoteAuditEntry[] = [];
    const users = new UserStore(t.dir('users2'), SecretStore.memory(), { now: () => wclock });
    users.add('bob', 'view', await hashPassword('password-one'));
    users.add('kim', 'control', await hashPassword('kim-password'));
    const wstore = new AccessStore(t.dir('web2'), SecretStore.memory(), { now: () => wclock });
    const gate = new RemoteGate({
      store: wstore,
      users,
      limits: new SignInLimits(() => wclock),
      settings: () => remoteSettings(),
      ownerSid: OWNER_SID,
      helper,
      audit: (e) => audit.push(e),
      now: () => wclock,
    });
    const { host, ran } = fakeHost();
    const server = new WebServer({ port: 0, token: TOKEN, backend, staticRoot: t.dir('static'), rpc: host, gate });
    await server.start();
    try {
      const port = server.port;
      const loginAs = (name: string, password: string, headers = sameSite(port)): Promise<Reply> =>
        send(port, 'POST', '/api/login/user', headers, JSON.stringify({ name, password }));
      const cookieOf = (r: Reply): string => String((r.headers['set-cookie'] ?? [])[0] ?? '').split(';')[0];
      const errorOf = (r: Reply): string => (JSON.parse(r.body) as { error?: string }).error ?? '';
      helper.current = BOB;
      t.check(
        (await loginAs('bob', 'password-one', { 'Content-Type': 'application/json' })).status === 403 &&
          (await loginAs('bob', 'password-one', { ...sameSite(port), Origin: 'http://evil' })).status === 403,
        'sign-in needs the CSRF header and our Origin',
      );
      tick();
      const wrong = await loginAs('bob', 'password-two');
      const unknown = await loginAs('nobody', 'password-two');
      t.check(
        wrong.status === 401 &&
          unknown.status === 401 &&
          errorOf(wrong) === 'Wrong name or password.' &&
          errorOf(unknown) === 'Wrong name or password.',
        'a wrong password and an unknown name get the same answer',
      );
      tick();
      const good = await loginAs('bob', 'password-one');
      const setCookie = (good.headers['set-cookie'] ?? [])[0] ?? '';
      t.check(
        good.status === 200 &&
          JSON.stringify(JSON.parse(good.body)) ===
            JSON.stringify({ ok: true, id: users.find('bob')?.id, name: 'bob', role: 'view' }) &&
          /^sbxuser=[0-9a-f]{16}\.[0-9a-f]{64};/.test(setCookie),
        'Bob signs in with his name and password',
      );
      t.check(
        /HttpOnly/.test(setCookie) &&
          /SameSite=Strict/.test(setCookie) &&
          /Max-Age=2592000/.test(setCookie) &&
          !/Secure/.test(setCookie),
        'his cookie: HttpOnly, SameSite=Strict, remembered 30 days (no Secure on plain loopback)',
      );
      const cookie = setCookie.split(';')[0];
      const me = JSON.parse((await send(port, 'GET', '/api/me', { Cookie: cookie })).body) as Record<string, unknown>;
      t.check(
        me.kind === 'user' && me.who === 'web user bob' && me.name === 'bob' && me.access === 'view',
        '/api/me says who he is and that he may view',
      );
      t.check(
        !JSON.stringify(wstore.read()).includes(cookie.split('.')[1]) && wstore.read().sessions.at(-1)?.sid === BOB_SID,
        'only the token hash is kept, with the Windows account that signed in',
      );
      helper.current = { sid: MALLORY_SID, user: 'PC\\mallory' };
      t.check(
        (await send(port, 'GET', '/api/me', { Cookie: cookie })).status === 401,
        "Bob's cookie is refused from another Windows account's connection",
      );
      helper.current = BOB;
      const read = await rpcCall(port, cookie, 'test.read');
      const work = await rpcCall(port, cookie, 'test.work');
      const admin = await rpcCall(port, cookie, 'test.admin');
      t.check(read.t === 'result', 'view: a query runs');
      t.check(
        work.t === 'error' && work.message === 'Your access is view only.' && admin.t === 'error',
        'view: operations are refused',
      );
      t.check(!ran.includes('test.work') && !ran.includes('test.admin'), 'a refused call never reaches the host');
      t.check(
        audit.some((a) => a.what === 'test.work' && a.outcome === 'refused' && a.who.includes('bob')),
        'refusals are written to the audit log with who did it',
      );
      t.check(
        (await send(port, 'POST', '/api/stop', { ...sameSite(port), Cookie: cookie }, '{}')).status === 403,
        'only the owner stops the web UI',
      );
      tick();
      const kim = await loginAs('kim', 'kim-password');
      const kimCookie = cookieOf(kim);
      const kimWork = await rpcCall(port, kimCookie, 'test.work');
      const kimAdmin = await rpcCall(port, kimCookie, 'test.admin');
      t.check(
        kim.status === 200 && kimWork.t === 'result' && kimAdmin.t === 'error',
        'control: control operations run, owner operations do not',
      );
      t.check(
        audit.some((a) => a.what === 'test.work' && a.outcome === 'ok' && a.who === 'web user kim') &&
          audit.some((a) => a.what === 'sign in' && a.outcome === 'ok' && a.who === 'web user bob'),
        'sign-ins and what a web user did are in the audit log',
      );

      // The page limit counts per person: Bob's tabs never push the owner's page out.
      const wsUrl = 'ws://127.0.0.1:' + port + '/api/rpc';
      const wsOrigin = 'http://127.0.0.1:' + port;
      helper.current = { sid: OWNER_SID, user: 'PC\\alice' };
      const ownerIn = await send(port, 'POST', '/api/login', sameSite(port), JSON.stringify({ token: TOKEN }));
      const ownerPage = new WebSocket(wsUrl, {
        headers: { Cookie: String((ownerIn.headers['set-cookie'] ?? [])[0] ?? '').split(';')[0], Origin: wsOrigin },
      });
      let ownerClosed: number | null = null;
      ownerPage.on('close', (c: number) => (ownerClosed = c));
      ownerPage.on('error', () => undefined);
      await t.waitFor(() => ownerPage.readyState === WebSocket.OPEN, 3000);
      helper.current = BOB;
      const bobPages: { ws: WebSocket; closed: number | null }[] = [];
      for (let i = 0; i < 10; i++) {
        const page = {
          ws: new WebSocket(wsUrl, { headers: { Cookie: cookie, Origin: wsOrigin } }),
          closed: null as number | null,
        };
        page.ws.on('close', (c: number) => (page.closed = c));
        page.ws.on('error', () => undefined);
        bobPages.push(page);
        await t.waitFor(() => page.ws.readyState === WebSocket.OPEN || page.closed !== null, 3000);
      }
      await t.waitFor(() => bobPages.some((p) => p.closed === 4000), 3000);
      t.check(
        ownerClosed === null && ownerPage.readyState === WebSocket.OPEN && bobPages.slice(-1)[0].closed === null,
        "Bob's own oldest page is closed at the limit; the owner's page and his newest stay",
      );
      for (const p of bobPages) p.ws.close();
      ownerPage.close();
      // Five wrong passwords lock the name; the owner's token login is a separate counter.
      for (let i = 0; i < 5; i++) {
        tick();
        await loginAs('bob', 'wrong-' + i);
      }
      tick();
      const locked = await loginAs('bob', 'password-one');
      t.check(
        locked.status === 429 &&
          errorOf(locked).startsWith('Too many wrong passwords for bob.') &&
          audit.some((a) => a.what === 'sign in (locked after 5 wrong passwords)'),
        '5 wrong passwords lock the name, even for the right password; the lock is in the audit log',
      );
      helper.current = { sid: OWNER_SID, user: 'PC\\alice' };
      t.check(
        (await send(port, 'POST', '/api/login', sameSite(port), JSON.stringify({ token: TOKEN }))).status === 200,
        'the lock does not touch the owner: the token login still works',
      );
      helper.current = BOB;
      tick();
      users.setPassword('bob', await hashPassword('password-two'));
      tick();
      const reset = await loginAs('bob', 'password-two');
      t.check(
        reset.status === 200 && (await send(port, 'GET', '/api/me', { Cookie: cookie })).status === 401,
        'a new password unlocks the name and ends the old sign-ins',
      );
      const newCookie = cookieOf(reset);

      helper.current = null;
      tick();
      const unchecked = await loginAs('kim', 'kim-password');
      t.check(
        unchecked.status === 403 && audit.some((a) => a.what === 'sign in (could not check the connection)'),
        'with the helper running but unable to tell who connects, sign-in is refused',
      );
      helper.current = BOB;

      // An open socket ends with the access.
      const ws = new WebSocket('ws://127.0.0.1:' + port + '/api/rpc', {
        headers: { Cookie: newCookie, Origin: 'http://127.0.0.1:' + port },
      });
      let closedWith = 0;
      ws.on('close', (c: number) => (closedWith = c));
      ws.on('error', () => undefined);
      await t.waitFor(() => ws.readyState === WebSocket.OPEN, 3000);
      users.remove('bob');
      await gate.recheck();
      await t.waitFor(() => closedWith !== 0, 3000);
      t.check(closedWith === 4001, 'removing a web user closes their open pages');
      t.check(
        (await send(port, 'GET', '/api/me', { Cookie: newCookie })).status === 401,
        '...and their cookie no longer works',
      );

      const out2 = await send(port, 'POST', '/api/logout', { ...sameSite(port), Cookie: kimCookie }, '{}');
      const gone = String((out2.headers['set-cookie'] ?? [])[0] ?? '');
      t.check(
        out2.status === 200 &&
          gone.includes('sbxuser=;') &&
          gone.includes('Max-Age=0') &&
          (await send(port, 'GET', '/api/me', { Cookie: kimCookie })).status === 401 &&
          audit.some((a) => a.what === 'sign out' && a.who === 'web user kim'),
        'sign out ends the session and the cookie',
      );

      for (let i = 0; i < 8; i++)
        await send(port, 'POST', '/api/login', sameSite(port), JSON.stringify({ token: 'wrong' }));
      helper.current = { sid: MALLORY_SID, user: 'PC\\mallory' };
      const mallory = await send(port, 'POST', '/api/login', sameSite(port), JSON.stringify({ token: TOKEN }));
      helper.current = { sid: OWNER_SID, user: 'PC\\alice' };
      const ownerOk = await send(port, 'POST', '/api/login', sameSite(port), JSON.stringify({ token: TOKEN }));
      t.check(
        mallory.status === 429 && ownerOk.status === 200,
        "wrong tokens from other accounts never lock the owner's own account out",
      );
      for (let i = 0; i < 8; i++)
        await send(port, 'POST', '/api/login', sameSite(port), JSON.stringify({ token: 'wrong' }));
      t.check(
        (await send(port, 'POST', '/api/login', sameSite(port), JSON.stringify({ token: TOKEN }))).status === 200,
        "the owner's own wrong tokens are not counted either",
      );
      helper.current = { sid: MALLORY_SID, user: 'PC\\mallory' };
      for (let i = 0; i < 8; i++)
        await send(port, 'POST', '/api/login', sameSite(port), JSON.stringify({ token: 'wrong' }));
      helper.down = true;
      const flooded = await send(port, 'POST', '/api/login', sameSite(port), JSON.stringify({ token: TOKEN }));
      helper.down = false;
      const stillLocked = await send(port, 'POST', '/api/login', sameSite(port), JSON.stringify({ token: TOKEN }));
      t.check(
        flooded.status === 200 && stillLocked.status === 429,
        "a flood that leaves the helper without an answer does not take the owner's exemption away (nor lock the owner out)",
      );

      helper.current = { sid: OWNER_SID, user: 'PC\\alice' };
      const ownerLogin = await send(port, 'POST', '/api/login', sameSite(port), JSON.stringify({ token: TOKEN }));
      const ownerCookie = ((ownerLogin.headers['set-cookie'] ?? [])[0] ?? '').split(';')[0];
      t.check(
        (await send(port, 'GET', '/api/me', { Cookie: ownerCookie })).status === 200,
        "the owner's token cookie works from the owner's connections",
      );
      helper.current = BOB;
      t.check(
        (await send(port, 'GET', '/api/me', { Cookie: ownerCookie })).status === 401,
        "the owner's cookie is refused from another user's connection (a cookie taken through another port is useless)",
      );
      helper.current = { sid: OWNER_SID, user: 'PC\\alice' };
      t.check((await rpcCall(port, ownerCookie, 'test.admin')).t === 'result', 'the owner may do everything');

      t.section('the server proves who it is (security review #10)');
      const webDir = t.dir('webstate');
      const webStore = new WebStore(webDir, () => undefined);
      webStore.write({ pid: process.pid, port, token: TOKEN, startedAt: new Date().toISOString() });
      t.check((await new WebControl(webStore).status()).running, 'our server answers the challenge with the token');
      const squatter = http.createServer((_q, res) => res.end('{"ok":true}'));
      await new Promise<void>((resolve) => squatter.listen(0, '127.0.0.1', () => resolve()));
      webStore.write({
        pid: process.pid,
        port: (squatter.address() as net.AddressInfo).port,
        token: TOKEN,
        startedAt: new Date().toISOString(),
      });
      t.check(
        !(await new WebControl(webStore).status()).running,
        'another program on the port is not taken for the web UI (no token link for it)',
      );
      squatter.close();
      const worker = await send(port, 'GET', '/sw.js', { 'Service-Worker': 'script' });
      t.includes(worker.body, 'unregister', 'a service worker someone else registered on this origin is told to go');
    } finally {
      await server.stop();
    }

    t.section('devices on the LAN listener (routes on a fake TLS request)');
    const lanStore = new AccessStore(t.dir('web3'), SecretStore.memory());
    const lanUsers = new UserStore(t.dir('users3'), SecretStore.memory());
    const lanAudit: RemoteAuditEntry[] = [];
    const lanGate = new RemoteGate({
      store: lanStore,
      users: lanUsers,
      settings: () => remoteSettings({ lan: { enabled: true, port: 47801, address: '192.168.1.20' } }),
      ownerSid: OWNER_SID,
      helper: null,
      audit: (e) => lanAudit.push(e),
    });
    const out: { last?: Answered } = {};
    t.check(
      (await lanGate.route(lanRequest('192.168.1.50'), '/api/pair', routeIO({ code: 'ABCD-EFGH' }, out))) &&
        out.last?.status === 409,
      'with no code pending, a device is told to ask on the PC (not counted as a wrong try)',
    );
    const lanCode = lanStore.newDeviceCode('view').code;
    for (let i = 0; i < 5; i++)
      await lanGate.route(lanRequest('192.168.1.66'), '/api/pair', routeIO({ code: 'ZZZZ-ZZZZ' }, out));
    await lanGate.route(lanRequest('192.168.1.66'), '/api/pair', routeIO({ code: lanCode }, out));
    t.check(out.last?.status === 429, 'five wrong codes a minute from one address: that address waits');
    await lanGate.route(
      lanRequest('192.168.1.50'),
      '/api/pair',
      routeIO({ code: lanCode, name: 'Josh\x1b[31m phone' }, out),
    );
    const devCookie = String((out.last?.headers['Set-Cookie'] as string | undefined) ?? '');
    t.check(out.last?.status === 200, 'another address with the right code is let in');
    t.check(
      /^__Host-sbxdev=[0-9a-f]{16}\.[0-9a-f]{64}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=2592000; Secure$/.test(
        devCookie,
      ),
      'the device cookie: __Host-, Secure, HttpOnly, SameSite=Strict, the remember time',
    );
    t.equal(lanStore.read().devices[0]?.name, 'Josh phone', 'a device name loses escape sequences');
    t.check(
      deviceName('') === 'A device' && deviceName('x'.repeat(99)).length === 40,
      'device names: a default, at most 40 characters',
    );
    t.check(
      lanAudit.some((a) => a.what === 'allow device' && a.outcome === 'ok'),
      'allowing a device is in the audit log',
    );
    const devValue = devCookie.split(';')[0];
    const lanCaller = await lanGate.caller(lanRequest('192.168.1.50', { cookie: devValue }, 'GET'), false);
    t.check(lanCaller === null, 'a device credential is only taken while the LAN listener runs');
    const loop = {
      headers: { cookie: devValue },
      socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' },
    } as unknown as http.IncomingMessage;
    t.check((await lanGate.caller(loop, false)) === null, 'the loopback listener never takes a device credential');
    for (const p of ['/api/login', '/api/stop']) {
      await lanGate.route(lanRequest('192.168.1.50'), p, routeIO({}, out));
      t.check(out.last?.status === 404, 'the LAN listener has no ' + p);
    }
    await lanGate.route(loop, '/api/pair', routeIO({ code: 'x' }, out));
    t.check(out.last?.status === 404, 'devices are not allowed through loopback');
    const lanUser = lanUsers.add('bob', 'view', await hashPassword('password-one'));
    await lanGate.route(lanRequest('192.168.1.50'), '/api/login/user', routeIO({ name: 'bob', password: 'x' }, out));
    t.check(out.last?.status === 404, 'the LAN listener has no password sign-in');
    const userValue = lanStore.issueSession(lanUser.id, 30, undefined, lanUser.passwordSetAt);
    const userCookie = { cookie: 'sbxuser=' + userValue };
    const userOnLoop = {
      headers: userCookie,
      socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' },
    } as unknown as http.IncomingMessage;
    t.check(
      (await lanGate.caller(lanRequest('192.168.1.50', userCookie, 'GET'), false)) === null &&
        (await lanGate.caller(userOnLoop, false))?.kind === 'user',
      "a web user's cookie is taken on loopback only, never on the LAN listener",
    );
    t.check(
      lanGate.lanHostAllowed(undefined) === false &&
        lanGate.lanOriginAllowed('https://192.168.1.20:47801', 'evil:1') === false,
      'with no LAN listener no LAN Host is accepted',
    );

    t.section('LAN mode stays on the local network');
    t.check(
      ['10.0.0.1', '172.16.0.1', '172.31.255.1', '192.168.0.10'].every(isPrivateIPv4) &&
        !['8.8.8.8', '172.32.0.1', '169.254.1.1', '127.0.0.1', '100.64.0.1', '::1', 'fe80::1', 'example'].some(
          isPrivateIPv4,
        ),
      'only 10/8, 172.16/12 and 192.168/16 are private',
    );
    t.equal(
      chooseLanAddress('', IFACES).address,
      '192.168.1.20',
      'empty setting: the private address of a real adapter (not vEthernet, not public)',
    );
    t.includes(
      await t.thrownMessage(() => chooseLanAddress('8.8.4.4', IFACES)),
      '8.8.4.4 is not a private address',
      'a public address is refused, even one of this PC',
    );
    t.check(
      (await t.thrownMessage(() => chooseLanAddress('172.30.80.1', IFACES))) !== '',
      "the sandbox's vEthernet address is refused",
    );
    t.check(
      (await t.thrownMessage(() => chooseLanAddress('192.168.9.9', IFACES))) !== '',
      'an address that is not this PC is refused',
    );
    const bound = { address: '192.168.1.20', netmask: '255.255.255.0', adapter: 'Wi-Fi' };
    t.check(
      lanPeerProblem('192.168.1.50', '192.168.1.20', bound, IFACES) === null,
      'a phone on the same network may connect',
    );
    t.check(
      lanPeerProblem('::ffff:192.168.1.50', '::ffff:192.168.1.20', bound, IFACES) === null,
      'IPv4 written as IPv6 is read as IPv4',
    );
    t.check(
      lanPeerProblem('8.8.8.8', '192.168.1.20', bound, IFACES) !== null &&
        lanPeerProblem('10.1.2.3', '192.168.1.20', bound, IFACES) !== null &&
        lanPeerProblem('192.168.1.20', '192.168.1.20', bound, IFACES) !== null &&
        lanPeerProblem('172.30.80.5', '192.168.1.20', bound, IFACES) !== null &&
        lanPeerProblem('192.168.1.50', '172.30.80.1', bound, IFACES) !== null &&
        lanPeerProblem('fe80::1', '192.168.1.20', bound, IFACES) !== null,
      'public peers, other networks, this PC itself, the sandbox network and other local addresses are dropped',
    );
    t.check(
      networkProblem({ found: true, category: 'Private', name: 'Home' }, 'Home') === null &&
        networkProblem({ found: true, category: 'Public', name: 'Cafe' }, null) !== null &&
        networkProblem({ found: true, category: 'Private', name: 'Cafe' }, 'Home') !== null &&
        networkProblem({ found: false, category: '', name: '' }, null) !== null,
      'LAN mode runs only on a Private network, and only the one it was turned on for',
    );
    const own = os.networkInterfaces();
    const real = Object.values(own)
      .flatMap((l) => l ?? [])
      .find((i) => i.family === 'IPv4' && !i.internal && isPrivateIPv4(i.address));
    if (real) {
      const lanTls = new TlsStore(t.dir('tls'), SecretStore.memory());
      const probeGate = new RemoteGate({
        store: new AccessStore(t.dir('web4'), SecretStore.memory()),
        users: new UserStore(t.dir('users4'), SecretStore.memory()),
        settings: () =>
          remoteSettings({
            lan: { enabled: true, port: 40000 + Math.floor(Math.random() * 20000), address: real.address },
          }),
        ownerSid: OWNER_SID,
        helper: null,
        audit: () => undefined,
        tls: lanTls,
        profile: () => Promise.resolve({ found: true, category: 'Private', name: 'Test' }),
      });
      let served = 0;
      await probeGate.startLan({ request: (_q, res) => (served++, res.end('x')), upgrade: () => undefined });
      const state = probeGate.lanState();
      t.check(
        state.running && state.url?.startsWith('https://' + real.address + ':') === true,
        'the LAN listener binds the private address only, over HTTPS',
      );
      const port = Number(state.url?.split(':').pop());
      const refused = await new Promise<boolean>((resolve) => {
        const s = net.connect({ host: real.address, port }, () => s.write('GET / HTTP/1.1\r\n\r\n'));
        s.on('close', () => resolve(true));
        s.on('error', () => resolve(true));
        s.setTimeout(3000, () => resolve(false));
      });
      t.check(refused && served === 0, "a connection from this PC's own address is dropped before any HTTP");
      const loopRefused = await new Promise<boolean>((resolve) => {
        const s = net.connect({ host: '127.0.0.1', port });
        s.on('connect', () => (s.destroy(), resolve(false)));
        s.on('error', () => resolve(true));
      });
      t.check(loopRefused, 'nothing listens on loopback or other addresses on the LAN port');
      await probeGate.stop();
    } else t.skip('no private address here: the live LAN listener check');

    t.section('the certificate');
    const cert = makeCertificate({
      addresses: ['192.168.1.20'],
      dnsNames: ['MYPC'],
      now: Date.parse('2026-10-01T00:00:00Z'),
    });
    const x509 = new crypto.X509Certificate(cert.cert);
    t.check(
      x509.subjectAltName === 'IP Address:192.168.1.20, DNS:MYPC' &&
        !x509.ca &&
        x509.checkIP('192.168.1.20') === '192.168.1.20',
      'SAN with the IP address and the PC name; not a CA',
    );
    t.check(
      Date.parse(x509.validTo) - Date.parse('2026-10-01T00:00:00Z') <= 397 * DAY &&
        x509.fingerprint256 === cert.fingerprint,
      'valid 397 days at most; the fingerprint shown is the real one',
    );
    t.check(
      x509.checkPrivateKey(crypto.createPrivateKey(cert.key)) &&
        x509.verify(x509.publicKey) &&
        (x509.keyUsage ?? []).join() === '1.3.6.1.5.5.7.3.1',
      'self-signed with its key, for server authentication only',
    );
    const tlsDir = t.dir('tls2');
    const tls = new TlsStore(tlsDir, SecretStore.memory());
    const first = tls.material(['192.168.1.20']);
    const kept = tls.material(['192.168.1.21']);
    t.check(
      first.fingerprint === kept.fingerprint,
      'the certificate is kept (a new one would warn on every phone again)',
    );
    t.check(
      !fs.readFileSync(path.join(tlsDir, 'tls.json'), 'utf8').includes('PRIVATE KEY'),
      'its private key is sealed on disk',
    );

    t.section('the firewall script checks everything again (dry run, nothing changes)');
    const node = process.execPath;
    t.check((await t.thrownMessage(() => addRuleRequest(47801, '8.8.8.8'))) !== '', 'no rule for a public address');
    t.check((await t.thrownMessage(() => addRuleRequest(80, '192.168.1.20'))) !== '', 'no rule for a port below 1024');
    const dry = await checkFirewall(addRuleRequest(47801, '192.168.1.20', node));
    const addLine = dry.commands?.[1] ?? '';
    t.check(
      dry.ok &&
        addLine.includes("-DisplayName '" + FIREWALL_RULE_NAME + "'") &&
        addLine.includes('-Profile Private') &&
        addLine.includes('-RemoteAddress LocalSubnet') &&
        addLine.includes('-LocalAddress 192.168.1.20') &&
        addLine.includes('-LocalPort 47801') &&
        addLine.includes('-Direction Inbound'),
      'the rule: inbound TCP to that address and port, from the local subnet, Private networks only',
      JSON.stringify(dry),
    );
    const removeDry = await checkFirewall(removeRuleRequest());
    t.check(removeDry.ok && removeDry.commands?.length === 1, 'removing touches only our rule');
    const bad = async (req: Record<string, unknown>): Promise<boolean> => !(await checkFirewall(req)).ok;
    const base = {
      action: 'add',
      ruleName: FIREWALL_RULE_NAME,
      port: 47801,
      localAddress: '192.168.1.20',
      program: node,
    };
    t.check(await bad({ ...base, ruleName: 'Something else' }), 'the script refuses another rule name');
    t.check(await bad({ ...base, localAddress: '8.8.8.8' }), 'the script refuses a public address');
    t.check(await bad({ ...base, localAddress: '0.0.0.0' }), 'the script refuses 0.0.0.0');
    t.check(await bad({ ...base, port: 445 }), 'the script refuses a low port');
    t.check(
      await bad({ ...base, program: 'C:\\Windows\\System32\\cmd.exe' }),
      'the script refuses a program that is not node.exe',
    );
    const tempNode = t.write(path.join(os.tmpdir(), 'agent-sandbox-test-' + process.pid, 'node.exe'), 'x');
    t.check(await bad({ ...base, program: tempNode }), 'the script refuses a node.exe in a temp folder');
    fs.rmSync(path.dirname(tempNode), { recursive: true, force: true });
    t.check(await bad({ ...base, action: 'disable' }), 'the script refuses another action');
    const tampered = await checkFirewall(addRuleRequest(47801, '192.168.1.20', node), (exe, args, ms) => {
      const file = args[args.indexOf('-Json') + 1];
      fs.writeFileSync(file, JSON.stringify({ ...base, localAddress: '192.168.1.99' }));
      return spawnRunner(exe, args, ms);
    });
    t.check(
      !tampered.ok && tampered.message.includes('changed'),
      'a request file changed after it was written is refused',
    );
    t.check(
      (await t.thrownMessage(() => applyFirewall(removeRuleRequest()))).includes(
        'self-test does not change the Windows Firewall',
      ),
      'the self-test never changes the firewall',
    );

    t.section('helper lines');
    t.check(
      parseHelperLine('peer\t3\tok\t' + BOB_SID + '\tPC\\bob')?.kind === 'peer' &&
        parseHelperLine('peer\t3\tnone\tservice session')?.kind === 'peer' &&
        parseHelperLine('peer\tx\tok\tnot-a-sid\tbob') === null &&
        parseHelperLine('error\t1\tboom')?.kind === 'problem' &&
        parseHelperLine('anything') === null,
      "only the helper's own lines are read, SIDs checked",
    );

    t.section('web users: the operations');
    const opsDir = t.dir('ops');
    const stores: WebUserStores = {
      users: new UserStore(opsDir, SecretStore.memory()),
      access: new AccessStore(opsDir, SecretStore.memory()),
    };
    const address = 'http://127.0.0.1:47800/';
    const firstIo = fakeIO(['password-one', 'password-one']);
    const added = await addWebUserWork(stores, { name: 'sam', role: 'view' }, firstIo.io, address);
    const sam = stores.users.find('sam');
    t.check(
      added.message.startsWith('Added sam (view).') &&
        sam !== null &&
        (await verifyPassword('password-one', sam.password)),
      'a web user is added with the password typed twice',
    );
    t.check(
      !JSON.stringify(firstIo.seen.logs).includes('password-one') && !added.message.includes('password-one'),
      'the password is in no log line and not in the message',
    );
    const mismatch = fakeIO(['aaaaaaaa1', 'bbbbbbbb1', 'password-two', 'password-two']);
    await addWebUserWork(stores, { name: 'ann', role: 'control' }, mismatch.io, address);
    t.check(
      stores.users.find('ann') !== null &&
        mismatch.seen.logs.some((l) => l.text === 'The two passwords are not the same. Type them again.'),
      'two passwords that differ are asked again',
    );
    t.includes(
      await t.thrownMessage(() =>
        addWebUserWork(
          stores,
          { name: 'bob', role: 'view' },
          fakeIO(['aaaaaaaa1', 'bbbbbbbb1', 'cccccccc1', 'dddddddd1', 'eeeeeeee1', 'ffffffff1']).io,
          address,
        ),
      ),
      'The two passwords were not the same three times.',
      'three mismatches end it',
    );
    const cancel = fakeIO([undefined]);
    t.check(
      (await t.thrownMessage(() => addWebUserWork(stores, { name: 'cat', role: 'view' }, cancel.io, address))) !== '' &&
        stores.users.find('cat') === null,
      'declining the question adds nobody',
    );
    const shortOne = fakeIO(['short', 'password-one', 'password-one']);
    await addWebUserWork(stores, { name: 'dan', role: 'view' }, shortOne.io, address);
    const reAsked = shortOne.seen.questions[1];
    t.check(
      reAsked?.kind === 'secret' && reAsked.problem === 'At least 8 characters.',
      'a short password is asked again with the reason',
    );
    const again = fakeIO([]);
    t.check(
      (await t.thrownMessage(() => addWebUserWork(stores, { name: 'sam', role: 'view' }, again.io, address))).includes(
        'already',
      ) && again.seen.questions.length === 0,
      'adding a name that is there asks nothing',
    );
    const samSession = stores.access.issueSession(sam!.id, 30, undefined, sam!.passwordSetAt);
    const pw = await setWebPasswordWork(stores, { name: 'sam' }, fakeIO(['password-new', 'password-new']).io);
    t.check(
      pw.message.startsWith('New password set for sam.') &&
        stores.access.session(samSession) === null &&
        stores.access.liveSessionsOf(sam!.id).length === 0,
      'a new password signs the user out everywhere',
    );
    stores.access.issueSession(sam!.id, 30, undefined, sam!.passwordSetAt);
    const listed = webUsersOf(stores, address).users.find((u) => u.name === 'sam');
    const out1 = signOutWebUserWork(stores, { name: 'sam' });
    const out2 = signOutWebUserWork(stores, { name: 'sam' });
    t.check(
      listed?.signedIn === 1 &&
        listed.lastSignIn !== null &&
        out1.message.includes('signed out') &&
        out2.message === 'sam was not signed in.' &&
        stores.users.find('sam') !== null,
      'sign out ends a web user’s sign-ins and keeps the user',
    );
    const decline = fakeIO([false]);
    t.check(
      (await t.thrownMessage(() => removeWebUserWork(stores, { name: 'sam' }, decline.io))) !== '' &&
        stores.users.find('sam') !== null,
      'declining removal keeps the user',
    );
    stores.access.issueSession(sam!.id, 30, undefined, sam!.passwordSetAt);
    await removeWebUserWork(stores, { name: 'sam' }, fakeIO([true]).io);
    t.check(
      stores.users.find('sam') === null && stores.access.liveSessionsOf(sam!.id).length === 0,
      'removing a user signs them out',
    );
    t.check(
      webUsersOf(stores, address)
        .users.map((u) => u.name)
        .join(',') === 'ann,dan',
      'the list is by name',
    );
    const userDefs = [
      'access.users',
      'access.addUser',
      'access.setPassword',
      'access.signOutUser',
      'access.removeUser',
    ];
    const defs = [...OPERATIONS, ...QUERIES].filter((d) => userDefs.includes(d.id));
    t.check(
      defs.length === userDefs.length &&
        defs.every((d) => accessNeeded(d, {}) === 'owner') &&
        defs.every((d) => !Object.keys((d.input as unknown as { shape: object }).shape).includes('password')),
      'the web user operations are the owner’s and passwords are never inputs',
    );
    const addDef = definitionFor('web', ['user-add', 'sam'])!;
    t.check(
      JSON.stringify(cliInput(addDef, parseCli(['web', 'user-add', 'sam', '--role', 'control']))) ===
        JSON.stringify({ name: 'sam', role: 'control' }),
      'sandbox web user-add <name> --role control reads its input',
    );

    t.section('remote actions in the audit log');
    const log = new AuditLog(t.dir('audit'), { days: 7, maxMb: 10 });
    log.append([{ t: new Date().toISOString(), k: 'remote', p: 'sandbox.stop', a: 'ok', au: 'device Phone' }]);
    const back = log.read({ kinds: ['remote'] });
    t.check(
      back.length === 1 && back[0].au === 'device Phone' && back[0].p === 'sandbox.stop',
      'a remote line is written and read back',
    );
  },
};
