// A check of the tab strip, the saved-chart rail and the guard around edits.
//
// Run against the production preview server.
//
// Usage: node scripts/check-tabs.mjs [url]
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

const url = process.argv[2] ?? 'http://127.0.0.1:4173/';
const chrome = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium'].find(
  (path) => path && existsSync(path),
);
if (!chrome) {
  console.error('No Chrome binary found. Set CHROME_PATH.');
  process.exit(1);
}

const PORT = 9900 + Math.floor(Math.random() * 300);
const profile = resolve('shots/chrome-profile-tabs');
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

// Give the page time to fully load the app bundle and render the initial empty chart.
await new Promise((r) => setTimeout(r, 3000));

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

/** Reload and wait for the new document, not the old one that still matches. */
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
    // IndexedDB too: the dataset library persists there, and a leftover
    // dataset from an earlier run would change the Genomics smoke check.
    storageTypes: 'local_storage,indexeddb',
  });
  await send('Page.navigate', { url });
  await waitFor('document.querySelector(".preset-picker-trigger")', 15000);
  await sleep(400);
}

const failures = [];
const check = (condition, message) => {
  if (!condition) failures.push(message);
};

// Right-clicking a saved chart is how rename, pin and delete are reached.
const openFamilyMenu = () =>
  evaluate(`(() => {
    const row = document.querySelector('.family-row');
    if (!row) return false;
    const rect = row.getBoundingClientRect();
    row.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: rect.left + 24,
      clientY: rect.top + 12,
    }));
    return true;
  })()`);

// Start from a clean slate. The page must be loaded before the store can be
// cleared, and a fresh navigation brings the cleared state up.
await waitFor('document.querySelector(".preset-picker-trigger")');
await freshStart();

// --- 1. The app opens empty -----------------------------------------------
const empty = await evaluate(`({
  nodes: document.querySelectorAll('.ped-node').length,
  tabs: document.querySelectorAll('.tab').length,
  saved: document.querySelectorAll('.family-row').length,
  title: document.querySelector('.chart-name-text')?.textContent ?? '',
})`);
check(empty.nodes === 0, `the app opened with ${empty.nodes} people, expected an empty chart`);
check(empty.tabs === 1, `the app opened with ${empty.tabs} tabs, expected 1`);
check(empty.saved === 0, `the library listed ${empty.saved} saved charts, expected none`);

// --- 1b. An empty chart must not claim a result ----------------------------
// With fewer than two people there is no evidence about inheritance, so the
// models must not read as six green compatible badges.
await evaluate(`[...document.querySelectorAll('.rail-tabs button')].find((b) => b.textContent.trim() === 'Models')?.click()`);
await sleep(200);
const emptyVerdict = await evaluate(`({
  badges: [...document.querySelectorAll('.mode-tail .status')].map((s) => s.textContent.trim()),
  values: [...document.querySelectorAll('.mode-posterior')].map((s) =>
    s.textContent.replace(/posterior/i, '').trim(),
  ),
  readout: document.querySelector('.posterior-readout strong')?.textContent ?? '',
  strip: document.querySelector('.verdict-strip')?.textContent?.trim().slice(0, 60) ?? '',
  saveVisible: Boolean(document.querySelector('.save-button')),
  emptyState: Boolean(document.querySelector('.canvas-empty')),
  modelsEmptyNote: document.querySelector('.empty-note')?.textContent ?? '',
})`);
// Round-1 density fix: on an empty chart the Models tab shows a short note
// instead of the six "Not screened" rows. The invariant is unchanged — no
// verdict is claimed — so assert the note and the ABSENCE of verdict rows.
check(
  emptyVerdict.modelsEmptyNote.includes('Nothing to screen yet'),
  `an empty chart's Models tab explains itself: "${emptyVerdict.modelsEmptyNote}"`,
);
check(
  emptyVerdict.badges.length === 0 && emptyVerdict.values.length === 0,
  `an empty chart claims no verdicts or posteriors: badges=${emptyVerdict.badges.length}, values=${emptyVerdict.values.length}`,
);
check(
  emptyVerdict.readout === '',
  `an empty chart shows no posterior readout: "${emptyVerdict.readout}"`,
);
check(
  emptyVerdict.strip === '',
  `an empty chart shows a verdict strip: "${emptyVerdict.strip}"`,
);
check(emptyVerdict.emptyState, 'the empty chart shows no guidance');
check(emptyVerdict.saveVisible, 'the empty chart offers no Save button');

// --- 2. Choosing a preset loads it into the empty chart --------------------
await evaluate('document.querySelector(".preset-picker-trigger")?.click()');
await sleep(250);
await evaluate(
  'document.querySelector(".preset-menu-item")?.dispatchEvent(new MouseEvent("click", {bubbles:true}))',
);
await sleep(600);
const afterPreset = await evaluate(`({
  nodes: document.querySelectorAll('.ped-node').length,
  tabs: document.querySelectorAll('.tab').length,
  saved: document.querySelectorAll('.family-row').length,
  title: document.querySelector('.tab.is-active .tab-label')?.textContent ?? '',
})`);
check(afterPreset.nodes >= 3, `the preset drew ${afterPreset.nodes} people`);
check(
  afterPreset.tabs === 1,
  `the preset opened ${afterPreset.tabs} tabs, expected the empty chart to be filled in place`,
);
check(
  afterPreset.saved === 0,
  `the preset wrote ${afterPreset.saved} saved charts, expected none until Save is chosen`,
);

// --- 3. Skimming presets does not fill the library -------------------------
await evaluate('document.querySelector(".preset-picker-trigger")?.click()');
await sleep(250);
await evaluate(
  '[...document.querySelectorAll(".preset-menu-item")][1]?.dispatchEvent(new MouseEvent("click", {bubbles:true}))',
);
await sleep(600);
await evaluate('document.querySelector(".preset-picker-trigger")?.click()');
await sleep(250);
await evaluate(
  '[...document.querySelectorAll(".preset-menu-item")][2]?.dispatchEvent(new MouseEvent("click", {bubbles:true}))',
);
await sleep(600);
const skimmed = await evaluate(`({
  tabs: document.querySelectorAll('.tab').length,
  saved: document.querySelectorAll('.family-row').length,
  active: document.querySelector('.tab.is-active .tab-label')?.textContent ?? '',
  nodes: document.querySelectorAll('.ped-node').length,
})`);
check(skimmed.saved === 0, `skimming the presets saved ${skimmed.saved} charts, expected none`);
// Skimming swaps the model in place, so the tab count must not grow.
check(
  skimmed.tabs === 1,
  `skimming the presets grew the tab strip to ${skimmed.tabs} tabs, expected 1`,
);
check(skimmed.nodes >= 3, `the last preset drew ${skimmed.nodes} people`);
check(
  !skimmed.active.includes('Unsaved') && skimmed.active.length > 0,
  `the tab reads "${skimmed.active}"`,
);

// --- 4. Choosing a preset that is already open focuses it -----------------
const beforeReopen = await evaluate('document.querySelectorAll(".tab").length');
await evaluate('document.querySelector(".preset-picker-trigger")?.click()');
await sleep(250);
await evaluate(
  '[...document.querySelectorAll(".preset-menu-item")][1]?.dispatchEvent(new MouseEvent("click", {bubbles:true}))',
);
await sleep(500);
const afterReopen = await evaluate(`({
  tabs: document.querySelectorAll('.tab').length,
  active: document.querySelector('.tab.is-active .tab-label')?.textContent ?? '',
})`);
check(
  afterReopen.tabs === beforeReopen,
  `re-opening a preset added a tab: ${beforeReopen} -> ${afterReopen.tabs}`,
);
check(
  afterReopen.active.length > 0,
  're-opening a preset left no tab focused',
);

// --- 5. An edit must raise the save/discard guard --------------------------
// Edit the active chart, then choose a different preset.
await evaluate(`
  [...document.querySelectorAll('.case-actions button')]
    .find((b) => b.textContent.includes('Person'))?.click()
`);
await sleep(500);
const dirty = await evaluate(`({
  dot: Boolean(document.querySelector('.tab.is-active .tab-dirty')),
  note: document.querySelector('.autosave-note')?.textContent?.trim() ?? '',
})`);
check(dirty.dot, 'an edited tab shows no unsaved-changes dot');
check(
  dirty.note.includes('Draft kept'),
  `the status line reads "${dirty.note}" instead of Draft kept in this browser`,
);

// Choosing another preset must now ask.
await evaluate('document.querySelector(".preset-picker-trigger")?.click()');
await sleep(250);
await evaluate(
  '[...document.querySelectorAll(".preset-menu-item")][3]?.dispatchEvent(new MouseEvent("click", {bubbles:true}))',
);
await sleep(500);
const guard = await evaluate(`({
  modal: Boolean(document.querySelector('.save-prompt')),
  title: document.querySelector('#save-prompt-title')?.textContent ?? '',
  actions: [...document.querySelectorAll('.save-prompt .modal-actions button')].map((b) => b.textContent.trim()),
})`);
check(guard.modal, 'changing chart with unsaved edits raised no save prompt');
check(
  guard.actions.includes('Save to charts') && guard.actions.includes('Discard'),
  `the save prompt offers ${guard.actions.join(', ')}`,
);

// Discarding goes ahead without saving.
await evaluate(
  '[...document.querySelectorAll(".save-prompt .modal-actions button")].find((b) => b.textContent.trim() === "Discard")?.click()',
);
await sleep(600);
const afterDiscard = await evaluate(`({
  modal: Boolean(document.querySelector('.save-prompt')),
  saved: document.querySelectorAll('.family-row').length,
})`);
check(!afterDiscard.modal, 'the save prompt stayed open after Discard');
check(
  afterDiscard.saved === 0,
  `discarding still saved ${afterDiscard.saved} charts, expected none`,
);

// --- 6. Saving puts the chart in the library -------------------------------
await evaluate(
  '[...document.querySelectorAll(".case-actions button")].find((b) => b.textContent.includes("Person"))?.click()',
);
await sleep(500);
await evaluate('document.querySelector(".chart-head .save-button")?.click()');
await sleep(600);
const saved = await evaluate(`({
  rows: document.querySelectorAll('.family-row').length,
  names: [...document.querySelectorAll('.family-name')].map((n) => n.textContent),
  note: document.querySelector('.autosave-note')?.textContent?.trim() ?? '',
  dot: Boolean(document.querySelector('.tab.is-active .tab-dirty')),
})`);
check(saved.rows === 1, `saving produced ${saved.rows} library rows, expected 1`);
check(!saved.dot, 'the tab still shows unsaved changes after saving');
check(saved.note.includes('Saved'), `the status line reads "${saved.note}"`);

// --- 6b. Opening a saved chart twice does not duplicate its tab -------------
await evaluate('document.querySelector(".family-open")?.click()');
await sleep(500);
const tabsAfterOpen = await evaluate('document.querySelectorAll(".tab").length');
await evaluate('document.querySelector(".family-open")?.click()');
await sleep(400);
await evaluate('document.querySelector(".family-open")?.click()');
await sleep(400);
const afterRepeat = await evaluate(`({
  tabs: document.querySelectorAll('.tab').length,
  labels: [...document.querySelectorAll('.tab-label')].map((n) => n.textContent),
  active: document.querySelector('.tab.is-active .tab-label')?.textContent ?? '',
})`);
check(
  afterRepeat.tabs === tabsAfterOpen,
  `opening the same saved chart three times grew the tab strip to ${afterRepeat.tabs} tabs, expected ${tabsAfterOpen}`,
);
check(
  afterRepeat.active.length > 0,
  're-opening a saved chart left no tab focused',
);

// --- 7. A right-click offers rename, pin and delete ------------------------
await openFamilyMenu();
await sleep(300);
const menu = await evaluate(`({
  open: Boolean(document.querySelector('.family-context-menu')),
  items: [...document.querySelectorAll('.family-context-menu button')].map((b) => b.textContent.trim()),
})`);
check(menu.open, 'right-clicking a saved chart did not open its menu');
for (const item of ['Rename', 'Pin', 'Delete']) {
  check(
    menu.items.some((label) => label.startsWith(item)),
    `the right-click menu is missing "${item}" (it offers ${menu.items.join(', ')})`,
  );
}

// --- 8. Pinning moves the chart to the top ---------------------------------
await evaluate(
  '[...document.querySelectorAll(".family-context-menu button")].find((b) => b.textContent.includes("Pin"))?.click()',
);
await sleep(500);
const pinned = await evaluate(`({
  groups: [...document.querySelectorAll('.library-group-title')].map((h) => h.textContent.trim()),
  first: document.querySelector('.family-name')?.textContent ?? '',
})`);
check(
  pinned.groups.includes('Pinned'),
  `the library has no Pinned group (groups: ${pinned.groups.join(', ')})`,
);

// --- 9. Renaming -----------------------------------------------------------
await openFamilyMenu();
await sleep(300);
await evaluate(
  '[...document.querySelectorAll(".family-context-menu button")].find((b) => b.textContent.includes("Rename"))?.click()',
);
await sleep(400);
const renameOpen = await evaluate('Boolean(document.querySelector("#rename-title"))');
check(renameOpen, 'the rename dialog did not open');
await evaluate(`
  (() => {
    const input = document.querySelector('.family-modal input');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, 'Renamed chart');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()
`);
await sleep(200);
await evaluate(
  '[...document.querySelectorAll(".family-modal button")].find((b) => b.textContent.trim() === "Rename")?.click()',
);
await sleep(500);
const renamed = await evaluate(`({
  names: [...document.querySelectorAll('.family-name')].map((n) => n.textContent),
  tabs: [...document.querySelectorAll('.tab-label')].map((n) => n.textContent),
})`);
check(
  renamed.names.includes('Renamed chart'),
  `the rename did not stick: ${renamed.names.join(', ')}`,
);

// --- 10. Deleting asks first ----------------------------------------------
await openFamilyMenu();
await sleep(300);
await evaluate(
  '[...document.querySelectorAll(".family-context-menu button")].find((b) => b.textContent.includes("Delete"))?.click()',
);
await sleep(400);
const confirmShown = await evaluate(`({
  confirm: Boolean(document.querySelector('.family-confirm')),
  rows: document.querySelectorAll('.family-row').length,
})`);
check(confirmShown.confirm, 'deleting did not ask for confirmation');
check(confirmShown.rows === 1, 'the chart was removed before confirmation');
await evaluate(
  '[...document.querySelectorAll(".family-confirm button")].find((b) => b.textContent.trim() === "Delete")?.click()',
);
await sleep(500);
const deleted = await evaluate('document.querySelectorAll(".family-row").length');
check(deleted === 0, `the library still holds ${deleted} charts after deleting`);

// --- 11. The tabs survive a reload ----------------------------------------
const tabsBefore = await evaluate('document.querySelectorAll(".tab").length');
await reloadPage();
await sleep(800);
const tabsAfter = await evaluate('document.querySelectorAll(".tab").length');
check(
  tabsAfter === tabsBefore,
  `after a reload ${tabsAfter} tabs are open, expected ${tabsBefore}`,
);

// --- 12. The chart name renames from its right-click menu ------------------
await evaluate(`(() => {
  const name = document.querySelector('.chart-name-scroll');
  name?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  return true;
})()`);
await sleep(250);
const nameEditing = await evaluate(`Boolean(document.querySelector('.chart-name-input'))`);
check(nameEditing, 'right-clicking the chart name did not open a rename field');
await evaluate(`(() => {
  const input = document.querySelector('.chart-name-input');
  if (!input) return false;
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  setter.call(input, 'Header rename');
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  return true;
})()`);
await sleep(400);
const renamedHeader = await evaluate(
  `document.querySelector('.chart-name-text')?.textContent?.trim() ?? ''`,
);
check(renamedHeader === 'Header rename', `the chart name reads "${renamedHeader}"`);

// --- 13. Notes open, save automatically and reopen from a right-click ------
await evaluate(`document.querySelector('.notes-chip')?.click()`);
await sleep(400);
const noteOpen = await evaluate(`Boolean(document.querySelector('.notebook'))`);
check(noteOpen, 'the Notes button did not open the notebook');

// The editor is contenteditable, not a button: it must still be in the
// dialog's Tab cycle, or one Tab out of it makes the notebook's main control
// unreachable by keyboard.
const tabCycle = await evaluate(`(() => {
  const dialog = document.querySelector('.notebook');
  const editor = document.querySelector('.notebook-editor');
  if (!dialog || !editor) return { ok: false, why: 'notebook or editor missing' };
  editor.focus();
  if (document.activeElement !== editor) return { ok: false, why: 'editor did not take focus' };
  const seen = [];
  for (let i = 0; i < 80; i += 1) {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    const active = document.activeElement;
    if (!dialog.contains(active)) return { ok: false, why: 'focus left the notebook', seen };
    if (active === editor) return { ok: true, seen };
    seen.push(active?.getAttribute('aria-label') || active?.className || active?.tagName || '?');
  }
  return { ok: false, why: 'no tab stop led back to the editor', seen };
})()`);
check(tabCycle.ok, `the notebook Tab cycle never came back to the editor (${JSON.stringify(tabCycle)})`);
await evaluate(`(() => {
  const editor = document.querySelector('.notebook-editor');
  if (!editor) return false;
  editor.innerHTML = '<p><strong>Follow up</strong> with the family.</p>';
  editor.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
})()`);
await sleep(500);
await evaluate(`document.querySelector('.notebook-close')?.click()`);
await sleep(300);
const noteClosed = await evaluate(`Boolean(document.querySelector('.notebook'))`);
check(!noteClosed, 'the notebook close button did not close the notes');
await evaluate(`(() => {
  const chip = document.querySelector('.notes-chip');
  chip?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  return true;
})()`);
await sleep(400);
const noteReopened = await evaluate(`({
  open: Boolean(document.querySelector('.notebook')),
  html: document.querySelector('.notebook-editor')?.innerHTML ?? '',
  marked: document.querySelector('.notes-chip')?.classList.contains('has-notes') ?? false,
})`);
check(noteReopened.open, 'right-clicking Notes did not reopen the notebook');
check(
  noteReopened.html.includes('Follow up'),
  'the note text was not kept when the notebook was reopened',
);
check(noteReopened.marked, 'a chart with notes does not mark its Notes button');
await evaluate(`document.querySelector('.notebook-close')?.click()`);
await sleep(600);

// Notes belong to the chart, so a reload must bring them back too.
await reloadPage();
await sleep(500);
await evaluate(`document.querySelector('.notes-chip')?.click()`);
await sleep(450);
const noteAfterReload = await evaluate(
  `document.querySelector('.notebook-editor')?.innerHTML ?? ''`,
);
check(
  noteAfterReload.includes('Follow up'),
  'the note was lost when the page reloaded',
);
await evaluate(`document.querySelector('.notebook-close')?.click()`);
await sleep(250);

// --- 6. A note is sanitised before it is stored ----------------------------
// Paste-like content that is dangerous only when re-rendered: a javascript:
// link and a script element (innerHTML does not run a script, but assigning it
// back later would be the sink). The commit must drop both.
await evaluate(`document.querySelector('.notes-chip')?.click()`);
await sleep(300);
await evaluate(`(() => {
  const editor = document.querySelector('.notebook-editor');
  if (!editor) return false;
  editor.innerHTML =
    '<p>kept</p><a href="javascript:window.__noteXss=1">link</a>' +
    '<scr' + 'ipt>window.__noteXss=2</scr' + 'ipt>';
  editor.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
})()`);
await sleep(500);
await evaluate(`document.querySelector('.notebook-close')?.click()`);
await sleep(300);
await evaluate(`document.querySelector('.notes-chip')?.click()`);
await sleep(350);
const storedNote = await evaluate(`({
  html: document.querySelector('.notebook-editor')?.innerHTML ?? '',
  stored: localStorage.getItem('genped.tabs.v1') ?? '',
  xss: window.__noteXss,
})`);
check(storedNote.xss === undefined, 'a note executed its script');
check(
  storedNote.html.includes('kept') &&
    !storedNote.html.includes('javascript:') &&
    !storedNote.html.includes('<script'),
  `a note kept unsafe markup: ${storedNote.html}`,
);
check(
  !storedNote.stored.includes('javascript:window.__noteXss') &&
    !storedNote.stored.includes('<script>window.__noteXss'),
  'unsafe note markup reached localStorage',
);
await evaluate(`document.querySelector('.notebook-close')?.click()`);
await sleep(250);

// --- 7. Genomics workspace ------------------------------------------------
// The library, the import dialog and the delete confirmation, driven through
// the bundled sample (the one import path that needs no file dialog).
await evaluate(
  `[...document.querySelectorAll('.workspace-tab')].find((b) => b.textContent.trim().startsWith('Genomics'))?.click()`,
);
await sleep(350);
const genomics = await evaluate(`({
  workspace: Boolean(document.querySelector('.gx-workspace')),
  template: [...document.querySelectorAll('button')].some((b) =>
    b.textContent.includes('Use a template'),
  ),
})`);
check(genomics.workspace, 'the Genomics workspace did not open');
check(genomics.template, 'an empty Genomics workspace offers no import path');
// The dataset library only renders once it has a stored dataset (or one is
// attached), so its presence and heading are checked after the sample import
// below, not on the empty workspace.

// The import wizard opens and closes.
await evaluate(
  `[...document.querySelectorAll('button')].find((b) => b.textContent.includes('Use a template'))?.click()`,
);
await sleep(350);
check(
  await evaluate(`Boolean(document.querySelector('.gx-wizard'))`),
  'the import wizard did not open',
);
await evaluate(`document.querySelector('.gx-wizard [aria-label="Close import"]')?.click()`);
await sleep(300);
check(
  !(await evaluate(`Boolean(document.querySelector('.gx-wizard'))`)),
  'the import wizard close button did not close it',
);

// Load the bundled sample, which goes through the real parser and store. It
// opens the wizard on the sample → person step, so map the samples first.
await evaluate(
  `[...document.querySelectorAll('button')].find((b) => b.textContent.includes('Explore sample data'))?.click()`,
);
check(
  await waitFor(`document.querySelector('.gx-mapping-list select')`, 20000),
  'the bundled sample opened no sample mapping',
);
const mapping = await evaluate(`(() => {
  const selects = [...document.querySelectorAll('.gx-mapping-list select')];
  const people = [...selects[0].options].map((option) => option.value).filter(Boolean);
  selects[0].value = people[0] ?? '';
  selects[0].dispatchEvent(new Event('change', { bubbles: true }));
  return { selects: selects.length, person: people[0] ?? '', people };
})()`);
check(mapping.selects >= 1, 'the sample mapping has no person selectors');
await sleep(350);
const duplicate = await evaluate(`(() => {
  const selects = [...document.querySelectorAll('.gx-mapping-list select')];
  if (selects.length < 2) return { second: false, disabled: false, text: '' };
  const option = [...selects[1].options].find((entry) => entry.value === ${JSON.stringify(mapping.person)});
  return { second: true, disabled: option?.disabled ?? false, text: option?.textContent ?? '' };
})()`);
check(duplicate.second, 'the mapping dialog has no second sample selector to check');
check(
  duplicate.disabled,
  'a person already mapped to one sample is still selectable for another',
);
check(
  duplicate.text.includes('already mapped'),
  `the duplicate person option does not say why: "${duplicate.text}"`,
);
// Map each sample to a distinct person (as many as the chart has), then import.
await evaluate(`(() => {
  const selects = [...document.querySelectorAll('.gx-mapping-list select')];
  const people = [...selects[0].options].map((option) => option.value).filter(Boolean);
  selects.forEach((select, index) => {
    select.value = people[index] ?? '';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  return true;
})()`);
await sleep(400);
await evaluate(
  `[...document.querySelectorAll('.gx-wizard-actions button')].find((b) => b.textContent.trim().startsWith('Import '))?.click()`,
);
check(
  await waitFor(`document.querySelector('.gx-report.is-ok')`, 20000),
  'the bundled sample did not import',
);
await evaluate(
  `[...document.querySelectorAll('.gx-wizard-actions button')].find((b) => b.textContent.trim() === 'Done')?.click()`,
);
await sleep(700);
check(
  await waitFor(`document.querySelector('.gx-library-item')`, 10000),
  'the imported dataset did not reach the dataset library',
);
const library = await evaluate(`({
  rows: document.querySelectorAll('.gx-library-item').length,
  storage: document.querySelector('.gx-library-head')?.textContent ?? '',
  heading: document.querySelector('.gx-library-head')?.textContent?.includes('Dataset library') ?? false,
  action: [...document.querySelectorAll('.gx-library-item button')].some((b) =>
    b.textContent.includes('Detach') || b.textContent.includes('Attach to this chart'),
  ),
})`);
check(library.rows >= 1, `the library lists ${library.rows} datasets after the sample import`);
check(library.heading, 'the dataset library shows no heading');
check(
  /Browser storage: .*(used|available)/.test(library.storage),
  `the library header does not report browser storage: "${library.storage}"`,
);
check(library.action, 'a stored dataset offers no attach or detach action');

// Detaching keeps the library copy; attaching it again opens the mapping.
await evaluate(
  `[...document.querySelectorAll('.gx-library-item button')].find((b) => b.textContent.trim() === 'Detach')?.click()`,
);
await sleep(700);
await evaluate(
  `[...document.querySelectorAll('.gx-library-item button')].find((b) => b.textContent.includes('Attach to this chart'))?.click()`,
);
check(await waitFor(`document.querySelector('.gx-attach')`, 5000), 'the attach mapping did not open');
check(
  (await evaluate(`document.querySelectorAll('.gx-attach select').length`)) >= 1,
  'the attach dialog has no person selectors',
);
await evaluate(
  `[...document.querySelectorAll('.gx-attach button')].find((b) => b.textContent.trim() === 'Cancel')?.click()`,
);
await sleep(300);

// The delete confirmation behaves as a modal: it takes focus, and Escape
// closes it. Then it deletes the sample dataset for a clean profile.
await evaluate(`document.querySelector('.gx-library-item .danger')?.click()`);
check(await waitFor(`document.querySelector('.gx-delete-dialog')`, 5000), 'the delete confirmation did not open');
const modal = await evaluate(`({
  inside: Boolean(document.querySelector('.gx-delete-dialog')?.contains(document.activeElement)),
  label: document.querySelector('.gx-delete-dialog')?.getAttribute('aria-modal') ?? '',
})`);
check(modal.inside, 'the delete confirmation did not take focus');
check(modal.label === 'true', 'the delete confirmation is not declared modal');
await evaluate(
  `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`,
);
await sleep(300);
check(
  !(await evaluate(`Boolean(document.querySelector('.gx-delete-dialog'))`)),
  'Escape did not close the delete confirmation',
);
await evaluate(`document.querySelector('.gx-library-item .danger')?.click()`);
await waitFor(`document.querySelector('.gx-delete-dialog')`, 5000);
await evaluate(`[...document.querySelectorAll('.gx-delete-dialog .danger')].pop()?.click()`);
await sleep(900);
check(
  (await evaluate(`document.querySelectorAll('.gx-library-item').length`)) === 0,
  'the deleted dataset is still listed',
);

// --- 7b. The save prompt's other answer: Save to charts ---------------------
// Only Discard was exercised above. Saving from the prompt must close it, add
// the chart to the library and then run the pending action.
await evaluate(
  `[...document.querySelectorAll('.workspace-tab')].find((b) => b.textContent.trim().startsWith('Pedigree'))?.click()`,
);
await sleep(400);
const rowsBeforePromptSave = await evaluate(`document.querySelectorAll('.family-row').length`);
await evaluate(`
  [...document.querySelectorAll('.case-actions button')]
    .find((b) => b.textContent.includes('Person'))?.click()
`);
await sleep(400);
await evaluate('document.querySelector(".preset-picker-trigger")?.click()');
await sleep(250);
await evaluate(
  '[...document.querySelectorAll(".preset-menu-item")][5]?.dispatchEvent(new MouseEvent("click", {bubbles:true}))',
);
await sleep(500);
check(
  await evaluate(`Boolean(document.querySelector('.save-prompt'))`),
  'the save prompt did not open before Save to charts',
);
await evaluate(
  '[...document.querySelectorAll(".save-prompt .modal-actions button")].find((b) => b.textContent.trim() === "Save to charts")?.click()',
);
await sleep(900);
const afterPromptSave = await evaluate(`({
  modal: Boolean(document.querySelector('.save-prompt')),
  rows: document.querySelectorAll('.family-row').length,
  stored: (JSON.parse(localStorage.getItem('genped.families.v1') ?? '{"families":[]}')).families.length,
})`);
check(!afterPromptSave.modal, 'the save prompt stayed open after Save to charts');
check(
  afterPromptSave.rows === rowsBeforePromptSave + 1,
  `Save to charts left ${afterPromptSave.rows} library rows, expected ${rowsBeforePromptSave + 1}`,
);
check(
  afterPromptSave.stored === afterPromptSave.rows,
  `Save to charts stored ${afterPromptSave.stored} charts but the rail shows ${afterPromptSave.rows}`,
);

// --- 8. Every verdict has a style -----------------------------------------
// A TooComplex chip would otherwise render with no colour or border at all;
// reading the built stylesheet is the only way to check it without a chart
// that actually exceeds the memory cap.
const statusStyles = await evaluate(`(() => {
  const selectors = new Set();
  for (const sheet of document.styleSheets) {
    try {
      for (const rule of sheet.cssRules) if (rule.selectorText) selectors.add(rule.selectorText);
    } catch {
      // A cross-origin sheet: nothing of ours is in it.
    }
  }
  return ['.status-TooComplex', '.status-border-TooComplex'].map((selector) =>
    selectors.has(selector),
  );
})()`);
check(
  statusStyles.every(Boolean),
  `TooComplex has no status style (${statusStyles.join(', ')})`,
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
console.log('PASS: tabs, the library rail and the edit guard all behave.');
