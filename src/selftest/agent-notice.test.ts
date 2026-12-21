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
          'C:\\Mirror\\F\\AgentProjects',
        ],
        denied: ['C:\\AgentData\\secrets'],
        subst: [{ letter: 'F', target: 'C:\\Mirror\\F' }],
        workspace,
        project: 'demo',
      }),
    );
    const env = { ...process.env, AGENT_DAEMON_STATE_DIR: state, TEMP: temp, TMP: temp };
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
    const first = post(at + 1000);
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
    const times = [write(workspace + '\\a'), ask('session-start', '{}'), post(at + 40 * 60 * 1000)].map((r) => r.ms);
    // Generous: a busy test machine; the hook's own budget is 100 ms when idle.
    t.check(Math.max(...times) < 1500, 'each call is quick (' + times.join(', ') + ' ms)');
  },
};
