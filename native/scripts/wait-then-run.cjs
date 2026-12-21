'use strict';
// Waits until a process has exited, then starts a program detached. Used when the web UI server that ran a version
// switch hands itself over: `node wait-then-run.cjs <pid> <entry.js> <arguments...>` runs `node <entry.js> <arguments>`
// once <pid> is gone (an older version's `web start` then finds no server and starts its own). Gives up after 60 s.
const { spawn } = require('node:child_process');
const path = require('node:path');

const [pidText, entry, ...rest] = process.argv.slice(2);
const pid = Number(pidText);
if (!Number.isInteger(pid) || pid <= 0 || !entry || !path.isAbsolute(entry)) process.exit(2);

function alive() {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e && e.code === 'EPERM';
  }
}

// WDS_WAIT_MS shortens the deadline (a test aid).
const limit = Number(process.env.WDS_WAIT_MS) > 0 ? Number(process.env.WDS_WAIT_MS) : 60000;
const started = Date.now();
const timer = setInterval(() => {
  if (alive() && Date.now() - started < limit) return;
  clearInterval(timer);
  if (alive()) process.exit(1);
  spawn(process.execPath, [entry, ...rest], {
    cwd: path.dirname(entry),
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  }).unref();
  process.exit(0);
}, 200);
