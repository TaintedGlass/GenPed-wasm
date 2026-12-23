// An automated accessibility check of the built app in headless Chrome.
//
// Drives the real app over the DevTools protocol (no browser-automation
// dependency, same pattern as check-app.mjs), injects axe-core from
// node_modules, and runs it on the three workspaces and the main shell
// dialogs. Fails on any serious or critical violation, so a contrast,
// labelling or landmark regression blocks CI instead of being spotted by hand.
//
// Usage: node scripts/check-a11y.mjs [url]
// Env: CHROME_PATH, A11Y_PORT (default 9570), A11Y_PROFILE (own Chrome profile),
//      A11Y_ALLOW (comma-separated rule ids to report but not fail on). The
//      default is empty: locally every serious/critical violation fails. CI
//      allows only the known TabStrip tablist issue, with a TODO to remove it.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const AXE_PATH = resolve(here, '../node_modules/axe-core/axe.min.js');

const url = process.argv[2] ?? 'http://127.0.0.1:4173/';
const PORT = Number(process.env.A11Y_PORT ?? 9570);
const profile = process.env.A11Y_PROFILE ?? resolve('shots/chrome-a11y-profile');
const allowed = new Set(
  (process.env.A11Y_ALLOW ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean),
);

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
if (!existsSync(AXE_PATH)) {
  console.error(`axe-core not found at ${AXE_PATH}. Run bun install first.`);
  process.exit(1);
}
const axeSource = readFileSync(AXE_PATH, 'utf8');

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

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Run axe on the current page state.
 *
 * Returns the violations, trimmed to what the report prints: the rule, its
 * impact, and the first few offending selectors.
 */
async function audit(page, state) {
  const violations = await page.evaluate(`(async () => {
    const result = await axe.run(document, { resultTypes: ['violations'] });
    return result.violations.map((violation) => ({
      id: violation.id,
      impact: violation.impact ?? 'minor',
      help: violation.help,
      nodes: violation.nodes.length,
      targets: violation.nodes.slice(0, 3).map((node) => node.target.join(' ')),
    }));
  })()`);
  const counts = { critical: 0, serious: 0, moderate: 0, minor: 0 };
  for (const violation of violations) {
    counts[violation.impact] = (counts[violation.impact] ?? 0) + 1;
  }
  return { state, violations, counts };
}

const failures = [];
const reports = [];

await waitForDevTools();
const page = await openPage();

try {
  // Let the bundle load and the first chart render.
  await pause(3000);
  await page.evaluate(axeSource);
  if (!(await page.evaluate('typeof axe !== "undefined"'))) {
    throw new Error('axe-core did not load in the page.');
  }

  // A preset gives the chart, report and inspector real content to audit.
  const presetOpened = await waitFor(page, 'document.querySelector(".preset-picker-trigger")', 10000);
  if (!presetOpened) {
    failures.push('the preset picker never appeared');
  } else {
    await page.evaluate('document.querySelector(".preset-picker-trigger")?.click()');
    await pause(300);
    await page.evaluate(
      'document.querySelector(".preset-menu-item")?.dispatchEvent(new MouseEvent("click", {bubbles:true}))',
    );
  }
  if (!(await waitFor(page, 'document.querySelectorAll(".ped-node").length > 0'))) {
    failures.push('the chart never drew any nodes');
  }

  // The three workspaces, switched through the topbar dropdown.
  for (const workspace of ['Pedigree', 'Genomics', 'Inheritance']) {
    await page.evaluate(`document.querySelector('.workspace-picker-trigger')?.click()`);
    const listed = await waitFor(page, `document.getElementById('ws-tab-${workspace}')`, 5000);
    if (!listed) failures.push(`the workspace menu never listed ${workspace}`);
    await page.evaluate(`document.getElementById('ws-tab-${workspace}')?.click()`);
    const shown = await waitFor(
      page,
      `document.getElementById('ws-panel-${workspace}') && !document.getElementById('ws-panel-${workspace}').hidden &&
        document.querySelector('.workspace-picker-trigger')?.textContent?.includes('${workspace}') &&
        document.querySelector('.workspace-picker-trigger')?.getAttribute('aria-expanded') === 'false'`,
    );
    if (!shown) failures.push(`the ${workspace} workspace never became visible`);
    // The Genomics and Inheritance workspaces are lazy: give the chunk a
    // moment to render after it is requested.
    await pause(600);
    reports.push(await audit(page, `workspace: ${workspace}`));
  }

  // The main shell dialogs. Each opener is the same path a user takes.
  const dialogs = [
    {
      name: 'shortcuts',
      open: `document.dispatchEvent(new KeyboardEvent('keydown', { key: '?', bubbles: true }))`,
    },
    {
      name: 'command palette',
      open: `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }))`,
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
    },
  ];
  for (const dialog of dialogs) {
    await page.evaluate(dialog.open);
    const opened = await waitFor(page, 'document.querySelector(".family-modal")');
    if (!opened) {
      failures.push(`the ${dialog.name} dialog did not open`);
    } else {
      await pause(250);
      reports.push(await audit(page, `dialog: ${dialog.name}`));
    }
    await page.evaluate(
      `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`,
    );
    await waitFor(page, '!document.querySelector(".family-modal")', 5000);
    if (
      dialog.name === 'quick add' &&
      !(await waitFor(page, '!document.querySelector(".chart-actions-menu")', 5000))
    ) {
      failures.push('quick add left the chart actions menu open');
    }
    await pause(150);
  }

  if (page.consoleErrors.length) {
    failures.push(`console errors: ${page.consoleErrors.join(' | ')}`);
  }
} finally {
  page.close();
  cleanup();
}

const totals = { critical: 0, serious: 0, moderate: 0, minor: 0 };
for (const report of reports) {
  for (const key of Object.keys(totals)) totals[key] += report.counts[key] ?? 0;
}

console.log(`Axe over ${reports.length} states:`);
for (const report of reports) {
  const { critical, serious, moderate, minor } = report.counts;
  console.log(
    `  ${report.state}: ${critical} critical, ${serious} serious, ${moderate} moderate, ${minor} minor`,
  );
  for (const violation of report.violations) {
    const marker = allowed.has(violation.id) ? ' (allowed)' : '';
    console.log(
      `    - [${violation.impact}] ${violation.id}: ${violation.help} (${violation.nodes} node${violation.nodes === 1 ? '' : 's'})${marker}`,
    );
    for (const target of violation.targets) console.log(`        ${target}`);
  }
}
console.log(
  `Total: ${totals.critical} critical, ${totals.serious} serious, ${totals.moderate} moderate, ${totals.minor} minor.`,
);

// A serious/critical rule fails the check unless it is explicitly allowed.
// The allowance is a rule id, not a count: a new instance of an allowed rule
// still shows in the report above, and removing the env var is the reminder to
// fix the underlying issue rather than letting it spread.
for (const report of reports) {
  for (const violation of report.violations) {
    if (violation.impact !== 'serious' && violation.impact !== 'critical') continue;
    if (allowed.has(violation.id)) continue;
    failures.push(
      `${report.state}: ${violation.impact} ${violation.id} (${violation.nodes} node${violation.nodes === 1 ? '' : 's'})`,
    );
  }
}

if (failures.length) {
  console.error('FAIL');
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log('PASS: no serious or critical axe violations across the workspaces and dialogs.');
