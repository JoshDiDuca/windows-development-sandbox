import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Toolchains } from '../../../core/types.js';
import { dataDir, localDir, logsDir } from '../../runtime/paths.js';
import { startOutside } from '../../hygiene/outside.js';
import { exists, mkdirp } from '../../runtime/fs.js';
import { execOutputAsync } from '../../runtime/process.js';
import { ensureCompiledAsync } from '../../runtime/csc.js';
import { arch, tool, type ToolEnv } from '../tool-env.js';
import { wanted } from '../detect.js';
import { cargoLinkerVar } from '../../../shared/memory/index.js';
import { linkerSlots } from '../../governor/decide.js';
import { errMsg } from '../../../core/util/errors.js';
import { log, warn } from '../../runtime/log.js';
import { chooseLocalBase, stripBuildCaps } from './cargo-config.js';
import { BUILD_DISK } from '../../builddisk/plan.js';
import { buildDiskGrowthPaused, buildDiskMounted, readBuildDiskStatus } from '../../builddisk/status.js';

export { resolveTargetDir, stripBuildCaps } from './cargo-config.js';

/** The sandbox-disk folder with one build folder per checkout when targetDir is "local" (the cargo shim reads it). */
const localTargets = (): string => path.join(localDir, 'cargo-target');

/**
 * Where "local" targets go for the shells and sessions that start from now: the build disk when it is attached
 * (so they survive the wipe), else the sandbox disk. Read once per environment, never changes a running build.
 */
function targetBase(): { readonly base: string; readonly onDisk: boolean } {
  const status = readBuildDiskStatus();
  // This launch's own word only; a paused disk (the PC's drive is nearly full) takes no new targets.
  const usable = status?.state === 'ready' && buildDiskMounted(status) && !buildDiskGrowthPaused(status);
  return chooseLocalBase(usable, exists(path.join(BUILD_DISK.mount, '.builddisk', 'ready')), localTargets());
}

/** One summary line for the agent: where cargo builds. */
export function targetSummary(rust: Toolchains['rust']): string {
  const target = cargoTarget(rust.targetDir);
  if (target) return 'rust builds: ' + target + ' (CARGO_TARGET_DIR)';
  if (rust.targetDir === 'local') {
    const { base, onDisk } = targetBase();
    return (
      'rust builds: ' +
      base +
      '\\<checkout>-<hash> on the ' +
      (onDisk ? 'build disk (kept between sandboxes)' : 'sandbox disk') +
      ', one per checkout'
    );
  }
  return rust.targetDir === 'shared'
    ? 'rust builds: target\\ in each project (shared with this PC)'
    : 'rust builds: target\\sandbox in each project (on the mapped workspace)';
}

/**
 * Where cargo builds: shared with the PC's target\, one on the sandbox's disk, or a path. "separate" and "local"
 * set no variable:
 * the cargo shim (sandbox/csharp/CargoShim.cs) gives every checkout its own target\sandbox, so git worktrees of several
 * agents never overwrite each other's builds.
 */
const cargoTarget = (targetDir: Toolchains['rust']['targetDir']): string | null => {
  if (targetDir === 'shared' || targetDir === 'separate' || targetDir === 'local') return null;
  return targetDir;
};

/** "separate" and "local": tools\shims\cargo\cargo.exe in front of the real cargo, run with the checkout's target. */
export async function cargoShim(env: ToolEnv, rust: Toolchains['rust']): Promise<void> {
  const real = path.join(tool('rust', 'cargo', 'bin'), 'cargo.exe');
  if ((rust.targetDir !== 'separate' && rust.targetDir !== 'local') || !exists(real)) return;
  const dir = mkdirp(tool('shims', 'cargo'));
  fs.copyFileSync(await ensureCompiledAsync('cargoshim'), path.join(dir, 'cargo.exe'));
  env.prepend.unshift(dir);
  env.vars.AGENT_REAL_CARGO = real;
}

/**
 * GNU host: Rust links through tools\shims\linkgate.exe (sandbox/csharp/LinkGate.cs), which lets only `linkSlots` links
 * run at once in the whole sandbox and, with linker "lld", has MinGW's gcc use Rust's own lld instead of GNU ld.
 */
export async function linkGate(env: ToolEnv, rust: Toolchains['rust'], host: string): Promise<void> {
  const gcc = tool('mingw', 'mingw64', 'bin', 'gcc.exe');
  if (!host.endsWith('-pc-windows-gnu') || !exists(gcc)) return;
  const gate = path.join(mkdirp(tool('shims')), 'linkgate.exe');
  fs.copyFileSync(await ensureCompiledAsync('linkgate'), gate);
  // lld links use little memory: "auto" gates nothing (a slot per processor; the shim allows at most 32).
  const cpus = Math.min(32, Math.max(1, os.cpus().length));
  const slots =
    rust.linkSlots !== 'auto'
      ? rust.linkSlots
      : rust.linker === 'lld'
        ? cpus
        : linkerSlots(os.totalmem() / 1024 ** 2, os.cpus().length);
  env.vars.AGENT_LINK_SLOTS = String(slots);
  env.vars.AGENT_REAL_LINKER = gcc;
  env.vars.CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER = gate;
  const rustEnv = { ...process.env, RUSTUP_HOME: tool('rust', 'rustup'), CARGO_HOME: tool('rust', 'cargo') };
  const sysroot =
    rust.linker === 'lld'
      ? await execOutputAsync(tool('rust', 'cargo', 'bin', 'rustc.exe'), ['--print', 'sysroot'], { env: rustEnv })
      : '';
  const lld = sysroot ? path.join(sysroot, 'lib', 'rustlib', host, 'bin', 'gcc-ld') : '';
  if (lld && exists(path.join(lld, 'ld.lld.exe'))) env.vars.AGENT_LLD_DIR = lld;
  env.summary.push(
    'rust linking: ' +
      (env.vars.AGENT_LLD_DIR ? 'lld' : 'GNU ld') +
      (rust.linkSlots === 'auto' && rust.linker === 'lld' ? '' : ', at most ' + env.vars.AGENT_LINK_SLOTS + ' at once'),
  );
}

/**
 * MSVC host: link.exe writes an executable into a mapped folder (the workspace, C:\AgentData) as all zeros, so a
 * fresh build script or test program fails with "The file or directory is corrupted and unreadable" (os error 1392).
 * Rust's own lld (a copy of rust-lld.exe named lld-link.exe, which is how lld picks its mode) writes them whole.
 * `rust.linker` "gnu" keeps link.exe; a linker the user set for the target wins.
 */
export async function lldLink(env: ToolEnv, rust: Toolchains['rust'], host: string): Promise<void> {
  if (!host.endsWith('-pc-windows-msvc') || rust.linker !== 'lld') return;
  const variable = cargoLinkerVar(host);
  if (process.env[variable]) return;
  const rustEnv = { ...process.env, RUSTUP_HOME: tool('rust', 'rustup'), CARGO_HOME: tool('rust', 'cargo') };
  const sysroot = await execOutputAsync(tool('rust', 'cargo', 'bin', 'rustc.exe'), ['--print', 'sysroot'], {
    env: rustEnv,
  });
  const lld = sysroot ? path.join(sysroot, 'lib', 'rustlib', host, 'bin', 'rust-lld.exe') : '';
  if (!lld || !exists(lld)) return;
  const shim = path.join(mkdirp(tool('shims')), 'lld-link.exe');
  fs.copyFileSync(lld, shim);
  env.vars[variable] = shim;
  env.summary.push('rust linking: lld (link.exe writes empty files into mapped folders)');
}

/**
 * sccache's server, started at boot outside every session's job (and never idle-stopped), so every session's compiles
 * find one that does not end with the session that would otherwise have started it. Skipped when sccache is not
 * installed; a server that already runs just answers "already running".
 */
export async function startSccacheServer(env: ToolEnv): Promise<void> {
  const exe = path.join(tool('rust', 'cargo', 'bin'), 'sccache.exe');
  if (!exists(exe)) return;
  env.vars.SCCACHE_IDLE_TIMEOUT = '0';
  // The server reads its settings (cache folder, size ...) from its own environment: give it the toolchain's too, so a
  // server started by a session's compile would have been set up the same way.
  const started = await startOutside(exe, ['--start-server'], path.join(logsDir, 'sccache.log'), localDir, {
    ...process.env,
    SCCACHE_DIR: path.join(dataDir, 'cache', 'sccache'),
    ...env.vars,
    SCCACHE_IDLE_TIMEOUT: '0',
  });
  if (started)
    log(
      'sccache: one server for every session, outside the session jobs (log: ' +
        path.join(logsDir, 'sccache.log') +
        ')',
    );
}

/** Once per config.toml: writes the backup (never over an existing one), then the text without the caps. */
function removeCargoCaps(file: string, env: ToolEnv): void {
  const stripped = stripBuildCaps(fs.readFileSync(file, 'utf8'));
  if (stripped === null) return;
  const backup = file + '.before-parity';
  if (!exists(backup)) fs.copyFileSync(file, backup);
  // A mapped folder refuses rename-over: write beside it, remove the old file, then rename.
  const next = file + '.new';
  fs.writeFileSync(next, stripped);
  fs.rmSync(file, { force: true });
  fs.renameSync(next, file);
  log('cargo config.toml: removed jobs / incremental = false (backup config.toml.before-parity)');
  env.summary.push('cargo: jobs / incremental caps removed from config.toml (backup config.toml.before-parity)');
}

/**
 * Cargo defaults that fit Windows: with no $CARGO_HOME\config.toml yet, the GNU host gets only line tables as debug
 * info (full debug info made test executables bigger than the 2 GB Windows allows); no `jobs` (cargo uses every
 * processor). An existing config.toml loses an old `jobs` / `incremental = false` cap once (removeCargoCaps).
 */
export function cargoDefaults(env: ToolEnv, host: string): void {
  const file = tool('rust', 'cargo', 'config.toml');
  if (!exists(path.dirname(file))) return;
  if (exists(file)) {
    try {
      removeCargoCaps(file, env);
    } catch (e) {
      warn('cargo config.toml: the jobs / incremental caps could not be removed: ' + errMsg(e));
    }
    return;
  }
  if (!host.endsWith('-gnu')) return;
  fs.writeFileSync(
    file,
    [
      '# Written by windows-development-sandbox once; edit freely, it is never overwritten.',
      '[profile.dev]',
      'debug = "line-tables-only"',
      '',
      '[profile.test]',
      'debug = "line-tables-only"',
      '',
    ].join('\n'),
  );
}

/**
 * Where cargo builds and where sccache keeps its cache. Cargo fingerprints hold absolute paths and the host toolchain,
 * so a target\\ shared with builds on the PC rebuilds every time the side changes: "separate" (the default) keeps a
 * sandbox one next to it. sccache's cache persists unless the project sets SCCACHE_DIR itself.
 */
export function rustCaches(rust: Toolchains['rust']): Record<string, string> {
  const target = cargoTarget(rust.targetDir);
  return {
    ...(target ? { CARGO_TARGET_DIR: target } : {}),
    ...(rust.targetDir === 'local' ? { AGENT_CARGO_LOCAL_BASE: targetBase().base } : {}),
    ...(process.env.SCCACHE_DIR ? {} : { SCCACHE_DIR: path.join(dataDir, 'cache', 'sccache') }),
  };
}

/** "auto": the msvc host when the MSVC step runs (as on most PCs), else GNU with MinGW. */
export function rustHost(config: Toolchains): string {
  if (config.rust.host !== 'auto') return config.rust.host;
  const cpu = arch === 'arm64' ? 'aarch64' : 'x86_64';
  // Unreal's Visual Studio is a full MSVC too (rustc finds it through the Setup API).
  const msvc = wanted(config.msvc.enabled, 'msvc') || wanted(config.unreal.enabled, 'unreal');
  return cpu + (msvc ? '-pc-windows-msvc' : '-pc-windows-gnu');
}
