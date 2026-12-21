// Mesa for running OpenGL and Vulkan programs without a GPU (llvmpipe, lavapipe).
import fs from 'node:fs';
import path from 'node:path';
import type { Toolchains } from '../../../core/types.js';
import { downloader, fetchJson } from '../../../shared/download/index.js';
import { SYSTEM } from '../../../shared/system.js';
import { dryRun } from '../../runtime/paths.js';
import { execAsync, execOutputAsync } from '../../runtime/process.js';
import { scriptArgs } from '../../../shared/scripts.js';
import { parseAdapters, pickAdapter } from '../../../shared/native-tools.js';
import { exists } from '../../runtime/fs.js';
import { log } from '../../runtime/log.js';
import { errMsg } from '../../../core/util/errors.js';
import { arch, tool, type ToolEnv } from '../tool-env.js';
import { installFromGithub } from '../install.js';

/** Puts Mesa's OpenGL DLLs next to a program (found first) unless it has its own. */
export function copyMesaDlls(programDir: string): void {
  const mesa = tool('mesa', arch === 'arm64' ? 'arm64' : 'x64');
  for (const dll of ['opengl32.dll', 'libgallium_wgl.dll', 'dxil.dll']) {
    if (exists(path.join(mesa, dll)) && !exists(path.join(programDir, dll)))
      fs.copyFileSync(path.join(mesa, dll), path.join(programDir, dll));
  }
}

/**
 * Mesa 3D for Windows (llvmpipe): OpenGL 4.5 on the CPU when the sandbox has no GPU. Windows only offers OpenGL 1.1 in
 * software, and opengl32.dll cannot be replaced system-wide, so programs pick Mesa up from their own folder.
 */
export async function setupMesa(env: ToolEnv, config: Toolchains['mesa']): Promise<void> {
  if (dryRun) {
    log('(dry run) would provision Mesa 3D');
    return;
  }
  const root = tool('mesa');
  const dir = path.join(root, arch === 'arm64' ? 'arm64' : 'x64');
  if (!exists(path.join(dir, 'opengl32.dll'))) {
    await installFromGithub('pal1000/mesa-dist-win', /^mesa3d-[\d.]+-release-msvc\.7z$/, {
      dest: root,
      what: 'Mesa 3D for software OpenGL (~100 MB once)',
      locate: 'opengl32.dll',
      up: 1,
    });
  }
  Object.assign(env.vars, { MESA_DIR: dir, GALLIUM_DRIVER: 'llvmpipe' });
  env.summary.push(
    "mesa (software OpenGL 4.5): copy opengl32.dll + libgallium_wgl.dll from %MESA_DIR% next to a game's .exe",
  );
  const gpu = await pickedGpu();
  if (config.vulkan) await setupLavapipe(env, dir, gpu !== null);
  env.summary.push(
    gpu
      ? 'gpu: ' +
          gpu +
          " (vGPU: Direct3D 12; Vulkan through Dozen; OpenGL only through Mesa's software driver; no CUDA, NVAPI or DXR acceleration structures)"
      : 'gpu: none (sandbox.vGpu off): software Vulkan (lavapipe) and OpenGL (Mesa) only',
  );
}

/** LunarG's newest SDK version per platform ({"windows": "1.4.363.1", ...}). */
const VULKAN_LATEST = 'https://vulkan.lunarg.com/sdk/latest.json';
const runtimeUrl = (version: string): string =>
  'https://sdk.lunarg.com/sdk/download/' + version + '/windows/vulkan-runtime-components.zip';
/** Known to have the runtime zip: used when LunarG cannot be asked, or none of its versions has one. */
const VULKAN_PINNED = '1.4.363.0';

/**
 * The versions to try for the runtime zip, newest first: LunarG's latest, its x.y.z.0 (a point release such as
 * 1.4.363.1 reissues the SDK without the runtime zip), then the pinned one.
 */
async function runtimeVersions(): Promise<string[]> {
  let latest: string | null = null;
  try {
    const value = (await fetchJson<Record<string, unknown>>(VULKAN_LATEST)).windows;
    if (typeof value === 'string' && /^\d{1,2}\.\d{1,2}\.\d{1,4}\.\d{1,3}$/.test(value)) latest = value;
  } catch {
    // LunarG not reachable: the pinned version.
  }
  const found = latest ? [latest, latest.replace(/\.\d+$/, '.0')] : [];
  return [...new Set([...found, VULKAN_PINNED])];
}

/**
 * Software Vulkan: Mesa's lavapipe plus the Khronos loader (vulkan-1.dll, from LunarG's runtime components; Windows
 * Sandbox has no Vulkan loader). The loader ignores VK_DRIVER_FILES in elevated processes, and everything in the
 * sandbox runs elevated, so lavapipe is registered where the loader looks (HKLM; the registry is new every boot).
 */
const setupLavapipe = async (env: ToolEnv, mesaDir: string, gpu: boolean): Promise<void> => {
  const icd = path.join(mesaDir, arch === 'arm64' ? 'lvp_icd.aarch64.json' : 'lvp_icd.x86_64.json');
  if (!exists(icd)) throw new Error('this Mesa build has no lavapipe (' + path.basename(icd) + ')');
  const dir = tool('vulkan');
  // vulkaninfo.exe too: a copy kept from an older runtime zip may lack it.
  if (!exists(path.join(dir, 'vulkan-1.dll')) || !exists(path.join(dir, 'vulkaninfo.exe'))) {
    log('Downloading the Vulkan loader (~20 MB once) ...');
    // LunarG publishes no checksum for this zip; it comes over HTTPS from LunarG, the Khronos SDK's maintainer.
    // The zip has x86 and x64 folders: only the 64-bit loader (and vulkaninfo) is extracted.
    const fetchRuntime = (url: string): Promise<void> =>
      downloader.archive(url, dir, { locate: 'vulkan-1.dll', fileName: 'vulkan-runtime.zip', members: ['*/x64/*'] });
    const versions = await runtimeVersions();
    for (const [n, version] of versions.entries()) {
      try {
        await fetchRuntime(runtimeUrl(version));
        log('Vulkan loader ' + version + ' installed');
        break;
      } catch (e) {
        if (n === versions.length - 1) throw new Error('the Vulkan loader could not be downloaded (' + errMsg(e) + ')');
      }
    }
  }
  const register = (file: string): Promise<void> =>
    execAsync(
      SYSTEM.reg(),
      ['add', 'HKLM\\SOFTWARE\\Khronos\\Vulkan\\Drivers', '/v', file, '/t', 'REG_DWORD', '/d', '0', '/f'],
      { stdio: 'ignore' },
    );
  await register(icd);
  // sandbox.vGpu: the sandbox sees this PC's GPU through Direct3D 12, and Dozen runs Vulkan on it. Programs prefer it
  // over lavapipe (a GPU before a CPU device); lavapipe stays for the ones that need it.
  const dozen = path.join(mesaDir, arch === 'arm64' ? 'dzn_icd.aarch64.json' : 'dzn_icd.x86_64.json');
  if (gpu && exists(dozen)) await register(dozen);
  env.prepend.push(dir);
  env.summary.push(
    'vulkan: ' +
      (gpu && exists(dozen) ? 'Dozen (Vulkan on the GPU via Direct3D 12) and ' : '') +
      'lavapipe (software Vulkan 1.4 on the CPU), vulkaninfo on PATH; WGPU_BACKEND=vulkan for wgpu',
  );
};

/**
 * The display adapter programs should get (the discrete one when the PC has two), null without a real GPU. Measured
 * 2026-12-20 (RTX 4080 SUPER + the CPU's AMD iGPU): Dozen already lists the RTX first, and neither vulkan_dzn.dll nor
 * libgallium_wgl.dll know MESA_D3D12_DEFAULT_ADAPTER_NAME, so nothing is set to steer them.
 */
const pickedGpu = async (): Promise<string | null> => pickAdapter(parseAdapters(await adapterLines()));

const VIDEO_KEY = 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Video';

/**
 * The adapter list (a PowerShell CIM query, ~1 s) is kept in `tools\mesa\gpu.json`, keyed by the adapter ids under
 * the Video registry key (`reg query`, ~20 ms), which change when the PC's adapters or the sandbox's vGPU do. A boot
 * with the same adapters starts no PowerShell.
 */
async function adapterLines(): Promise<string> {
  const file = path.join(tool('mesa'), 'gpu.json');
  const key = await execOutputAsync(SYSTEM.reg(), ['query', VIDEO_KEY, '/s', '/v', 'Device Description']).catch(
    () => '',
  );
  if (key) {
    try {
      const cached = JSON.parse(await fs.promises.readFile(file, 'utf8')) as { key?: unknown; lines?: unknown };
      if (cached.key === key && typeof cached.lines === 'string') return cached.lines;
    } catch {
      // no cache yet, or unreadable: ask
    }
  }
  const lines = await execOutputAsync(SYSTEM.powershell(), scriptArgs('get-gpu-names.ps1', []), { timeout: 30000 });
  // In place: a mapped folder refuses rename-over.
  if (key) await fs.promises.writeFile(file, JSON.stringify({ key, lines })).catch(() => undefined);
  return lines;
}
