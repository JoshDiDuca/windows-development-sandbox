// Godot: a project.godot and a .csproj at the project root turn dotnet on (Godot's C# build) when toolchains.godot is
// not off and godot.dotnet is not false. The folder is read with a bound and its entries are lstat-checked (the project
// may be hostile).
import fs from 'node:fs';
import path from 'node:path';
import type { Toolchains } from '../../../core/types.js';
import type { ToolchainHints } from './hint.js';

const MAX_ENTRIES = 2000;

export function engineHints(root: string, settings: Toolchains): ToolchainHints {
  if (settings.godot.enabled === false || settings.godot.dotnet === false) return {};
  const project = fs.lstatSync(path.join(root, 'project.godot'), { throwIfNoEntry: false });
  if (!project?.isFile()) return {};
  const dir = fs.opendirSync(root);
  try {
    for (let i = 0, entry = dir.readSync(); entry && i < MAX_ENTRIES; i++, entry = dir.readSync()) {
      if (entry.isFile() && /\.csproj$/i.test(entry.name))
        return { dotnet: "Godot's C# build (project.godot with a .csproj)" };
    }
  } finally {
    dir.closeSync();
  }
  return {};
}
