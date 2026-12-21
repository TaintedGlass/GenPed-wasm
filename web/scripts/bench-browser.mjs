// Browser benchmark of the solver path the app actually runs.
//
// bench.mjs times the TypeScript reference engine in Bun and the native Rust
// binary. This script times the third engine: the Wasm module the browser
// loads, called through web/src/wasm/engine.ts exactly as the app calls it -
// once on the page's main thread and once through the solver worker - plus the
// TypeScript reference engine in the same browser session, so the comparison
// is like-for-like on one machine, one Chrome, one JIT.
//
// The browser is driven over the DevTools protocol directly, cloning the
// launch/attach pattern in check-app.mjs and shots.mjs, so the project needs
// no browser-automation dependency.
//
// The app is served by its own Vite dev server rather than the built preview:
// a production build bundles every module into hashed chunks and exports no
// handles, while the dev server serves the exact same modules at stable URLs,
// so the benchmark can import the real solver entry and the real worker. The
// Wasm binary is the shipped one either way.
//
// Usage (from web/):
//   CHROME_PATH=$HOME/.cache/ms-playwright/chromium-1248/chrome-linux64/chrome \
//     bun scripts/bench-browser.mjs [--runs 3] [--url http://127.0.0.1:4180/] \
//     [--cdp-port 9560] [--profile /tmp/opencode/w1/bench/profile] \
//     [--shapes tree:12,loop:20]
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { closesLoop, loop, tree } from './bench.mjs';

const webDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// --- arguments ---------------------------------------------------------------

const args = process.argv.slice(2);
const argOf = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const runs = Number(argOf('--runs', '3'));
if (!Number.isInteger(runs) || runs < 1) {
  console.error(`Invalid --runs value: ${JSON.stringify(argOf('--runs', null))}. Expected a positive integer.`);
  process.exit(1);
}
const url = argOf('--url', 'http://127.0.0.1:4180/');
const cdpPort = Number(argOf('--cdp-port', '9560'));
const profile = resolve(
  argOf('--profile', '/tmp/opencode/w1/bench/profile').replace(/^~(?=$|\/)/, homedir()),
);

// Every shape bench.mjs draws, so both tables describe the same pedigrees.
const ALL_SHAPES = [
  ['tree', 12],
  ['tree', 24],
  ['tree', 48],
  ['tree', 96],
  ['loop', 12],
  ['loop', 20],
  ['loop', 32],
];
const shapeFilter = argOf('--shapes', null);
const shapes = shapeFilter
  ? shapeFilter.split(',').map((item) => {
      const [name, limit] = item.split(':');
      if (!['tree', 'loop'].includes(name) || !Number.isFinite(Number(limit))) {
        console.error(`Invalid --shapes item: ${JSON.stringify(item)}. Expected tree:N or loop:N.`);
        process.exit(1);
      }
      return [name, Number(limit)];
    })
  : ALL_SHAPES;

// --- app server ----------------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function reachable(target) {
  try {
    const response = await fetch(target, { method: 'GET' });
    return response.ok;
  } catch {
    return false;
  }
}

let server = null;
async function ensureServer() {
  if (await reachable(url)) return;
  const port = Number(new URL(url).port || 80);
  const vite = resolve(webDir, 'node_modules/.bin/vite');
  if (!existsSync(vite)) throw new Error(`Vite is not installed at ${vite}.`);
  console.log(`Starting the app dev server on ${url} ...`);
  server = spawn(vite, ['--port', String(port), '--strictPort'], {
    cwd: webDir,
    stdio: 'ignore',
  });
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (await reachable(url)) return;
    if (server.exitCode !== null) throw new Error(`The dev server exited with ${server.exitCode}.`);
    await sleep(200);
  }
  throw new Error(`The app did not answer on ${url} within 30s.`);
}

// --- browser -------------------------------------------------------------------

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  resolve(homedir(), '.cache/ms-playwright/chromium-1248/chrome-linux64/chrome'),
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);

const chrome = CHROME_CANDIDATES.find((path) => existsSync(path));
if (!chrome) {
  console.error('No Chrome binary found. Set CHROME_PATH.');
  process.exit(1);
}

mkdirSync(profile, { recursive: true });

let browser = null;
const cleanup = () => {
  for (const child of [browser, server]) {
    if (!child) continue;
    try {
      child.kill('SIGKILL');
    } catch {
      // Already gone.
    }
  }
};
process.on('exit', cleanup);

async function ensureBrowser() {
  if (await reachable(`http://127.0.0.1:${cdpPort}/json/version`)) return;
  browser = spawn(
    chrome,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${profile}`,
      '--window-size=1440,900',
      'about:blank',
    ],
    { stdio: 'ignore' },
  );
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (await reachable(`http://127.0.0.1:${cdpPort}/json/version`)) return;
    await sleep(200);
  }
  throw new Error('Chrome did not expose the DevTools endpoint in time.');
}

/** Open a page and return a small client for it. */
async function openPage() {
  // Any same-origin document works as the benchmark host; a source module URL
  // keeps the React shell (which a solve never touches) out of the measurement
  // and gives a fresh page, so the Wasm load timed below is a cold one.
  const pageUrl = new URL('/src/wasm/engine.ts', url).href;
  const response = await fetch(
    `http://127.0.0.1:${cdpPort}/json/new?${encodeURIComponent(pageUrl)}`,
    {
      method: 'PUT',
    },
  );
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
      consoleErrors.push(message.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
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
  // A backgrounded page lets Chrome throttle timers, and the worker schedules
  // each solve on a timer: bring it to the front like shots.mjs does.
  await send('Page.bringToFront');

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

// --- the benchmark, run inside the page -----------------------------------------

function benchExpression(rows, runCount) {
  return `(async () => {
    const shapes = ${JSON.stringify(rows)};
    const runs = ${runCount};
    const engine = await import('/src/wasm/engine.ts');
    const ts = await import('/src/engine/genetics.ts');
    const types = await import('/src/types/genetics.ts');
    const tLoad = performance.now();
    const backend = await engine.loadSolver();
    const wasmLoadMs = performance.now() - tLoad;
    if (backend !== 'wasm') throw new Error('the Wasm solver did not load: ' + backend);

    const inputOf = (persons) => ({
      schema_version: 1,
      persons: structuredClone(persons),
      config: { ...types.DEFAULT_CONFIG },
      target_modes: null,
      target_individual_id: null,
      target_partner_id: null,
      couples: null,
      marker_evidence: null,
    });
    const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
    const time = async (fn) => {
      const times = [];
      for (let i = 0; i < runs; i += 1) {
        const t0 = performance.now();
        await fn();
        times.push(performance.now() - t0);
      }
      return { median: median(times), times: times.map((t) => Number(t.toFixed(1))) };
    };

    // Warm the module, the Wasm instance and the JIT on the smallest shape so
    // the first row is not measuring module load.
    const warm = inputOf(shapes[0].persons);
    ts.analyzePedigree(warm);
    engine.evaluatePedigree(warm);
    await engine.evaluatePedigreeAsync(warm);

    const result = [];
    let coldWorkerMs = null;
    for (const shape of shapes) {
      const tsFull = await time(() => ts.analyzePedigree(inputOf(shape.persons)));
      const wasmMain = await time(() => engine.evaluatePedigree(inputOf(shape.persons)));
      let wasmWorker = null;
      if (shape.persons.length >= engine.WORKER_THRESHOLD) {
        // The worker is created on its first solve: capture that cold cost
        // (worker script + Wasm load + one solve) before the warm runs.
        if (coldWorkerMs === null) {
          const t0 = performance.now();
          const first = await engine.evaluatePedigreeAsync(inputOf(shape.persons));
          coldWorkerMs = performance.now() - t0;
          if (first.engine !== 'wasm') throw new Error('the worker fell back to ' + first.engine);
        }
        const engines = new Set();
        wasmWorker = await time(async () => {
          const solved = await engine.evaluatePedigreeAsync(inputOf(shape.persons));
          engines.add(solved.engine);
        });
        wasmWorker.engines = [...engines];
      }
      result.push({
        name: shape.name,
        people: shape.persons.length,
        loop: shape.loop,
        tsFull,
        wasmMain,
        wasmWorker,
      });
    }

    return {
      backend,
      workerThreshold: engine.WORKER_THRESHOLD,
      runs,
      userAgent: navigator.userAgent,
      hardwareConcurrency: navigator.hardwareConcurrency,
      rows: result,
      wasmLoadMs,
      coldWorkerMs,
    };
  })()`;
}

// --- run ------------------------------------------------------------------------

let page = null;
try {
  await ensureServer();
  await ensureBrowser();
  page = await openPage();

  // Wait for the benchmark host document, then give Vite a moment to settle
  // before the page starts importing modules through it.
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const ready = await page
      .evaluate('document.readyState === "complete"')
      .catch(() => false);
    if (ready) break;
    await sleep(200);
  }
  await sleep(500);

  const rows = shapes.map(([name, limit]) => {
    const persons = name === 'tree' ? tree(limit) : loop(limit);
    return { name, persons, loop: closesLoop(persons) };
  });

  console.log(`Chrome ${chrome}`);
  console.log(
    `Dev server ${url}, ${runs} runs per cell, shapes ${shapes.map(([n, l]) => `${n}:${l}`).join(', ')}`,
  );
  const result = await page.evaluate(benchExpression(rows, runs));
  console.log(
    `Wasm backend: ${result.backend}, cold Wasm load ${result.wasmLoadMs.toFixed(1)} ms, ` +
      `worker threshold ${result.workerThreshold} people, ${result.hardwareConcurrency} cores`,
  );
  if (result.coldWorkerMs !== null) {
    console.log(`Cold worker solve (worker + Wasm startup included): ${result.coldWorkerMs.toFixed(1)} ms`);
  }
  console.log('');
  console.log('`TS full` = analyzePedigree on the page thread; `Wasm main` = evaluatePedigree (JSON + serde round trip); `Wasm worker` = evaluatePedigreeAsync (postMessage round trip).');
  console.log('');
  console.log('| shape | people | loop | TS full (ms) | Wasm main full (ms) | Wasm worker full (ms) |');
  console.log('|---|---:|:---:|---:|---:|---:|');
  for (const row of result.rows) {
    const worker = row.wasmWorker
      ? `${row.wasmWorker.median.toFixed(1)}${row.wasmWorker.engines.join('') === 'wasm' ? '' : ` (${row.wasmWorker.engines.join(',')})`}`
      : 'n/a';
    console.log(
      `| ${row.name} | ${row.people} | ${row.loop ? 'yes' : 'no'} | ${row.tsFull.median.toFixed(1)} | ${row.wasmMain.median.toFixed(1)} | ${worker} |`,
    );
  }
  console.log('');
  console.log('Raw runs:');
  for (const row of result.rows) {
    console.log(
      `  ${row.name} ${row.people}: TS ${JSON.stringify(row.tsFull.times)}` +
        ` | Wasm main ${JSON.stringify(row.wasmMain.times)}` +
        (row.wasmWorker ? ` | Wasm worker ${JSON.stringify(row.wasmWorker.times)}` : ''),
    );
  }

  if (page.consoleErrors.length) {
    throw new Error(`console errors: ${page.consoleErrors.join(' | ')}`);
  }
} finally {
  try {
    page?.close();
  } catch {
    // The socket is already gone.
  }
  cleanup();
}
