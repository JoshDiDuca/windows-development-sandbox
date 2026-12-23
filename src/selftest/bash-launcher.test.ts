// The launcher in front of Git Bash (sandbox/bash-launcher/bash-launcher.c): whatever a caller writes, Git Bash must do
// the same with it as without it, and must never see a long line. Every case runs through Git's own programs and
// through the launcher, and the answers are compared. No line here is long: the border is lowered instead, because a
// long line that does reach Git Bash can stop the machine this runs on.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { installBashLauncher, type BashLauncher } from '../guest/toolchains/tools/bash-launcher.js';
import type { Harness } from './support/harness.js';
import type { Suite } from './support/suite.js';
import { runProcess } from './support/spawn.js';

const windows = process.env.WINDIR ?? 'C:\\Windows';
const CSC = path.join(windows, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
/** No test may start a longer line, whatever a case says. */
const LONGEST = 2000;

interface Answer {
  readonly code: number | null;
  readonly out: string;
  readonly err: string;
}

/** Starts a program with exactly this text behind its name; the bytes it writes come back one character each. */
function start(exe: string, tail: string, env: Record<string, string | undefined> = {}): Promise<Answer> {
  if (tail.length > LONGEST) throw new Error('a test line is too long');
  return new Promise((resolve, reject) => {
    const child = spawn(exe, [tail], {
      argv0: '"' + exe + '"', // Node does not quote it with verbatim arguments
      windowsVerbatimArguments: true,
      windowsHide: true,
      timeout: 60000,
      env: { ...process.env, MSYS: '', BASH_ENV: '', ...env },
    });
    let out = '';
    let err = '';
    child.stdout.setEncoding('latin1').on('data', (d: string) => (out += d));
    child.stderr.setEncoding('latin1').on('data', (d: string) => (err += d));
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, out, err }));
    child.stdin.end('from stdin\n');
  });
}

/** One argument as Node and .NET write it for Windows. */
function quoted(text: string): string {
  return '"' + text.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"';
}

/** What `bash -c` must do the same way: each is one text, with arguments behind it. */
const TEXTS: Record<string, string> = {
  'name, arguments, stdin and exit code': 'printf "%s|" "$0" "$@" "$#"; cat; exit 7',
  'a heredoc with every special character, and line numbers':
    'cat <<\'EOF\'\n a\\b "q" \'x\' {a,b} *.? [z] (y) ~ $HOME `id` %PATH% ^ &\n\nEOF\necho "$LINENO"\nno_such_cmd\n\n',
  'Unicode and line ends': 'printf "%s" "é漢😀" | od -An -tx1; x="a\r\nb\t"; printf "%s" "$x" | od -An -tx1',
  'an error in the text': 'echo one\nif then',
  'set -e, a trap and a background job': 'set -e; trap "echo bye" EXIT; (sleep 0.1; echo job) & wait; false; echo no',
  'aliases and functions': "shopt -s expand_aliases\nalias hi='echo hello'\nhi there\nf() { return 3; }\nf; echo $?",
  'exec and streams': 'echo e >&2; exec bash -c "echo inner; exit 4"',
  'what bash knows about itself': 'echo "$- [${MSYS-unset}] $SHLVL $BASH_SUBSHELL $MSYSTEM ${BASH_SOURCE[0]}"',
  'what the programs it starts see': `printenv MSYS; echo $?; bash -c 'echo "$0 \${MSYS-unset}"'; exec sh -c 'echo "$0"'`,
  'no text at all': '',
};

/** Lines as a caller may write them by hand: the words must come out as the runtime reads them. */
const TAILS = [
  'a\\b"c d" "C:\\x y\\z" C:\\a\\b"c" \'it\'\'s\' "it\'s"',
  '"a""b" "a\\\\" "tail\\\\\\\\" b "x\\"y" \'a\\b\' "a\\b\\\\c"',
  '\\\\srv\\share\\"x y" a\\\\"b" a\\"b" "" \'\' "@x" x@y',
  '"\\"\\"" "\'" \'"\' "\\\\" "cr\r\nlf" " " C:\\a\\',
  '"line\nbreak" "tab\there" \udc00 "\ud800" "never closed \\" x',
];

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false; // no such process
  }
}

function gitRoot(): string | undefined {
  const folders = (process.env.PATH ?? '').split(';').map((dir) => path.dirname(dir));
  return [...folders, 'C:\\Program Files\\Git'].find(
    (root) =>
      path.isAbsolute(root) &&
      ['bin\\bash.exe', 'usr\\bin\\bash.exe', 'usr\\bin\\sh.exe'].every((file) => fs.existsSync(path.join(root, file))),
  );
}

interface Case {
  readonly label: string;
  /** What the caller writes behind the program's name. */
  readonly tail: string;
  readonly env?: Record<string, string | undefined>;
}

async function sameAsGit(t: Harness, git: string, shipped: string): Promise<void> {
  // Just enough for the program's own path and an option for Git's launcher: every line below is longer.
  const border = (base: string): number => base.length + 38;
  const install = (name: string, wordLimit: number, long = true): Promise<BashLauncher> => {
    const base = t.dir(name);
    return installBashLauncher({ shipped, gitRoot: git, base, border: long ? border(base) : LONGEST, wordLimit });
  };
  const routes: Record<string, BashLauncher> = {
    'short line': await install('short', 8000, false),
    'long line': await install('it is long', 8000),
    'long line with a long word': await install('it is very long', 1),
  };
  const words = path.join(t.dir('words'), 'more words.txt');
  t.write(words, 'one "two three" four');
  const cases: Case[] = [
    ...Object.entries(TEXTS).map(([label, text]) => ({ label, tail: '-c ' + quoted(text) + ' zero "one two" "" @x' })),
    { label: 'a login shell with options', tail: '--norc -lo pipefail -c ' + quoted('false | true; echo $?') + ' x' },
    ...TAILS.map((tail, i) => ({
      label: 'words as written, ' + (i + 1),
      tail: '-c ' + quoted('printf "[%s]" "$@"') + ' x ' + tail,
    })),
    // A caller that cuts a long text into arguments, below the runtime's own cut, and lets bash join them.
    {
      label: 'a text in several arguments',
      tail:
        '-c ' +
        quoted('IFS=; eval "$*"') +
        ' x ' +
        ['printf "%s|" "$#" "it', "'s ", '\\\\" * {a} "; ', 'exit 6'].map(quoted).join(' '),
    },
    { label: 'a file of arguments', tail: '-c ' + quoted('printf "[%s]" "$@"') + ' x @"' + words + '" @none' },
    { label: 'no name behind the text', tail: '-c ' + quoted('echo "$0 $BASH"; echo no name behind this') },
    ...['C', 'en_US.UTF-8'].map((LC_ALL) => ({
      label: 'Unicode with LC_ALL=' + LC_ALL,
      tail: '-c ' + quoted('printf "$1" | od -An -tx1') + ' x é漢',
      env: { LC_ALL },
    })),
    {
      label: 'no MSYS variable',
      tail: '-c ' + quoted(TEXTS['what the programs it starts see']!) + ' x',
      env: { MSYS: undefined },
    },
    {
      label: 'MSYS options stay',
      tail: '-c ' + quoted('echo "MSYS is [$MSYS]"') + ' x',
      env: { MSYS: 'winsymlinks:native' },
    },
  ];
  const baseOf = (launcher: BashLauncher): string => path.dirname(path.dirname(launcher.pathFolder));
  const programs: [string, (launcher: BashLauncher) => string][] = [
    [path.join(git, 'bin', 'bash.exe'), (launcher) => launcher.bash],
    [path.join(git, 'usr', 'bin', 'sh.exe'), (launcher) => path.join(launcher.pathFolder, 'sh.exe')],
  ];
  for (const [real, oursOf] of programs) {
    // argv[0] is the caller's word for the program, so $0 without a name differs by the path alone.
    t.section(path.basename(real));
    for (const { label, tail, env } of cases) {
      const ours = Object.entries(routes).map(([route, launcher]) => {
        const exe = oursOf(launcher);
        const long = exe.length + 1 + tail.length > border(baseOf(launcher));
        if (route !== 'short line' && !long) throw new Error('not a long line: ' + tail);
        return { route, exe };
      });
      // Git's own answer is asked once and holds for every route; the four starts do not wait for each other.
      const [want, ...answers] = await Promise.all(
        [real, ...ours.map((o) => o.exe)].map((exe) => start(exe, tail, env)),
      );
      for (const [i, { route }] of ours.entries()) {
        const same = JSON.stringify(want) === JSON.stringify(answers[i]);
        t.check(same, route + ': ' + label, JSON.stringify({ want, got: answers[i] }));
      }
    }
  }
  for (const [route, launcher] of Object.entries(routes))
    t.check(fs.readdirSync(path.join(baseOf(launcher), 'run')).length === 0, route + ': no text is left on the disk');
  t.section('the file is gone before bash reads it');
  const lost = await start(
    path.join(git, 'usr', 'bin', 'bash.exe'),
    '@"' + path.join(t.dir('empty'), '1-2.args') + '"',
  );
  t.equal(lost.code, 127, 'bash ends with an error');
  t.includes(lost.err, 'No such file or directory', 'that says so');
  t.section("options for Git's launcher");
  const cd = '--cd=' + windows + ' -c ' + quoted('pwd') + ' x';
  t.equal(
    (await start(routes['long line']!.bash, cd)).out,
    (await start(path.join(git, 'bin', 'bash.exe'), cd)).out,
    'they still reach it',
  );
}

async function neverLong(t: Harness, shipped: string): Promise<void> {
  t.section('what the started program gets');
  const root = t.dir('fake git');
  for (const dir of ['bin', 'usr\\bin']) fs.mkdirSync(path.join(root, dir), { recursive: true });
  const fake = path.join(root, 'bin', 'bash.exe');
  const source = path.join(t.packageRoot, 'src', 'selftest', 'fixtures', 'bash-launcher', 'FakeBash.cs');
  const built = await runProcess(CSC, ['/nologo', '/out:' + fake, source]);
  t.equal(built.status, 0, 'the stand-in for Git Bash compiles');
  for (const name of ['bash.exe', 'sh.exe']) fs.copyFileSync(fake, path.join(root, 'usr', 'bin', name));
  const base = t.dir('launcher');
  const launcher = await installBashLauncher({ shipped, gitRoot: root, base, border: 300, wordLimit: 200 });
  const run = path.join(base, 'run');
  const tail = (size: number): string => '-c "echo ' + 'x'.repeat(size) + '" name';

  const short = await start(launcher.bash, tail(20));
  t.includes(short.out, '" ' + tail(20) + '\r\n', 'a short line arrives as it was written');
  t.equal(short.code, 5, 'with the exit code of the program');
  const long = await start(launcher.bash, tail(150) + ' ' + 'y'.repeat(150));
  t.check(/^LINE .{1,300}\r\n/.test(long.out), 'a long line is short when it arrives', long.out);
  t.excludes(long.out.split('\n')[0]!, 'xxx', 'without the text');
  t.includes(long.out, 'TEXT  ' + tail(150) + ' yyy', 'the text is in the file, as it was written');
  t.includes(long.out, 'RIGHTS only this user', 'which only this user may open');
  t.includes(long.out, 'MSYS \r\n', 'and nothing in the environment changed');
  const word = await start(launcher.bash, tail(400));
  t.includes(word.out, 'MSYS noglob', 'a word glob() would cut goes around glob()');

  t.section('when it goes wrong');
  for (const exe of [launcher.bash, path.join(launcher.pathFolder, 'bash.exe')]) {
    const child = spawn(exe, [tail(400)], {
      windowsVerbatimArguments: true,
      windowsHide: true,
      env: { ...process.env, FAKE_BASH_WAIT: '1' },
    });
    let out = '';
    child.stdout.setEncoding('utf8').on('data', (d: string) => (out += d));
    await t.waitFor(() => out.includes('TEXT'), 30000);
    t.equal(fs.readdirSync(run).length, 1, 'the file is there while the command runs');
    const pid = Number(/^PID (\d+)/m.exec(out)?.[1]);
    child.kill();
    const gone = await t.waitFor(() => fs.readdirSync(run).length === 0, 10000);
    t.check(!!gone, 'and gone when the launcher is killed');
    if (exe === launcher.bash) {
      process.kill(pid); // Git's own launcher leaves its bash running too
    } else {
      t.check(!!(await t.waitFor(() => !isAlive(pid), 10000)), 'ending the launcher on PATH ends its bash');
    }
  }
  fs.rmdirSync(run);
  const refused = await start(launcher.bash, tail(400));
  t.equal(refused.code, 126, 'a text that cannot be handed over is an error');
  t.equal(refused.out, '', 'and nothing was started');
  t.includes(refused.err, 'the command was not run', 'and the caller is told');
}

export const bashLauncherSuite: Suite = {
  name: 'bash-launcher',
  title: 'Git Bash launcher: long commands reach bash whole, and never as a long command line',
  live: true,
  covers: ['sandbox/bash-launcher/', 'src/selftest/fixtures/bash-launcher/', 'scripts/build-bash-launcher.mjs'],
  run: async (t) => {
    const folder = path.join(t.packageRoot, 'sandbox', 'bash-launcher');
    const shipped = path.join(folder, 'bash.exe');
    t.section('build');
    const source = fs.readFileSync(path.join(folder, 'bash-launcher.c'));
    const hash = crypto.createHash('sha256').update(source).digest('hex');
    t.check(
      fs.readFileSync(shipped).includes('bash-launcher source ' + hash),
      'bash.exe was built from this bash-launcher.c (node scripts/build-bash-launcher.mjs)',
    );
    await neverLong(t, shipped);
    const git = gitRoot();
    if (git) await sameAsGit(t, git, shipped);
    else t.skip('the comparison with Git Bash (no Git for Windows here)');
  },
};
