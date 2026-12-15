// Screenshot sweep of the built app at the widths the interface claims to
// support, for visual audits (see ../.impeccable/shots/).
//
// The browser is driven over the DevTools protocol directly, cloning the
// pattern in check-app.mjs and check-tabs.mjs, so the project needs no
// browser-automation dependency. Each run starts from wiped storage, so a
// leftover tab or saved chart from an earlier session cannot change what is
// captured.
//
// Usage (from web/):
//   bun scripts/shots.mjs [url] [--preset N] [--empty] [--boundaries]
//
//   [url]          default http://127.0.0.1:4173/
//   --preset N     teaching-case index to load first (default 0)
//   --empty        capture the empty-chart state instead of a preset
//   --boundaries   also capture the breakpoint widths (460, 680, 840, 1180, 1320)
//
// PNGs land in ../.impeccable/shots/<run-name>/<width>x<height>.png, where
// <run-name> is preset<N>, empty, preset<N>-boundaries or empty-boundaries.
// Exits non-zero on a load timeout or any console error.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const webDir = resolve(scriptDir, '..');

// --- arguments ---------------------------------------------------------------

let url = 'http://127.0.0.1:4173/';
let presetIndex = 0;
let empty = false;
let boundaries = false;

const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (arg === '--empty') {
    empty = true;
  } else if (arg === '--boundaries') {
    boundaries = true;
  } else if (arg === '--preset' || arg.startsWith('--preset=')) {
    const raw = arg === '--preset' ? argv[++i] : arg.slice('--preset='.length);
    const parsed = Number.parseInt(raw ?? '', 10);
    if (!Number.isInteger(parsed) || parsed < 0) {
      console.error(`Invalid --preset value: ${JSON.stringify(raw)}. Expected a non-negative index.`);
      process.exit(1);
    }
    presetIndex = parsed;
  } else if (arg.startsWith('-')) {
    console.error(`Unknown flag: ${arg}. Usage: bun scripts/shots.mjs [url] [--preset N] [--empty] [--boundaries]`);
    process.exit(1);
  } else if (url === 'http://127.0.0.1:4173/') {
    url = arg;
  } else {
    console.error(`Unexpected extra argument: ${arg}. Usage: bun scripts/shots.mjs [url] [--preset N] [--empty] [--boundaries]`);
    process.exit(1);
  }
}

const runName = `${empty ? 'empty' : `preset${presetIndex}`}${boundaries ? '-boundaries' : ''}`;
const presetLabel = empty ? 'empty' : `preset${presetIndex}`;
const outDir = resolve(webDir, '../.impeccable/shots', runName);

// --- browser -----------------------------------------------------------------

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);

const chrome = CHROME_CANDIDATES.find((path) => existsSync(path));
if (!chrome) {
  console.error('No Chrome binary found. Set CHROME_PATH.');
  process.exit(1);
}

const PORT = 9222 + Math.floor(Math.random() * 400);
const profile = resolve(webDir, 'shots/chrome-profile-shots');
mkdirSync(profile, { recursive: true });
mkdirSync(outDir, { recursive: true });

const browser = spawn(
  chrome,
  [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${profile}`,
    '--window-size=1440,900',
    'about:blank',
  ],
  { stdio: 'ignore' },
);

const cleanup = () => {
  try {
    browser.kill('SIGKILL');
  } catch {
    // The browser is already gone.
  }
};
process.on('exit', cleanup);

/** Wait for the DevTools endpoint to answer. */
async function waitForDevTools(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${PORT}/json/version`);
      if (response.ok) return await response.json();
    } catch {
      // Not up yet.
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('Chrome did not expose the DevTools endpoint in time.');
}

/** Open a page and return a small client for it. */
async function openPage() {
  const response = await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(url)}`, {
    method: 'PUT',
  });
  const target = await response.json();
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolveOpen, rejectOpen) => {
    socket.addEventListener('open', resolveOpen, { once: true });
    socket.addEventListener('error', rejectOpen, { once: true });
  });

  let nextId = 1;
  const pending = new Map();
  const consoleErrors = [];

  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { resolve: done, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else done(message.result);
      return;
    }
    if (message.method === 'Runtime.exceptionThrown') {
      consoleErrors.push(
        message.params.exceptionDetails?.exception?.description ??
          message.params.exceptionDetails?.text ??
          'exception',
      );
    }
    if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
      consoleErrors.push(
        message.params.args.map((a) => a.value ?? a.description ?? '').join(' '),
      );
    }
  });

  const send = (method, params = {}) =>
    new Promise((done, reject) => {
      const id = nextId++;
      pending.set(id, { resolve: done, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });

  await send('Runtime.enable');
  await send('Page.enable');

  /** Evaluate an expression in the page and return its value. */
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) {
      throw new Error(
        result.exceptionDetails.exception?.description ?? result.exceptionDetails.text,
      );
    }
    return result.result.value;
  };

  return { send, evaluate, consoleErrors, close: () => socket.close() };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Wait until an expression is truthy, or give up. */
async function waitFor(page, expression, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await page.evaluate(`Boolean(${expression})`)) return true;
    await sleep(150);
  }
  return false;
}

/**
 * Start over with no stored tabs or charts (the check-tabs.mjs pattern).
 *
 * Clearing localStorage from the page and reloading is not enough: the app
 * flushes its open tabs on `pagehide`, so the reload writes the old state back
 * before the new document starts. Navigate away first, wipe the origin's
 * storage through the protocol, then come back to a genuinely empty app.
 */
async function freshStart(page) {
  await page.send('Page.navigate', { url: 'about:blank' });
  await sleep(300);
  await page.send('Storage.clearDataForOrigin', {
    origin: new URL(url).origin,
    storageTypes: 'local_storage,indexeddb',
  });
  await page.send('Page.navigate', { url });
  await waitFor(page, 'document.querySelector(".preset-picker-trigger")', 15000);
  await sleep(400);
}

// --- sizes -------------------------------------------------------------------

const SIZES = [
  [320, 680],
  [390, 844],
  [768, 900],
  [1024, 768],
  [1440, 900],
];
const BOUNDARY_SIZES = [
  [460, 900],
  [680, 900],
  [840, 900],
  [1180, 900],
  [1320, 900],
];
const matrix = boundaries ? [...SIZES, ...BOUNDARY_SIZES] : SIZES;

// --- run ---------------------------------------------------------------------

const failures = [];
let page;

try {
  await waitForDevTools();
  page = await openPage();

  // The page must be loaded before the store can be cleared (check-tabs.mjs).
  await waitFor(page, 'document.querySelector(".preset-picker-trigger")', 15000);
  await freshStart(page);

  if (empty) {
    const ready = await waitFor(page, 'document.querySelector(".canvas-empty")', 10000);
    if (!ready) failures.push('the empty-chart guidance (.canvas-empty) never appeared');
    await sleep(300);
    const nodes = await page.evaluate('document.querySelectorAll(".ped-node").length');
    if (nodes !== 0) failures.push(`the empty chart drew ${nodes} nodes, expected 0`);
  } else {
    const opened = await waitFor(page, 'document.querySelector(".preset-picker-trigger")', 10000);
    if (!opened) {
      failures.push('the preset picker never appeared');
    } else {
      await page.evaluate('document.querySelector(".preset-picker-trigger")?.click()');
      await sleep(300);
      const itemCount = await page.evaluate('document.querySelectorAll(".preset-menu-item").length');
      if (presetIndex >= itemCount) {
        failures.push(
          `preset index ${presetIndex} is out of range: the menu lists ${itemCount} items`,
        );
      } else {
        await page.evaluate(
          `[...document.querySelectorAll(".preset-menu-item")][${presetIndex}]?.dispatchEvent(new MouseEvent("click", {bubbles:true}))`,
        );
      }
    }

    // The chart must draw and the Wasm solver must take over (the footer
    // settles on its backend asynchronously, as in check-app.mjs).
    const ready = await waitFor(
      page,
      `document.querySelectorAll(".ped-node").length > 0 &&
       (document.querySelector(".footer-meta")?.textContent ?? "").includes("Wasm solver")`,
      20000,
    );
    if (!ready) {
      failures.push(
        'timed out waiting for the chart to draw with the Wasm solver (20s: .ped-node > 0 and footer containing "Wasm solver")',
      );
    } else {
      await sleep(600);
    }
  }

  if (!failures.length) {
    for (const [width, height] of matrix) {
      // A hidden tab throttles requestAnimationFrame, and the solver applies
      // its report on an animation frame, so bring the page to the front
      // before every capture or the chart can be a frame behind.
      await page.send('Page.bringToFront');
      await page.send('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: width <= 460,
      });
      await sleep(600);

      const nodes = await page.evaluate('document.querySelectorAll(".ped-node").length');
      const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
      const png = Buffer.from(data, 'base64');
      const filePath = resolve(outDir, `${width}x${height}.png`);
      writeFileSync(filePath, png);
      console.log(
        `SHOT ${filePath} ${width}x${height} preset=${presetLabel} nodes=${nodes} bytes=${png.length}`,
      );
    }
  }

  if (page.consoleErrors.length) {
    failures.push(`console errors: ${page.consoleErrors.join(' | ')}`);
  }
} catch (error) {
  failures.push(error instanceof Error ? error.message : String(error));
} finally {
  try {
    page?.close();
  } catch {
    // The socket is already gone.
  }
  cleanup();
}

if (failures.length) {
  console.error('FAIL');
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log(`PASS: ${matrix.length} screenshot(s) written to ${outDir} (run: ${runName}).`);
