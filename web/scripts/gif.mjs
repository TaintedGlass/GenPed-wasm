// Frame capture for the README's conflict-attribution GIF.
//
// Drives the built app over the DevTools protocol the way scripts/shots.mjs
// does, but records a short interaction rather than one size: open a
// teaching case, focus the model that is ruled out, then hover the conflict
// tag, saving one PNG per step. Frames land in docs/img/frames/ and the GIF is
// assembled from them (see docs/img/README.md).
//
// Usage (from web/):
//   bun scripts/gif.mjs [url] [--preset N] [--out ../docs/img/frames]
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const webDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

let url = 'http://127.0.0.1:4173/';
let presetIndex = 1;
let outDir = resolve(webDir, '../docs/img/frames');
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (arg === '--preset') presetIndex = Number(argv[++i]);
  else if (arg === '--out') outDir = resolve(argv[++i]);
  else if (!arg.startsWith('-')) url = arg;
  else {
    console.error(`Unknown flag: ${arg}`);
    process.exit(1);
  }
}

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
const profile = resolve(webDir, 'shots/chrome-profile-gif');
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
    '--window-size=1280,820',
    'about:blank',
  ],
  { stdio: 'ignore' },
);

const cleanup = () => {
  try {
    browser.kill('SIGKILL');
  } catch {
    // already gone
  }
};
process.on('exit', cleanup);

async function waitForDevTools(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${PORT}/json/version`);
      if (response.ok) return await response.json();
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('Chrome did not expose the DevTools endpoint in time.');
}

async function openPage() {
  const response = await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent('about:blank')}`, {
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
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { resolve: done, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else done(message.result);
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

  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    }
    return result.result.value;
  };

  return { send, evaluate, close: () => socket.close() };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(page, expression, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await page.evaluate(`Boolean(${expression})`)) return true;
    await sleep(150);
  }
  return false;
}

let page;
let frame = 0;
let failures = [];

try {
  await waitForDevTools();
  page = await openPage();
  await page.send('Page.navigate', { url });
  await waitFor(page, 'document.querySelector(".preset-picker-trigger")', 15000);
  await sleep(400);
  // fresh origin, so a previous run's tabs cannot change the capture
  await page.send('Page.navigate', { url: 'about:blank' });
  await sleep(300);
  await page.send('Storage.clearDataForOrigin', {
    origin: new URL(url).origin,
    storageTypes: 'local_storage,indexeddb',
  });
  await page.send('Page.navigate', { url });
  await waitFor(page, 'document.querySelector(".preset-picker-trigger")', 15000);
  await sleep(400);

  await page.send('Page.bringToFront');
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 820,
    deviceScaleFactor: 1,
    mobile: false,
  });

  // the case: recessive, one generation skipped (AD ruled out)
  await page.evaluate('document.querySelector(".preset-picker-trigger")?.click()');
  await sleep(300);
  await page.evaluate(
    `[...document.querySelectorAll(".preset-menu-item")][${presetIndex}]?.dispatchEvent(new MouseEvent("click", {bubbles:true}))`,
  );
  await waitFor(page, 'document.querySelectorAll(".ped-node").length > 0', 20000);
  await sleep(900);
  // Let the transient "Loaded …" confirmation clear so it does not sit over
  // the legend in the captured frames.
  await waitFor(page, '!document.querySelector(".inline-notice")', 12000);

  const shoot = async (name) => {
    await page.send('Page.bringToFront');
    const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
    const file = resolve(outDir, `${String(++frame).padStart(2, '0')}-${name}.png`);
    writeFileSync(file, Buffer.from(data, 'base64'));
    console.log(`FRAME ${file}`);
  };

  // the inspector opens on the Person rail; the model matrix lives under Models
  const modelsTab = await page.evaluate(`(() => {
    const tab = [...document.querySelectorAll('.rail-tabs button')].find((b) => /^Models/.test(b.textContent ?? ''));
    if (!tab) return false;
    tab.click();
    return true;
  })()`);
  if (!modelsTab) failures.push('no "Models" rail tab');
  await sleep(500);
  if (await page.evaluate('document.querySelectorAll(".mode-row").length > 0')) {
    await shoot('matrix');
  } else {
    failures.push('the Models rail drew no .mode-row');
  }

  // focus the autosomal dominant row: ruled out, so the conflict ring shows
  const focused = await page.evaluate(`(() => {
    const row = [...document.querySelectorAll('.mode-row')].find((el) => /Autosomal dominant/i.test(el.textContent ?? ''));
    if (!row) return false;
    row.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    return true;
  })()`);
  if (!focused) failures.push('no .mode-row matched "Autosomal dominant"');
  await sleep(700);
  await shoot('conflict-ring');

  // the conflict tag on that row
  const tagged = await page.evaluate(`(() => {
    const tag = document.querySelector('.mode-row .tag-risk');
    if (!tag) return false;
    tag.closest('.mode-row')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    return true;
  })()`);
  if (!tagged) failures.push('no conflict tag on the focused row');
  await sleep(700);
  await shoot('conflict-explain');

  const nodes = await page.evaluate('document.querySelectorAll(".ped-node").length');
  console.log(`nodes=${nodes}`);
} catch (error) {
  failures.push(error instanceof Error ? error.message : String(error));
} finally {
  try {
    page?.close();
  } catch {
    // socket already gone
  }
  cleanup();
}

if (failures.length) {
  console.error('FAIL');
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`PASS: ${frame} frames in ${outDir}`);
