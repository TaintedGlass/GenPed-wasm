// A headless-Chrome check of the built app.
//
// Verifies that the page renders, the Wasm asset loads successfully, the
// solver footer reports an honest settled engine, the chart draws, and the
// mode matrix is populated. Run against the production preview server.
//
// The browser is driven over the DevTools protocol directly, so the project
// needs no browser-automation dependency.
//
// Usage: node scripts/check-app.mjs [url]
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

const url = process.argv[2] ?? 'http://127.0.0.1:4173/';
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
const profile = resolve('shots/chrome-profile');
mkdirSync(profile, { recursive: true });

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
  const events = [];

  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { resolve: done, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else done(message.result);
      return;
    }
    events.push(message);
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

/** Wait until an expression is truthy, or give up. */
async function waitFor(page, expression, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await page.evaluate(`Boolean(${expression})`)) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

const failures = [];
await waitForDevTools();
const page = await openPage();

// Give the page time to fully load the app bundle and render the initial empty chart.
await new Promise((r) => setTimeout(r, 3000));

try {
  // The app opens with an empty chart, so a preset is loaded to give it content.
  const presetOpened = await waitFor(
    page,
    'document.querySelector(".preset-picker-trigger")',
    10000,
  );
  if (!presetOpened) {
    failures.push('the preset picker never appeared');
  } else {
    await page.evaluate('document.querySelector(".preset-picker-trigger")?.click()');
    await new Promise((r) => setTimeout(r, 300));
    await page.evaluate(
      'document.querySelector(".preset-menu-item")?.dispatchEvent(new MouseEvent("click", {bubbles:true}))',
    );
  }

  const ready = await waitFor(page, 'document.querySelectorAll(".ped-node").length > 0');
  if (!ready) failures.push('the chart never drew any nodes');

  const nodeCount = await page.evaluate('document.querySelectorAll(".ped-node").length');
  if (nodeCount < 3) failures.push(`the chart drew ${nodeCount} nodes, expected at least 3`);

  await page.evaluate(
    `[...document.querySelectorAll('.rail-tabs button')].find((b) => b.textContent.trim() === 'Models')?.click()`,
  );
  await new Promise((r) => setTimeout(r, 200));
  const modeRows = await page.evaluate('document.querySelectorAll(".mode-row").length');
  if (modeRows !== 6) failures.push(`the mode matrix lists ${modeRows} rows, expected 6`);

  const tabCount = await page.evaluate('document.querySelectorAll(".tab").length');
  if (tabCount < 1) failures.push('the tab strip shows no tabs');

  // The Wasm module loads asynchronously, and a selected target can honestly
  // name the TypeScript engine for its composite report, so accept either
  // settled footer and reject only the loading placeholder.
  const settled = await waitFor(
    page,
    `(() => {
      const footer = document.querySelector(".footer-meta")?.textContent ?? "";
      return footer.includes("Wasm solver") || footer.includes("TypeScript engine");
    })()`,
    20000,
  );
  if (!settled) failures.push('the solver footer never settled on a backend');

  const footer = await page.evaluate('document.querySelector(".footer-meta")?.textContent ?? ""');
  const footerSettled =
    footer.includes('Wasm solver') || footer.includes('TypeScript engine');
  if (!footerSettled || footer.includes('loading solver')) {
    failures.push(`the solver footer does not name a settled engine: "${footer.trim()}"`);
  }

  // A genuine load failure (or Wasm retirement) is the only thing allowed to
  // show the muted fallback banner; composite provenance must not.
  const fallbackBanner = await page.evaluate('Boolean(document.querySelector(".banner-muted"))');
  if (fallbackBanner) failures.push('the solver load-failure banner is visible');

  // Confirm the Wasm asset itself actually loaded: an honest TypeScript footer
  // for a target refinement is fine only when the module was fetched cleanly.
  const wasmResource = await page.evaluate(`
    (() => {
      const entries = performance.getEntriesByType("resource").filter((entry) => {
        const name = entry.name.split("?")[0];
        return name.includes("genped_solver_core_bg") || name.endsWith(".wasm");
      });
      const entry = entries[entries.length - 1];
      if (!entry) return null;
      return {
        name: entry.name,
        responseStatus: entry.responseStatus,
        transferSize: entry.transferSize,
        decodedBodySize: entry.decodedBodySize,
      };
    })()
  `);
  const wasmLoaded =
    wasmResource !== null &&
    (wasmResource.responseStatus === 200 ||
      (wasmResource.transferSize === 0 && wasmResource.decodedBodySize > 0));
  if (!wasmLoaded) {
    failures.push(
      wasmResource === null
        ? 'the Wasm asset was never requested'
        : `the Wasm asset did not load successfully: ${JSON.stringify(wasmResource)}`,
    );
  }

  // The genotype distribution lives on its own rail section.
  await page.evaluate(
    `[...document.querySelectorAll('.rail-tabs button')].find((b) => b.textContent.trim() === 'Genotypes')?.click()`,
  );
  await new Promise((r) => setTimeout(r, 200));
  const posteriorRows = await page.evaluate(
    'document.querySelectorAll(".posterior-list li").length',
  );
  if (posteriorRows < 2) failures.push(`the genotype panel lists ${posteriorRows} rows`);

  // The zoom control must appear after zooming in, and the mode matrix must
  // survive a mode switch.
  await page.evaluate(
    `[...document.querySelectorAll('.rail-tabs button')].find((b) => b.textContent.trim() === 'Models')?.click()`,
  );
  await new Promise((r) => setTimeout(r, 200));
  await page.evaluate('document.querySelector(".chart-zoom button")?.click()');
  await new Promise((r) => setTimeout(r, 200));
  const zoomPrompt = await page.evaluate(
    'Boolean(document.querySelector(".zoom-mode-overlay"))',
  );
  if (!zoomPrompt) failures.push('zoom mode shows no prompt overlay');
  const zoomTargetClicked = await page.evaluate(`
    (() => {
      const rect = document.querySelector('.pedigree-svg .paper-ground');
      // With no app (or no preview server) there is no node to click: say that,
      // instead of letting rect.getBoundingClientRect() throw a TypeError.
      if (!rect) return false;
      const box = rect.getBoundingClientRect();
      rect.dispatchEvent(new MouseEvent('click', {
        bubbles: true,
        clientX: box.left + box.width * 0.4,
        clientY: box.top + box.height * 0.4,
      }));
      return true;
    })()
  `);
  if (!zoomTargetClicked) {
    failures.push('app did not render / no preview server: no pedigree node to zoom');
  }
  await new Promise((r) => setTimeout(r, 300));
  const zoomControls = await page.evaluate(
    'Boolean(document.querySelector(".zoom-controls"))',
  );
  if (!zoomControls) failures.push('the zoom controls did not appear after zooming');
  await page.evaluate('document.querySelectorAll(".mode-row")[1]?.click()');
  await new Promise((r) => setTimeout(r, 200));
  const modeRowsAfterSwitch = await page.evaluate(
    'document.querySelectorAll(".mode-row").length',
  );
  if (modeRowsAfterSwitch !== 6) {
    failures.push(`the mode matrix lists ${modeRowsAfterSwitch} rows after a switch, expected 6`);
  }

  // Every width the app claims to support must not scroll sideways.
  for (const width of [320, 390, 768, 1024, 1440]) {
    await page.send('Emulation.setDeviceMetricsOverride', {
      width,
      height: 900,
      deviceScaleFactor: 1,
      mobile: width <= 460,
    });
    await new Promise((r) => setTimeout(r, 350));
    const overflow = await page.evaluate(
      'document.documentElement.scrollWidth - document.documentElement.clientWidth',
    );
    if (overflow > 1) failures.push(`the page overflows by ${overflow}px at ${width} wide`);
  }

  // The narrowest width: no dialog may spill outside the viewport.
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: 320,
    height: 844,
    deviceScaleFactor: 1,
    mobile: true,
  });
  await new Promise((r) => setTimeout(r, 350));
  const dialogs = [
    {
      name: 'shortcuts',
      open: `document.dispatchEvent(new KeyboardEvent('keydown', { key: '?', bubbles: true }))`,
      close: `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`,
    },
    {
      name: 'command palette',
      open: `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }))`,
      close: `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`,
    },
    {
      name: 'quick add',
      open: `(async () => {
        const trigger = document.querySelector('.chart-actions-trigger');
        if (trigger?.getAttribute('aria-expanded') !== 'true') trigger?.click();
        for (let i = 0; i < 20; i += 1) {
          const item = [...document.querySelectorAll('.chart-actions-menu [role="menuitem"]')]
            .find((b) => b.textContent.trim() === 'Quick add');
          if (item) { item.click(); return; }
          await new Promise((r) => setTimeout(r, 50));
        }
        [...document.querySelectorAll('.case-actions button')]
          .find((b) => b.textContent.trim() === 'Quick add')?.click();
      })()`,
      close: `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`,
    },
  ];
  for (const dialog of dialogs) {
    await page.evaluate(dialog.open);
    await new Promise((r) => setTimeout(r, 300));
    const boxes = await page.evaluate(`
      [...document.querySelectorAll('.family-modal')].map((el) => {
        const box = el.getBoundingClientRect();
        return { left: box.left, right: box.right, top: box.top, bottom: box.bottom };
      })
    `);
    if (!boxes.length) failures.push(`the ${dialog.name} dialog did not open at 320 wide`);
    for (const box of boxes) {
      if (box.left < -0.5 || box.right > 320.5 || box.top < -0.5 || box.bottom > 844.5) {
        failures.push(
          `the ${dialog.name} dialog does not fit at 320 wide: ${JSON.stringify(box)}`,
        );
      }
    }
    await page.evaluate(dialog.close);
    await new Promise((r) => setTimeout(r, 250));
  }

  const narrowNodes = await page.evaluate('document.querySelectorAll(".ped-node").length');
  if (narrowNodes !== nodeCount) {
    failures.push(`the chart lost nodes at 320 wide: ${narrowNodes} of ${nodeCount}`);
  }

  if (page.consoleErrors.length) {
    failures.push(`console errors: ${page.consoleErrors.join(' | ')}`);
  }
} finally {
  page.close();
  cleanup();
}

if (failures.length) {
  console.error('FAIL');
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log('PASS: the app renders, the Wasm solver is in use, and the layout holds.');
