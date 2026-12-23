// Builds sandbox/bash-launcher/bash.exe from bash-launcher.c with MinGW-w64's gcc (in every sandbox with the C++ tools):
//   node scripts/build-bash-launcher.mjs [output file]
//
// The program is committed, unlike the C# helpers that every boot compiles: Windows has no C compiler of its own, and a
// .NET program adds 50 to 190 ms to every command an agent runs. It holds the hash of its source, and the bash-launcher
// suite fails when the two do not match. The same gcc gives the same bytes: no time stamp, no paths.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const folder = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'sandbox', 'bash-launcher');
const source = path.join(folder, 'bash-launcher.c');
const out = path.resolve(process.argv[2] ?? path.join(folder, 'bash.exe'));

const gcc = (process.env.PATH ?? '')
  .split(path.delimiter)
  .map((dir) => path.join(dir, 'gcc.exe'))
  .find((file) => path.isAbsolute(file) && fs.existsSync(file));
if (!gcc) {
  console.error('gcc.exe (MinGW-w64) is not on PATH.');
  process.exit(1);
}
const hash = crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex');
execFileSync(
  gcc,
  [
    ...['-std=c11', '-O2', '-Wall', '-Wextra', '-Werror', '-ffreestanding', '-fno-asynchronous-unwind-tables'],
    ...['-nostdlib', '-nostartfiles', '-mconsole', '-s', '-Wl,-e,entry', '-Wl,--no-insert-timestamp'],
    ...['-DSOURCE_HASH="' + hash + '"', '-o', out, 'bash-launcher.c', '-lkernel32'],
  ],
  { cwd: folder, stdio: 'inherit', windowsHide: true },
);
console.log(out + ': ' + fs.statSync(out).size + ' bytes, source ' + hash.slice(0, 12));
