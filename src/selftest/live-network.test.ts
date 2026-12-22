// Live: the sandbox's allowOnly proxy (the real bundled runtime\netproxy.js) and the PC-side port forwarder, on
// loopback only; and that the cargo shim compiles with the compiler that ships with Windows.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { hostToolsSources } from '../host/native.js';
import { startPortForwards } from '../host/network/index.js';
import { PROXY_PORT, relayPort } from '../shared/network/index.js';
import { CSC } from './support/live.js';
import type { Suite } from './support/suite.js';

/** A TCP server that answers every line with "echo:<line>". */
const echoServer = (port = 0): Promise<net.Server> =>
  new Promise((resolve) => {
    const server = net.createServer((s) => s.on('data', (d) => s.write('echo:' + d.toString())));
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
const portOf = (server: net.Server): number => (server.address() as net.AddressInfo).port;

/** Sends `text` after `preamble` (a CONNECT) and resolves with everything received within a short while. */
const talk = (port: number, preamble: string, text: string): Promise<string> =>
  new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    let got = '';
    socket.on('data', (d) => {
      got += d.toString();
      if (preamble && got.includes('\r\n\r\n') && got.startsWith('HTTP/1.1 200') && !got.includes('echo:'))
        socket.write(text);
    });
    socket.on('error', () => resolve(got));
    socket.on('connect', () => socket.write(preamble || text));
    setTimeout(() => {
      socket.destroy();
      resolve(got);
    }, 1500);
  });

export const liveNetworkSuite: Suite = {
  name: 'live-network',
  runsEntries: ['src/guest/entries/netproxy.ts'],
  title: 'live: allowOnly proxy, port forwarding, cargo shim',
  live: true,
  run: async (t, f) => {
    t.section('allowOnly proxy');
    const gen = await f.launch(
      {},
      { config: { ...f.baseConfig, network: { ...f.baseConfig.network, allowOnly: ['localhost'] } } },
    );
    const echo = await echoServer();
    const proxy = spawn(process.execPath, [path.join(gen.launchPath, 'runtime', 'netproxy.js')], {
      env: { ...process.env, AGENT_LAUNCH_DIR: gen.launchPath, AGENT_DATA_DIR: t.dir('netproxy-data') },
      stdio: 'ignore',
    });
    try {
      const up = await t.waitFor(
        () =>
          new Promise<boolean>((resolve) => {
            const s = net.connect(PROXY_PORT, '127.0.0.1', () => {
              s.destroy();
              resolve(true);
            });
            s.on('error', () => resolve(false));
          }),
        10000,
        200,
      );
      t.check(Boolean(up), 'the proxy listens on localhost');
      const allowed = await talk(
        PROXY_PORT,
        'CONNECT localhost:' + portOf(echo) + ' HTTP/1.1\r\nHost: localhost\r\n\r\n',
        'hi',
      );
      t.check(
        allowed.startsWith('HTTP/1.1 200') && allowed.includes('echo:hi'),
        'an allowed host is tunnelled through',
        allowed,
      );
      const blocked = await talk(PROXY_PORT, 'CONNECT example.com:443 HTTP/1.1\r\nHost: example.com\r\n\r\n', '');
      t.check(blocked.startsWith('HTTP/1.1 403'), 'any other host is refused (403)', blocked);
    } finally {
      proxy.kill();
      echo.close();
    }

    t.section('port forwarding');
    const relay = await echoServer(relayPort(0));
    const free = await echoServer();
    const pcPort = portOf(free);
    free.close();
    await new Promise((r) => setTimeout(r, 200));
    let asked = 0;
    const stop = startPortForwards([{ pc: pcPort, sandbox: 3000 }], () => {
      asked++;
      return '127.0.0.1';
    });
    await new Promise((r) => setTimeout(r, 300));
    const forwarded = await talk(pcPort, '', 'ping');
    const again = await talk(pcPort, '', 'ping');
    const askedWhileUp = asked;
    relay.close();
    await talk(pcPort, '', 'ping');
    await talk(pcPort, '', 'ping');
    stop();
    t.equal([forwarded, again], ['echo:ping', 'echo:ping'], "localhost:<pc> on this PC reaches the sandbox's relay");
    t.check(
      askedWhileUp === 1 && asked > 1,
      "the sandbox's address is looked up once, and again after a connection failed",
      askedWhileUp + ', ' + asked,
    );

    t.section('cargo shim');
    const out = path.join(t.dir('cargoshim'), 'cargo.exe');
    const compiled = spawnSync(
      CSC,
      ['/nologo', '/optimize', '/out:' + out, path.join(gen.launchPath, 'sandbox', 'csharp', 'CargoShim.cs')],
      { encoding: 'utf8' },
    );
    t.check(
      compiled.status === 0,
      'CargoShim.cs compiles with the .NET Framework compiler (C# 5)',
      compiled.stdout + compiled.stderr,
    );
    const shimDir = t.dir('cargoshim-target');
    const shimProbe = path.join(shimDir, 'Probe.cs');
    fs.writeFileSync(
      shimProbe,
      [
        'using System;',
        'static class Probe',
        '{',
        '    static int Main()',
        '    {',
        '        Console.WriteLine(CargoShim.TargetOf(@"C:\\Projects\\a\\game", null));',
        '        Console.WriteLine(CargoShim.TargetOf(@"C:\\Projects\\a\\game", @"C:\\Local\\cargo-target"));',
        '        Console.WriteLine(CargoShim.TargetOf(@"c:\\projects\\a\\game\\", @"C:\\Local\\cargo-target"));',
        '        Console.WriteLine(CargoShim.TargetOf(@"C:\\Projects\\b\\game", @"C:\\Local\\cargo-target"));',
        '        Console.WriteLine(CargoShim.PickTarget(true, "D", "L") + CargoShim.PickTarget(false, "D", "L"));',
        '        string ok = "{\\"state\\": \\"ready\\", \\"launchId\\": \\"abc\\"}";',
        '        Console.WriteLine(CargoShim.StatusUsable(ok, "abc") + " " + CargoShim.StatusUsable(ok, "abd") + " " +',
        '            CargoShim.StatusUsable(ok.Replace("ready", "preparing"), "abc") + " " +',
        '            CargoShim.StatusUsable(ok.Replace("}", ", \\"paused\\": true}"), "abc"));',
        '        return 0;',
        '    }',
        '}',
      ].join('\r\n'),
    );
    const shimProbeExe = path.join(shimDir, 'Probe.exe');
    const builtShim = spawnSync(
      CSC,
      [
        '/nologo',
        '/main:Probe',
        '/out:' + shimProbeExe,
        shimProbe,
        path.join(gen.launchPath, 'sandbox', 'csharp', 'CargoShim.cs'),
      ],
      { encoding: 'utf8' },
    );
    t.check(builtShim.status === 0, 'CargoShim target probe compiles', builtShim.stdout + builtShim.stderr);
    const shimLines = spawnSync(shimProbeExe, [], { encoding: 'utf8', timeout: 30000 }).stdout.trim().split(/\r?\n/);
    t.equal(shimLines[0], 'C:\\Projects\\a\\game\\target\\sandbox', 'separate: target\\sandbox in the checkout');
    t.check(
      /^C:\\Local\\cargo-target\\game-[0-9a-f]{8}$/.test(shimLines[1] ?? ''),
      'local: one folder per checkout under the base',
      shimLines[1],
    );
    t.equal(
      shimLines[2],
      shimLines[1],
      'local: the same checkout always gets the same folder (case and slash agnostic)',
    );
    t.equal(shimLines[4], 'DL', 'build disk: the disk once ready, the sandbox disk before (decided on every run)');
    t.equal(shimLines[5], 'True False False False', "build disk: only this launch's ready, unpaused status counts");
    t.check(
      shimLines[3] !== shimLines[1],
      'local: two checkouts with the same name get different folders',
      shimLines[3],
    );
    const pageSource = fs.readFileSync(
      path.join(gen.launchPath, 'sandbox', 'csharp', 'SandboxTools', 'PageFile.cs'),
      'utf8',
    );
    const startKeep = Number(/StartKeepFreeMb = (\d+);/.exec(pageSource)?.[1] ?? 0);
    t.check(
      startKeep >= 12288,
      'the pagefile starts with at least 12 GB of C: kept free for builds (it grows later, keeping 10 GB)',
      String(startKeep),
    );

    t.section('SandboxTools and HostTools');
    const csharp = (...parts: string[]): string[] => {
      const dir = path.join(...parts);
      return fs
        .readdirSync(dir)
        .filter((n) => n.endsWith('.cs'))
        .map((n) => path.join(dir, n));
    };
    const sandboxTools = path.join(t.dir('sandbox-tools'), 'SandboxTools.exe');
    const builtTools = spawnSync(
      CSC,
      [
        '/nologo',
        '/optimize',
        '/target:winexe',
        '/out:' + sandboxTools,
        ...csharp(gen.launchPath, 'sandbox', 'csharp', 'SandboxTools'),
      ],
      { encoding: 'utf8' },
    );
    t.check(builtTools.status === 0, 'SandboxTools compiles (C# 5)', builtTools.stdout + builtTools.stderr);
    const memoryDir = t.dir('memory-log');
    // No session.json: no firewall rule, no listener and nothing published from a test.
    const noSession = path.join(memoryDir, 'no-session.json');
    spawnSync(sandboxTools, ['memory-log', '--once', '--dir', memoryDir, '--session', noSession], { timeout: 60000 });
    const logs = fs.readdirSync(memoryDir).filter((n) => /^memory-\d{8}-\d{6}\.log$/.test(n));
    const lines = logs.length ? fs.readFileSync(path.join(memoryDir, logs[0]), 'utf8').trim().split(/\r?\n/) : [];
    t.check(
      lines[0].includes('time     | RAM used/total MB') &&
        lines.some((l) =>
          /^\d\d:\d\d:\d\d \| \d+\/\d+ \| \d+\/\d+ \| \d+\/\d+ \| local disk \d+ ms, .* \| \d+ processes; /.test(l),
        ),
      'memory-log --once writes the header and a sample with the heartbeats',
      lines.join('\n'),
    );
    const pressure = fs.existsSync(path.join(memoryDir, 'memory-pressure.txt'))
      ? fs.readFileSync(path.join(memoryDir, 'memory-pressure.txt'), 'utf8')
      : '';
    t.check(
      /^(ok|high|critical) \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d RAM \d+\/\d+ MB, commit \d+\/\d+ MB, C: free \d+ MB/.test(
        pressure,
      ),
      'memory-pressure.txt holds the level and the numbers',
      pressure,
    );
    const pageDir = t.dir('page-file-sizing');
    const pageProbe = path.join(pageDir, 'Probe.cs');
    fs.writeFileSync(
      pageProbe,
      [
        'using System;',
        'static class Probe',
        '{',
        '    static int Main()',
        '    {',
        '        const long Gb = 1073741824L;',
        '        // Start: up to 8 GB, with 12 GB of C: kept free.',
        '        Console.WriteLine(SandboxPageFile.AutoSizeMb(43008, 38 * Gb, 0));',
        '        Console.WriteLine(SandboxPageFile.AutoSizeMb(4096, 150 * Gb, 0));',
        '        // Too little room: no paging file change.',
        '        Console.WriteLine(SandboxPageFile.AutoSizeMb(43008, 12 * Gb, 0));',
        '        // The 8 GB paging file already there counts as free: 10 + 8 - 12 = 6 GB.',
        '        Console.WriteLine(SandboxPageFile.AutoSizeMb(43008, 10 * Gb, 8 * Gb));',
        '        // Growing: C: keeps 10 GB free afterwards, never past the RAM size, never smaller.',
        '        Console.WriteLine(SandboxPageFile.GrowSizeMb(12288, 43008, 30 * Gb, 8 * Gb));',
        '        Console.WriteLine(SandboxPageFile.GrowSizeMb(12288, 43008, 4 * Gb, 8 * Gb));',
        '        Console.WriteLine(SandboxPageFile.GrowSizeMb(50000, 43008, 100 * Gb, 8 * Gb));',
        '        Console.WriteLine(SandboxPageFile.GrowSizeMb(8192, 43008, 100 * Gb, 8 * Gb));',
        '        return 0;',
        '    }',
        '}',
      ].join('\r\n'),
    );
    const probeExe = path.join(pageDir, 'Probe.exe');
    const builtProbe = spawnSync(
      CSC,
      [
        '/nologo',
        '/out:' + probeExe,
        pageProbe,
        path.join(gen.launchPath, 'sandbox', 'csharp', 'SandboxTools', 'PageFile.cs'),
      ],
      { encoding: 'utf8' },
    );
    t.check(builtProbe.status === 0, 'PageFile sizing compiles (C# 5)', builtProbe.stdout + builtProbe.stderr);
    const probed = spawnSync(probeExe, [], { encoding: 'utf8', timeout: 30000 });
    t.equal(
      probed.stdout.trim().split(/\r?\n/).join(','),
      '8192,4096,0,6144,12288,0,43008,0',
      'the paging file starts at up to 8 GB keeping 12 GB free, and grows keeping 10 GB free, capped at the RAM size',
    );
    const hostTools = path.join(t.dir('host-tools'), 'HostTools.exe');
    const builtHost = spawnSync(
      CSC,
      ['/nologo', '/optimize', '/out:' + hostTools, ...hostToolsSources(t.packageRoot)],
      { encoding: 'utf8' },
    );
    t.check(builtHost.status === 0, 'HostTools compiles (C# 5)', builtHost.stdout + builtHost.stderr);
    const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    const ofSleeper = ['--pid', String(sleeper.pid)];
    const born = spawnSync(hostTools, ['process-start', ...ofSleeper], { encoding: 'utf8' }).stdout.trim();
    const wrong = spawnSync(hostTools, ['process-end', ...ofSleeper, '--start', String(BigInt(born || 0) + 1n)]).status;
    const stillThere = spawnSync(hostTools, ['process-start', ...ofSleeper], { encoding: 'utf8' }).stdout.trim();
    const right = spawnSync(hostTools, ['process-end', ...ofSleeper, '--start', born]).status;
    sleeper.kill();
    t.equal(
      [wrong, stillThere === born && born !== '', right],
      [3, true, 0],
      'HostTools process-end ends a process only when it started when the record says',
    );
    const events = spawnSync(hostTools, ['stop-events', '--since', new Date(Date.now() - 86400000).toISOString()], {
      encoding: 'utf8',
      timeout: 60000,
    });
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(events.stdout);
    } catch {
      /* checked below */
    }
    t.check(
      Array.isArray(parsed) &&
        parsed.every(
          (e) =>
            typeof e.at === 'string' &&
            typeof e.id === 'number' &&
            typeof e.provider === 'string' &&
            typeof e.process === 'string',
        ),
      'HostTools stop-events prints a JSON list of { at, id, provider, process }',
      events.stdout.slice(0, 500) + events.stderr,
    );
    const plain = Buffer.from('a saved login').toString('base64');
    const sealed = spawnSync(hostTools, ['protect'], { encoding: 'utf8', input: plain });
    const opened = spawnSync(hostTools, ['unprotect'], { encoding: 'utf8', input: sealed.stdout });
    t.check(
      sealed.status === 0 && sealed.stdout !== plain && opened.status === 0 && opened.stdout === plain,
      'HostTools protect and unprotect round-trip through DPAPI',
      sealed.stderr + opened.stderr,
    );
    t.equal(
      spawnSync(hostTools, ['unprotect'], { encoding: 'utf8', input: 'not base64!' }).status,
      1,
      'HostTools unprotect refuses bad input',
    );
    t.equal(
      spawnSync(hostTools, ['stop-events'], { encoding: 'utf8' }).status,
      2,
      'HostTools without --since prints its usage',
    );
  },
};
