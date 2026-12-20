# Parallel build benchmark

`scripts/bench/parity-bench.ps1` measures what many builds at once cost in a sandbox: how long they take, how much
memory and CPU they use, whether anything was held, and whether the sandbox survived. It generates its own projects
(no downloads, no accounts) and cleans up after itself.

## Run it

Inside a sandbox, from this repo:

```powershell
powershell -NoProfile -File scripts\bench\parity-bench.ps1 -Parallel 6
```

| Option      | Default              | What it does                                                                                      |
| ----------- | -------------------- | ------------------------------------------------------------------------------------------------- |
| `-Parallel` | `6`                  | builds of each kind that run at once                                                              |
| `-Location` | `both`               | `local` = the sandbox's disk (`%TEMP%\parity-bench`), `share` = `%AGENT_WORKSPACE%\.parity-bench`, `both` = each in turn |
| `-Kinds`    | `rust,dotnet,cpp`    | what to build. A kind whose tools are missing is skipped with a warning                           |

The projects: a Rust crate of 200 modules with no dependencies; a `dotnet new classlib` with 300 generated `.cs` files;
400 generated `.cpp` files built with CMake and Ninja (`cl` from the persisted Visual Studio, or MinGW `g++` when `cl`
is missing). Each build runs cold, then once more after 5 files are touched. Rust output goes where the sandbox's cargo
shim puts it (its local target folder), so `-Location` changes only where the sources live for Rust.

It refuses to run outside a sandbox. Expect it to use the whole machine for several minutes: do not run it next to other
work in that sandbox.

## What it records

Every second: commit used (percent of the commit limit), RAM available, paging-file size, processor time, and the number
of compilers running. Every 5 seconds on the share: the time of a 4 KB write. It also reads `run\pressure.json` for holds
and counts `governor:` lines in the memory log during the run. Results go to `C:\AgentData\logs\parity-bench-<time>.json`
(kept between sandboxes) and a table is printed: kind, location, phase, parallel, median and max wall time (seconds),
failures, peak commit %, peak paging file, mean CPU %, peak compilers, holds, governor lines, worst share write (ms) and
"survived" (the script finished: if the sandbox dies, there is no file and no row).

## Before and after

1. On the old installed version, start a sandbox and run the script. Keep the JSON file.
2. Update, start a new sandbox, and run it again with the same options.
3. Send both JSON files to the maintainer. Compare the median and max wall times, mean CPU % (it should now be near
   100 % for the whole run), peak commit and paging file, holds, and the worst share write.

Run it at the same time of day with nothing else running on the PC. Do not change `sandbox.cpuLimit`, `sandbox.pageFileMb`
or `sandbox.pressureResponse` between the runs unless that is what you are testing.
