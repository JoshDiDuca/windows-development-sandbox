# Modified MSYS2 runtime for Git Bash

The `msys-2.0-*.dll` files here are **modified versions** of `msys-2.0.dll`, the MSYS2 runtime (based on Cygwin) that
comes with Git for Windows. They are not made, checked or supported by the Git for Windows, MSYS2 or Cygwin projects.
Report problems with them to this project.

| | |
| --- | --- |
| Source of `msys-2.0-3.6.10.dll` | https://github.com/git-for-windows/msys2-runtime/archive/5a1665c8a0fb24930e55f1621441dfd98a798c15.tar.gz |
| Source of `msys-2.0-3.6.12.dll` | https://github.com/git-for-windows/msys2-runtime/archive/d25c02bd8bbfef7da4b42eab6f0834bcb9d9343e.tar.gz |
| Changes | `repair.patch` in this folder, made in December 2026, the same for both files |
| Build | `scripts/build-git-runtime.mjs` and `.sh` of this package: compiler, packages and flags. The same files, the patch and the DLLs of each release: https://github.com/JoshDiDuca/windows-development-sandbox, tag `v` and the version |
| Licence | GNU Lesser General Public License, version 3 or later, with Cygwin's linking exception: `CYGWIN_LICENSE`, `COPYING.LIB`, `COPYING3`. Its C library, newlib: `COPYING.NEWLIB` |

The DLL is a file of its own that you may replace. The sandbox puts it only into its own copy of Git, in place of a
`msys-2.0.dll` it knows by its SHA-256, and keeps that one beside it as `msys-2.0.dll.shipped`.

## What is changed

A very long command line can make Git Bash hang, and in a Windows Sandbox its shared folders then stop. The first change
is the one meant for that. The other two are faults of their own, not known to have a part in it.

- `fork.cc`: a forked child gets at most 8,190 characters of its parent's command line. It got all of it, and never
  reads it: its arguments come with the parent's memory.
- `dcrt0.cc`: a quoted word with nothing to expand is taken as it is. It was looked up as a file name first, even when
  it was a whole script.
- `dcrt0.cc`, `glob.cc`: a word too long for `glob()` stays whole. It was cut at about 8,186 characters.

The build also names a commit of its own (the eight characters at the end of `uname -r`). Two runtimes that name the
same one share memory, which only works between identical files.
