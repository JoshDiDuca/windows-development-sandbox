// `npm test`: build, then run the self-test. With SANDBOX_TEST_SLOT=1 it first takes a heavy slot (the same
// %TEMP%\wsbx-heavy-1.lock / -2.lock folders agents use by hand) so builds and test runs do not pile up.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const args = process.argv.slice(2);
const MINUTE = 60000;
const slots = [1, 2].map((n) => path.join(os.tmpdir(), 'wsbx-heavy-' + n + '.lock'));
// Outside a Windows Sandbox and on GitHub Actions there is nothing to share.
const onThrowaway =
  os.userInfo().username.toLowerCase() === 'wdagutilityaccount' || process.env.GITHUB_ACTIONS === 'true';
const useSlot = process.env.SANDBOX_TEST_SLOT === '1' && onThrowaway && process.env.GITHUB_ACTIONS !== 'true';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const running = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};
const readOwner = (dir) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'owner.json'), 'utf8'));
  } catch {
    return null; // a hand-made lock has no owner record
  }
};
const stale = (dir) => {
  let age;
  try {
    age = Date.now() - fs.statSync(dir).mtimeMs;
  } catch {
    return false;
  }
  const owner = readOwner(dir);
  if (!owner) return age > 60 * MINUTE; // a hand-made lock: the same hour CLAUDE.md gives agents
  return !running(owner.pid) || age > 45 * MINUTE;
};
const claim = (dir) => {
  try {
    fs.mkdirSync(dir);
  } catch {
    return false;
  }
  fs.writeFileSync(
    path.join(dir, 'owner.json'),
    JSON.stringify({ pid: process.pid, started: new Date().toISOString(), cwd: process.cwd() }),
  );
  return true;
};

async function takeSlot() {
  let lastNote = 0;
  for (;;) {
    for (const dir of slots) if (claim(dir)) return dir;
    for (const dir of slots) {
      if (!stale(dir)) continue;
      console.log('taking over a stale test slot: ' + dir);
      fs.rmSync(dir, { recursive: true, force: true });
      if (claim(dir)) return dir;
    }
    if (Date.now() - lastNote >= MINUTE) {
      lastNote = Date.now();
      const o = readOwner(slots[0]);
      console.log(
        'waiting for a test slot' +
          (o ? ' (pid ' + o.pid + ' since ' + String(o.started).slice(11, 16) + ', ' + o.cwd + ')' : ''),
      );
    }
    await sleep(2000);
  }
}

const npmCli = () => {
  if (process.env.npm_execpath) return process.env.npm_execpath;
  const beside = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (fs.existsSync(beside)) return beside;
  throw new Error('cannot find npm: run it through npm test');
};

const run = (file, fileArgs) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, [file, ...fileArgs], { stdio: 'inherit' });
    child.on('error', (e) => {
      console.error(e.message);
      resolve(1);
    });
    child.on('close', (code) => resolve(code ?? 1));
  });

let held = null;
const release = () => {
  if (held) fs.rmSync(held, { recursive: true, force: true });
  held = null;
};
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    release();
    process.exit(130);
  });
}

let code = 1;
try {
  if (useSlot) {
    held = await takeSlot();
    process.env.WSBX_HEAVY_SLOT = held; // the npm/pnpm/yarn/bun shims below this run never wait for a slot
  }
  code = await run(npmCli(), ['run', 'build']);
  if (code === 0) code = await run(path.join('dist', 'bin', 'sandbox.js'), ['self-test', ...args]);
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
} finally {
  release();
}
process.exit(code);
