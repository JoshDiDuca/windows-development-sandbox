// Plain-words warnings about settings that can take the whole PC down, shown at launch, by doctor and in crash reports.

/** Where vGpu being on comes from, for the sentence below: your own settings, or a project file you allowed. */
export function vgpuSource(yourSettingOn: boolean): string {
  return yourSettingOn ? 'your settings' : "this project's .sandbox-config.json, which you allowed";
}

/** The vGPU warning (pure). `source` is vgpuSource(...) or "your settings". */
export function vgpuWarning(source: string): string {
  return (
    'vGPU is on (from ' +
    source +
    "): the sandbox uses this PC's graphics card. With some graphics drivers, heavy use can freeze the whole PC. " +
    'Turn it off unless a program in the sandbox needs the GPU (the mesa toolchain gives software OpenGL without it).'
  );
}
