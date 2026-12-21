# Fix: 1.38.0 sandboxes fail to start with large memory and vGPU (2026-12-21)

Diagnosed on the host PC; the fix is not in the code yet.

## Symptom
Every launch since updating to 1.38.0 failed with Windows Sandbox's "not enough resources" message. The crash reports
(`<storage>\logs\crashes\crash-2026-12-2*.txt`) all show Hyper-V-Worker events:
- 3275 "unable to restore direct map allocation (virtual NUMA node 0, start page 1048576, page count 39): Not enough
  memory resources" (0x8007000E)
- 12080 Virtual SMB Device failed to restore, 3122 "Not enough memory in the system to start the virtual machine",
  12050 "failed to restore"

This happened with 48 GB of RAM and 71 GB of commit free, and still after a reboot.

## Cause
In commit d80bd5b ("Memory protection only at the very edge"), `residentCapMb` in `src/host/launch/wsb-file.ts`
changed its host reserve from `max(reserveHostMb, total / 4)` to `max(reserveHostMb, total / 8)`, plus
`VGPU_RESERVE_MB` (4 GB) with vGPU. On this PC (63170 MB RAM, `maxMemoryMb` 46000, vGPU on) the `.wsb` went from
`MemoryInMB` 43008 (1.34, worked) to 45056 (1.38, fails).

## Reproduced with bare .wsb files (no mapped folders, no logon command)
| MemoryInMB | vGPU | ProtectedClient | result |
|---|---|---|---|
| default | off | off | starts |
| 45056 | on | on | fails, same events 3275/3122/12050 |
| 43008 | on | on | starts |

So the limit sits between 42 and 44 GB with vGPU on a 62 GB PC. Without vGPU it was not tested.

## Workaround in place (revert once fixed)
`C:\Users\Admin\.agent-sandbox\config.json`: `sandbox.maxMemoryMb` changed from 46000 to 43008. The original is in
`config.json.bak-1.38` next to it.

## Fix to make (patch release 1.38.1)
1. In `residentCapMb`, restore the 25 % reserve (`Math.floor(totalMb / 4)`), at least when `sandbox.vGpu` is on.
   Whether 12.5 % is safe without vGPU is untested: going back to 25 % in every case is the safe choice.
2. Update the doc comment above it and any docs or golden files that state 12.5 % (grep for `12.5`, `/ 8`, `residentCap`).
3. Fix the tests in the memory and wsb suites that expect the new numbers, and add one that pins this case:
   63170 MB total, vGPU on, maxMemoryMb 46000 → must be at most 43008.
4. Optional: the crash report could say "lower sandbox.maxMemoryMb or turn vGPU off" when it sees event 3275 with
   "direct map allocation".
5. UX: the user tried `config set sandbox.maxMemoryMb auto` and got "expected number, received string". "auto" is
   only valid on `sandbox.memoryMb`. When someone gives "auto" for a `max*Mb` key, the error should say so ("auto
   belongs on sandbox.memoryMb; maxMemoryMb is its upper limit in MB, or `config reset` for the default").
6. Follow CLAUDE.md: worktree, build, `npm test -- --affected`, lint, format, version bump to 1.38.1 everywhere, a
   CHANGELOG entry. Then tell the user they can put `maxMemoryMb` back to 46000 (or keep it).
