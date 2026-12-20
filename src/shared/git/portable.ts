// The PortableGit the sandbox installs when the PC has no usable Git to copy.

/**
 * A fixed Git 2.x release, not "the latest": Git 3.0 plans reftable as the default ref format, and a repository made
 * by a newer Git in a project folder on the share could not be opened by the PC's own Git. The checksums are the ones
 * GitHub publishes for the assets; raise the release on purpose, after checking what it writes.
 */
export const PORTABLE_GIT = {
  tag: 'v2.56.1.windows.2',
  assets: {
    x64: {
      name: 'PortableGit-2.56.1.2-64-bit.7z.exe',
      sha256: '61c3b2828a05e801c8b0f70abfd6df3d8af8c25dfd117d96aadb28f6f326f391',
    },
    arm64: {
      name: 'PortableGit-2.56.1.2-arm64.7z.exe',
      sha256: '6f417e0941afd7fb2db81ffea2984bb77b8df23e595cb183bc38fb3b6d43e30e',
    },
  },
} as const;

/** Where the pinned PortableGit for this architecture is downloaded from, with the checksum it must have. */
export function portableGitAsset(arch: 'x64' | 'arm64'): { name: string; url: string; sha256: string } {
  const asset = PORTABLE_GIT.assets[arch];
  return {
    name: asset.name,
    url: 'https://github.com/git-for-windows/git/releases/download/' + PORTABLE_GIT.tag + '/' + asset.name,
    sha256: asset.sha256,
  };
}
