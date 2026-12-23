// Chrome smoke test of the review page with a contract-model SDK (not the
// host). Fixture screenshots show the plugin UI, not the native Otzaria app.
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { createCorrectionStore } from '../../plugin/correction-store.js';
import { createFakeOtzaria, createStorage } from '../fake-otzaria.mjs';
// Every colorScheme field Otzaria sends (buildThemePayloadFromScheme in
// plugin_bridge_adapter.dart), as #rrggbb. A partial palette would leave the
// previous mode's colours in place and hide real contrast problems.
const palettes = {
  dark: { primary: '#d0bcff', onPrimary: '#381e72', primaryContainer: '#4f378b', onPrimaryContainer: '#eaddff',
    secondary: '#ccc2dc', onSecondary: '#332d41', secondaryContainer: '#4a4458', onSecondaryContainer: '#e8def8',
    tertiary: '#efb8c8', onTertiary: '#492532', tertiaryContainer: '#633b48', onTertiaryContainer: '#ffd8e4',
    surface: '#141218', onSurface: '#e6e0e9', onSurfaceVariant: '#cac4d0', surfaceContainerLowest: '#0f0d13',
    surfaceContainerLow: '#1d1b20', surfaceContainer: '#211f26', surfaceContainerHigh: '#2b2930', surfaceContainerHighest: '#36343b',
    error: '#f2b8b5', onError: '#601410', errorContainer: '#8c1d18', onErrorContainer: '#f9dedc', outline: '#938f99', outlineVariant: '#49454f',
    inverseSurface: '#e6e0e9', onInverseSurface: '#322f35', inversePrimary: '#6750a4', shadow: '#000000', scrim: '#000000', surfaceTint: '#d0bcff' },
  light: { primary: '#6750a4', onPrimary: '#ffffff', primaryContainer: '#eaddff', onPrimaryContainer: '#21005d',
    secondary: '#625b71', onSecondary: '#ffffff', secondaryContainer: '#e8def8', onSecondaryContainer: '#1d192b',
    tertiary: '#7d5260', onTertiary: '#ffffff', tertiaryContainer: '#ffd8e4', onTertiaryContainer: '#31111d',
    surface: '#fffbfe', onSurface: '#1c1b1f', onSurfaceVariant: '#49454f', surfaceContainerLowest: '#ffffff',
    surfaceContainerLow: '#f7f2fa', surfaceContainer: '#f3edf7', surfaceContainerHigh: '#ece6f0', surfaceContainerHighest: '#e6e0e9',
    error: '#b3261e', onError: '#ffffff', errorContainer: '#f9dedc', onErrorContainer: '#410e0b', outline: '#79747e', outlineVariant: '#cac4d0',
    inverseSurface: '#313033', onInverseSurface: '#f4eff4', inversePrimary: '#d0bcff', shadow: '#000000', scrim: '#000000', surfaceTint: '#6750a4' }
};
// Colours the stylesheet reads; each must come from the current palette.
const cssColors = [...new Set([...(await readFile('plugin/style.css', 'utf8')).matchAll(/var\(--([A-Za-z]+)[,)]/g)].map(match => match[1]))];
assert.ok(cssColors.length > 10 && cssColors.every(name => palettes.dark[name] && palettes.light[name]), `palette covers ${cssColors}`);
const pages = await (await fetch(`http://127.0.0.1:${process.env.CDP_PORT ?? 9227}/json`)).json();
const ws = new WebSocket(pages.find(page => page.type === 'page').webSocketDebuggerUrl);
await new Promise(done => ws.addEventListener('open', done, { once: true }));
let id = 0;
const pending = new Map(), errors = [];
ws.addEventListener('message', event => {
  const value = JSON.parse(event.data);
  if (value.method === 'Runtime.exceptionThrown') errors.push(value.params.exceptionDetails);
  if (value.id) { const task = pending.get(value.id); pending.delete(value.id); value.error ? task.reject(value.error) : task.resolve(value.result); }
});
const call = (method, params = {}) => new Promise((ok, fail) => { const key = ++id; pending.set(key, { resolve: ok, reject: fail }); ws.send(JSON.stringify({ id: key, method, params })); });
const evaluate = async expression => {
  const result = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  assert.equal(result.exceptionDetails, undefined, JSON.stringify(result.exceptionDetails));
  return result.result.value;
};
async function waitFor(expression, label) {
  for (let attempt = 0; attempt < 600; attempt++) { if (await evaluate(expression)) return; await new Promise(done => setTimeout(done, 50)); }
  assert.fail(`timed out: ${label} — status: ${await evaluate("document.getElementById('status').textContent")}`);
}
async function click(selector) {
  const box = await evaluate(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); e.scrollIntoView({ block: "center" }); const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  for (const type of ['mousePressed', 'mouseReleased']) await call('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 });
}
const key = async (name, code = name) => { for (const type of ['keyDown', 'keyUp']) await call('Input.dispatchKeyEvent', { type, key: name, code, windowsVirtualKeyCode: ({ Tab: 9, Enter: 13, ArrowLeft: 37, ArrowRight: 39, Home: 36, End: 35 })[name],
  ...(type === 'keyDown' && name === 'Enter' ? { text: '\r' } : {}) }); };
// Switches theme as the host does and checks no stylesheet colour is left over.
async function theme(mode) {
  await evaluate(`mockHandlers['theme.changed']({ mode: '${mode}', colorScheme: palettes.${mode} })`);
  await themed(mode);
}
async function themed(mode) {
  const applied = await evaluate(`Object.fromEntries(${JSON.stringify(cssColors)}.map(name => [name, document.documentElement.style.getPropertyValue('--' + name)]))`);
  for (const name of cssColors) assert.equal(applied[name], palettes[mode][name], `${mode}: --${name}`);
}
// WCAG contrast of each matching element's text against its painted background.
const contrasts = selector => evaluate(`(() => {
  const rgb = value => value.match(/[\\d.]+/g).map(Number);
  const lum = ([r, g, b]) => [r, g, b].map(c => (c /= 255) <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4).reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
  return [...document.querySelectorAll(${JSON.stringify(selector)})].map(item => {
    let back = item; while (back && rgb(getComputedStyle(back).backgroundColor)[3] === 0) back = back.parentElement;
    const [a, b] = [lum(rgb(getComputedStyle(item).color)), lum(rgb(getComputedStyle(back ?? document.body).backgroundColor))];
    return Math.round((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) * 100) / 100;
  });
})()`);
const contractModel =(await readFile('test/fake-otzaria.mjs', 'utf8')).replace(/^export /gm, '');
await call('Runtime.enable');
await call('Page.enable');
await call('Page.addScriptToEvaluateOnNewDocument', { source: `${contractModel}
window.mockHandlers = {};
const lines = Array.from({ length: 40 }, (_, i) => 'פסקה ' + (i + 1) + ' בספר הבדיקה');
lines[1] = '<b>בית</b> <i>גימל</i>';
lines[10] = '<b>פסקה 11</b> <i>בספר הבדיקה</i>';
const pair = ['אלף בית גימל דלת', 'אלף בית גימל דלת'];
window.host = createFakeOtzaria({ books: { 'id:1': { bookId: 'ספר הבדיקה', lines }, 'id:2': { bookId: 'ספר שני', lines: pair }, 'id:3': { bookId: 'ספר שלישי', lines: pair } } });
window.storage = createStorage();
// 0.2.2 workspace (schema 2 inline) and an Otzaria draft whose end event was lost.
const original = lines.map(line => line.replace(/<[^>]*>/g, '')).join('\\n');
let start = 0;
const sections = original.split('\\n').map((text, index) => { const s = { index, start, end: start + text.length, text }; start += text.length + 1; return s; });
storage.data.set('book-session', { schemaVersion: 2, sessions: [{ id: 'old', book: { identity: { bookId: 'ספר הבדיקה', bookUid: 'id:1' }, details: { title: 'ספר הבדיקה' }, originalText: original, sections },
  editedText: original.replace('פסקה 5 בספר', 'פסקה חמש בספר'), queue: null, completed: false },
  // A 0.2.2 session whose report was already sent (prepareReports/deliverReport shape).
  { id: 'old-sent', book: { identity: { bookId: 'ספר ישן', bookUid: 'id:9' }, details: { title: 'ספר ישן' }, originalText: 'אלף בית\\nגימל', sections: [{ index: 0, start: 0, end: 7, text: 'אלף בית' }, { index: 1, start: 8, end: 12, text: 'גימל' }] },
    editedText: 'אלף ביית\\nגימל', completed: true,
    queue: [{ payload: { report_id: 'legacy-sent-1', report_kind: 'text_correction', selected_text: 'בית', correction: { proposed_text: 'ביית' }, location: { line_index: 0 } },
      submission: { reportId: 'legacy-sent-1', bookId: 'ספר ישן', bookUid: 'id:9', sectionIndex: 0, snapshots: [{ index: 0, text: 'אלף בית' }], original: 'בית', proposed: 'ביית',
        details: 'הצעת תיקון', allowQueue: false, forceFreeText: false, sourceStart: 4, sourceEnd: 7 },
      sent: true, sentAt: 1760000000000, correctionSupported: true, sourceSections: [0] }] }] });
window.legacyKeys = [...storage.data.keys()];
window.legacyBefore = JSON.stringify([...storage.data]);
const draft = { draftId: 'd-id:1', bookUid: 'id:1', bookId: 'ספר הבדיקה', version: 7, acked: null, content: true, libraryVersion: '1', updatedAt: 1,
  changes: Array.from({ length: 12 }, (_, i) => ({ sectionIndex: 10 + i, originalSourceText: lines[10 + i], originalText: lines[10 + i].replace(/<[^>]*>/g, ''), proposedText: lines[10 + i].replace(/<[^>]*>/g, '') + ' — מתוקן' })),
  conflicts: [{ sectionIndex: 1, originalSourceText: lines[1], originalText: 'בית גימל', proposedText: 'בית גימל מוצע', reason: 'displaced' },
    { sectionIndex: 3, originalSourceText: 'נוסח ישן', originalText: 'נוסח ישן', proposedText: 'נוסח חדש', reason: 'source_changed' }] };
host.drafts.set(draft.draftId, draft); host.nextVersion = 8;
window.tab = host.openTab('id:1');
const contract = host.instance(storage);
window.logFiles = new Map();
const extra = {
  'fs.writeFile': ({ path, content }) => { logFiles.set(path, content); return { path, size: content.length }; },
  'fs.readFile': ({ path }) => ({ content: logFiles.get(path) }),
  'fs.listDir': () => ({ entries: [...logFiles].map(([path, content]) => ({ path, type: 'file', size: content.length, modified: new Date().toISOString() })) }),
  'fs.deleteEntry': ({ path }) => logFiles.delete(path),
  'reader.getCurrentState': () => ({ currentTabId: window.readerFieldActive ? tab : null, bookUid: 'id:1', currentType: 'text', currentBookId: 'ספר הבדיקה',
    currentCorrectionSessionId: [...host.sessions.values()].find(s => !s.ended && s.tabId === tab)?.sessionId ?? null,
    openTabs: [...host.tabs].map(([tabId, bookUid]) => ({ tabId, bookUid, id: 1, bookId: 'ספר הבדיקה', book: 'ספר הבדיקה', type: 'text',
    correctionSessionId: [...host.sessions.values()].find(s => !s.ended && s.tabId === tabId)?.sessionId ?? null })) }),
  'reader.activateTab': ({ index }) => { window.activated = index; return true; },
  'reader.openBook': args => { (window.opened ??= []).push(args); return true; },
  'library.getBookDetails': ({ bookUid }) => ({ source: 'library', type: 'text', bookUid, lineCount: host.books[bookUid].lines.length }),
  'library.getBookContent': ({ bookUid, offset, limit }) => host.books[bookUid].lines.join(String.fromCharCode(10)).slice(offset, offset + limit),
  // Native reader maps can see empty placeholders outside the loaded range.
  'reader.getSectionTextMap': () => ({ sourceText: '' }),
  'ui.showConfirm': () => ({ confirmed: true }),
  'ui.showMessage': () => true,
  'ui.showError': () => true,
  'search.setFieldActionState': args => { (window.fieldStates ??= []).push(args); return true; },
  'search.endFieldSession': ({ sessionId }) => { queueMicrotask(() => mockHandlers['search.fieldAction.ended']({ sessionId, reason: 'plugin' })); return true; },
  'app.getGrantedPermissions': () => ['reader.local_edit', 'reader.highlight'],
  'reader.findTextOccurrences': ({ bookUid, sectionIndex, query }) => {
    const text = host.books[bookUid].lines[sectionIndex].replace(/<[^>]*>/g, ''), results = [];
    for (let at = text.indexOf(query); at >= 0; at = text.indexOf(query, at + 1)) results.push({ range: { layer: 'source', exactText: query, start: { utf16: at }, end: { utf16: at + query.length } } });
    return { results };
  },
  'reader.setHighlight': args => ({ highlightId: args.highlightId }),
  'reader.clearHighlight': () => true,
  'reader.clearAllHighlights': () => true,
  'feedback.hasReporterEmail': () => window.hasReporterEmail ?? true,
  'feedback.report': args => { (window.developerReports ??= []).push(args); return window.reportMode ?? 'cancelled'; },
  'app.getTheme': () => window.theme
};
window.palettes = ${JSON.stringify(palettes)};
window.theme = { mode: 'dark', colorScheme: palettes.dark };
window.booted = false; window.rpc = [];
window.Otzaria = { _booted: false, on: (name, handler) => { mockHandlers[name] = handler; },
  async call(method, args = {}) {
    rpc.push({ method, booted });
    if (!booted) return { success: false, error: { code: 'error.not_ready', message: 'SDK has not booted' } };
    try { return { success: true, data: extra[method] ? extra[method](args) : await contract(method, args) }; }
    catch (error) { return { success: false, error: { code: error.code ?? 'error.internal', message: error.message } }; }
  } };
` });
await call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
await call('Page.navigate', { url: pathToFileURL(resolve('plugin/index.html')).href });
await waitFor("typeof mockHandlers['plugin.boot'] === 'function'", 'listeners registered');

// A reader-menu click on a closed plugin arrives before plugin.boot.
await evaluate("mockHandlers['contextMenu.itemClicked']({ itemId: 'correct-book', selection: { tabId: tab, bookUid: 'id:1', sectionIndex: 4 } })");
await new Promise(done => setTimeout(done, 100));
assert.equal(await evaluate('rpc.length'), 0, 'no RPC before boot');
await evaluate("booted = true; mockHandlers['plugin.boot']({ theme })");
await waitFor("[...host.sessions.values()].some(s => s.tabId === tab) && window.activated === 0", 'session on the clicked tab');
await waitFor("/12 תיקונים ממתינים לשליחה/.test(document.getElementById('book-list').textContent)", 'discovered draft rendered');
const boot = await evaluate(`({ acked: host.drafts.get('d-id:1').acked, cards: document.querySelectorAll('#book-list .card').length,
  conflicts: [...document.querySelectorAll('#book-list .conflict .reason')].map(item => item.textContent),
  removed: ['nav-history', 'nav-settings', 'nav-work', 'screen-replace', 'screen-history', 'marks-toggle', 'legacy-area', 'live-list', 'refresh'].filter(id => document.getElementById(id)),
  legacyUnchanged: JSON.stringify([...storage.data].filter(([k]) => legacyKeys.includes(k))) === legacyBefore,
  background: getComputedStyle(document.body).backgroundColor })`);
assert.equal(boot.acked, 7, 'acknowledged after the plugin copy was saved');
assert.equal(boot.cards, 1, 'one card per book');
assert.deepEqual(boot.conflicts, ['עריכה שלא נשמרה בחלון שאיבד את הבעלות על הספר', 'המקור השתנה מאז התיקון']);
assert.deepEqual(boot.removed, [], 'the removed screens are gone');
assert.equal(boot.legacyUnchanged, true, '0.2.2 keys untouched');
assert.equal(boot.background, 'rgb(20, 18, 24)', 'dark theme');
await themed('dark');

await theme('light');
assert.equal(await evaluate('getComputedStyle(document.body).backgroundColor'), 'rgb(255, 251, 254)');
assert.equal(await evaluate("document.getElementById('screen-report').hidden && document.getElementById('screen-logs').hidden && !document.getElementById('screen-work').hidden"), true, 'home shows the list');
assert.equal(await evaluate("document.getElementById('pending-count').textContent"), '12 ממתינים · 2 דורשים החלטה');
assert.equal(await evaluate("document.getElementById('send-all').hidden"), true, 'no send-all for one book');
const formatting = await evaluate(`(() => { const box = document.querySelector('#book-list .diff');
  return { bold: getComputedStyle(box.querySelector('.book-b')).fontWeight, italic: getComputedStyle(box.querySelector('.book-i')).fontStyle, images: box.querySelectorAll('img,script,iframe').length, text: box.textContent }; })()`);
assert.equal(formatting.bold, '700'); assert.equal(formatting.italic, 'italic'); assert.equal(formatting.images, 0);
assert.match(formatting.text, /בית/);
async function capture(name) {
  const shot = await call('Page.captureScreenshot', { format: 'png' });
  await writeFile(`test/browser/${name}.png`, Buffer.from(shot.data, 'base64'));
}
async function selectPreview() {
  const rects = await evaluate(`(() => {
    const box = document.querySelector('#book-list .diff'); box.scrollIntoView({ block: 'center' });
    const text = document.createTreeWalker(box.querySelector('.book-b'), NodeFilter.SHOW_TEXT).nextNode();
    const range = document.createRange(); range.setStart(text, 0); range.setEnd(text, text.length);
    const r = range.getBoundingClientRect(); return { right: r.right - 1, left: r.left + 1, y: r.y + r.height / 2 };
  })()`);
  await call('Input.dispatchMouseEvent', { type: 'mousePressed', x: rects.right, y: rects.y, button: 'left', buttons: 1, clickCount: 1 });
  await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rects.left, y: rects.y, button: 'left', buttons: 1 });
  await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rects.left, y: rects.y, button: 'left', buttons: 0, clickCount: 1 });
  assert.ok((await evaluate('getSelection().toString()')).length > 0, 'formatted preview supports mouse text selection');
  await evaluate('getSelection().removeAllRanges()');
}
const idle = "!document.getElementById('report-logs').disabled";
await waitFor(idle, 'initial operation completed before capture');
await selectPreview();
await evaluate("document.getElementById('panel').scrollTop = 0");
await capture('plugin-home-light');
await theme('dark'); await selectPreview();
await evaluate("document.getElementById('panel').scrollTop = 0");
await capture('plugin-home-dark'); await theme('light');

// Continuous scroll with a bounded end, in a short window.
await call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 300, deviceScaleFactor: 1, mobile: false });
const scroll = await evaluate(`(() => { const main = document.getElementById('panel'); const max = main.scrollHeight - main.clientHeight;
  main.scrollTop = 100; const middle = main.scrollTop; main.scrollTop = 1e9; return { max, middle, end: main.scrollTop }; })()`);
assert.ok(scroll.max > 100, 'content scrolls'); assert.equal(scroll.middle, 100); assert.equal(scroll.end, scroll.max, 'stops at the end');
await evaluate("document.getElementById('panel').scrollTop = 100");
await click('#nav-report'); await click('#report-back');
assert.equal(await evaluate("document.getElementById('panel').scrollTop"), 100, 'list scroll position survives screen navigation');
await evaluate("document.getElementById('panel').scrollTop = 0");
await call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });

// Keyboard focus survives a re-render (data-focus-key).
await waitFor("!document.querySelector('[data-focus-key^=\"send:\"]').disabled", 'buttons enabled');
await evaluate("document.querySelector('[data-focus-key^=\"send:\"]').focus()");
const focused = await evaluate('document.activeElement.dataset.focusKey');
await key('Tab');
const next = await evaluate('document.activeElement.dataset.focusKey');
assert.notEqual(next, focused, 'Tab moves focus');
await evaluate("mockHandlers['reader.correctionSessionChanged']({ sessionId: [...host.sessions.keys()][0], revision: 1, sectionIndices: [] })");
await new Promise(done => setTimeout(done, 400));
assert.equal(await evaluate('document.activeElement.dataset.focusKey'), next, 'focus kept after re-render');

// Going to the book opens it for reading at the first pending paragraph.
await click('[data-focus-key^="go:"]');
await waitFor("window.opened?.length === 1", 'book opened');
assert.deepEqual(await evaluate('opened[0]'), { bookId: 'ספר הבדיקה', id: 1, index: 10, reader: 'native', navigateToPositionIfReused: true });
await waitFor(idle, 'navigation completed');

// Restore a displaced conflict whose source still matches; the changed one stays.
await click('[data-focus-key^="restore:"]');
await waitFor("document.querySelectorAll('#book-list .conflict').length === 1", 'restored conflict removed');
assert.equal(await evaluate("[...host.sessions.values()][0].changes.some(c => c.sectionIndex === 1)"), true);
await waitFor(idle, 'restore completed');

// Send with the mouse: no confirmation, one honest summary.
await click('[data-focus-key^="send:id"]');
await waitFor("/נשלחו דרך אוצריא/.test(document.getElementById('status').textContent)", 'send summary');
await waitFor(idle, 'send completed');
const sent = await evaluate("({ count: host.submissions.size, structured: [...host.submissions.values()].every(s => s.params.requireTextCorrection === true), confirms: rpc.filter(r => r.method === 'ui.showConfirm').length })");
assert.equal(sent.structured, true);
assert.ok(sent.count >= 12);
assert.equal(sent.confirms, 0, 'sending asks nothing');
assert.equal(await evaluate("!!document.querySelector('[data-focus-key^=\"send:\"]')"), false, 'nothing left to send');
assert.equal(await evaluate("JSON.stringify([...storage.data].filter(([k]) => legacyKeys.includes(k))) === legacyBefore"), true, '0.2.2 keys still untouched');

const modes = {};
for (const mode of ['dark', 'light', 'dark', 'light']) {
  await theme(mode);
  const reason = Math.min(...await contrasts('#book-list .reason')), header = Math.min(...await contrasts('.panel-header h1'));
  modes[mode] = { reason, header };
  assert.ok(reason >= 4.5 && header >= 4.5, `${mode} contrast ${JSON.stringify(modes[mode])}`);
}

// The developer report uses the host's plugin-report API, never book feedback.
await click('#nav-report');
await waitFor("document.getElementById('report-email-area').hidden", 'saved email used without exposing it');
assert.equal(await evaluate("!document.getElementById('screen-report').hidden && document.getElementById('screen-work').hidden"), true);
await waitFor("!document.getElementById('report-details').disabled && document.activeElement.id === 'report-details'", 'report field ready and focused');
await call('Input.insertText', { text: 'תקלה בתוסף: בדיקת הממשק בלבד' });
await waitFor("!document.getElementById('report-send').disabled", 'report text entered');
await capture('plugin-report-light');
await click('#report-send');
await waitFor("/בוטלה/.test(document.getElementById('status').textContent)", 'host cancellation');
await waitFor("!document.getElementById('report-send').disabled", 'report action released after cancellation');
assert.equal(await evaluate("document.getElementById('report-details').value"), 'תקלה בתוסף: בדיקת הממשק בלבד', 'cancel preserves the draft');
assert.equal(await evaluate("developerReports[0].details.includes('Plugin diagnostics') && developerReports[0].details.length <= 5000"), true, 'diagnostics attached within host limit');
await click('#report-logs');
await waitFor("!document.getElementById('screen-logs').hidden && !document.getElementById('log-file').disabled", 'log folder opened');
assert.equal(await evaluate("document.getElementById('log-content').readOnly"), true, 'log files cannot be edited accidentally');
assert.equal(await evaluate("document.getElementById('log-file').options.length > 1"), true, 'private log files listed');
assert.equal(await evaluate("document.getElementById('log-content').value.includes('rpc.ok')"), true, 'detailed RPC log visible');
await click('#log-content');
await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 });
await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 });
assert.equal(await evaluate("document.getElementById('log-content').selectionEnd === document.getElementById('log-content').value.length"), true, 'keyboard selection for copying logs');
await capture('plugin-logs-light');
await theme('dark'); await capture('plugin-logs-dark'); await theme('light');
await evaluate("document.getElementById('log-file').selectedIndex = 1; document.getElementById('log-file').dispatchEvent(new Event('change', { bubbles: true }))");
await waitFor("!document.getElementById('log-file').disabled && !JSON.parse(document.getElementById('log-content').value).instances", 'individual file opened');
await click('#logs-back');
assert.equal(await evaluate("!document.getElementById('screen-report').hidden"), true, 'back to report');
await evaluate("window.reportMode = 'queued'");
await click('#report-send');
await waitFor("/הדיווח למפתח נשמר בתור/.test(document.getElementById('status').textContent)", 'developer report queued');
await waitFor("!document.getElementById('report-details').disabled", 'queued report operation completed');
assert.equal(await evaluate("document.getElementById('report-details').value"), '', 'queued draft accepted by host');
assert.equal(await evaluate("developerReports.length === 2 && developerReports.every(r => r.details.includes('תקלה בתוסף') && r.reportType === 'bug' && !('reporterEmail' in r))"), true);
assert.equal(await evaluate('host.submissions.size'), sent.count, 'reporting the plugin never submits book corrections');
await click('#report-back');
assert.equal(await evaluate("!document.getElementById('screen-work').hidden"), true, 'returns to the list');
await evaluate("window.hasReporterEmail = false; window.reportMode = 'sent'");
await theme('dark'); await click('#nav-report');
await waitFor("!document.getElementById('report-email-area').hidden", 'optional email when none saved');
await call('Input.insertText', { text: 'בדיקת דיווח במצב כהה' });
await evaluate("document.getElementById('report-email').focus()");
await call('Input.insertText', { text: 'qa@example.invalid' });
await capture('plugin-report-dark');
await click('#report-send');
await waitFor("/הדיווח למפתח נשלח דרך/.test(document.getElementById('status').textContent) && !document.getElementById('report-details').disabled", 'developer report sent');
assert.equal(await evaluate("developerReports.at(-1).reporterEmail"), 'qa@example.invalid');
assert.equal(await evaluate('host.submissions.size'), sent.count);
await click('#report-back'); await theme('light');

// Two closed books, each with two mergeable proposals: one button sends all.
const seed = createStorage();
const offlineStore = createCorrectionStore(createFakeOtzaria().instance(seed));
for (const [uid, title] of [['id:2', 'ספר שני'], ['id:3', 'ספר שלישי']]) {
  for (const [version, proposedText] of [[1, 'אלף ביתא גימל דלת'], [2, 'אלף בית גימל דלת!']]) {
    await offlineStore.saveVersion({ bookUid: uid, bookId: title, libraryVersion: '1',
      draftId: `${uid}-${version}`, version, conflicts: [], changes: [0, 1].map(sectionIndex => ({
        sectionIndex, originalSourceText: 'אלף בית גימל דלת', originalText: 'אלף בית גימל דלת', proposedText })) });
  }
}
let seedScript = null;
async function openSeeded() {
  if (seedScript) await call('Page.removeScriptToEvaluateOnNewDocument', { identifier: seedScript });
  // Runs after the main fixture: storage holds exactly the given entries.
  seedScript = (await call('Page.addScriptToEvaluateOnNewDocument', { source: `storage.data.clear(); host.drafts.clear(); for (const [k, v] of ${JSON.stringify([...seed.data])}) storage.data.set(k, v);` })).identifier;
  await evaluate('window.stale = true');
  await call('Page.reload');
  await waitFor("!window.stale && typeof mockHandlers['plugin.boot'] === 'function'", 'reloaded');
  await evaluate("booted = true; mockHandlers['plugin.boot']({ theme })");
  await waitFor(`document.querySelectorAll('#book-list .card').length === 2 && ${idle}`, 'two books listed');
}
await openSeeded();
assert.equal(await evaluate("document.getElementById('send-all').hidden"), false, 'send-all for two books');
await theme('light'); await capture('plugin-two-books-light');
await theme('dark'); await capture('plugin-two-books-dark');
await evaluate("document.querySelector('[data-focus-key=\"send-all\"]').focus()");
assert.equal(await evaluate("document.activeElement.textContent"), 'שלח את כל הספרים', 'send-all takes keyboard focus');
await key('Enter');
await waitFor("/4 נשלחו דרך אוצריא/.test(document.getElementById('status').textContent)", 'both books sent from the keyboard');
await waitFor(`/אין תיקונים שממתינים/.test(document.getElementById('book-list').textContent) && ${idle}`, 'list emptied');
assert.equal(await evaluate("host.sessions.size"), 0, 'merging and sending open no reader session');
assert.equal(await evaluate("[...host.submissions.values()].every(s => s.params.snapshots[0].text === 'אלף בית גימל דלת')"), true);
assert.equal(await evaluate("rpc.filter(r => r.method === 'ui.showConfirm').length"), 0);
await theme('light');

// Deleting a book asks first and sends nothing.
await openSeeded();
await click('[data-focus-key="delete:id:2"]');
await waitFor(`document.querySelectorAll('#book-list .card').length === 1 && ${idle}`, 'book deleted');
assert.equal(await evaluate("rpc.filter(r => r.method === 'ui.showConfirm').length"), 1);
assert.equal(await evaluate("host.submissions.size"), 0);
assert.equal(await evaluate("document.getElementById('send-all').hidden"), true);

// The host field itself is Flutter. This exercises its real event contract
// through the browser SDK fixture; native registration/taps are tested in Dart.
await evaluate("window.readerFieldActive = true; mockHandlers['search.fieldAction.invoked']({ actionId: 'replace-in-book', field: 'inBook', sessionId: 'field-first', text: 'פסקה 3', selectionStart: 6, selectionEnd: 6 })");
await waitFor(`/נשמר החיפוש המדויק/.test(document.getElementById('status').textContent) && ${idle}`, 'first search-field click remembers exact query');
await evaluate("mockHandlers['search.fieldAction.ended']({ sessionId: 'field-first', reason: 'edited' }); mockHandlers['search.fieldAction.invoked']({ actionId: 'replace-in-book', field: 'inBook', sessionId: 'field-second', text: 'פסקה שלישית', selectionStart: 12, selectionEnd: 12 })");
await waitFor(`/1 החלפות הוחלו בקורא/.test(document.getElementById('status').textContent) && ${idle}`, 'second search-field click applies confirmed alternative');
assert.equal(await evaluate("[...host.sessions.values()].find(s => !s.ended).changes.find(c => c.sectionIndex === 2).proposedText.startsWith('פסקה שלישית')"), true);
assert.equal(await evaluate('host.submissions.size'), 0, 'native field workflow sends no reports');
await call('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
await evaluate("document.getElementById('panel').scrollTop = 0");
assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'), true, 'no horizontal overflow on a narrow page');
await capture('plugin-home-mobile');
assert.equal(errors.length, 0, JSON.stringify(errors));
console.log(JSON.stringify({ boot, scroll, focus: { focused, next }, sent: { count: sent.count, structured: sent.structured }, contrast: modes, exceptions: errors.length }, null, 2));
ws.close();
