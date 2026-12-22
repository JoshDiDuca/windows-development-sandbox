/* global document */
// Screenshots, numbers and a click-through of the web UI preview (npm run web:preview) with the Edge every sandbox has,
// through playwright-core (no browser download).
//   node scripts/web-shots.mjs <out> [path ...] [--port 47900] [--width 1440] [--height 900] [--dark]
//       a screenshot per path (default: every page) as <out>/<name>[-dark].png
//   node scripts/web-shots.mjs <out> --stats [views ...]
//       per view: chrome words and data words, ms to the page header, RPC frames sent, JS bytes loaded (first visit),
//       console and page errors; plus the first-load time, the idle CPU on the first view and the bytes of a visit to
//       the terminal. Writes <out>/stats.json and prints a table.
//   node scripts/web-shots.mjs <out> --click [views ...]
//       a fresh page per view, every button clicked (danger ones opened and cancelled), 2 s to show feedback (a modal,
//       a toast, a navigation or a change); writes <out>/click.log.
// `--words` is `--stats` without the timing. Views default to every page of the navigation.
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const at = args.indexOf(name);
  if (at < 0) return fallback;
  const value = args[at + 1];
  args.splice(at, 2);
  return value;
};
const flag = (name) => {
  const at = args.indexOf(name);
  if (at >= 0) args.splice(at, 1);
  return at >= 0;
};
const port = Number(option('--port', '47900'));
const width = Number(option('--width', '1440'));
const height = Number(option('--height', '900'));
const dark = flag('--dark');
const stats = flag('--stats') || flag('--words');
const click = flag('--click');
const [out = 'web-shots', ...rest] = args;
const ALL_VIEWS = [
  'home',
  'sessions',
  'projects',
  'agents',
  'agentEnv',
  'accounts',
  'apps',
  'unreal',
  'unity',
  'audit',
  'settings',
  'vpn',
  'github',
  'access',
  'sandbox',
  'health',
  'updates',
  'versions',
  'buildDisk',
  'storage',
  'data',
  'logs',
  'engine',
];
const DATA = '[data-words="data"], .machine, .data-table tbody, .text-block, .xterm';
const base = 'http://127.0.0.1:' + port;

fs.mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const context = await browser.newContext({ viewport: { width, height }, colorScheme: dark ? 'dark' : 'light' });
const page = await context.newPage();
const problems = [];
let rpcFrames = 0;
let jsBytes = 0;
const jsFiles = new Set();
page.on('pageerror', (e) => problems.push(page.url().replace(base, '') + ' page error: ' + e.message));
page.on(
  'console',
  (m) => m.type() === 'error' && problems.push(page.url().replace(base, '') + ' console: ' + m.text().slice(0, 200)),
);
page.on('websocket', (ws) => ws.on('framesent', () => rpcFrames++));
page.on('dialog', (d) => void d.dismiss());
page.on('response', async (r) => {
  if (!/\.js(\?|$)/.test(r.url())) return;
  if (jsFiles.has(r.url())) return;
  jsFiles.add(r.url());
  const size =
    Number((await r.headers())['content-length'] ?? 0) || (await r.body().catch(() => Buffer.alloc(0))).length;
  jsBytes += size;
});

async function open(p) {
  for (let tries = 0; ; tries++) {
    try {
      await page.goto(base + p);
      return;
    } catch (e) {
      if (tries >= 30) throw e;
      await new Promise((r) => setTimeout(r, 500)); // the preview may still be starting
    }
  }
}

// Signs in with the preview's token and measures the first load.
const first = Date.now();
await open('/#k=' + 'b'.repeat(64));
await page.waitForSelector('.page-header, .app-main h1, .app-header', { timeout: 15000 }).catch(() => {});
const firstHeaderMs = Date.now() - first;
await page.waitForLoadState('networkidle');
const firstLoad = { msToHeader: firstHeaderMs, msToIdle: Date.now() - first, jsBytes, jsFiles: jsFiles.size };

const viewsOf = (list) => (list.length ? list : ALL_VIEWS);

if (stats) {
  const rows = [];
  for (const v of viewsOf(rest)) {
    const before = rpcFrames;
    const bytesBefore = jsBytes;
    const t = Date.now();
    await page.goto(base + '/v/' + v);
    await page
      .waitForSelector('.page-header, .app-main h1, .app-main [role=alert], .app-main .mantine-Card-root', {
        timeout: 10000,
      })
      .catch(() => {});
    const msToHeader = Date.now() - t;
    await page.waitForTimeout(1000);
    const words = await page.evaluate((DATA) => {
      const count = (s) => s.split(/\s+/).filter((w) => /[A-Za-z0-9]/.test(w)).length;
      const main = document.querySelector('.app-main');
      const all = count(main.innerText);
      let data = 0;
      const seen = new Set();
      for (const el of main.querySelectorAll(DATA)) {
        if ([...seen].some((s) => s.contains(el))) continue;
        seen.add(el);
        data += count(el.innerText);
      }
      const sidebar = count(document.querySelector('.app-navbar')?.innerText ?? '');
      return { chrome: all - data, data, sidebar };
    }, DATA);
    rows.push({ view: v, ...words, msToHeader, rpcSent: rpcFrames - before, jsBytes: jsBytes - bytesBefore });
  }
  // Idle CPU: the share of one core the page uses over 20 s, standing on the first view.
  const client = await context.newCDPSession(page);
  await client.send('Performance.enable');
  await page.goto(base + '/v/' + viewsOf(rest)[0]);
  await page.waitForTimeout(1500);
  const taskDuration = async () =>
    (await client.send('Performance.getMetrics')).metrics.find((m) => m.name === 'TaskDuration').value;
  const t0 = await taskDuration();
  await page.waitForTimeout(20000);
  const idleCpuPercent = Math.round((((await taskDuration()) - t0) / 20) * 1000) / 10;
  // The terminal route: how many script bytes visiting it adds.
  const link = await page.evaluate(
    () => [...document.querySelectorAll('a[href^="/s/"]')].map((a) => a.getAttribute('href'))[0],
  );
  const terminalBefore = jsBytes;
  await page.goto(base + (link ?? '/s/mva4ungc50e051'));
  await page.waitForTimeout(2500);
  const terminalBytes = jsBytes - terminalBefore;
  console.table(rows);
  console.log(JSON.stringify({ firstLoad, idleCpuPercent, terminalRouteExtraJsBytes: terminalBytes }));
  fs.writeFileSync(
    path.join(out, 'stats.json'),
    JSON.stringify({ firstLoad, idleCpuPercent, terminalRouteExtraJsBytes: terminalBytes, rows }, null, 1),
  );
} else if (click) {
  const log = [];
  fs.writeFileSync(path.join(out, 'click.log'), '');
  const say = (line) => {
    log.push(line);
    console.log(line);
    fs.appendFileSync(path.join(out, 'click.log'), line + '\n');
  };
  const DANGER = /stop|end |remove|delete|revoke|reset|close|sign out|clean|forget|move/i;
  for (const v of viewsOf(rest)) {
    await page.goto(base + '/v/' + v);
    await page.waitForTimeout(1200);
    const n = await page.locator('.app-main button, .app-main [role=tab]').count();
    for (let i = 0; i < n; i++) {
      // The page stays as it is unless the last click left the view or a dialog open: a fresh load per button is slow.
      await page.keyboard.press('Escape');
      // A toast the last click left (errors stay) must not count as feedback for this one.
      for (const close of await page.locator('.mantine-Notification-closeButton').all())
        await close.click({ timeout: 500 }).catch(() => {});
      if (
        page.url() !== base + '/v/' + v ||
        (await page.locator('.mantine-Modal-content, .mantine-Popover-dropdown, .mantine-Menu-dropdown').count())
      ) {
        await page.goto(base + '/v/' + v);
        await page.waitForTimeout(700);
      }
      const btn = page.locator('.app-main button, .app-main [role=tab]').nth(i);
      if (!(await btn.count())) continue;
      const label = ((await btn.getAttribute('aria-label')) || (await btn.innerText().catch(() => '')) || '?')
        .trim()
        .replace(/\s+/g, ' ')
        .slice(0, 40);
      const danger = DANGER.test(label);
      // One cheap read of what could have changed (the page's size, not its whole HTML).
      const look = () =>
        page
          .evaluate(() => {
            const main = document.querySelector('.app-main');
            const text = (q) => [...document.querySelectorAll(q)].map((e) => e.innerText).join(' / ');
            return {
              url: document.location.href,
              signature: main ? main.textContent.length + ':' + main.getElementsByTagName('*').length : '',
              modal: text('.mantine-Modal-content'),
              notes: text('.mantine-Notification-root'),
              menu: document.querySelectorAll('.mantine-Menu-dropdown, .mantine-Popover-dropdown').length,
            };
          })
          .catch(() => ({ url: page.url(), signature: '', modal: '', notes: '', menu: 0 }));
      // The tab that is already open has nothing to show.
      if ((await btn.getAttribute('aria-selected')) === 'true' || (await btn.getAttribute('aria-current'))) {
        say(v + ' | ' + label + ' | active tab (nothing to do)');
        continue;
      }
      const before = await look();
      try {
        await btn.click({ timeout: 4000 });
      } catch (e) {
        say(
          v +
            ' | ' +
            label +
            ' | not clickable: ' +
            String(e.message)
              .split('\n')
              .filter((l) => /intercepts|visible|stable|enabled|outside|detached/.test(l))
              .slice(0, 2)
              .join(' ')
              .trim()
              .slice(0, 140),
        );
        continue;
      }
      // Up to 2 s for any feedback: a modal, a toast, a navigation or a change in the page.
      let feedback = '';
      for (let waited = 0; waited < 2000 && !feedback; waited += 150) {
        await page.waitForTimeout(150);
        const now = await look();
        if (now.modal) feedback = 'modal: ' + now.modal.replace(/\s+/g, ' ').slice(0, 120);
        else if (now.notes) feedback = 'toast: ' + now.notes.replace(/\s+/g, ' ').slice(0, 140);
        else if (now.menu) feedback = 'menu opened';
        else if (now.url !== before.url) feedback = 'nav: ' + now.url.replace(base, '');
        else if (now.signature !== before.signature) feedback = 'page changed';
      }
      say(v + ' | ' + label + (danger ? ' (danger: opened, then cancelled)' : '') + ' | ' + (feedback || 'SILENT'));
      await page.keyboard.press('Escape');
    }
  }
  say(problems.length ? 'ERRORS:\n' + problems.join('\n') : 'no page or console errors');
} else {
  const pages = rest.length ? rest : ALL_VIEWS.map((v) => '/v/' + v);
  for (const p of pages) {
    await open(p);
    await page.waitForTimeout(1500);
    const name =
      (p
        .replace(/[^a-z0-9]+/gi, '-')
        .replace(/^-|-$/g, '')
        .replace(/^v-/, '') || 'home') + (dark ? '-dark' : '');
    const file = path.join(out, name + '.png');
    await page.screenshot({ path: file, fullPage: !p.startsWith('/s/') });
    console.log(file);
  }
}
await browser.close();
if (!click && problems.length) console.log(problems.join('\n'));
