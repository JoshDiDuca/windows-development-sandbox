// MSVC's link.exe and lib.exe leave files full of zeros when they write onto a mapped folder (the workspace share).
// This puts sandbox/csharp/LinkShim.cs in their place inside the sandbox's own MSVC copies (the saved Visual Studio and
// the portable tools\msvc, both on the data disk, never the PC's); link-shim-install.ts has the layout and the rules.
// Every MSBuild, CMake, setuptools and UnrealBuildTool run calls link.exe by full path, so only swapping the file
// reaches them all. It runs on every boot that uses MSVC, so an older shim, a fresh tree or a new MSVC version is
// always put right.
import { ensureCompiledAsync, helperSourceHash } from '../../runtime/csc.js';
import { warn } from '../../runtime/log.js';
import type { ToolEnv } from '../tool-env.js';
import { installShim, shimSummary } from './link-shim-install.js';

/** The call for the toolchain steps: installs the shim and tells the agent in the summary how linking stands. */
export async function linkShimStep(env: ToolEnv, msvcRoot: string): Promise<void> {
  const state = await installShim(msvcRoot, {
    source: helperSourceHash('linkshim'),
    build: () => ensureCompiledAsync('linkshim'),
    warn,
  });
  const line = shimSummary(state);
  if (line) env.summary.push(line);
}
