#!/usr/bin/env node
/**
 * Visual check for the running library UI without extra dependencies.
 *
 * Starts a headless Edge/Chrome over the DevTools protocol, logs in as an admin,
 * walks a list of pages, and writes one PNG per page plus report.json with console
 * errors. Uses only Node.js builtins and the browser already installed on the host.
 *
 * Prerequisites:
 *   - the server is running (npm start or an isolated copy);
 *   - an admin account whose password you pass via UI_USER / UI_PASS.
 *
 * Usage:
 *   UI_USER=admin UI_PASS=secret npm run ui:shots
 *   UI_USER=admin UI_PASS=secret UI_MOBILE=1 npm run ui:shots
 *   UI_USER=admin UI_PASS=secret UI_PATHS=/admin,/admin/appearance npm run ui:shots
 *
 * Environment:
 *   UI_BASE      server URL (default http://127.0.0.1:8080)
 *   UI_USER      admin login (default admin)
 *   UI_PASS      admin password (default admin)
 *   UI_PATHS     comma-separated routes (default: the admin pages below)
 *   UI_OUT       screenshot directory (default: ./tmp/ui-shots)
 *   UI_WIDTH     desktop viewport width (default 1440)
 *   UI_HEIGHT    desktop viewport height (default 1000)
 *   UI_MOBILE    1 also captures every page at 390x844
 *   UI_CDP_PORT  DevTools port for the temporary browser (default 9333)
 *   UI_BROWSER   explicit Edge/Chrome executable path
 *   UI_KEEP_OPEN 1 leaves the browser running after the run
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BASE = (process.env.UI_BASE || 'http://127.0.0.1:8080').replace(/\/+$/, '');
const USER = process.env.UI_USER || 'admin';
const PASS = process.env.UI_PASS || 'admin';
const CDP_PORT = Number(process.env.UI_CDP_PORT || 9333);
const OUT = path.resolve(process.env.UI_OUT || path.join(os.tmpdir(), 'inpx-ui-shots'));
const WIDTH = Number(process.env.UI_WIDTH || 1440);
const HEIGHT = Number(process.env.UI_HEIGHT || 1000);
const MOBILE = process.env.UI_MOBILE === '1';
const KEEP_OPEN = process.env.UI_KEEP_OPEN === '1';
const DEFAULT_PATHS = '/admin,/admin/appearance,/admin/appearance/theme,/admin/content,/admin/conversion,'
  + '/admin/sources,/admin/users,/admin/events,/admin/update';
const PATHS = (process.env.UI_PATHS || DEFAULT_PATHS)
  .split(',').map((value) => value.trim()).filter(Boolean);
const MOBILE_PATHS = (process.env.UI_MOBILE_PATHS || '/admin/appearance,/admin/content,/admin/users')
  .split(',').map((value) => value.trim()).filter(Boolean);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function findBrowser() {
  if (process.env.UI_BROWSER) return process.env.UI_BROWSER;
  const candidates = process.platform === 'win32'
    ? [
      path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft\\Edge\\Application\\msedge.exe'),
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft\\Edge\\Application\\msedge.exe'),
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
      path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
      path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
    ]
    : [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/usr/bin/google-chrome',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
    ];
  return candidates.find((candidate) => candidate && fs.existsSync(candidate)) || '';
}

async function waitForHttp(url, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(url)).ok) return;
    } catch { /* not up yet */ }
    await sleep(200);
  }
  throw new Error(`browser did not start its DevTools endpoint at ${url}`);
}

function launchBrowser(executable, port, profileDir) {
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    `--window-size=${WIDTH},${HEIGHT}`,
    'about:blank',
  ];
  return spawn(executable, args, { stdio: 'ignore', windowsHide: true });
}

function stopBrowser(child) {
  if (!child || child.killed) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } else {
    child.kill('SIGTERM');
  }
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.consoleErrors = [];
    this.ready = new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', () => reject(new Error('DevTools WebSocket failed')), { once: true });
    });
    ws.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (message.id) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(message.error.message));
        else pending.resolve(message.result);
        return;
      }
      if (message.method === 'Runtime.exceptionThrown') {
        const details = message.params.exceptionDetails || {};
        const text = details.exception?.description || details.text || 'exception';
        this.consoleErrors.push({ source: 'exception', url: details.url || '', text });
      }
      if (message.method === 'Log.entryAdded' && message.params.entry.level === 'error') {
        const entry = message.params.entry;
        this.consoleErrors.push({ source: 'console', url: entry.url || '', text: entry.text || '' });
      }
      for (const listener of this.listeners.get(message.method) || []) listener(message.params);
    });
  }

  static async open(port) {
    const response = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent('about:blank')}`, { method: 'PUT' });
    if (!response.ok) throw new Error(`cannot open a DevTools target (${response.status})`);
    const target = await response.json();
    const client = new CDP(new WebSocket(target.webSocketDebuggerUrl));
    await client.ready;
    return client;
  }

  send(method, params = {}) {
    const id = this.nextId++;
    const result = new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        reject(new Error(`DevTools timeout: ${method}`));
      }, 20000).unref?.();
    });
    this.ws.send(JSON.stringify({ id, method, params }));
    return result;
  }

  close() {
    try { this.ws.close(); } catch { /* already closed */ }
  }
}

async function evaluate(cdp, expression) {
  const result = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text || 'page evaluation failed');
  return result.result?.value;
}

async function waitForPath(cdp, expected, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const state = await evaluate(cdp, 'location.pathname + location.search + "|" + document.readyState');
      const [current, ready] = String(state).split('|');
      if (ready === 'complete' && current === expected) {
        await sleep(250);
        return;
      }
    } catch { /* navigation still in progress */ }
    await sleep(100);
  }
  throw new Error(`page did not settle at ${expected}`);
}

async function navigate(cdp, route) {
  await cdp.send('Page.navigate', { url: BASE + route });
  await waitForPath(cdp, route);
  await evaluate(cdp, 'document.fonts ? document.fonts.ready.then(() => true) : true').catch(() => {});
  await sleep(250);
}

async function login(cdp) {
  await navigate(cdp, '/login');
  const state = await evaluate(cdp, `(() => {
    const form = document.querySelector('form[action="/login"], form');
    if (!form) return 'no-form';
    const username = form.querySelector('[name="username"]');
    const password = form.querySelector('[name="password"]');
    if (!username || !password) return 'no-fields';
    username.value = ${JSON.stringify(USER)};
    password.value = ${JSON.stringify(PASS)};
    form.requestSubmit();
    return 'submitted';
  })()`);
  if (state !== 'submitted') throw new Error(`login form not usable: ${state}`);
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const current = await evaluate(cdp, 'location.pathname').catch(() => '/login');
    if (current && current !== '/login') {
      await sleep(300);
      return current;
    }
    await sleep(150);
  }
  throw new Error('login failed — check UI_USER / UI_PASS');
}

async function setViewport(cdp, width, height, mobile) {
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width, height, deviceScaleFactor: 1, mobile, screenWidth: width, screenHeight: height,
  });
}

async function screenshot(cdp, name) {
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
  const file = path.join(OUT, `${name}.png`);
  fs.writeFileSync(file, Buffer.from(data, 'base64'));
  return file;
}

async function main() {
  const executable = findBrowser();
  if (!executable) {
    throw new Error('No Edge/Chrome found. Set UI_BROWSER to the browser executable.');
  }
  fs.mkdirSync(OUT, { recursive: true });
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inpx-ui-'));
  const browser = launchBrowser(executable, CDP_PORT, profileDir);
  const report = [];
  let cdp;
  try {
    await waitForHttp(`http://127.0.0.1:${CDP_PORT}/json/version`);
    cdp = await CDP.open(CDP_PORT);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');
    await setViewport(cdp, WIDTH, HEIGHT, false);
    const landed = await login(cdp);
    console.log(`[shots] logged in, landed on ${landed}`);

    for (const route of PATHS) {
      await navigate(cdp, route);
      const name = 'desktop-' + route.replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '');
      const file = await screenshot(cdp, name);
      const errors = cdp.consoleErrors.splice(0);
      report.push({ route, viewport: 'desktop', file, errors });
      console.log(`[shots] ${route} -> ${path.basename(file)}${errors.length ? ` (${errors.length} console error(s))` : ''}`);
    }

    if (MOBILE) {
      await setViewport(cdp, 390, 844, true);
      for (const route of MOBILE_PATHS) {
        await navigate(cdp, route);
        const name = 'mobile-' + route.replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '');
        const file = await screenshot(cdp, name);
        const errors = cdp.consoleErrors.splice(0);
        report.push({ route, viewport: 'mobile', file, errors });
        console.log(`[shots] ${route} (mobile) -> ${path.basename(file)}${errors.length ? ` (${errors.length} console error(s))` : ''}`);
      }
    }

    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
    const failures = report.filter((entry) => entry.errors.length);
    console.log(`[shots] ${report.length} screenshot(s) in ${OUT}`);
    if (failures.length) {
      console.log('[shots] console errors:');
      for (const entry of failures) {
        for (const error of entry.errors) console.log(`  ${entry.route} ${error.url} ${error.text}`);
      }
    }
  } finally {
    if (cdp) cdp.close();
    if (!KEEP_OPEN) stopBrowser(browser);
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

main().catch((error) => {
  console.error('[shots] ' + (error.stack || error.message));
  process.exitCode = 1;
});
