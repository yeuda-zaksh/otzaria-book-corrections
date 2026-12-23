// Decisions that depend on dialogs or on sequences of page actions, run
// through the built bundle with the contract model (not the host).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { webcrypto } from 'node:crypto';
import { build } from '../scripts/build.mjs';
import { createCorrectionStore } from '../plugin/correction-store.js';
import { createFakeOtzaria, createStorage } from './fake-otzaria.mjs';

class Element {
  constructor(tag = 'div') { this.tagName = tag; this.children = []; this.dataset = {}; this.handlers = {}; this.hidden = false; this.disabled = false; this.textContent = ''; this.classes = new Set(); }
  get className() { return [...this.classes].join(' '); }
  set className(value) { this.classes = new Set(String(value).split(/\s+/).filter(Boolean)); }
  get classList() { const c = this.classes; return { add: v => c.add(v), remove: v => c.delete(v), toggle: (v, on) => (on ?? !c.has(v)) ? c.add(v) : c.delete(v) }; }
  append(...items) { this.children.push(...items); }
  replaceChildren(...items) { this.children = items; }
  insertBefore(item, before) { const i = this.children.indexOf(before); this.children.splice(i < 0 ? this.children.length : i, 0, item); }
  setAttribute() {}
  addEventListener(type, handler) { (this.handlers[type] ??= []).push(handler); }
  focus() {}
  click() { for (const handler of this.handlers.click ?? []) handler({ preventDefault() {} }); }
  *walk() { yield this; for (const child of this.children) if (child instanceof Element) yield* child.walk(); }
  get allText() { return [...this.walk()].map(item => item.textContent).join(' '); }
}
const strip = line => line.replace(/<[^>]*>/g, '');
async function plugin({ host, storage, confirm = true, boot = {}, permissions = ['reader.local_edit'], overrides = {} }) {
  const bundle = await build();
  const elements = new Map(), listeners = new Map();
  let booted = false;
  const el = id => { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id); };
  const contract = host.instance(storage);
  const extra = {
    'reader.getCurrentState': () => ({ currentTabId: null, openTabs: [...host.tabs].map(([tabId, bookUid]) => ({
      tabId, bookUid, id: Number(bookUid.slice(3)), bookId: host.books[bookUid].bookId, book: host.books[bookUid].bookId, type: 'text',
      correctionSessionId: [...host.sessions.values()].find(session => !session.ended && session.tabId === tabId)?.sessionId ?? null })) }),
    'reader.activateTab': () => { host.activations = (host.activations ?? 0) + 1; return true; },
    'ui.showError': args => { (host.shownErrors ??= []).push(args.message); return true; },
    'ui.showMessage': args => { (host.shownMessages ??= []).push(args.message); return true; },
    'ui.showConfirm': args => { (host.confirms ??= []).push(args.title); return { confirmed: typeof confirm === 'function' ? confirm(args) : confirm }; },
    'app.getGrantedPermissions': () => permissions,
    // Highlights: the source layer is the stripped paragraph (as in Otzaria).
    'reader.findTextOccurrences': ({ bookUid, sectionIndex, query, layer }) => {
      assert.equal(layer, 'source');
      const text = strip(host.books[bookUid].lines[sectionIndex]), results = [];
      for (let at = text.indexOf(query); at >= 0; at = text.indexOf(query, at + 1)) results.push({ text: query, range: { layer: 'source', exactText: query, start: { utf16: at }, end: { utf16: at + query.length } } });
      return { results, hasMore: false, totalCount: results.length };
    },
    'reader.setHighlight': args => { (host.highlights ??= new Map()).set(args.highlightId, args); return { highlightId: args.highlightId, version: 1 }; },
    'reader.clearHighlight': ({ highlightId }) => host.highlights?.delete(highlightId) ?? false,
    'reader.clearAllHighlights': () => { host.highlights?.clear(); return true; },
    'app.getTheme': () => null,
    'library.getBookDetails': ({ bookUid }) => ({ source: 'library', type: 'text', id: Number(bookUid.slice(3)), title: host.books[bookUid].bookId, lineCount: host.books[bookUid].lines.length }),
    'library.getBookContent': ({ bookUid, offset, limit }) => host.books[bookUid].lines.join('\n').slice(offset, offset + limit),
    'reader.getSectionTextMap': ({ bookUid, sectionIndex }) => ({ sourceText: strip(host.books[bookUid].lines[sectionIndex]) }),
    ...overrides
  };
  const sdk = {
    on(event, handler) { listeners.set(event, handler); },
    async call(method, args = {}) {
      if (!booted) return { success: false, error: { code: 'error.not_ready', message: 'SDK has not booted' } };
      try { return { success: true, data: extra[method] ? await extra[method](args) : await contract(method, args) }; }
      catch (error) { return { success: false, error: { code: error.code ?? 'error.internal', message: error.message } }; }
    }
  };
  const DOMParser = class { parseFromString() { return { body: { textContent: '' } }; } };
  runInNewContext(bundle, {
    AbortController, DOMException,
    window: { Otzaria: sdk }, crypto: webcrypto, TextEncoder, console, queueMicrotask, setTimeout, clearTimeout, DOMParser,
    CSS: { escape: value => value },
    document: { getElementById: el, createElement: tag => new Element(tag), querySelector: () => null, activeElement: null,
      documentElement: { style: { setProperty() {} } } }
  }, { filename: 'app.bundle.js' });
  booted = true; listeners.get('plugin.boot')(boot);
  return { el, listeners, emit: (name, payload) => listeners.get(name)(payload) };
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(predicate, label) {
  for (let i = 0; i < 500; i++) { if (predicate()) return; await sleep(20); }
  assert.fail(`timed out: ${label}`);
}
const find = (page, list, text) => [...page.el(list).walk()].find(item => item.textContent === text);
async function clickWhenReady(page, list, text) {
  await waitFor(() => find(page, list, text) && !find(page, list, text).disabled, `button ${text}`);
  find(page, list, text).click();
}
async function editInReader(page, host, edits) {
  const tabId = host.openTab('id:1');
  page.emit('contextMenu.itemClicked', { itemId: 'correct-book', selection: { tabId } });
  await waitFor(() => [...host.sessions.values()].some(session => !session.ended && session.tabId === tabId), 'session begun');
  const session = [...host.sessions.values()].find(item => item.tabId === tabId);
  for (const [index, text] of edits) host.edit(session.sessionId, index, text);
  page.emit('reader.correctionSessionChanged', { sessionId: session.sessionId });
  return session;
}

test('page: controls stay disabled until initialization finishes, so an early click is not dropped later', async () => {
  const host = createFakeOtzaria(), storage = createStorage();
  let release, asked = false;
  const held = new Promise(resolve => { release = resolve; });
  const page = await plugin({ host, storage, overrides: { 'reader.getCurrentState': async () => { asked = true; await held; return { currentTabId: null, openTabs: [] }; } } });
  await waitFor(() => asked, 'initialization reads the open tabs');
  await sleep(20);
  assert.equal(page.el('report-logs').disabled, true, 'actions are disabled while the page is still loading');
  release();
  await waitFor(() => !page.el('report-logs').disabled, 'actions enabled after initialization');
});

test('page: an ID conflict asks for consent; refusal and reload keep asking; consent sends a new ID', async () => {
  const host = createFakeOtzaria(), storage = createStorage();
  let answer = false;
  const page = await plugin({ host, storage, confirm: () => answer });
  const session = await editInReader(page, host, [[0, 'אלף מתוקן']]);
  page.emit('reader.correctionSessionEnded', host.endByUser(session.sessionId));
  await waitFor(() => /1 תיקונים ממתינים/.test(page.el('book-list').allText), 'pending');
  const [item] = (await createCorrectionStore(host.instance(storage)).load()).books.get('id:1').pending;
  host.submissions.set(`bc-${item.key}`, { content: 'other', params: {}, count: 1 });
  await clickWhenReady(page, 'book-list', 'שלח');
  await waitFor(() => /כבר שייך לתוכן אחר/.test(page.el('book-list').allText), 'conflict shown after refusal');
  assert.deepEqual(host.confirms, ['מזהה הדיווח כבר בשימוש']);
  const reloaded = await plugin({ host, storage, confirm: () => answer });
  await waitFor(() => /כבר שייך לתוכן אחר/.test(reloaded.el('book-list').allText), 'still awaiting consent after reload');
  await clickWhenReady(reloaded, 'book-list', 'שלח');
  await waitFor(() => host.confirms.length === 2, 'asked again after reload');
  assert.equal(host.submissions.has(`bc-${item.key}-1`), false, 'no new ID without consent');
  answer = true;
  await clickWhenReady(reloaded, 'book-list', 'שלח');
  await waitFor(() => host.submissions.has(`bc-${item.key}-1`), 'new ID sent after consent');
});

test('page: a proposal whose session end was never seen asks before sending', async () => {
  const host = createFakeOtzaria(), storage = createStorage();
  const page = await plugin({ host, storage, confirm: false });
  const session = await editInReader(page, host, [[0, 'אולי בוטל']]);
  page.emit('plugin.resumed', {});
  await waitFor(() => host.acks.length >= 1 && /1 תיקונים ממתינים/.test(page.el('book-list').allText), 'taken over');
  host.edit(session.sessionId, 0, 'אלף'); // reset in the reader, then the page closes
  host.endByUser(session.sessionId, 'app_exit'); // end event lost, empty draft not listed
  const reloaded = await plugin({ host, storage, confirm: false });
  await waitFor(() => /ייתכן שהתיקון בוטל בקורא/.test(reloaded.el('book-list').allText), 'flagged');
  await clickWhenReady(reloaded, 'book-list', 'שלח');
  await waitFor(() => host.confirms?.includes('תיקון שמצבו בקורא אינו ידוע'), 'asked');
  await sleep(300);
  assert.equal(host.submissions.size, 0, 'declined: nothing sent');
  assert.match(reloaded.el('book-list').allText, /1 תיקונים ממתינים/, 'kept, not deleted');
});

test('page: restoring a conflict keeps it listed until the restored proposal is saved', async () => {
  const host = createFakeOtzaria(), storage = createStorage();
  const store = createCorrectionStore(host.instance(storage));
  const conflict = { sectionIndex: 0, originalSourceText: 'אלף', originalText: 'אלף', proposedText: 'מוצל', reason: 'displaced' };
  await store.saveVersion({ bookUid: 'id:1', bookId: 'ספר', changes: [], draft: { draftId: 'old', version: 1, conflicts: [conflict] } }, { sessionId: 'lost' });
  host.nextVersion = 2;
  const page = await plugin({ host, storage });
  await editInReader(page, host, []);
  host.persist = false; // the host has not saved the restored state
  await clickWhenReady(page, 'book-list', 'החזר לקורא');
  await waitFor(() => /רק אחרי שהשמירה תושלם/.test(page.el('status').textContent), 'not yet saved');
  assert.match(page.el('book-list').allText, /התנגשויות/, 'conflict still listed');
  host.persist = true;
  const [session] = host.sessions.values();
  host.edit(session.sessionId, 3, 'הא!');
  page.emit('reader.correctionSessionEnded', host.endByUser(session.sessionId));
  await waitFor(() => !/התנגשויות/.test(page.el('book-list').allText) && /2 תיקונים ממתינים/.test(page.el('book-list').allText), 'settled after the save');
});

const opener = (host, bookUid = 'id:1') => args => {
  (host.opened ??= []).push(args);
  const tabId = host.openTab(bookUid); host.current = tabId;
  return true;
};
const currentState = host => () => ({ currentTabId: host.current ?? null, openTabs: [...host.tabs].map(([tabId, bookUid]) => ({
  tabId, bookUid, id: Number(bookUid.slice(3)), bookId: host.books[bookUid].bookId, type: 'text',
  correctionSessionId: [...host.sessions.values()].find(session => !session.ended && session.tabId === tabId)?.sessionId ?? null })) });

test('page: restoring a conflict of a closed book opens it and starts editing', async () => {
  const host = createFakeOtzaria(), storage = createStorage();
  const store = createCorrectionStore(host.instance(storage));
  const conflict = { sectionIndex: 0, originalSourceText: 'אלף', originalText: 'אלף', proposedText: 'מוצל', reason: 'displaced' };
  await store.saveVersion({ bookUid: 'id:1', bookId: 'ספר', changes: [], draft: { draftId: 'old', version: 1, conflicts: [conflict] } }, { sessionId: 'lost' });
  host.nextVersion = 2;
  const page = await plugin({ host, storage, overrides: { 'reader.openBook': opener(host), 'reader.getCurrentState': currentState(host) } });
  await clickWhenReady(page, 'book-list', 'החזר לקורא');
  await waitFor(() => [...host.sessions.values()].some(session => session.changes.some(change => change.proposedText === 'מוצל')), 'restored into a new session');
  assert.equal(host.opened.length, 1);
  assert.equal(host.opened[0].index, 0);
});

test('page: going to a book opens it for reading at the first pending paragraph', async () => {
  const host = createFakeOtzaria(), storage = createStorage();
  let page = await plugin({ host, storage });
  const session = await editInReader(page, host, [[3, 'הי'], [2, 'דלת!']]);
  page.emit('reader.correctionSessionEnded', host.endByUser(session.sessionId));
  await waitFor(() => /2 תיקונים ממתינים/.test(page.el('book-list').allText), 'pending listed');
  page = await plugin({ host, storage, overrides: { 'reader.openBook': opener(host) } });
  await clickWhenReady(page, 'book-list', 'מעבר לספר');
  await waitFor(() => host.opened?.length === 1, 'book opened');
  assert.deepEqual({ ...host.opened[0] }, { bookId: host.books['id:1'].bookId, id: 1, index: 2, reader: 'native', navigateToPositionIfReused: true });
  await sleep(200);
  assert.ok([...host.sessions.values()].every(item => item.ended), 'no editing session is started');
});

test('page: deleting a book removes its unsent corrections only after confirmation', async () => {
  const host = createFakeOtzaria(), storage = createStorage();
  let answer = false;
  const page = await plugin({ host, storage, confirm: () => answer, permissions: ['reader.local_edit', 'reader.highlight'] });
  const session = await editInReader(page, host, [[3, 'הי']]);
  page.emit('reader.correctionSessionEnded', host.endByUser(session.sessionId));
  await waitFor(() => host.highlights?.size === 1, 'marked');
  await clickWhenReady(page, 'book-list', 'מחק');
  await waitFor(() => host.confirms?.length === 1, 'asked');
  await sleep(200);
  assert.match(page.el('book-list').allText, /1 תיקונים ממתינים/, 'declined: kept');
  answer = true;
  await clickWhenReady(page, 'book-list', 'מחק');
  await waitFor(() => /אין תיקונים שממתינים/.test(page.el('book-list').allText), 'deleted');
  await waitFor(() => host.highlights.size === 0, 'mark removed');
  assert.equal(host.submissions.size, 0);
});

test('page: with two books one button sends them all, without asking', async () => {
  const host = createFakeOtzaria({ books: { 'id:1': { bookId: 'אלפא', lines: ['אלף'] }, 'id:2': { bookId: 'בטא', lines: ['בית'] } } }), storage = createStorage();
  const store = createCorrectionStore(host.instance(storage));
  const save = (uid, original, proposed) => store.saveVersion({ bookUid: uid, bookId: host.books[uid].bookId, libraryVersion: '1',
    changes: [{ sectionIndex: 0, originalSourceText: original, originalText: original, proposedText: proposed }],
    draft: { draftId: `d-${uid}`, version: 1, conflicts: [] } }, { sessionId: `s-${uid}` });
  await save('id:1', 'אלף', 'אלף!');
  const page = await plugin({ host, storage });
  await waitFor(() => /1 תיקונים ממתינים/.test(page.el('book-list').allText), 'one book listed');
  assert.equal(page.el('send-all').hidden, true, 'no send-all for a single book');
  await save('id:2', 'בית', 'בית!');
  page.emit('plugin.resumed', {});
  await clickWhenReady(page, 'send-all', 'שלח את כל הספרים');
  await waitFor(() => host.submissions.size === 2, 'both sent');
  await waitFor(() => /2 נשלחו דרך אוצריא/.test(page.el('status').textContent), 'one summary');
  assert.equal(host.confirms ?? undefined, undefined, 'no confirmation before sending');
  await waitFor(() => page.el('send-all').hidden, 'button gone');
});

test('page: a sent book leaves the list and its versions are compacted', async () => {
  const host = createFakeOtzaria(), storage = createStorage();
  const page = await plugin({ host, storage });
  const session = await editInReader(page, host, [[2, 'דלת!']]);
  page.emit('reader.correctionSessionEnded', host.endByUser(session.sessionId));
  await clickWhenReady(page, 'book-list', 'שלח');
  await waitFor(() => /אין תיקונים שממתינים/.test(page.el('book-list').allText), 'list emptied');
  await waitFor(() => ![...storage.data.keys()].some(key => key.startsWith('nc:e:')), 'compacted');
});

test('page: two independent proposals for one paragraph are merged into one report when sending', async () => {
  const host = createFakeOtzaria(), storage = createStorage();
  host.books['id:1'].lines[2] = 'דלת הא וו זין';
  const page = await plugin({ host, storage });
  const ended = [];
  for (const wording of ['דלתות הא וו זין', 'דלת הא וו זינן']) {
    const session = await editInReader(page, host, [[2, wording]]);
    page.emit('reader.correctionSessionEnded', host.endByUser(session.sessionId));
    ended.push(session);
    await waitFor(() => new RegExp(`${ended.length} תיקונים ממתינים`).test(page.el('book-list').allText), 'saved');
  }
  await clickWhenReady(page, 'book-list', 'שלח');
  await waitFor(() => host.submissions.size === 1, 'one report sent');
  await sleep(300);
  const [sent] = host.submissions.values();
  assert.equal(host.submissions.size, 1);
  assert.equal(sent.params.snapshots[0].text, 'דלת הא וו זין');
  assert.equal(host.confirms ?? undefined, undefined, 'nothing asked for proposals that do not collide');
});

test('page: proposals that change the same words are sent only if the user agrees', async () => {
  const host = createFakeOtzaria(), storage = createStorage();
  host.books['id:1'].lines[2] = 'דלת הא';
  const page = await plugin({ host, storage, confirm: false });
  for (const [count, wording] of [[1, 'דלתות הא'], [2, 'דלתי הא']]) {
    const session = await editInReader(page, host, [[2, wording]]);
    page.emit('reader.correctionSessionEnded', host.endByUser(session.sessionId));
    await waitFor(() => new RegExp(`${count} תיקונים ממתינים`).test(page.el('book-list').allText), 'saved');
  }
  await clickWhenReady(page, 'book-list', 'שלח');
  await waitFor(() => host.confirms?.includes('הצעות מתנגשות לאותה פסקה'), 'asked');
  await waitFor(() => /2 נשארו לטיפול/.test(page.el('status').textContent), 'both kept');
  assert.equal(host.submissions.size, 0);
});

test('page: a reader click in a background instance opens editing without switching tabs', async () => {
  const host = createFakeOtzaria(), storage = createStorage();
  const page = await plugin({ host, storage, boot: { app: { runMode: 'background' } } });
  const tabId = host.openTab('id:1'), other = host.openTab('id:1');
  page.emit('contextMenu.itemClicked', { itemId: 'correct-book', selection: { tabId } });
  await waitFor(() => [...host.sessions.values()].some(session => session.tabId === tabId), 'session begun');
  await sleep(200);
  assert.equal(host.activations ?? 0, 0, 'no tab switch');
  page.emit('contextMenu.itemClicked', { itemId: 'correct-book', selection: { tabId: other } });
  await waitFor(() => host.shownErrors?.length === 1, 'busy error shown by Otzaria');
  assert.match(host.shownErrors[0], /כבר בעריכה/);
});

const marked = host => [...(host.highlights?.values() ?? [])].map(mark => `${mark.sectionIndex}:${mark.range.exactText}`).sort();
const withMarks = ['reader.local_edit', 'reader.highlight'];

test('page: a reader click in a background instance does not wait for the stored history', async () => {
  const host = createFakeOtzaria(), storage = createStorage();
  const store = createCorrectionStore(host.instance(storage));
  await store.saveVersion({ bookUid: 'id:1', bookId: 'ספר', changes: [], draft: { draftId: 'old', version: 1, conflicts: [] } }, { sessionId: 'earlier' });
  const history = new Set(storage.data.keys()), contract = host.instance(storage), calls = [];
  let release, finished = false;
  const held = new Promise(resolve => { release = resolve; });
  const tabId = host.openTab('id:1');
  const page = await plugin({ host, storage, boot: { app: { runMode: 'background' } }, overrides: {
    'storage.get': async args => { if (history.has(args.key)) { await held; finished = true; } return contract('storage.get', args); },
    'reader.listCorrectionDrafts': args => { calls.push('recover'); return contract('reader.listCorrectionDrafts', args); },
    'reader.beginCorrectionSession': args => { calls.push('begin'); return contract('reader.beginCorrectionSession', args); }
  } });
  page.emit('contextMenu.itemClicked', { itemId: 'correct-book', selection: { tabId } });
  try {
    await waitFor(() => host.sessions.size === 1, 'editor opened while the history is still being read');
    assert.equal(finished, false, 'no history record was answered yet');
    assert.deepEqual(calls, ['recover', 'begin'], 'orphan drafts are taken over before a new session exists');
  } finally { release(); } // a held read would keep the page's idle timers alive
  await waitFor(() => finished, 'history read afterwards');
});

test('page: a saved proposal is marked green on the words it replaces; sending removes the mark', async () => {
  const host = createFakeOtzaria(), storage = createStorage();
  host.books['id:1'].lines[2] = 'דלת הא וו זין';
  const page = await plugin({ host, storage, permissions: withMarks });
  const session = await editInReader(page, host, [[2, 'דלת הא וו זינן'], [3, 'הא הא']]);
  await sleep(200);
  assert.deepEqual(marked(host), [], 'nothing is marked before the proposal is saved in the plugin');
  page.emit('reader.correctionSessionEnded', host.endByUser(session.sessionId));
  await waitFor(() => marked(host).length === 2, 'marks drawn');
  assert.deepEqual(marked(host), ['2:זין', '3:הא'], 'a replaced word, and the word next to an insertion');
  const [mark] = host.highlights.values();
  assert.equal(mark.style.backgroundColor, '#4CAF50');
  await waitFor(() => storage.data.get('readerMarksPending') === true, 'the background engine may wake to redraw');
  await clickWhenReady(page, 'book-list', 'שלח');
  await waitFor(() => host.submissions.size === 2, 'sent');
  await waitFor(() => marked(host).length === 0, 'marks removed after sending');
  await waitFor(() => storage.data.get('readerMarksPending') === false, 'nothing left to wake for');
});

test('page: marks cannot be turned off, even where an older version turned them off', async () => {
  const host = createFakeOtzaria(), storage = createStorage();
  storage.data.set('markPendingInReader', false);
  const page = await plugin({ host, storage, permissions: withMarks });
  const session = await editInReader(page, host, [[3, 'הי']]);
  page.emit('reader.correctionSessionEnded', host.endByUser(session.sessionId));
  await waitFor(() => marked(host).length === 1, 'marked');
  await waitFor(() => storage.data.get('readerMarksPending') === true, 'the engine may wake');
});

test('page: a mark whose words moved in the source is not guessed', async () => {
  const host = createFakeOtzaria(), storage = createStorage();
  host.books['id:1'].lines[2] = 'דלת הא';
  const page = await plugin({ host, storage, permissions: withMarks });
  const session = await editInReader(page, host, [[2, 'דלת הי']]);
  host.books['id:1'].lines[2] = 'וו דלת הא'; // the source changed after the proposal
  page.emit('reader.correctionSessionEnded', host.endByUser(session.sessionId));
  await waitFor(() => /1 תיקונים ממתינים/.test(page.el('book-list').allText), 'pending listed');
  await sleep(300);
  assert.deepEqual(marked(host), []);
});

test('page: without reader.highlight nothing is marked and the page explains why', async () => {
  const host = createFakeOtzaria(), storage = createStorage();
  const page = await plugin({ host, storage });
  const session = await editInReader(page, host, [[3, 'הי']]);
  page.emit('reader.correctionSessionEnded', host.endByUser(session.sessionId));
  await waitFor(() => /1 תיקונים ממתינים/.test(page.el('book-list').allText), 'pending listed');
  await sleep(200);
  assert.equal(host.highlights, undefined);
  assert.equal(page.el('marks-permission').hidden, false);
});

test('page: while reading, a change made by another instance is redrawn', async () => {
  const host = createFakeOtzaria(), storage = createStorage();
  const page = await plugin({ host, storage, permissions: withMarks });
  const session = await editInReader(page, host, [[3, 'הי']]);
  page.emit('reader.correctionSessionEnded', host.endByUser(session.sessionId));
  await waitFor(() => marked(host).length === 1, 'marked');
  // Another instance deleted the proposal and synced its marks.
  const other = createCorrectionStore(host.instance(storage));
  const [item] = (await other.load()).books.get('id:1').pending;
  await other.resolve('id:1', item.key, 'dismissed');
  storage.data.set('readerMarksRevision', 'other');
  page.emit('reader.current_ref_changed', { currentRef: 'x' });
  await waitFor(() => marked(host).length === 0, 'cleared after the reading position changed');
});

test('page: when no structured correction can be made, nothing is sent, no free-text question is asked and the proposal stays', async () => {
  const host = createFakeOtzaria(), storage = createStorage();
  const page = await plugin({ host, storage, confirm: true });
  const session = await editInReader(page, host, [[0, 'אלף מתוקן']]);
  page.emit('reader.correctionSessionEnded', host.endByUser(session.sessionId));
  await waitFor(() => /1 תיקונים ממתינים/.test(page.el('book-list').allText), 'pending');
  host.textCorrectionUnavailable = true;
  await clickWhenReady(page, 'book-list', 'שלח');
  await waitFor(() => /לא נשלח דבר/.test(page.el('status').allText), 'explained');
  assert.equal(host.submissions.size, 0, 'nothing sent');
  assert.equal(host.confirms ?? undefined, undefined, 'no free-text question');
  assert.equal((await createCorrectionStore(host.instance(storage)).load()).books.get('id:1').pending.length, 1, 'proposal kept');
});
