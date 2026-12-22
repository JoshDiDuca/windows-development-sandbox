// Live: AgentNotice.exe (the managed-settings hooks): the file fence decides right, a broken input says nothing, the
// disk warning shows once and not again within 10 minutes. Compiled from the real source; state in a temp folder.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { CSC } from './support/live.js';
import type { Suite } from './support/suite.js';

interface Run {
  out: string;
  code: number | null;
  ms: number;
}

export const agentNoticeSuite: Suite = {
  name: 'agent-notice',
  title: 'live: the file fence allows project folders and refuses the rest; the disk notice shows once',
  live: true,
  covers: ['sandbox/csharp/AgentNotice.cs'],
  timeoutMs: 120000,
  run: (t) => {
    const home = t.dir('agent-notice');
    const exe = path.join(home, 'agentnotice.exe');
    const build = spawnSync(
      CSC,
      [
        '/nologo',
        '/optimize',
        '/target:exe',
        '/out:' + exe,
        path.join(t.packageRoot, 'sandbox', 'csharp', 'AgentNotice.cs'),
      ],
      { encoding: 'utf8', windowsHide: true },
    );
    t.check(build.status === 0, 'AgentNotice compiles', (build.stdout ?? '') + (build.stderr ?? ''));
    if (build.status !== 0) return;

    const state = path.join(home, 'state');
    const hygiene = path.join(state, 'hygiene');
    fs.mkdirSync(hygiene, { recursive: true });
    const temp = path.join(home, 'temp');
    fs.mkdirSync(temp, { recursive: true });
    const workspace = 'C:\\Projects\\AgentProjects\\demo';
    fs.writeFileSync(
      path.join(hygiene, 'locations.json'),
      JSON.stringify({
        locations: [{ guest: 'C:\\', label: "this sandbox's own disk, wiped on close" }],
        allowed: [
          workspace,
          'C:\\Projects\\AgentProjects',
          'C:\\AgentData',
          'C:\\nvm\\work',
          'C:\\BuildDisk',
          'C:\\Mirror\\F\\AgentProjects',
        ],
        denied: ['C:\\AgentData\\secrets'],
        subst: [{ letter: 'F', target: 'C:\\Mirror\\F' }],
        workspace,
        project: 'demo',
      }),
    );
    const env = { ...process.env, AGENT_DAEMON_STATE_DIR: state, TEMP: temp, TMP: temp, AGENTNOTICE_TEST: '1' };
    const ask = (mode: string, input: string, extra: Record<string, string> = {}): Run => {
      const started = Date.now();
      const r = spawnSync(exe, [mode], { input, encoding: 'utf8', windowsHide: true, env: { ...env, ...extra } });
      return { out: r.stdout.trim(), code: r.status, ms: Date.now() - started };
    };
    const write = (p: string, cwd = workspace): Run =>
      ask('pre-file', JSON.stringify({ cwd, tool_name: 'Write', tool_input: { file_path: p } }));
    const denied = (r: Run): boolean => r.code === 0 && r.out.includes('"permissionDecision":"deny"');

    t.section('the file fence');
    t.check(write(workspace + '\\a.txt').out === '', 'inside the workspace: allowed');
    t.check(denied(write('C:\\foo\\x.txt')), 'C:\\foo\\x.txt: denied');
    t.check(write(path.join(temp, 'x')).out === '', '%TEMP%: allowed');
    t.check(denied(write('C:\\Projects\\AgentProjectsX\\a')), 'a folder that only starts like a root: denied');
    t.check(write('F:\\AgentProjects\\p\\a.txt').out === '', 'a subst path onto an allowed root: allowed');
    t.check(denied(write('F:\\Other\\a.txt')), 'a subst path elsewhere: denied');
    t.check(write('src\\a.ts').out === '', 'a relative path with cwd in the workspace: allowed');
    t.check(denied(write('..\\..\\..\\x.txt')), 'a relative path that leaves the roots: denied');
    t.check(denied(write(workspace + '\\..\\..\\..\\Windows\\x')), '.. cannot climb out of a root: denied');
    t.check(denied(write('C:\\AgentData\\secrets\\k.json')), 'C:\\AgentData\\secrets: denied');
    t.check(write('C:\\AgentData\\state\\x').out === '', 'C:\\AgentData: allowed');
    t.check(write('/c/nvm/work/p/a.txt').out === '', 'the Git Bash form of an allowed path: allowed');
    t.check(write('\\\\server\\share\\a.txt').out === '', "a UNC path: not this hook's business");
    // Paths Win32 reads differently from a plain prefix match: none of them may get through.
    t.check(
      denied(write('C:\\AgentData\\secrets\\x.json::$DATA')),
      'a secret through its NTFS data stream (::$DATA): denied',
    );
    t.check(denied(write('C:\\AgentData\\secrets\\x.json:s')), 'a secret through a named stream: denied');
    t.check(denied(write('C:\\foo:bar')), 'a stream suffix does not make a denied folder allowed: denied');
    t.check(write(workspace + '\\a.txt:s').out === '', 'a stream on a file in the workspace: allowed');
    t.check(denied(write('\\\\.\\C:\\foo\\x')), 'a \\\\.\\ path: denied');
    t.check(denied(write('\\\\?\\C:\\foo\\x')), 'a \\\\?\\ path on C:: denied');
    t.check(write('\\\\?\\' + workspace + '\\x').out === '', 'a \\\\?\\ path inside the workspace: allowed');
    t.check(denied(write('\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1\\x')), 'a GLOBALROOT device path: denied');
    t.check(denied(write('\\\\.\\PhysicalDrive0')), 'a physical drive: denied');
    t.check(denied(write('C:\\AgentData\\SECRETS.\\x')), 'trailing dots on a folder name: denied');
    t.check(denied(write('C:\\AgentData\\secrets \\x')), 'a trailing space on a folder name: denied');
    const longDir = 'd'.repeat(40) + '\\';
    t.check(
      write(workspace + '\\' + longDir.repeat(8) + 'x.txt').out === '',
      'a 340-character path in the workspace: allowed',
    );
    t.check(denied(write('C:\\foo\\' + longDir.repeat(8) + 'x.txt')), 'a 340-character path under C:\\foo: denied');
    t.check(write('C:\\BuildDisk\\p\\x\\a.txt').out === '', 'the build disk: allowed');
    // A Write bigger than 1 MB: its path is still judged (the input is read up to 64 MB).
    const big = 'x'.repeat(3 * 1024 * 1024);
    const bigWrite = (p: string): Run =>
      ask('pre-file', JSON.stringify({ cwd: workspace, tool_input: { file_path: p, content: big } }));
    t.check(denied(bigWrite('C:\\foo\\x.txt')), 'a 3 MB Write outside: denied');
    t.check(bigWrite(workspace + '\\x.txt').out === '', 'a 3 MB Write inside: allowed');
    // Past the 64 MB cap the path is read from the start of the input; with none found the write is refused.
    const huge = 'y'.repeat(65 * 1024 * 1024);
    t.check(
      denied(
        ask(
          'pre-file',
          '{"cwd":"' +
            workspace.replace(/\\/g, '\\\\') +
            '","tool_input":{"file_path":"C:\\\\foo\\\\x","content":"' +
            huge +
            '"}}',
        ),
      ),
      'a 65 MB Write outside: denied',
    );
    t.check(
      ask('pre-file', '{"tool_input":{"content":"' + huge + '"}}').out.includes('"permissionDecision":"deny"'),
      'a 65 MB Write without a readable path: denied',
    );
    // The path after the content (found in the last 64 KB of a big input), allowed and denied.
    const cwdJson = '"cwd":"' + workspace.replace(/\\/g, '\\\\') + '"';
    t.check(
      denied(ask('pre-file', '{' + cwdJson + ',"tool_input":{"content":"' + huge + '","file_path":"C:\\\\foo\\\\x"}}')),
      'a 65 MB Write with its path last, outside: denied',
    );
    t.check(
      ask(
        'pre-file',
        '{' +
          cwdJson +
          ',"tool_input":{"content":"' +
          huge +
          '","file_path":"' +
          workspace.replace(/\\/g, '\\\\') +
          '\\\\x"}}',
      ).out === '',
      'a 65 MB Write with its path last, inside: allowed',
    );
    // A stdin that cannot be read (here: a write-only file) is refused, not waved through.
    {
      const fd = fs.openSync(path.join(home, 'writeonly.txt'), 'w');
      const r = spawnSync(exe, ['pre-file'], { stdio: [fd, 'pipe', 'pipe'], encoding: 'utf8', env, windowsHide: true });
      fs.closeSync(fd);
      t.check(
        r.status === 0 && r.stdout.includes('"permissionDecision":"deny"'),
        'a stdin that fails to read: denied, exit 0',
        r.stdout + r.stderr,
      );
    }
    const garbage = ask('pre-file', '{ not json');
    t.check(garbage.out === '' && garbage.code === 0, 'garbage input: no output, exit 0');
    const unknown = ask('nonsense', '{}');
    t.check(unknown.out === '' && unknown.code === 0, 'an unknown mode: no output, exit 0');
    const reason = write('C:\\foo\\x.txt').out;
    t.check(
      reason.includes(workspace.replace(/\\/g, '\\\\')) && reason.includes('nvm'),
      'the reason names where to write',
    );

    t.section('the disk notice');
    const at = Date.UTC(2026, 11, 20, 12, 0, 0);
    const status = {
      updatedAt: new Date(at).toISOString(),
      disk: {
        freeGb: 6.1,
        totalGb: 40,
        level: 'low',
        since: new Date(at).toISOString(),
        growing: [{ path: 'C:\\nvm\\cargo-target\\game', sizeGb: 11, grewGb: 3.2, minutes: 10 }],
        largest: [],
        cleaned: [],
      },
      sessions: [],
    };
    fs.writeFileSync(path.join(hygiene, 'status.json'), JSON.stringify(status));
    const post = (now: number): Run =>
      ask('post-tool', JSON.stringify({ session_id: 'abc-123', tool_name: 'Bash' }), { AGENTNOTICE_NOW: String(now) });
    const flag = path.join(hygiene, 'notice.due');
    fs.writeFileSync(flag, '1');
    const first = post(at + 1000);
    t.check(!fs.existsSync(flag), 'the due flag is gone once the notice was looked at');
    t.check(first.out.includes('[sandbox] C:') && first.out.includes('6.1 GB free'), 'a low disk is told', first.out);
    t.check(first.out.includes('cargo-target'), 'the fastest-growing folder is named', first.out);
    t.check(post(at + 5 * 60 * 1000).out === '', 'not again within 10 minutes');
    t.check(post(at + 11 * 60 * 1000).out === '', 'a status older than 5 minutes says nothing');
    fs.writeFileSync(
      path.join(hygiene, 'status.json'),
      JSON.stringify({ ...status, updatedAt: new Date(at + 11 * 60 * 1000).toISOString() }),
    );
    t.check(post(at + 11 * 60 * 1000 + 1000).out.includes('6.1 GB free'), 'again after 10 minutes');
    fs.writeFileSync(path.join(hygiene, 'status.json'), '{ half a fi');
    t.check(post(at + 30 * 60 * 1000).out === '', 'a half-written status says nothing');

    t.section('speed');
    // The best of five per mode: a loaded test machine slows single calls by seconds; the hook's own budget is
    // 100-150 ms when idle.
    const best = (call: () => Run): number => Math.min(...[1, 2, 3, 4, 5].map(() => call().ms));
    const times = [
      best(() => write(workspace + '\\a')),
      best(() => ask('session-start', '{}')),
      best(() => post(at + 40 * 60 * 1000)),
    ];
    t.check(Math.max(...times) < 2000, 'each call is quick (best of five: ' + times.join(', ') + ' ms)');
  },
};
