// An interactive check of the built app.
//
// Drives the real UI over the DevTools protocol: zoom mode, linking, editing,
// undo/redo, autosave and export. Run against the production preview server.
//
// Usage: node scripts/check-interactions.mjs [url]
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const url = process.argv[2] ?? 'http://127.0.0.1:4173/';
const chrome = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium'].find(
  (path) => path && existsSync(path),
);
if (!chrome) {
  console.error('No Chrome binary found. Set CHROME_PATH.');
  process.exit(1);
}

const PORT = 9400 + Math.floor(Math.random() * 400);
const profile = resolve('shots/chrome-profile-interactions');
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
process.on('exit', () => {
  try {
    browser.kill('SIGKILL');
  } catch {
    // Already gone.
  }
});

async function waitForDevTools(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${PORT}/json/version`);
      if (response.ok) return;
    } catch {
      // Not up yet.
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('Chrome did not expose the DevTools endpoint in time.');
}

await waitForDevTools();

const target = await (
  await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(url)}`, {
    method: 'PUT',
  })
).json();

const socket = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((done, fail) => {
  socket.addEventListener('open', done, { once: true });
  socket.addEventListener('error', fail, { once: true });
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(expression, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await evaluate(`Boolean(${expression})`)) return true;
    await sleep(120);
  }
  return false;
}

/**
 * Reload and wait for the *new* document.
 *
 * Waiting for a selector that exists on the old page too would let the next
 * checks read the page before the reload, which is how this script once
 * reported the previous chart's state as the new one's.
 */
async function reloadPage() {
  await evaluate(`document.documentElement.dataset.reloadProbe = 'pending'; true`);
  await send('Page.reload', { ignoreCache: false });
  await waitFor(`document.documentElement.dataset.reloadProbe !== 'pending'`, 15000);
  await waitFor('document.querySelector(".preset-picker-trigger")', 15000);
  await sleep(400);
}

/**
 * Start over with no stored tabs or charts.
 *
 * Clearing localStorage from the page and reloading is not enough: the app
 * flushes its open tabs on `pagehide`, so the reload writes the old state back
 * before the new document starts. Navigate away first, wipe the origin's
 * storage through the protocol, then come back to a genuinely empty app.
 */
async function freshStart() {
  await send('Page.navigate', { url: 'about:blank' });
  await sleep(300);
  await send('Storage.clearDataForOrigin', {
    origin: new URL(url).origin,
    storageTypes: 'local_storage',
  });
  await send('Page.navigate', { url });
  await waitFor('document.querySelector(".preset-picker-trigger")', 15000);
  await sleep(400);
}

const failures = [];
const check = (condition, message) => {
  if (!condition) failures.push(message);
};

/** Bring one Inspector rail section into view. The rail opens on the models. */
const openRail = async (name) => {
  await evaluate(
    `[...document.querySelectorAll('.rail-tabs button')].find((b) => b.textContent.trim() === '${name}')?.click()`,
  );
  await sleep(200);
};

// Start from a clean slate, so a chart left behind by an earlier run cannot
// change the outcome.
await waitFor('document.querySelector(".preset-picker-trigger")');
await freshStart();

// The app now opens with an empty chart, so a preset is loaded to give it content.
await evaluate('document.querySelector(".preset-picker-trigger")?.click()');
await sleep(300);
await evaluate(
  'document.querySelector(".preset-menu-item")?.dispatchEvent(new MouseEvent("click", {bubbles:true}))',
);
await waitFor('document.querySelectorAll(".ped-node").length >= 3');
const solverSettled = await waitFor(
  '(() => { const footer = document.querySelector(".footer-meta")?.textContent ?? ""; return footer.includes("Wasm solver") || footer.includes("TypeScript engine"); })()',
  20000,
);
check(solverSettled, 'the solver footer never settled on a backend');

// --- 1. Zoom mode -----------------------------------------------------------
// The default view is the chart's fit view (fit-to-content at load; the pill
// only appears once the user zooms away from it), so reset is verified by the
// viewBox returning to the pre-zoom viewBox, not by a pill label that does
// not exist at the default.
const viewAtDefault = await evaluate('document.querySelector(".pedigree-svg").getAttribute("viewBox")');
await evaluate('document.querySelector(".chart-zoom button")?.click()');
await sleep(200);
check(
  await evaluate('Boolean(document.querySelector(".zoom-mode-overlay"))'),
  'zoom mode shows no prompt overlay',
);
const viewBefore = await evaluate('document.querySelector(".pedigree-svg").getAttribute("viewBox")');
// Click the chart's background rect, which is where the zoom handler lives.
const zoomTargetClicked = await evaluate(`
  (() => {
    const rect = document.querySelector('.pedigree-svg .paper-ground');
    // With no app (or no preview server) there is no background rect: return
    // false instead of letting rect.getBoundingClientRect() throw.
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
check(zoomTargetClicked, 'app did not render / no preview server: no chart background to zoom');
await sleep(300);
const viewAfter = await evaluate('document.querySelector(".pedigree-svg").getAttribute("viewBox")');
check(viewBefore !== viewAfter, `zoom mode did not change the viewport (${viewBefore} -> ${viewAfter})`);
check(
  await evaluate('Boolean(document.querySelector(".zoom-controls"))'),
  'the zoom controls did not appear after zooming',
);
// The zoom level must be readable.
const zoomLevel = await evaluate('document.querySelector(".zoom-level")?.textContent ?? ""');
check(/%$/.test(zoomLevel.trim()), `the zoom level reads "${zoomLevel}"`);

// Reset returns to the default (fit) view.
await evaluate('document.querySelector(".zoom-btn.reset")?.click()');
await sleep(250);
const viewAfterReset = await evaluate('document.querySelector(".pedigree-svg").getAttribute("viewBox")');
check(
  viewAfterReset === viewAtDefault,
  `resetting the zoom restored the default view (${viewAtDefault} -> ${viewAfterReset})`,
);

// --- 2. Editing an individual ------------------------------------------------
const nodeCountBefore = await evaluate('document.querySelectorAll(".ped-node").length');
await evaluate('document.querySelector(".ped-node")?.dispatchEvent(new MouseEvent("click", {bubbles:true}))');
await sleep(250);
// The rail opens on the model screen; the selected person is pinned above it
// and the editor lives on the Person tab.
check(
  await evaluate('Boolean(document.querySelector(".rail-person")?.textContent?.trim())'),
  'the selected person is not pinned in the rail',
);
await evaluate(
  `[...document.querySelectorAll('.rail-tabs button')].find((b) => b.textContent.trim() === 'Person')?.click()`,
);
await sleep(200);
check(
  await evaluate('Boolean(document.querySelector(".editor"))'),
  'the Person tab did not open the editor',
);
const labelValue = await evaluate(
  'document.querySelector(".editor input")?.value ?? ""',
);
check(labelValue.length > 0, 'the editor shows no label');

// The person label must be editable and the change must reach the chart.
await evaluate(`
  (() => {
    const input = document.querySelector('.editor input');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, 'Proband Test');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()
`);
await sleep(300);
const chartLabels = await evaluate(
  '[...document.querySelectorAll(".ped-node text")].map(t => t.textContent).join(",")',
);
check(
  chartLabels.includes('Proband Test'),
  `the chart did not show the edited label (${chartLabels})`,
);

// --- 3. Undo restores the label ---------------------------------------------
await evaluate(`
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }))
`);
await sleep(300);
const afterUndo = await evaluate(
  '[...document.querySelectorAll(".ped-node text")].map(t => t.textContent).join(",")',
);
check(
  !afterUndo.includes('Proband Test'),
  `undo did not revert the label (${afterUndo})`,
);

// --- 4. Adding a person -----------------------------------------------------
await evaluate(
  '[...document.querySelectorAll(".case-actions button")].find(b => b.textContent.includes("Person"))?.click()',
);
await sleep(400);
const nodeCountAfter = await evaluate('document.querySelectorAll(".ped-node").length');
check(
  nodeCountAfter === nodeCountBefore + 1,
  `adding a person left ${nodeCountAfter} nodes, expected ${nodeCountBefore + 1}`,
);

// --- 5. Adding a child ------------------------------------------------------
await evaluate(
  '[...document.querySelectorAll(".editor-actions button")].find(b => b.textContent.includes("child"))?.click()',
);
await sleep(400);
const nodeCountAfterChild = await evaluate('document.querySelectorAll(".ped-node").length');
check(
  nodeCountAfterChild === nodeCountAfter + 1,
  `adding a child left ${nodeCountAfterChild} nodes, expected ${nodeCountAfter + 1}`,
);

// --- 6. Autosave -------------------------------------------------------------
await sleep(700);
// The open tabs are kept in this browser automatically; the library is only
// written when the user chooses Save.
const savedState = await evaluate(`
  (() => {
    const raw = localStorage.getItem('genped.tabs.v1');
    if (!raw) return null;
    const tabs = JSON.parse(raw);
    const active = tabs.find(t => t.id === (tabs.length ? tabs[tabs.length - 1].id : ''));
    return {
      count: tabs.length,
      people: Math.max(...tabs.map(t => (t.persons || []).length), 0),
      families: JSON.parse(localStorage.getItem('genped.families.v1') || '{"families":[]}').families.length,
    };
  })()
`);
check(savedState !== null, 'nothing was written to the tab store');
check(
  savedState && savedState.people >= nodeCountAfterChild,
  `the tab store holds ${savedState?.people} people, expected at least ${nodeCountAfterChild}`,
);
check(
  savedState && savedState.families === 0,
  `the library holds ${savedState?.families} charts, expected none before Save is chosen`,
);
const dirtyNote = await evaluate(
  'document.querySelector(".save-tooltip")?.textContent ?? ""',
);
check(
  // Autosave keeps the tab in this browser; it does not save the chart to the
  // library, so the note must still say the changes are unsaved.
  dirtyNote.includes('Draft kept'),
  `the family bar reads "${dirtyNote}" after the autosave`,
);

// --- 7. Switching inheritance models ----------------------------------------
await openRail('Models');
await evaluate('document.querySelectorAll(".mode-row")[2]?.click()');
await sleep(300);
const focused = await evaluate(
  'document.querySelector(".mode-row.is-focused .mode-code")?.textContent ?? ""',
);
check(focused.trim().length > 0, 'switching model left nothing focused');
const posteriorShown = await evaluate(
  'document.querySelector(".posterior-readout strong")?.textContent ?? ""',
);
check(/%/.test(posteriorShown), `the model posterior reads "${posteriorShown}"`);

// --- 8. Export ---------------------------------------------------------------
// The export menu must list every format, and the JSON export must round-trip.
// The export menu is a toggle, so it is opened only when it is not already
// open. Clicking "Export" blindly would close it.
const openExportMenu = async () => {
  const alreadyOpen = await evaluate(`Boolean(document.querySelector('.export-menu'))`);
  if (!alreadyOpen) {
    await evaluate(`
      [...document.querySelectorAll('.topbar-actions .text-button')]
        .find((b) => b.textContent.includes('Export'))?.click()
    `);
  }
  return waitFor(`document.querySelector('.export-menu [role="menuitem"]')`, 5000);
};

check(await openExportMenu(), 'the export menu never opened');
const exportItems = await evaluate(
  `[...document.querySelectorAll('.export-menu [role="menuitem"]')].map((b) => b.textContent).join('|')`,
);
for (const format of ['SVG', 'PNG', 'JSON', 'PED']) {
  check(exportItems.includes(format), `the export menu is missing the ${format} option`);
}

// --- 8b. Each export actually produces a file -------------------------------
const exported = await evaluate(`
  (async () => {
    const captured = { blob: null, name: null };
    const origCreate = URL.createObjectURL;
    URL.createObjectURL = (blob) => { captured.blob = blob; return origCreate.call(URL, blob); };
    const origClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () { captured.name = this.download; };
    const results = {};
    for (const format of ['SVG', 'PNG', 'JSON', 'PED']) {
      captured.blob = null;
      captured.name = null;
      if (!document.querySelector('.export-menu')) {
        [...document.querySelectorAll('.topbar-actions .text-button')]
          .find((b) => b.textContent.includes('Export'))?.click();
      }
      let item = null;
      for (let i = 0; i < 50; i += 1) {
        item = [...document.querySelectorAll('.export-menu [role="menuitem"]')]
          .find((b) => b.textContent.includes(format));
        if (item) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      if (!item) {
        results[format] = { error: 'no menu item' };
        continue;
      }
      item.click();
      // Wait for the download itself (the anchor click sets the file name),
      // not the first object URL: the PNG export creates an intermediate SVG
      // blob URL before the real PNG download.
      for (let i = 0; i < 80; i += 1) {
        if (captured.name) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      const text = captured.blob ? await captured.blob.text() : '';
      results[format] = {
        name: captured.name,
        type: captured.blob ? captured.blob.type : null,
        size: captured.blob ? captured.blob.size : 0,
        head: text.slice(0, 120),
      };
    }
    URL.createObjectURL = origCreate;
    HTMLAnchorElement.prototype.click = origClick;
    return results;
  })()
`);

for (const [format, info] of Object.entries(exported)) {
  check(info.size > 0, `the ${format} export produced no file`);
  check(
    Boolean(info.name && info.name.toLowerCase().includes(format.toLowerCase())),
    `the ${format} export was named "${info.name}"`,
  );
}
check(
  exported.SVG.head.includes('viewBox'),
  'the SVG export carries no viewBox',
);
check(
  exported.PNG.type === 'image/png' && exported.PNG.size > 1000,
  `the PNG export is not a usable PNG (${exported.PNG.type}, ${exported.PNG.size} bytes)`,
);
check(
  exported.JSON.head.includes('"schema_version"'),
  'the JSON export carries no schema version',
);
check(
  exported.PED.head.includes('\t'),
  'the PED export is not tab-delimited',
);

// --- 8c. Two men cannot be partners ------------------------------------------
// The starter trio is I-1 (male), I-2 (female) and II-1, their child. I-1 and
// I-2 are partners, so I-2 cannot become male: the pair would be two men.
const motherChange = await evaluate(`
  (async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const nodes = [...document.querySelectorAll('.ped-node')];
    nodes[1].dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await sleep(300);
    [...document.querySelectorAll('.rail-tabs button')]
      .find((b) => b.textContent.trim() === 'Person')?.click();
    await sleep(200);
    [...document.querySelectorAll('.segmented button')]
      .find((b) => b.textContent.trim() === 'Male')?.click();
    await sleep(400);
    // A refused edit prints inline under the editor; other paths show the
    // shell's inline error notice in the banner row.
    const toast =
      document.querySelector('.form-error')?.textContent?.trim() ||
      document.querySelector('.inline-notice.is-error')?.textContent?.trim() ||
      '';
    const isError =
      Boolean(document.querySelector('.form-error')) ||
      Boolean(document.querySelector('.inline-notice.is-error'));
    return {
      toast,
      isError,
      sex: [...document.querySelectorAll('.segmented button')]
        .filter((b) => b.getAttribute('aria-pressed') === 'true')
        .map((b) => b.textContent.trim()),
    };
  })()
`);
check(
  motherChange.isError && motherChange.toast.includes('cannot reproduce'),
  `changing the mother to male was not refused: "${motherChange.toast}"`,
);
check(
  motherChange.sex.includes('Female'),
  `the refused sex change still took effect: ${motherChange.sex.join(', ')}`,
);

// With everyone male, the partner dropdown must offer nobody: no man can
// partner with another man.
const dropdown = await evaluate(`
  (async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const seg = (t) =>
      [...document.querySelectorAll('.segmented button')]
        .find((b) => b.textContent.trim() === t)?.click();
    const nodes = () => [...document.querySelectorAll('.ped-node')];
    [...document.querySelectorAll('.rail-tabs button')]
      .find((b) => b.textContent.trim() === 'Person')?.click();
    await sleep(150);

    // Add a person and make them male.
    [...document.querySelectorAll('.case-actions button')]
      .find((b) => b.textContent.includes('Person'))?.click();
    await sleep(400);
    seg('Male');
    await sleep(400);

    // Make the child male too. I-2 stays female on purpose: she is the
    // mother, and changing her sex is refused, so the test links two of the
    // males that can be made male.
    const all = nodes();
    all[2].dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await sleep(300);
    seg('Male');
    await sleep(400);
    // A second male, so there are two men and one woman on the chart.
    [...document.querySelectorAll('.case-actions button')]
      .find((b) => b.textContent.includes('Person'))?.click();
    await sleep(400);
    seg('Male');
    await sleep(400);

    // Select the male who has no partner yet and list his options.
    const last = nodes()[nodes().length - 1];
    last.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await sleep(300);
    const options = [
      ...(document.querySelector('.partner-field select')?.options ?? []),
    ].map((o) => o.textContent.trim());
    const labels = nodes().map((n) => n.getAttribute('aria-label'));
    return { options, labels };
  })()
`);
// The only options must be the women and the unknown-sex people; no male.
// The sex is the last field, so match it exactly: "female" contains "male".
const offeredMales = dropdown.options.filter((o) => /\bmale$/.test(o.trim()));
check(
  offeredMales.length === 0,
  `a male was still offered as a partner: ${offeredMales.join(', ')}`,
);
const maleCount = dropdown.labels.filter((l) => l.includes(', Male,')).length;
check(
  maleCount >= 2,
  `the setup is wrong, there must be at least two men: ${dropdown.labels.join(' | ')}`,
);

// Linking two men through the canvas must be refused with an error.
const linkAttempt = await evaluate(`
  (async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const trigger = document.querySelector('.chart-actions-trigger');
    if (trigger?.getAttribute('aria-expanded') !== 'true') trigger?.click();
    await sleep(100);
    const linkItem = [...document.querySelectorAll('.chart-actions-menu [role="menuitem"]')]
      .find((b) => b.textContent.includes('Link people'));
    const fallback = [...document.querySelectorAll('.case-actions button')]
      .find((b) => b.textContent.includes('Link people'));
    (linkItem ?? fallback)?.click();
    await sleep(250);
    const all = [...document.querySelectorAll('.ped-node')];
    all[0]?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await sleep(300);
    all[all.length - 1]?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await sleep(400);
    const notice = document.querySelector('.inline-notice');
    const toast = notice?.textContent?.trim() ?? '';
    const isError = notice?.classList.contains('is-error') ?? false;
    return { toast, isError };
  })()
`);
check(
  linkAttempt.isError && linkAttempt.toast.includes('cannot reproduce'),
  `linking two males was not refused: "${linkAttempt.toast}"`,
);
// The refusal must be real, not an empty notice from a failed setup.
check(
  linkAttempt.toast.length > 10,
  `the link refusal produced no message: "${linkAttempt.toast}"`,
);

// --- 9. Reload restores the family ------------------------------------------
const nodeCountBeforeReload = await evaluate(
  'document.querySelectorAll(".ped-node").length',
);
await reloadPage();
await waitFor('document.querySelectorAll(".ped-node").length > 0');
await sleep(1200);
const nodesAfterReload = await evaluate('document.querySelectorAll(".ped-node").length');
check(
  nodesAfterReload === nodeCountBeforeReload,
  `after a reload the chart shows ${nodesAfterReload} nodes, expected ${nodeCountBeforeReload}`,
);

// --- 10. The inheritance screen must not invent a global answer -------------
// With fewer than two people there is no mode evidence, so the panel must not
// claim a model is consistent.
await freshStart();
await sleep(600);
await openRail('Models');
// Round-1 density fix: the empty Models tab now renders a short note instead
// of the full explanation block. The invariant (no invented global answer) is
// unchanged — assert the note and that no consistency claim is printed.
const noEvidenceExplanation = await evaluate(
  'document.querySelector(".empty-note")?.textContent ?? document.querySelector(".mode-explanation")?.textContent ?? ""',
);
check(
  noEvidenceExplanation.length > 0 &&
    !noEvidenceExplanation.includes('valid configurations') &&
    (noEvidenceExplanation.includes('Nothing to screen yet') ||
      noEvidenceExplanation.includes('Add at least two people') ||
      noEvidenceExplanation.includes('No phenotype recorded yet')),
  `the empty chart still explains that there is nothing to screen: "${noEvidenceExplanation}"`,
);

// Load the recessive teaching case, then focus autosomal dominant, which the
// pedigree rules out. The per-individual panel must say "no fit", not repeat
// the first genotype at 0% for every person.
await evaluate('document.querySelector(".preset-picker-trigger")?.click()');
await sleep(250);
await evaluate(
  'document.querySelectorAll(".preset-menu-item")[1]?.dispatchEvent(new MouseEvent("click", {bubbles:true}))',
);
await waitFor('document.querySelectorAll(".ped-node").length >= 7');
await sleep(700);
await openRail('Models');
await evaluate('document.querySelectorAll(".mode-row")[0]?.click()');
await sleep(500);
await openRail('Genotypes');
const ruledOutPanel = await evaluate(`
  (() => {
    const rows = [...document.querySelectorAll('.individual-row')];
    return {
      count: rows.length,
      texts: rows.map((row) => row.textContent.trim()),
      noFit: [...document.querySelectorAll('.panel .empty-note')]
        .some((note) => note.textContent.includes('No genotype assignment fits')),
    };
  })()
`);
check(
  ruledOutPanel.count >= 7,
  `the ruled-out preset shows ${ruledOutPanel.count} individual rows, expected at least 7`,
);
check(
  ruledOutPanel.texts.every((text) => text.includes('—')),
  `a ruled-out model still shows a fabricated genotype: ${ruledOutPanel.texts.join(' | ')}`,
);
check(ruledOutPanel.noFit, 'the ruled-out per-individual panel shows no explanation');

// The inheritance screen must be scoped to the selected person, and every
// individual must carry their own six-model evidence strip.
await openRail('Genotypes');
const genoPanel = await evaluate(`
  (() => ({
    chips: document.querySelectorAll('.evidence-chip').length,
    individualRows: document.querySelectorAll('.individual-row').length,
  }))()
`);
await openRail('Models');
const scopedPanel = await evaluate(`
  (() => ({
    header: document.querySelector('.panel-head .panel-note')?.textContent?.trim() ?? '',
    personNames: [...document.querySelectorAll('.mode-person-name')].map((e) => e.textContent?.trim()),
  }))()
`);
check(scopedPanel.personNames.length === 6, 'the mode rows are not person-scoped');
check(
  scopedPanel.personNames.every((name) => name && scopedPanel.header.includes(name)),
  `the inheritance screen header "${scopedPanel.header}" does not name the selected person`,
);
check(
  genoPanel.chips === genoPanel.individualRows * 6,
  `expected six evidence chips per person, found ${genoPanel.chips} for ${genoPanel.individualRows} people`,
);

await evaluate('document.querySelectorAll(".ped-node")[0]?.dispatchEvent(new MouseEvent("click", {bubbles:true}))');
await sleep(500);
await openRail('Models');
const rescoped = await evaluate(`
  (() => ({
    header: document.querySelector('.panel-head .panel-note')?.textContent?.trim() ?? '',
    personNames: [...document.querySelectorAll('.mode-person-name')].map((e) => e.textContent?.trim()),
  }))()
`);
check(
  rescoped.personNames.length === 6 &&
    rescoped.personNames.every((name) => name && rescoped.header.includes(name)) &&
    rescoped.header !== scopedPanel.header,
  `selecting another person did not rescope the inheritance screen: "${scopedPanel.header}" -> "${rescoped.header}"`,
);

if (consoleErrors.length) {
  failures.push(`console errors: ${consoleErrors.join(' | ')}`);
}

socket.close();
browser.kill('SIGKILL');

if (failures.length) {
  console.error('FAIL');
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log('PASS: zoom, editing, undo, adding, autosave, model switching and export all work.');
