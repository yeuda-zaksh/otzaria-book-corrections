import { createRpcCall } from './rpc.js';
import { createCorrectionStore } from './correction-store.js';
import { createSessionController, codeOf } from './correction-sessions.js';
import { submitItem } from './correction-submit.js';
import { mergeProposals } from './text-diff.js';
import { createReaderMarks } from './reader-marks.js';
import { appendFormattedDiff } from './book-format.js';
import { createReplacementBookLoader } from './find-replace.js';
import { createSendVisibility } from './send-visibility.js';
import { createDiagnostics } from './diagnostics.js';
import { createReaderReplacement } from './reader-replace.js';
// The background entrypoint (background.html) has no screens: an element it
// lacks is a detached stand-in, so the same code runs with nothing to lay out.
const detached = new Map();
const el = id => document.getElementById(id) ?? detached.get(id) ?? detached.set(id, document.createElement('div')).get(id);
const host = window.Otzaria;
let diagnostics;
const rawCall = host ? createRpcCall(host, { onRetry: data => diagnostics?.record('rpc.retry', data) }) : async () => { throw new Error('יש לפתוח את התוסף מתוך אוצריא.'); };
diagnostics = createDiagnostics(rawCall, { deferMaintenance: true });
const call = diagnostics.wrap(rawCall);
const store = createCorrectionStore(call);
let state = { books: new Map() }, openTabs = [];
let busy = false, initializing = false, renderQueued = false, statusTimer, startInitialization, initialized, embedded = null;
// A reader click wakes a background instance (app.run_on_startup) without
// leaving the book; it has no visible page, so its messages go to Otzaria.
let background = false;
let currentScreen = 'work', reporterHasEmail = null;
const screenScroll = new Map();
let booksSignature = null, buildingActions = null, bookActions = [];
// Pending proposals are always marked green in the reader until they are sent.
const marks = createReaderMarks(call);
const sendVisibility = createSendVisibility(call);
const replacementBooks = createReplacementBookLoader(call);
let highlightGranted = true, refCheck = 0;
// Views are built only when a page shows them; a background instance builds none.
let renderDeferred = false;
// A background instance with nothing to do ends itself (plugin.backgroundDone)
// instead of holding its WebView. It stays while a session of it is open,
// while any operation or reload runs, and while it holds reader
// marks: the host removes an instance's highlights with it. The host defers
// the shutdown when an event or a request arrives meanwhile.
const BACKGROUND_IDLE_MS = 5000;
let finishTimer = null, finished = false;
function scheduleFinish() {
  if (!background || finished || typeof setTimeout !== 'function') return;
  if (finishTimer !== null) clearTimeout(finishTimer);
  finishTimer = setTimeout(finishIfIdle, BACKGROUND_IDLE_MS);
}
function backgroundIdle() {
  return !initializing && !busy && !operationsPending && !reloading && !controller.busy && !controller.editing && marks.drawn.size === 0;
}
async function finishIfIdle() {
  finishTimer = null;
  if (!backgroundIdle()) { if (!controller.editing && marks.drawn.size === 0) scheduleFinish(); return; }
  await diagnostics.flush().catch(() => {});
  if (!backgroundIdle()) { scheduleFinish(); return; }
  finished = (await call('plugin.backgroundDone').catch(() => false)) === true;
  diagnostics.record('background.done', { success: finished });
}
const reasons = {
  source_changed: 'המקור השתנה מאז התיקון', not_found: 'הפסקה אינה קיימת עוד בספר',
  invalid: 'הנתונים פגומים או שההצעה אינה נתמכת', displaced: 'עריכה שלא נשמרה בחלון שאיבד את הבעלות על הספר',
  paragraph_boundaries: 'השינוי מוסיף או מוחק מעבר פסקה', unsupported_text: 'ההצעה כוללת תגיות או ישויות HTML',
  too_long: 'הפסקה המתוקנת ארוכה מהמותר'
};
const endReasons = { user: 'העריכה הסתיימה בקורא', explicit: 'העריכה הסתיימה מהתוסף', tab_closed: 'הלשונית נסגרה',
  plugin_unavailable: 'התוסף הושבת או שהרשאת העריכה בוטלה', window_closed: 'החלון נסגר', app_exit: 'אוצריא נסגרה',
  ownership_lost: 'הספר נפתח לעריכה בחלון אחר; השינויים שלא נשמרו נשמרו כהתנגשויות' };
const errorText = error => error.userMessage ?? ({
  correction_busy: 'הספר כבר בעריכה בלשונית או בחלון אחר.',
  unsupported_context: 'אפשר לתקן רק ספר טקסט מספריית אוצריא, בתצוגת מפרשים בצד או מתחת (לא בצורת הדף).',
  storage_failed: 'אוצריא לא הצליחה לקרוא או לשמור את הטיוטה כעת. הטיוטה לא השתנתה; נסו שוב.',
  revision_conflict: 'הנוסח בקורא השתנה בזמן הפעולה. בדקו את המצב העדכני ונסו שוב.',
  source_changed: 'המקור הנוכחי שונה מהנוסח שעליו נעשה התיקון. לא הוחל דבר.',
  not_found: 'הלשונית או הסשן אינם קיימים עוד.'
}[codeOf(error)] ?? error.message);

function notify(text, error = false) {
  if (background || document.visibilityState === 'hidden') call(error ? 'ui.showError' : 'ui.showMessage', { message: text }).catch(() => {});
  message(text, error, error ? 0 : 6000);
}
function message(text = '', error = false, duration = 0) {
  clearTimeout(statusTimer);
  el('status').textContent = text; el('status').classList.toggle('error', error);
  if (duration) statusTimer = setTimeout(() => message(), duration);
}
function applyTheme(theme) {
  if (!theme?.colorScheme) return;
  for (const [key, color] of Object.entries(theme.colorScheme)) {
    if (typeof color === 'string' && /^#[\da-f]{6,8}$/i.test(color)) document.documentElement.style.setProperty(`--${key}`, color);
  }
  const t = theme.typography;
  if (t) {
    document.documentElement.style.setProperty('--font-ui', `${JSON.stringify(t.uiFontFamily ?? 'Rubik')}, system-ui, sans-serif`);
    document.documentElement.style.setProperty('--font-main', `${JSON.stringify(t.fontFamily ?? 'FrankRuhlCLM')}, serif`);
  }
  document.documentElement.style.colorScheme = theme.mode;
}
function node(tag, className, text) {
  const item = document.createElement(tag);
  if (className) item.className = className;
  if (text !== undefined) item.textContent = text;
  return item;
}
function button(label, action, { ghost = true, key, disabled = false, describe, local = false } = {}) {
  const item = node('button', ghost ? 'ghost' : '', label); item.type = 'button';
  if (key) item.dataset.focusKey = key;
  if (describe) item.setAttribute('aria-label', describe);
  item.disabled = disabled || busy;
  buildingActions?.push({ item, disabled });
  item.addEventListener('click', () => { diagnostics.record('ui.action', { name: key?.split(':')[0] ?? action.name }); return local ? action() : run(action); });
  return item;
}
async function confirm(title, content) {
  try { return (await call('ui.showConfirm', { title, content }))?.confirmed === true; }
  catch (error) {
    if (codeOf(error) === 'timeout') throw new Error('לא התקבל אישור בזמן. לחצו שוב על הפעולה ואשרו בחלון של אוצריא.');
    throw error;
  }
}
const screens = ['work', 'report', 'logs'];
function showScreen(name) {
  if (!screens.includes(name)) return;
  diagnostics.record('ui.screen', { screen: name });
  screenScroll.set(currentScreen, el('panel').scrollTop ?? 0);
  if (name !== currentScreen) message();
  currentScreen = name;
  for (const screen of screens) el(`screen-${screen}`).hidden = screen !== name;
  render();
  el('panel').scrollTop = screenScroll.get(name) ?? 0;
  if (name === 'report') afterBoot(async () => {
    const result = await call('feedback.hasReporterEmail');
    reporterHasEmail = typeof result === 'boolean' ? result : result?.hasEmail === true;
    el('report-email-area').hidden = reporterHasEmail;
    el('report-email-note').textContent = reporterHasEmail ? 'אוצריא תצרף את כתובת המייל השמורה בהגדרות הדיווח שלה.' : 'אפשר להוסיף כתובת לחזרה, או לשלוח בלי כתובת מייל.';
  }).catch(() => { reporterHasEmail = null; el('report-email-area').hidden = false; });
}
function renderReport() {
  for (const id of ['report-details', 'report-type', 'report-email']) el(id).disabled = busy;
  el('report-send').disabled = busy || !String(el('report-details').value ?? '').trim();
  el('report-logs').disabled = busy;
  el('log-file').disabled = busy;
}
async function reportToDeveloper() {
  const details = String(el('report-details').value ?? '').trim();
  if (!details) { el('report-details').focus(); throw new Error('כתבו את תוכן הדיווח לפני השליחה.'); }
  if (details.length > 3000) throw new Error('תוכן הדיווח יכול להכיל עד 3,000 תווים, כדי להשאיר מקום ללוגים.');
  const email = reporterHasEmail === true ? '' : String(el('report-email').value ?? '').trim();
  if (email && el('report-email').checkValidity && !el('report-email').checkValidity()) throw new Error('כתובת המייל אינה תקינה.');
  diagnostics.record('report.prepare');
  const withLogs = await diagnostics.reportDetails(details);
  const result = await call('feedback.report', { details: withLogs, reportType: el('report-type').value || 'bug', ...(email ? { reporterEmail: email } : {}) });
  if (result === 'sent' || result === 'queued') {
    el('report-details').value = '';
    message(result === 'sent' ? 'הדיווח למפתח נשלח דרך מערכת הדיווחים של אוצריא.' : 'הדיווח למפתח נשמר בתור של אוצריא ויישלח כשיתאפשר.', false);
  } else if (result === 'cancelled') message('שליחת הדיווח בוטלה. הנוסח נשמר כאן לעריכה.');
  else throw new Error('לא התקבל אישור לשליחת הדיווח. הנוסח נשמר; בדקו באוצריא לפני ניסיון נוסף.');
}
// One user operation at a time in this page; session operations are also
// serialized inside the controller.
let operations = Promise.resolve();
// `reload: false` for actions that change no corrections (logs, reports).
let operationsPending = 0;
function run(action, { reload: fresh = true } = {}) {
  operationsPending++;
  operations = operations.then(async () => {
    busy = true; render();
    const began = Date.now();
    diagnostics.record('operation.start', { name: action.name || 'anonymous' });
    try { await action(); diagnostics.record('operation.ok', { durationMs: Date.now() - began }); }
    catch (error) { diagnostics.error('operation.error', error); notify(errorText(error), true); }
    finally {
      if (fresh) await reload().catch(error => { diagnostics.error('reload.error', error); message(error.message, true); });
      busy = false; render(); diagnostics.flush();
      operationsPending--; scheduleFinish();
    }
  });
  return operations;
}
function scheduleRender() {
  if (renderQueued) return; renderQueued = true;
  queueMicrotask(() => { renderQueued = false; render(); });
}
const controller = createSessionController({ call, store, onChange: () => { reload().catch(error => message(error.message, true)); },
  onNotice: (kind, snapshot, error) => {
    if (kind === 'save-failed') message(`שמירת הטיוטה בתוסף נכשלה (${error.message}). הטיוטה נשארה באוצריא ותישמר שוב בהמשך.`, true);
    if (kind === 'pending-save') message('אוצריא עדיין שומרת את הטיוטה. היא תיקלט בתוסף בפתיחה הבאה או ברענון.');
  } });
const readerReplacement = createReaderReplacement({ call, controller, loader: replacementBooks, confirm, notify });
// Coalesced, but a request during a read always causes a fresh read after it.
let reloading = null, reloadAgain = false;
async function reload() {
  if (reloading) { reloadAgain = true; return reloading; }
  reloading = (async () => {
    try {
      do { reloadAgain = false; state = await store.load(); } while (reloadAgain);
    } finally { reloading = null; }
    scheduleRender();
    sendVisibility.sync(state, controller.sessions, controller.activeElsewhere).catch(error => message(`לא ניתן לעדכן את סמל השליחה: ${error.message}`, true));
    syncMarks();
    // The search source of a session that ended is released.
    replacementBooks.retain(sessionId => { const live = controller.sessions.get(sessionId); return !!live && !live.ended; });
    compactIdleBooks();
    scheduleFinish();
  })();
  return reloading;
}
// Saved versions of a book whose proposals are all handled are removed
// (behind a floor record) whenever it becomes idle: after a send, a dismissal,
// a merge or the end of a session, not only after sending. Never while a
// session of the book is open here or elsewhere, and never the history
// (resolution records are kept). At most two books per reload, each version once.
const compacted = new Set();
function compactIdleBooks() {
  let budget = 2;
  for (const book of state.books.values()) {
    if (!budget) break;
    const version = state.bookVersions?.get(book.bookUid);
    const id = `${book.bookUid}\u0000${version}`;
    if (version === undefined || compacted.has(id) || (!book.entries.length && !book.floor) || book.pending.length || book.conflicts.length ||
        book.inFlight.length || book.openSessions.size || liveFor(book.bookUid) ||
        [...controller.activeElsewhere.values()].some(meta => meta.bookUid === book.bookUid)) continue;
    compacted.add(id); budget--;
    const snapshot = state;
    store.compact(snapshot, book.bookUid).then(removed => { if (removed) reload().catch(() => {}); }, () => {});
  }
}
function syncMarks() {
  if (highlightGranted) marks.sync(state, true).catch(() => {});
}
// While the user reads, another instance may have changed the marks (sent or
// deleted): redraw then. One cheap check every few seconds.
async function checkMarks() {
  const now = Date.now();
  if (!highlightGranted || now - refCheck < 3000) return;
  refCheck = now;
  if (await marks.outdated()) await reload();
}
async function refreshTabs() {
  const current = await call('reader.getCurrentState').catch(() => null);
  openTabs = (current?.openTabs ?? []).map((tab, index) => ({ ...tab, index })).filter(tab => typeof tab.tabId === 'string');
  // Adopt sessions this plugin owns that started before the page loaded.
  for (const tab of openTabs) {
    if (tab.correctionSessionId && !controller.sessions.has(tab.correctionSessionId)) await controller.changed({ sessionId: tab.correctionSessionId });
  }
  scheduleRender();
}
async function activateTab(tabId) {
  const current = await call('reader.getCurrentState');
  const index = current?.openTabs?.findIndex(tab => tab.tabId === tabId) ?? -1;
  if (index >= 0) await call('reader.activateTab', { index });
}
async function beginFor(tabId) {
  const snapshot = await controller.begin(tabId);
  const restored = snapshot.recovery?.restoredSectionIndices?.length ?? 0;
  const conflicts = snapshot.recovery?.conflicts?.length ?? 0;
  if (snapshot.recovery) notify(`שוחזרה טיוטה: ${restored} פסקאות מוצגות בקורא${conflicts ? `, ${conflicts} התנגשויות ממתינות להחלטה בדף התוסף` : ''}.`);
  else message('העריכה פעילה בקורא.', false, 6000);
  // From the page's own list the reader tab is brought forward; a click in
  // the reader is already there.
  if (!background && document.visibilityState !== 'hidden') await activateTab(tabId).catch(() => {});
  await refreshTabs();
}
const sameBook = (tab, event) => {
  const uid = event.bookUid ?? event.selection?.bookUid ?? (event.currentId != null ? `id:${event.currentId}` : null);
  return uid ? tab.bookUid === uid || (tab.id != null && `id:${tab.id}` === uid) : tab.bookId === (event.currentBookId ?? event.currentBook ?? event.selection?.bookId);
};
// Toolbar clicks carry no tabId (host gap); only an unambiguous tab is used.
async function tabForToolbar(event) {
  const current = await call('reader.getCurrentState');
  const named = event.bookUid ?? event.selection?.bookUid ?? event.currentId ?? event.currentBookId ?? event.currentBook ?? event.selection?.bookId;
  // No book named by the click: the book in front is the one that was clicked.
  if (current?.currentTabId && named == null && current.currentType === 'text') return current.currentTabId;
  if (current?.currentTabId && sameBook({ bookUid: current.bookUid, id: current.currentId, bookId: current.currentBookId }, event)) return current.currentTabId;
  const candidates = (current?.openTabs ?? []).filter(tab => tab.tabId && sameBook(tab, event));
  if (candidates.length === 1) return candidates[0].tabId;
  await refreshTabs();
  throw new Error(candidates.length ? 'הספר פתוח בכמה לשוניות. בחרו את הלשונית ברשימה, או לחצו לחיצה ימנית בתוך הלשונית ובחרו „תיקון הספר בקורא”.' : 'לא נמצאה לשונית טקסט של הספר. פתחו את הספר בקורא ונסו שוב.');
}
// The page lists what is stored, and a session still open in the reader is
// stored only when it ends: take over its saved draft when the page is shown.
async function saveLive() {
  for (const item of [...controller.sessions.values()].filter(item => !item.ended)) {
    await controller.save(item.snapshot.sessionId).catch(error => { diagnostics.error('session.error', error); message(errorText(error), true); });
  }
}
// A click on a closed plugin can arrive before plugin.boot: wait for it.
const initializationStarted = new Promise(resolve => { startInitialization = resolve; });
const afterBoot = task => initializationStarted.then(() => initialized).then(task);
// Opening the editor needs no stored history, only that orphan drafts were
// taken over first (a new session would otherwise be credited with them).
// Reading the history costs one paced request per record, so a background
// instance lets the editor open before it.
let markEditable;
const editable = new Promise(resolve => { markEditable = resolve; });
const beforeHistory = task => initializationStarted.then(() => Promise.race([editable, initialized])).then(task);
function requestEdit(event, fromToolbar) {
  if (!['correct-book', 'correct-selection', 'send-book-corrections'].includes(event?.itemId)) return;
  const wait = event.itemId === 'send-book-corrections' ? afterBoot : beforeHistory;
  wait(() => run(async () => {
    if (event.itemId === 'send-book-corrections') {
      await refreshTabs();
      const candidates = openTabs.filter(tab => sameBook(tab, event));
      const bookUid = event.bookUid ?? event.selection?.bookUid ?? (event.currentId != null ? `id:${event.currentId}` : null) ?? (candidates.length === 1 ? candidates[0].bookUid : null);
      if (!bookUid) throw new Error('לא זוהה הספר לשליחה. לחצו לחיצה ימנית בתוך הספר ונסו שוב.');
      const live = liveFor(bookUid);
      if (live && !(await controller.save(live.snapshot.sessionId)).saved) throw new Error('שמירת התיקונים עדיין לא הושלמה. נסו שוב לאחר שמירת הטיוטה.');
      await reload();
      const pending = state.books.get(bookUid)?.pending ?? [];
      if (!pending.length) { notify('אין תיקונים ממתינים לשליחה בספר הזה.'); return; }
      await sendItems(bookUid, pending.map(item => item.sectionIndex));
      return;
    }
    // A context-menu click usually carries the book but no tabId (host gap):
    // resolve it exactly as a toolbar click does instead of giving up.
    const tabId = event.selection?.tabId ?? event.tabId ?? await tabForToolbar(event);
    if (!tabId) throw new Error('לא זוהתה לשונית הספר. לחצו לחיצה ימנית בתוך הספר ובחרו „תיקון הספר בקורא”.');
    await beginFor(tabId);
  })).catch(error => notify(errorText(error), true));
}
async function ensureEmail() {
  const result = await call('feedback.hasReporterEmail');
  if (result?.hasEmail === false || result === false) throw new Error('לפני השליחה יש לשמור כתובת מייל בהגדרות דיווח השגיאות של אוצריא.');
}
// A proposal of a session that began but was never seen ending (its end event
// was lost and no draft identifies it) may have been reset in the reader. The
// contract has no record of that; the user decides before it is sent.
function uncertain(item, bookUid) {
  if (!item.openSession) return false;
  const live = controller.sessions.get(item.openSession);
  if (live && !live.ended) return false;
  return ![...controller.activeElsewhere.values()].some(meta => meta.bookUid === bookUid);
}
function liveFor(bookUid) {
  return [...controller.sessions.values()].find(item => !item.ended && item.snapshot.bookUid === bookUid) ?? null;
}
const newTally = () => ({ sent: 0, queued: 0, kept: 0, unstructured: [] });
function reportTally({ sent, queued, kept, unstructured }) {
  const parts = [];
  if (sent) parts.push(`${sent} נשלחו דרך אוצריא`); if (queued) parts.push(`${queued} נשמרו בתור של אוצריא וטרם נשלחו לאתר`);
  if (kept) parts.push(`${kept} נשארו לטיפול`);
  if (unstructured.length) parts.push(`בפסקאות ${unstructured.join(', ')} אוצריא לא הצליחה להכין תיקון מובנה, ולכן לא נשלח דבר וההצעה נשמרה. זה עשוי לקרות בשינוי שחוצה תגיות עיצוב, בפסקה ארוכה מדי או בפיצול פסקה לשורות (ירידת שורה). ערכו את הפסקה בקורא בשינוי קטן יותר ונסו שוב`);
  if (parts.length) notify(parts.join('; ') + '.', kept > 0 && !sent && !queued);
}
const pendingKeys = book => book.pending.map(item => item.sectionIndex);
async function sendAll() {
  const tally = newTally();
  try {
    for (const book of [...state.books.values()].filter(book => book.pending.length)) await sendItems(book.bookUid, pendingKeys(book), tally);
  } finally { reportTally(tally); }
}
async function sendItems(bookUid, keys, total = null) {
  await ensureEmail();
  const live = liveFor(bookUid);
  if (live) {
    const saved = await controller.save(live.snapshot.sessionId);
    if (!saved.saved) throw new Error('שמירת התיקונים עדיין לא הושלמה. נסו שוב לאחר שמירת הטיוטה.');
  }
  const tally = total ?? newTally();
  let book = null, queue = [], at = 0;
  const wanted = new Set(keys);
  // One storage read per batch; re-read only after an ID conflict changed an item.
  const load = async () => {
    state = await store.load(); book = state.books.get(bookUid);
    queue = (book?.pending ?? []).filter(candidate => wanted.has(candidate.sectionIndex)); at = 0;
  };
  await load();
  // Independent proposals for one paragraph are sent as one report: merged
  // when they touch different words, asked about only when they collide.
  const groups = new Map();
  for (const item of queue) { const peers = samePeers(book, item); if (peers.length > 1) groups.set(peerId(item), peers); }
  for (const peers of groups.values()) {
    const { sectionIndex } = peers[0];
    const wording = mergeProposals(peers[0].originalText, peers.map(item => item.proposedText));
    if (wording !== null && await mergeParagraph(bookUid, peers, wording)) continue;
    if (wording === null && await confirm('הצעות מתנגשות לאותה פסקה', `לפסקה ${sectionIndex + 1} בספר „${book.bookId ?? bookUid}” יש ${peers.length} הצעות שמשנות את אותן מילים. אם יישלחו בנפרד, אחרי שהאתר יחיל את הראשונה ייתכן שהאחרות יידחו. לשלוח בנפרד בכל זאת?`)) continue;
    tally.kept += peers.length; wanted.delete(sectionIndex);
  }
  if (groups.size) await load();
  if (!queue.length && !groups.size) {
    // Nothing to send: say so (everything may already be sent or dismissed).
    notify('אין תיקונים ממתינים לשליחה — כל התיקונים בספר כבר נשלחו, נשמרו בתור של אוצריא או נמחקו.');
    return;
  }
  for (;;) {
    const item = queue[at++];
    if (!item) break;
    if (uncertain(item, bookUid) && !await confirm('תיקון שמצבו בקורא אינו ידוע', `העריכה שבה נוצר התיקון לפסקה ${item.sectionIndex + 1} הסתיימה בלי שהתוסף קיבל את מצבה הסופי. ייתכן שהתיקון בוטל בקורא. לשלוח אותו בכל זאת?`)) {
      tally.kept++; wanted.delete(item.sectionIndex); continue;
    }
    let result = await submitItem({ call, store, book, item });
    if (result.status === 'needs_decision') {
      // No free-text fallback: a structured correction anchored to the source is the only kind sent.
      tally.unstructured.push(item.sectionIndex + 1);
      result = { status: 'kept' };
    }
    if (result.status === 'id_conflict') {
      const again = await confirm('מזהה הדיווח כבר בשימוש', 'דיווח עם אותו מזהה ותוכן שונה כבר קיים בתור של אוצריא או באתר. ייתכן שהוא כבר נשלח. ליצור דיווח חדש עם מזהה חדש?');
      // Consent is recorded durably; refusing leaves the question open.
      if (again) { await store.consentNewReportId(bookUid, item); await load(); continue; }
      result = { status: 'kept' };
    }
    if (result.status === 'email_required') throw new Error('לפני השליחה יש לשמור כתובת מייל בהגדרות דיווח השגיאות של אוצריא.');
    if (result.status === 'source_changed') notify(`המקור של פסקה ${item.sectionIndex + 1} השתנה; התיקון לא נשלח ונשמר.`, true);
    if (result.status === 'sent') tally.sent++; else if (result.status === 'queued') tally.queued++; else tally.kept++;
    if (!['sent', 'queued'].includes(result.status)) wanted.delete(item.sectionIndex);
  }
  if (!total) reportTally(tally);
  // Remove fully handled versions only when no live session can still add to them.
  if (!liveFor(bookUid)) await store.compact(await store.load(), bookUid).catch(() => 0);
}
// Several independent proposals for one paragraph (from different editing
// sessions) are merged into one wording and shown in the reader; once that is
// saved it replaces them, so the site receives one report for the paragraph.
// Indexed once per loaded book (each load returns new book objects).
const peerIndexes = new WeakMap();
const peerId = item => `${item.sectionIndex}\u0000${item.originalSourceText}`;
function samePeers(book, item) {
  let index = peerIndexes.get(book);
  if (!index) {
    index = new Map();
    for (const other of book.pending) {
      if (!index.has(peerId(other))) index.set(peerId(other), []);
      index.get(peerId(other)).push(other);
    }
    peerIndexes.set(book, index);
  }
  return index.get(peerId(item)) ?? [];
}
/** Replaces the separate proposals of one paragraph with one wording. False
 * while the reader has not saved it yet: the originals stay listed. */
async function mergeParagraph(bookUid, items, wording) {
  const live = liveFor(bookUid);
  if (!live) { await store.saveMergedProposal(bookUid, items, wording); return true; }
  const { sectionIndex, originalSourceText, originalText } = items[0];
  await controller.restore(live.snapshot.sessionId, [{ sectionIndex, originalSourceText, originalText, proposedText: wording }]);
  const { saved } = await controller.save(live.snapshot.sessionId);
  if (!saved) notify(`ההצעות לפסקה ${sectionIndex + 1} אוחדו ומוצגות בקורא; הן יישלחו אחרי שהשמירה תושלם.`, true);
  return saved;
}
// Normal reading (not editing), where the pending words are marked.
async function openBookAt(book, sectionIndex) {
  const id = /^id:(\d+)$/.exec(book.bookUid)?.[1];
  const opened = await call('reader.openBook', { bookId: book.bookId, ...(id ? { id: Number(id) } : {}), index: sectionIndex,
    reader: 'native', navigateToPositionIfReused: true });
  if (opened === false) throw new Error('הספר לא נמצא בספרייה של אוצריא.');
}
async function goToBook(book) {
  const items = book.pending.length ? book.pending : book.conflicts;
  await openBookAt(book, Math.min(...items.map(item => item.sectionIndex)));
}
// The reader opens the tab in its own time.
async function tabOfBook(bookUid) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const current = await call('reader.getCurrentState');
    const tabs = (current?.openTabs ?? []).filter(tab => tab.tabId && tab.bookUid === bookUid);
    const tab = tabs.find(tab => tab.tabId === current.currentTabId) ?? tabs[0];
    if (tab) return tab.tabId;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error('הספר עדיין לא נפתח בקורא. נסו שוב.');
}
async function restoreConflict(book, conflict) {
  const { bookUid } = book;
  if (!liveFor(bookUid)) {
    await openBookAt(book, conflict.sectionIndex);
    await beginFor(await tabOfBook(bookUid));
  }
  const live = liveFor(bookUid);
  if (!live) throw new Error('לא ניתן היה להתחיל עריכה של הספר בקורא. ההתנגשות נשארה ברשימה.');
  await controller.restore(live.snapshot.sessionId, [conflict]);
  // The conflict stays visible until a saved version contains the restored
  // proposal; a host write failure or crash leaves it actionable.
  const saved = await controller.save(live.snapshot.sessionId);
  message(saved.saved ? `התיקון לפסקה ${conflict.sectionIndex + 1} הוחזר לקורא ונשמר בתוסף.`
    : `התיקון לפסקה ${conflict.sectionIndex + 1} הוחזר לקורא. ההתנגשות תוסר מהרשימה רק אחרי שהשמירה תושלם.`, !saved.saved, 6000);
}
async function deletePending(book) {
  const items = [...book.pending];
  if (!await confirm('מחיקת תיקונים', `למחוק ${items.length} תיקונים שלא נשלחו מהספר „${book.bookId ?? book.bookUid}”? הם לא יישלחו והסימון שלהם בספר יוסר.`)) return;
  for (const item of items) await store.resolve(book.bookUid, item.key, 'dismissed');
  message('התיקונים נמחקו.', false, 5000);
}

// Like Otzaria's TextCorrectionDiffView: one bordered box, removed words
// struck through on errorContainer, added words bold on primaryContainer.
// A long paragraph scrolls inside its box, starting at the first change. All
// boxes of one render are measured together, then moved together (one
// layout pass instead of one per card).
const scrollBoxes = [];
function settleScroll(box) {
  if (scrollBoxes.push(box) > 1) return;
  queueMicrotask(() => {
    const boxes = scrollBoxes.splice(0);
    const moves = boxes.map(item => {
      const first = item.querySelector?.('del, ins');
      return first && item.scrollHeight > item.clientHeight ? Math.max(0, first.offsetTop - item.offsetTop - 24) : null;
    });
    boxes.forEach((item, index) => { if (moves[index] !== null) item.scrollTop = moves[index]; });
  });
}
function diffView(before, after, raw) {
  const box = node('div', 'diff');
  appendFormattedDiff(box, before ?? '', after ?? '', raw);
  settleScroll(box);
  return box;
}
function changeView(item) {
  const view = node('div', 'change');
  view.append(node('strong', '', `פסקה ${item.sectionIndex + 1}`), diffView(item.originalText, item.proposedText, item.originalSourceText));
  if (item.proposedText === '') view.append(node('p', 'hint', '(מחיקת הפסקה)'));
  return view;
}
// A book card depends on the book's content (its version) and on which
// sessions are live or open elsewhere (the "uncertain" note). Another book, a
// new tab or a revision reuses the card and its DOM: focus and scroll stay put.
const bookCards = new Map(); // bookUid -> { signature, card, actions }
const liveSignature = () => JSON.stringify([[...controller.sessions.values()].filter(item => !item.ended).map(item => item.snapshot.sessionId).sort(),
  [...controller.activeElsewhere.values()].map(meta => meta.bookUid).sort()]);
function collectActions(build) {
  const actions = [], previous = buildingActions;
  buildingActions = actions;
  try { return { built: build(), actions }; } finally { buildingActions = previous; }
}
function renderBooks(liveSessions) {
  const cards = [], seen = new Set();
  let pendingCount = 0, conflictCount = 0, pendingBooks = 0;
  bookActions = [];
  for (const book of state.books.values()) {
    pendingCount += book.pending.length;
    conflictCount += book.conflicts.length;
    if (book.pending.length) pendingBooks++;
    if (!book.pending.length && !book.conflicts.length) continue;
    const signature = `${state.bookVersions?.get(book.bookUid) ?? state.fingerprint}|${liveSessions}`;
    seen.add(book.bookUid);
    let cached = bookCards.get(book.bookUid);
    if (cached?.signature !== signature) {
      const { built, actions } = collectActions(() => bookCard(book));
      cached = { signature, card: built, actions };
      bookCards.set(book.bookUid, cached);
    }
    bookActions.push(...cached.actions);
    cards.push(cached.card);
  }
  for (const uid of [...bookCards.keys()]) if (!seen.has(uid)) bookCards.delete(uid);
  if (!cards.length) cards.push(node('p', 'hint', 'אין תיקונים שממתינים לשליחה.'));
  el('pending-count').textContent = [pendingCount ? `${pendingCount} ממתינים` : '', conflictCount ? `${conflictCount} דורשים החלטה` : ''].filter(Boolean).join(' · ');
  const all = collectActions(() => pendingBooks > 1 ? [button('שלח את כל הספרים', sendAll, { ghost: false, key: 'send-all' })] : []);
  bookActions.push(...all.actions);
  el('send-all').replaceChildren(...all.built);
  el('send-all').hidden = !all.built.length;
  const list = el('book-list');
  // Only a changed list is replaced; reused cards keep their place in the DOM.
  if (list.children.length !== cards.length || cards.some((card, index) => list.children[index] !== card)) list.replaceChildren(...cards);
}
function bookCard(book) {
  const card = node('article', 'card'), title = book.bookId ?? book.bookUid;
  card.append(node('h3', '', title));
  if (book.pending.length) {
    card.append(node('p', '', `${book.pending.length} תיקונים ממתינים לשליחה`));
    if (book.pending.some(item => uncertain(item, book.bookUid))) card.append(node('p', 'reason', 'העריכה הסתיימה בלי שהתוסף קיבל את מצבה הסופי; ייתכן שהתיקון בוטל בקורא. לפני שליחה תתבקשו לאשר.'));
    if (book.pending.some(item => item.idConflict)) card.append(node('p', 'reason', 'מזהה הדיווח כבר שייך לתוכן אחר. שליחה תבקש את אישורכם ליצירת מזהה חדש.'));
    if (book.pending.some(item => item.submission?.status === 'attempt')) card.append(node('p', 'hint', 'שליחה קודמת לא הסתיימה בוודאות; שליחה חוזרת תשתמש באותו מזהה ולא תיצור כפילות.'));
  }
  const actions = node('div', 'actions');
  if (book.pending.length) actions.append(button('שלח', () => sendItems(book.bookUid, pendingKeys(book)), { ghost: false, key: `send:${book.bookUid}`, describe: `שליחת ${book.pending.length} התיקונים של ${title}` }));
  actions.append(button('מעבר לספר', () => goToBook(book), { key: `go:${book.bookUid}`, describe: `מעבר לספר ${title}` }));
  if (book.pending.length) actions.append(button('מחק', () => deletePending(book), { key: `delete:${book.bookUid}`, describe: `מחיקת התיקונים שלא נשלחו של ${title}` }));
  card.append(actions);
  if (book.conflicts.length) {
    card.append(node('h4', '', 'התנגשויות — דורשות החלטה'));
    for (const conflict of book.conflicts) {
      const view = changeView(conflict), choices = node('div', 'actions');
      view.classList.add('conflict');
      view.insertBefore(node('p', 'reason', reasons[conflict.reason] ?? conflict.reason), view.children[1]);
      if (conflict.reason !== 'not_found' && conflict.reason !== 'invalid') {
        choices.append(button('החזר לקורא', () => restoreConflict(book, conflict), { key: `restore:${conflict.key}`, describe: `החזרת התיקון לפסקה ${conflict.sectionIndex + 1} לקורא, אם המקור תואם` }));
      }
      choices.append(button('מחק', async () => { if (await confirm('מחיקת התנגשות', 'התיקון לא יוחזר ולא יישלח. למחוק?')) await store.resolve(book.bookUid, conflict.key, 'dismissed'); }, { key: `drop:${conflict.key}` }));
      view.append(choices); card.append(view);
    }
  }
  return card;
}
function renderControls() {
  for (const { item, disabled } of bookActions) item.disabled = disabled || busy;
  el('marks-permission').hidden = highlightGranted;
  renderReport();
}
function render() {
  if (background) return;
  if (document.visibilityState === 'hidden') { renderDeferred = true; return; }
  renderDeferred = false;
  const focused = document.activeElement?.dataset?.focusKey;
  // The hidden list keeps its old signature and is rebuilt when shown again.
  if (currentScreen === 'work') {
    const live = liveSignature(), signature = `${state.fingerprint ?? ''}:${live}`;
    if (booksSignature !== signature) { renderBooks(live); booksSignature = signature; }
  }
  renderControls();
  if (focused) (document.querySelector(`[data-focus-key="${CSS.escape(focused)}"]`) ?? el('nav-report')).focus({ preventScroll: true });
}
// Actions wait for initialization (afterBoot), so the controls show it as busy:
// otherwise a click queued behind it looks accepted and later finds them disabled.
async function initialize(boot) {
  busy = initializing = true;
  try { await initializePage(boot); } finally { busy = initializing = false; render(); scheduleFinish(); }
}
async function initializePage(boot) {
  background = boot?.app?.runMode === 'background';
  diagnostics.record('plugin.boot', { background, embedded: !!boot?.reader?.embedded });
  await diagnostics.start();
  applyTheme(boot?.theme);
  embedded = boot?.reader?.embedded ? boot.reader : null;
  el('embedded-notice').hidden = !embedded;
  call('app.getTheme').then(applyTheme).catch(() => {});
  const granted = await call('app.getGrantedPermissions').catch(() => null);
  const permissions = granted?.permissions ?? granted;
  highlightGranted = !Array.isArray(permissions) || permissions.includes('reader.highlight');
  if (Array.isArray(permissions) && !permissions.includes('reader.local_edit')) {
    message('כדי לערוך בקורא יש לאשר לתוסף את ההרשאה „עריכה מקומית בקורא” בניהול התוספים.', true);
  } else if (Array.isArray(permissions) && !background && !permissions.includes('app.run_on_startup')) {
    message('כדי ש„תיקון הספר בקורא” יפתח את העריכה בלי לעבור לדף התוסף, אשרו לתוסף בניהול התוספים את ההרשאה להפעלה ברקע.');
  }
  const recover = () => controller.recoverOrphans().catch(error => { message(errorText(error), true); return null; });
  let report = null;
  if (background) { report = await recover(); markEditable(); }
  await reload();
  await refreshTabs();
  if (!background) { await saveLive(); report = await recover(); }
  if (report?.saved) message(`נקלטו ${report.saved} טיוטות שנשמרו באוצריא מעריכה קודמת.`, false, 6000);
  if (report?.failed.length) message(`לא ניתן היה לקלוט ${report.failed.length} טיוטות; הן נשארו באוצריא וייקלטו בפעם הבאה.`, true);
  else if (!report?.saved && el('status').textContent === 'טוען…') message();
}
el('nav-report').addEventListener('click', () => {
  showScreen('report');
  if (el('report-details').disabled) afterBoot(() => operations).then(() => { if (currentScreen === 'report') el('report-details').focus(); }).catch(() => {});
  else el('report-details').focus();
});
el('report-back').addEventListener('click', () => { showScreen('work'); el('nav-report').focus(); });
el('report-details').addEventListener('input', () => { if (currentScreen === 'report') message(); renderReport(); });
el('report-send').addEventListener('click', () => { afterBoot(() => run(reportToDeveloper, { reload: false })).catch(error => notify(errorText(error), true)); });
el('report-logs').addEventListener('click', () => afterBoot(() => run(async () => {
  const files = await diagnostics.files();
  el('log-file').replaceChildren();
  const all = node('option', '', 'כל הלוגים הזמינים'); all.value = ''; el('log-file').append(all);
  for (const file of files) { const option = node('option', '', file.path); option.value = file.path; el('log-file').append(option); }
  el('log-file').value = '';
  el('log-folder-status').textContent = files.length ? `${files.length} קובצי לוג זמינים בתיקייה.` : 'קובצי הלוג אינם זמינים כרגע. מוצג עותק האבחון השמור בתוסף.';
  el('log-content').value = await diagnostics.exportText();
  showScreen('logs'); el('log-content').focus();
}, { reload: false })).catch(error => notify(errorText(error), true)));
el('log-file').addEventListener('change', () => afterBoot(() => run(async () => {
  el('log-content').value = el('log-file').value ? await diagnostics.readFile(el('log-file').value) : await diagnostics.exportText();
}, { reload: false })).catch(error => notify(errorText(error), true)));
el('logs-back').addEventListener('click', () => { showScreen('report'); el('report-logs').focus(); });
el('embedded-native').addEventListener('click', () => run(async () => {
  await call('reader.setDefaultTextReader', { enabled: false }).catch(() => {});
  if (embedded) await call('reader.openBook', { bookId: embedded.bookId, ...(embedded.id != null ? { id: embedded.id } : {}), index: embedded.currentIndex ?? 0, reader: 'native' });
}));
if (host) {
  const onHost = (name, handler) => host.on(name, event => {
    // Reading moves the reference constantly: counted, not logged one by one.
    if (name === 'reader.current_ref_changed') diagnostics.count(`host.${name}`);
    else diagnostics.record('host.event', { name, revision: event?.revision, sectionIndex: event?.sectionIndex, reason: event?.reason });
    scheduleFinish();
    return handler(event);
  });
  onHost('theme.changed', applyTheme);
  onHost('contextMenu.itemClicked', event => requestEdit(event, false));
  onHost('reader.toolbar_item_clicked', event => requestEdit(event, true));
  // Session events queue behind boot; nothing is acknowledged before saving.
  onHost('reader.correctionSessionChanged', event => { afterBoot(() => controller.changed(event)).catch(error => { diagnostics.error('session.error', error); message(errorText(error), true); }); });
  onHost('reader.correctionSessionEnded', event => { afterBoot(() => controller.ended(event)).catch(error => { diagnostics.error('session.error', error); message(errorText(error), true); }); });
  onHost('reader.current_ref_changed', () => { afterBoot(checkMarks).catch(error => diagnostics.error('marks.error', error)); });
  onHost('plugin.resumed', () => { afterBoot(() => run(async () => { await refreshTabs(); await saveLive(); await controller.recoverOrphans(); })).catch(error => diagnostics.error('resume.error', error)); });
  onHost('search.fieldAction.invoked', event => { afterBoot(() => run(() => readerReplacement.invoked(event))).catch(error => notify(errorText(error), true)); });
  onHost('search.fieldAction.stopRequested', event => { afterBoot(() => readerReplacement.stop(event)).catch(error => notify(errorText(error), true)); });
  onHost('search.fieldAction.ended', event => readerReplacement.ended(event));
  onHost('plugin.boot', boot => { initialized ??= initialize(boot); startInitialization(); initialized.catch(error => { diagnostics.error('initialize.error', error); message(errorText(error), true); }); });
  if (host._booted) { initialized ??= initialize(); startInitialization(); initialized.catch(error => message(errorText(error), true)); }
} else message('יש לפתוח את התוסף מתוך אוצריא.');
window.addEventListener?.('error', event => { diagnostics.error('javascript.error', event.error); diagnostics.flush(); });
window.addEventListener?.('unhandledrejection', event => { diagnostics.error('promise.error', event.reason); diagnostics.flush(); });
document.addEventListener?.('visibilitychange', () => {
  if (document.visibilityState === 'hidden') diagnostics.flush();
  else if (renderDeferred) render();
});
