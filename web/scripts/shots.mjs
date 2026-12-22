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
//                         [--size WxH] [--scale N] [--save] [--models] [--fit]
//
//   [url]          default http://127.0.0.1:4173/
//   --preset N     teaching-case index to load first (default 0)
//   --empty        capture the empty-chart state instead of a preset
//   --boundaries   also capture the breakpoint widths (460, 680, 840, 1180, 1320)
//   --size WxH     capture only this viewport (default: the full size matrix)
//   --scale N      device pixel ratio for crisp captures (default 1, try 2)
//   --save         save the open chart to the library before capturing, so the
//                  Saved-charts rail shows a real entry instead of its empty state
//   --rename NAME  rename the open chart before capturing (short names fit the rail)
//   --models       switch the inspector to the Models rail before capturing
//   --fit          fit the pedigree to the view before capturing
//   --zoom-out N   click zoom-out N times after fitting (lifts a tall pedigree
//                  off the legend strip at the bottom of the canvas)
//
// PNGs land in ../.impeccable/shots/<run-name>/<width>x<height>.png, where
// <run-name> is preset<N>, empty, preset<N>-boundaries or empty-boundaries
// (plus -<W>x<H> and -<N>x when --size or --scale narrow the run).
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
let onlySize = null;
let scale = 1;
let save = false;
let models = false;
let fit = false;
let zoomOut = 0;
let rename = null;

const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (arg === '--empty') {
    empty = true;
  } else if (arg === '--boundaries') {
    boundaries = true;
  } else if (arg === '--save') {
    save = true;
  } else if (arg === '--models') {
    models = true;
  } else if (arg === '--fit') {
    fit = true;
  } else if (arg === '--zoom-out' || arg.startsWith('--zoom-out=')) {
    const raw = arg === '--zoom-out' ? argv[++i] : arg.slice('--zoom-out='.length);
    const parsed = Number.parseInt(raw ?? '', 10);
    if (!Number.isInteger(parsed) || parsed < 1) {
      console.error(`Invalid --zoom-out value: ${JSON.stringify(raw)}. Expected a positive integer.`);
      process.exit(1);
    }
    zoomOut = parsed;
  } else if (arg === '--rename' || arg.startsWith('--rename=')) {
    rename = arg === '--rename' ? argv[++i] : arg.slice('--rename='.length);
    if (!rename) {
      console.error('--rename needs a name.');
      process.exit(1);
    }
  } else if (arg === '--size' || arg.startsWith('--size=')) {
    const raw = arg === '--size' ? argv[++i] : arg.slice('--size='.length);
    const match = /^(\d+)x(\d+)$/.exec(raw ?? '');
    if (!match) {
      console.error(`Invalid --size value: ${JSON.stringify(raw)}. Expected WxH, e.g. 1440x900.`);
      process.exit(1);
    }
    onlySize = [Number(match[1]), Number(match[2])];
  } else if (arg === '--scale' || arg.startsWith('--scale=')) {
    const raw = arg === '--scale' ? argv[++i] : arg.slice('--scale='.length);
    const parsed = Number.parseInt(raw ?? '', 10);
    if (!Number.isInteger(parsed) || parsed < 1) {
      console.error(`Invalid --scale value: ${JSON.stringify(raw)}. Expected a positive integer.`);
      process.exit(1);
    }
    scale = parsed;
  } else if (arg === '--preset' || arg.startsWith('--preset=')) {
    const raw = arg === '--preset' ? argv[++i] : arg.slice('--preset='.length);
    const parsed = Number.parseInt(raw ?? '', 10);
    if (!Number.isInteger(parsed) || parsed < 0) {
      console.error(`Invalid --preset value: ${JSON.stringify(raw)}. Expected a non-negative index.`);
      process.exit(1);
    }
    presetIndex = parsed;
  } else if (arg.startsWith('-')) {
    console.error(`Unknown flag: ${arg}. Usage: bun scripts/shots.mjs [url] [--preset N] [--empty] [--boundaries] [--size WxH] [--scale N] [--save] [--models] [--fit]`);
    process.exit(1);
  } else if (url === 'http://127.0.0.1:4173/') {
    url = arg;
  } else {
    console.error(`Unexpected extra argument: ${arg}. Usage: bun scripts/shots.mjs [url] [--preset N] [--empty] [--boundaries] [--size WxH] [--scale N] [--save] [--models] [--fit]`);
    process.exit(1);
  }
}

const runName = `${empty ? 'empty' : `preset${presetIndex}`}${boundaries ? '-boundaries' : ''}${
  onlySize ? `-${onlySize[0]}x${onlySize[1]}` : ''
}${scale > 1 ? `-${scale}x` : ''}`;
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
const matrix = boundaries
  ? [...(onlySize ? [onlySize] : SIZES), ...BOUNDARY_SIZES]
  : onlySize
    ? [onlySize]
    : SIZES;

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

      if (fit) {
        const fitted = await page.evaluate(`(() => {
          const button = document.querySelector('.zoom-btn.fit');
          if (!button) return false;
          button.click();
          return true;
        })()`);
        if (!fitted) failures.push('--fit: no fit button (.zoom-btn.fit)');
        await sleep(300);
      }

      for (let step = 0; step < zoomOut; step += 1) {
        const zoomed = await page.evaluate(`(() => {
          const button = document.querySelector('.zoom-btn[aria-label="Zoom out"]');
          if (!button) return false;
          button.click();
          return true;
        })()`);
        if (!zoomed) {
          failures.push('--zoom-out: no zoom-out button');
          break;
        }
        await sleep(150);
      }
      if (zoomOut > 0) await sleep(200);

      if (rename) {
        const started = await page.evaluate(`(() => {
          const button = document.querySelector('.chart-name-scroll');
          if (!button) return false;
          button.click();
          return true;
        })()`);
        if (!started) {
          failures.push('--rename: no chart name button (.chart-name-scroll)');
        } else {
          await sleep(150);
          const typed = await page.evaluate(`(() => {
            const input = document.querySelector('.chart-name-input');
            if (!input) return false;
            const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
            setter?.call(input, ${JSON.stringify(rename)});
            input.dispatchEvent(new Event('input', { bubbles: true }));
            return true;
          })()`);
          await sleep(150);
          const committed = await page.evaluate(`(() => {
            const done = [...document.querySelectorAll('.chart-name-edit .small-button')][0];
            if (!done) return false;
            done.click();
            return true;
          })()`);
          if (!typed || !committed) failures.push('--rename: the title editor did not accept the new name');
          await page.evaluate('document.activeElement?.blur()');
          await sleep(150);
        }
      }

      if (save) {
        const saved = await page.evaluate(`(() => {
          const button = document.querySelector('.save-button');
          if (!button || button.disabled) return false;
          button.click();
          return true;
        })()`);
        if (!saved) failures.push('--save: the Save to charts button was missing or disabled');
        else if (!(await waitFor(page, 'document.querySelector(".family-list .family-name")', 5000))) {
          failures.push('--save: the saved chart never appeared in the library rail');
        }
        // The confirmation toast sits over the canvas legend: let it time out.
        await waitFor(page, '!document.querySelector(".toast.is-visible")', 8000);
      }

      if (models) {
        const switched = await page.evaluate(`(() => {
          const tab = [...document.querySelectorAll('.rail-tabs button')].find((b) => /^Models/.test(b.textContent ?? ''));
          if (!tab) return false;
          tab.click();
          return true;
        })()`);
        if (!switched) failures.push('--models: no Models rail tab');
        else if (!(await waitFor(page, 'document.querySelectorAll(".mode-row").length > 0', 10000))) {
          failures.push('--models: the Models rail drew no .mode-row');
        }
      }

      await sleep(400);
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
        deviceScaleFactor: scale,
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
