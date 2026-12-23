// The config folder of one saved Claude login: what is linked and what stays its own, moving what Claude made there
// into the main folder without losing anything, and the merge of the two .claude.json files.
import fs from 'node:fs';
import path from 'node:path';
import { approveKey, prepareView, syncView, type Json, type ViewPlaces } from '../guest/agents/claude-view.js';
import type { Harness } from './support/harness.js';
import type { Suite } from './support/suite.js';

/** A main Claude folder and views of it in the temp folder. */
class Main {
  readonly dir: string;
  readonly warnings: string[] = [];

  constructor(
    private readonly t: Harness,
    private readonly name: string,
    state: Json = {},
  ) {
    this.dir = t.dir(name, 'main');
    this.put(this.config(), state);
  }

  view(login = 'alt'): ViewPlaces {
    return {
      mainDir: this.dir,
      viewDir: this.t.at(this.name, 'views', login),
      baseFile: this.t.at(this.name, 'base', login + '.json'),
      stateFile: this.t.at(this.name, 'views', login, '.claude.json'),
      warn: (message) => this.warnings.push(message),
    };
  }

  /** A subscription's view in sandbox number `boot`: its state file is kept, everything else is new each time. */
  kept(boot: number): ViewPlaces {
    return {
      ...this.view(),
      viewDir: this.t.at(this.name, 'boot' + boot, 'view'),
      baseFile: this.t.at(this.name, 'boot' + boot, 'base.json'),
      stateFile: this.t.at(this.name, 'kept', '.claude.json'),
    };
  }

  config(dir = this.dir): string {
    return path.join(dir, '.claude.json');
  }
  read(dir = this.dir): Record<string, Record<string, unknown>> {
    return this.t.readJson(this.config(dir));
  }
  /** Writes a .claude.json that is clearly older than the next merge, so its size and time may be trusted. */
  put(file: string, state: Json): void {
    this.t.writeJson(file, state);
    this.t.touch(file, -60);
  }
  edit(view: ViewPlaces | null, change: (state: Record<string, unknown>) => void): void {
    const dir = view?.viewDir ?? this.dir;
    const state: Record<string, unknown> = this.read(dir);
    change(state);
    this.put(this.config(dir), state);
  }
}

/** Makes everything below `entry` old enough to be moved. */
function age(t: Harness, entry: string): void {
  if (fs.lstatSync(entry).isDirectory()) {
    for (const name of fs.readdirSync(entry)) age(t, path.join(entry, name));
  }
  t.touch(entry, -60);
}

const isLink = (file: string): boolean => fs.lstatSync(file).isSymbolicLink();
const text = (file: string): string => fs.readFileSync(file, 'utf8');
const serversIn = (state: Record<string, Record<string, unknown>>): string[] =>
  Object.keys(state.mcpServers ?? {}).sort();

async function links(t: Harness): Promise<void> {
  t.section('links');
  const main = new Main(t, 'links');
  for (const own of ['.credentials.json', 'remote-settings.json', 'x.lock', 'y.tmp']) {
    t.write(path.join(main.dir, own), 'main only');
  }
  t.write(path.join(main.dir, 'backups', 'b'), 'main only');
  const p = main.view();
  await prepareView(p);
  const made = fs.readdirSync(p.viewDir);
  t.check(made.includes('settings.json') && isLink(path.join(p.viewDir, 'settings.json')), 'a file is linked');
  t.check(isLink(path.join(p.viewDir, 'projects')), 'a folder is linked');
  t.equal(
    made.filter((n) => /credentials|remote-settings|backups|lock|tmp/.test(n)),
    [],
    'the login, caches, backups, locks and temp files are not shared',
  );
  t.write(path.join(main.dir, 'gone.txt'), 'x');
  await prepareView(p);
  fs.rmSync(path.join(main.dir, 'gone.txt'));
  await prepareView(p);
  t.check(!fs.readdirSync(p.viewDir).includes('gone.txt'), 'a link to nothing is removed');
}

async function adoption(t: Harness): Promise<void> {
  t.section('what Claude made in the view');
  const main = new Main(t, 'adopt');
  const p = main.view();
  await prepareView(p);
  const inView = (...parts: string[]): string => path.join(p.viewDir, ...parts);
  const inMain = (...parts: string[]): string => path.join(main.dir, ...parts);

  t.write(inView('new.json'), 'fresh');
  await syncView(p);
  t.check(!isLink(inView('new.json')) && !fs.existsSync(inMain('new.json')), 'a file just written is left alone');
  age(t, inView('new.json'));
  await syncView(p);
  t.equal(text(inMain('new.json')), 'fresh', 'a new file moves to the main folder');
  t.check(isLink(inView('new.json')), 'and is linked');

  // Claude replaced a link by a file of its own.
  t.write(inMain('settings.json'), 'old main');
  t.touch(inMain('settings.json'), -120);
  fs.unlinkSync(inView('settings.json'));
  t.write(inView('settings.json'), 'newer view');
  age(t, inView('settings.json'));
  await syncView(p);
  t.equal(text(inMain('settings.json')), 'newer view', 'a newer file replaces the one in main');
  t.check(isLink(inView('settings.json')), 'and is linked again');
  fs.unlinkSync(inView('settings.json'));
  t.write(inView('settings.json'), 'stale view');
  t.touch(inView('settings.json'), -3600);
  await syncView(p);
  t.equal(text(inMain('settings.json')), 'newer view', 'an older file does not replace the one in main');
  t.check(isLink(inView('settings.json')), 'and is linked again');

  // A folder of its own where main has one too: merged, with nothing of main lost.
  t.write(inMain('skills', 'mine'), 'main skill');
  fs.unlinkSync(inView('skills'));
  t.write(inView('skills', 'theirs'), 'view skill');
  age(t, inView('skills'));
  await syncView(p);
  t.equal(fs.readdirSync(inMain('skills')).sort(), ['mine', 'theirs'], 'a folder is merged into the one in main');
  t.check(isLink(inView('skills')), 'and is linked again');

  // A transcript only grows: the copy that does not start with all of main's lines never takes its place.
  t.write(inMain('projects', 'p', 's.jsonl'), '1\n2\n3\n');
  t.touch(inMain('projects', 'p', 's.jsonl'), -3600);
  fs.unlinkSync(inView('projects'));
  t.write(inView('projects', 'p', 's.jsonl'), '1\n');
  age(t, inView('projects'));
  main.warnings.length = 0;
  await syncView(p);
  t.equal(
    [text(inMain('projects', 'p', 's.jsonl')), text(inView('projects', 'p', 's.jsonl'))],
    ['1\n2\n3\n', '1\n'],
    'a shorter transcript leaves the longer one of main alone, and stays',
  );
  t.check(
    main.warnings.some((w) => w.includes('s.jsonl')),
    'and is reported',
  );
  t.write(inView('projects', 'p', 's.jsonl'), '1\n2\n3\n4\n');
  age(t, inView('projects'));
  t.touch(inView('projects', 'p', 's.jsonl'), -7200);
  await syncView(p);
  t.equal(text(inMain('projects', 'p', 's.jsonl')), '1\n2\n3\n4\n', 'one that goes on from main moves');
  t.check(isLink(inView('projects')), 'and the folder is linked again');

  t.write(inView('odd', 'file'), 'x');
  fs.symlinkSync(inMain('skills'), inView('odd', 'into-main'), 'junction');
  age(t, inView('odd', 'file'));
  t.touch(inView('odd'), -60);
  await syncView(p);
  t.equal(text(inMain('skills', 'mine')), 'main skill', 'nothing is removed through a link inside a folder');
  t.check(
    main.warnings.some((w) => w.includes('link inside')),
    'such a folder stays and is reported',
  );
}

async function merge(t: Harness): Promise<void> {
  t.section('.claude.json');
  const main = new Main(t, 'merge', {
    oauthAccount: { emailAddress: 'main' },
    primaryApiKey: 'sk-main',
    cachedUsageUtilization: { used: 1 },
    somethingCache: 1,
    mcpServers: { a: { command: 'a' } },
    projects: { 'C:/p': { hasTrustDialogAccepted: true, history: ['main'] } },
    hasCompletedOnboarding: true,
  });
  const one = main.view('one');
  const two = main.view('two');
  await prepareView(one);
  await prepareView(two);
  const seed = main.read(one.viewDir);
  t.equal(
    Object.keys(seed).sort(),
    ['firstStartTime', 'hasCompletedOnboarding', 'mcpServers', 'projects'],
    'the view starts without what belongs to the account',
  );

  main.edit(one, (s) => {
    s.mcpServers = { a: { command: 'a' }, b: { command: 'b' } };
    s.oauthAccount = { emailAddress: 'one' };
    s.primaryApiKey = 'sk-one';
  });
  main.edit(two, (s) => {
    s.mcpServers = { a: { command: 'a' }, c: { command: 'c' } };
    s.projects = { 'C:/p': { hasTrustDialogAccepted: true }, 'C:/q': { hasTrustDialogAccepted: true } };
  });
  await syncView(one);
  await syncView(two);
  await syncView(one);
  t.equal(serversIn(main.read()), ['a', 'b', 'c'], 'two views add MCP servers without undoing each other');
  t.equal(serversIn(main.read(one.viewDir)), ['a', 'b', 'c'], 'and each gets the other one');
  t.equal(
    (main.read(one.viewDir).projects?.['C:/q'] as Json | undefined)?.hasTrustDialogAccepted,
    true,
    'folder trust given in one view reaches another',
  );
  t.equal(
    [main.read().oauthAccount, main.read().primaryApiKey, main.read(one.viewDir).oauthAccount],
    [{ emailAddress: 'main' }, 'sk-main', { emailAddress: 'one' }],
    'the account and its key never cross',
  );

  main.edit(null, (s) => {
    delete (s.mcpServers as Record<string, unknown>).a;
    s.projects = { 'C:/p': { hasTrustDialogAccepted: false, history: ['main'] } };
  });
  await syncView(one);
  t.equal(serversIn(main.read(one.viewDir)), ['b', 'c'], 'a server removed in main leaves the view');
  t.equal(
    (main.read(one.viewDir).projects?.['C:/p'] as Json | undefined)?.hasTrustDialogAccepted,
    false,
    'trust taken back in main reaches the view',
  );

  main.edit(one, (s) => {
    s.hasCompletedOnboarding = false;
  });
  await syncView(one);
  main.edit(null, (s) => {
    s.theme = 'dark';
  });
  await syncView(one);
  t.equal(
    [main.read().hasCompletedOnboarding, main.read(one.viewDir).hasCompletedOnboarding, main.read(one.viewDir).theme],
    [true, false, 'dark'],
    'an onboarding reset stays in its view, round after round',
  );

  // /logout of the main login: no other login notices.
  main.edit(null, (s) => {
    s.hasCompletedOnboarding = false;
    delete s.oauthAccount;
  });
  await syncView(two);
  await prepareView(main.view('later'));
  await syncView(two);
  t.equal(
    [
      main.read(two.viewDir).hasCompletedOnboarding,
      main.read(main.view('later').viewDir).hasCompletedOnboarding,
      main.read().hasCompletedOnboarding,
    ],
    [true, true, false],
    'the main login signing out sends no login, old or new, through onboarding',
  );

  fs.rmSync(main.config(one.viewDir));
  await prepareView(one);
  t.equal(serversIn(main.read()), ['b', 'c'], 'a view that lost its file removes nothing from main');

  // Claude can also write the file anew in place, empty or with its first-run values.
  for (const [what, content] of [
    ['empty', {}],
    ['fresh', { firstStartTime: 'new', projects: { 'C:/p': { hasTrustDialogAccepted: false } } }],
  ] as const) {
    t.writeJson(main.config(one.viewDir), content);
    await syncView(one);
    t.equal(serversIn(main.read()), ['b', 'c'], 'an ' + what + ' view file removes no server from main');
    t.equal(serversIn(main.read(one.viewDir)), ['b', 'c'], 'and the ' + what + ' one gets them back');
  }

  t.write(main.config(), '{ half');
  main.warnings.length = 0;
  main.edit(one, (s) => {
    s.theme = 'light';
  });
  await syncView(one);
  t.equal(text(main.config()), '{ half', 'an unreadable main file is not written over');
  t.check(main.warnings.length === 1, 'and is reported', main.warnings.join('; '));
}

async function keptState(t: Harness): Promise<void> {
  t.section('the kept state file of a subscription');
  const servers = { a: { command: 'a' }, x: { command: 'x' } };
  const main = new Main(t, 'kept', { oauthAccount: { accountUuid: 'main' }, mcpServers: servers });
  const first = main.kept(1);
  t.writeJson(first.stateFile, { oauthAccount: { accountUuid: 'mine' } });
  await prepareView(first);
  const entry = main.config(first.viewDir);
  t.check(isLink(entry), "the view's .claude.json is a link to it");
  t.equal<unknown>(main.read(first.viewDir).oauthAccount, { accountUuid: 'mine' }, "with its owner, never main's");

  // Claude replaced the link by a file of its own.
  const state = main.read(first.viewDir);
  fs.unlinkSync(entry);
  main.put(entry, { ...state, mcpServers: { ...state.mcpServers, b: { command: 'b' } } });
  await syncView(first);
  const stored = t.readJson(first.stateFile);
  t.check(isLink(entry), 'a replaced link is a link again');
  t.equal(
    [stored.oauthAccount, serversIn(stored), serversIn(main.read())],
    [{ accountUuid: 'mine' }, ['a', 'b', 'x'], ['a', 'b', 'x']],
    'what the file held is kept, the owner with it',
  );

  main.edit(null, (s) => {
    delete (s.mcpServers as Record<string, unknown>).x;
  });
  const second = main.kept(2);
  await prepareView(second);
  t.equal(
    [serversIn(main.read()), serversIn(t.readJson(second.stateFile))],
    [
      ['a', 'b'],
      ['a', 'b'],
    ],
    'a server removed in main is not brought back by the kept state file',
  );
  t.equal<unknown>(t.readJson(second.stateFile).oauthAccount, { accountUuid: 'mine' }, 'and the owner stays');
}

async function lockAndSkip(t: Harness): Promise<void> {
  t.section('unchanged files and the lock');
  const main = new Main(t, 'lock', { theme: 'dark' });
  const p = main.view();
  await prepareView(p);
  await syncView(p);
  // The seed was just written: once it is older, one more round may trust its size and time.
  t.touch(main.config(p.viewDir), -60);
  await syncView(p);
  const lock = main.config() + '.lock';
  fs.mkdirSync(lock);
  main.warnings.length = 0;
  await syncView(p);
  t.equal(main.warnings, [], 'unchanged files are not opened: a held lock is not even asked for');

  // The same size and the same modification time: still seen as a change.
  const before = fs.statSync(main.config());
  fs.writeFileSync(main.config(), text(main.config()).replace('dark', 'ansi'));
  fs.utimesSync(main.config(), before.atime, before.mtime);
  await syncView(p);
  t.equal<unknown>(main.read(p.viewDir).theme, 'dark', 'while Claude holds the lock nothing is written');
  t.check(main.warnings.length === 1, 'and the round is reported as skipped', main.warnings.join('; '));

  t.touch(lock, -60);
  await syncView(p);
  t.equal<unknown>(main.read(p.viewDir).theme, 'ansi', 'a lock nobody refreshes is taken over');
  t.check(!fs.existsSync(lock), 'and released');

  const key = 'sk-ant-api03-0123456789abcdefghij';
  main.edit(p, (s) => {
    s.customApiKeyResponses = { rejected: [key.slice(-20)] };
  });
  await approveKey(p.viewDir, key);
  t.equal(
    main.read(p.viewDir).customApiKeyResponses,
    { rejected: [], approved: [key.slice(-20)] },
    'a key is approved by its end only, and taken off the rejected ones',
  );
}

export const claudeViewSuite: Suite = {
  name: 'claude-view',
  title: "a saved Claude login's own config folder: links, adoption and the .claude.json merge",
  run: async (t) => {
    await links(t);
    await adoption(t);
    await merge(t);
    await keptState(t);
    await lockAndSkip(t);
  },
};
