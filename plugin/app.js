import { createRpcCall } from './rpc.js';
import { createCorrectionStore } from './correction-store.js';
import { createSessionController, codeOf } from './correction-sessions.js';
import { submitItem, deliveryLabel, legacyDeliveryLabel } from './correction-submit.js';
import { readLegacyDrafts, readLegacyHistory } from './legacy-drafts.js';
import { loadBook, sourceText } from './book.js';
import { mergeProposals } from './text-diff.js';
import { createReaderMarks, marksEnabled, MARK_SETTING_KEY } from './reader-marks.js';
import { appendFormattedDiff } from './book-format.js';
import { planReplacementsAsync, createReplacementBookLoader } from './find-replace.js';
import { createSendVisibility } from './send-visibility.js';
import { createDiagnostics } from './diagnostics.js';
import { createReaderReplacement } from './reader-replace.js';
import { queuedReports, refreshQueuedStatuses } from './queued-status.js';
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
let state = { books: new Map() }, legacy = { drafts: [], failures: [] }, legacyHistory = [], openTabs = [];
let busy = false, initializing = false, renderQueued = false, statusTimer, startInitialization, initialized, embedded = null;
// A reader click wakes a background instance (app.run_on_startup) without
// leaving the book; it has no visible page, so its messages go to Otzaria.
let background = false;
const mainScreens = ['work', 'history', 'settings'];
let currentScreen = 'work', lastMainScreen = 'work', reporterHasEmail = null;
const screenScroll = new Map();
const renderedGroups = new Map();
let buildingActions = null, legacySignature = '', legacyGeneration = 0,replaceOptions = '', renderedReplacePlan;
// Pending proposals are marked green in the reader (a setting, on by default).
const marks = createReaderMarks(call);
const sendVisibility = createSendVisibility(call);
const replacementBooks = createReplacementBookLoader(call);
let replacePlan = null, replaceNotice = '';
let marksOn = true, highlightGranted = true, refCheck = 0, queuedCheck = 0, queuedUnsupported = false;
// Queued reports: derived once per loaded state, one round at a time, rounds
// advance through the list, and a report not yet confirmed waits before it is
// asked about again.
let queuedFor = null, queuedList = [], queuedRound = null, queuedCursor = 0, queuedTimer = null;
const queuedBackoff = new Map();
// Views are built only when a page shows them; a background instance builds none.
let renderDeferred = false;
// A background instance with nothing to do ends itself (plugin.backgroundDone)
// instead of holding its WebView. It stays while a session of it is open,
// while any operation, reload or status round runs, and while it holds reader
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
  return !initializing && !busy && !operationsPending && !reloading && !queuedRound && !controller.busy && !controller.editing && marks.drawn.size === 0;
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
function showScreen(name, focus = false) {
  if (![...mainScreens, 'report', 'replace', 'logs'].includes(name)) return;
  diagnostics.record('ui.screen', { screen: name });
  screenScroll.set(currentScreen, el('panel').scrollTop ?? 0);
  if (name !== currentScreen) message();
  // The history is the heavy hidden screen: its cards are released when it is
  // left. The page count and scroll position (small) are kept, so reopening
  // rebuilds the same length and returns to the same place.
  if (currentScreen === 'history' && name !== 'history') releaseHistory();
  currentScreen = name;
  if (mainScreens.includes(name)) lastMainScreen = name;
  for (const screen of [...mainScreens, 'report', 'replace', 'logs']) el(`screen-${screen}`).hidden = screen !== name;
  for (const screen of mainScreens) {
    const tab = el(`nav-${screen}`);
    tab.setAttribute('aria-selected', String(screen === name));
    tab.tabIndex = screen === name || (!mainScreens.includes(name) && screen === lastMainScreen) ? 0 : -1;
  }
  render();
  el('panel').scrollTop = screenScroll.get(name) ?? 0;
  if (focus && mainScreens.includes(name)) el(`nav-${name}`).focus();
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
// A preview in progress is cancelled when its input changes or the screen is
// left: no further chunks are read and no stale result is shown.
let previewAbort = null;
function cancelPreview() { previewAbort?.abort(); previewAbort = null; }
function invalidateReplacement(notice = '') {
  cancelPreview(); replacePlan = null; replaceNotice = notice; renderReplace();
}
function openReplace(sessionId) {
  el('replace-session').value = sessionId;
  invalidateReplacement(); showScreen('replace'); el('replace-query').focus();
}
function renderReplace() {
  const select = el('replace-session'), selected = select.value;
  const active = [...controller.sessions.values()].filter(item => !item.ended);
  const optionsKey = JSON.stringify(active.map(item => [item.snapshot.sessionId, item.snapshot.bookId]));
  if (replaceOptions !== optionsKey) { select.replaceChildren(...active.map(item => {
    const option = node('option', '', item.snapshot.bookId); option.value = item.snapshot.sessionId; return option;
  })); replaceOptions = optionsKey; }
  select.value = active.some(item => item.snapshot.sessionId === selected) ? selected : active[0]?.snapshot.sessionId ?? '';
  if (replacePlan && (replacePlan.sessionId !== select.value || controller.sessions.get(select.value)?.snapshot.revision !== replacePlan.revision)) {
    replacePlan = null; replaceNotice = 'הנוסח בקורא השתנה. הציגו התאמות מחדש לפני החלפה.';
  }
  for (const id of ['replace-session', 'replace-query', 'replace-with', 'replace-whole-words']) el(id).disabled = busy || !active.length;
  el('replace-preview').disabled = busy || !active.length || !String(el('replace-query').value ?? '');
  el('replace-apply').disabled = busy || !replacePlan?.occurrences;
  el('replace-summary').textContent = replacePlan ? `${replacePlan.occurrences} התאמות ב־${replacePlan.previews.length} פסקאות בספר „${replacePlan.bookId}”.${replacePlan.skipped ? ` ${replacePlan.skipped} התאמות בתוך מילים ארוכות יותר לא יוחלפו (מילים שלמות בלבד).` : ''}` :
    replaceNotice || (active.length ? 'הציגו התאמות כדי לבדוק את הנוסח לפני ההחלפה.' : 'התחילו קודם עריכה של ספר בקורא כדי לחפש ולהחליף בו.');
  if (renderedReplacePlan !== replacePlan) {
    el('replace-results').replaceChildren(...(replacePlan?.previews ?? []).slice(0, 20).map(changeView));
    if (replacePlan?.previews.length > 20) el('replace-results').append(node('p', 'hint', 'מוצגות 20 הפסקאות הראשונות. ההחלפה תחול על כל ההתאמות שנספרו בספר.'));
    renderedReplacePlan = replacePlan;
  }
}
async function previewReplacement() {
  cancelPreview(); replacePlan = null; replaceNotice = '';
  const abort = previewAbort = new AbortController(), signal = abort.signal;
  const sessionId = el('replace-session').value, live = controller.sessions.get(sessionId);
  if (!live || live.ended) throw new Error('התחילו עריכה של הספר בקורא לפני חיפוש והחלפה.');
  const options = { query: String(el('replace-query').value ?? ''),
    replacement: String(el('replace-with').value ?? ''), wholeWords: el('replace-whole-words').checked };
  try {
    diagnostics.record('replacement.load.start');
    const began = Date.now();
    const book = await replacementBooks.load(live.snapshot, progress => {
      if (progress.phase === 'content' && !signal.aborted) message(`טוען את נוסח הספר לחיפוש… ${progress.loaded.toLocaleString('he-IL')} תווים`);
    }, { signal });
    diagnostics.record('replacement.load.ok', { durationMs: Date.now() - began, count: book.sections.length });
    const snapshot = await controller.inspect(sessionId);
    let plan;
    try { plan = await planReplacementsAsync(book, snapshot, options, { signal }); }
    catch (error) { if (error?.name !== 'AbortError') replacementBooks.clear(); throw error; }
    if (signal.aborted) throw new DOMException('הפעולה בוטלה.', 'AbortError');
    replacePlan = plan;
    message(replacePlan.occurrences ? 'התצוגה המקדימה מוכנה. בדקו אותה לפני החלפה.' : 'לא נמצאו התאמות לחיפוש בנוסח הנוכחי.');
  } catch (error) {
    if (error?.name !== 'AbortError') throw error;
    diagnostics.record('replacement.cancelled');
    message('הכנת התצוגה המקדימה בוטלה.', false, 4000);
  } finally { if (previewAbort === abort) previewAbort = null; }
}
async function applyReplacement() {
  const plan = replacePlan;
  if (!plan?.occurrences) throw new Error('הציגו התאמות לפני החלפה.');
  if (!await confirm('החלפת כל ההתאמות', `להחליף ${plan.occurrences} התאמות ב־${plan.previews.length} פסקאות בספר „${plan.bookId}”?\n\nחיפוש: ${plan.query.slice(0, 200)}\nהחלפה: ${plan.replacement ? plan.replacement.slice(0, 200) : '(מחיקה)'}\n\nההצעות יעודכנו בקורא; שליחתן לבדיקה נעשית בנפרד.${plan.skipped ? `

${plan.skipped} התאמות בתוך מילים ארוכות יותר (למשל עם תחילית) לא יוחלפו. כדי להחליף גם אותן, בטלו את „מילים שלמות בלבד”.` : ''}`)) return;
  replacePlan = null;
  let result;
  try { result = await controller.applyReplacements(plan); }
  catch (error) { replacementBooks.clear(); throw error; }
  replaceNotice = 'ההחלפה הוחלה. אפשר לבצע חיפוש נוסף בנוסח המעודכן.';
  message(result.saved ? `${plan.occurrences} החלפות הוחלו בקורא ונשמרו בתוסף. לא נשלחו דיווחים.` :
    `${plan.occurrences} החלפות הוחלו בקורא וממתינות לשמירת הטיוטה באוצריא. לא נשלחו דיווחים.`);
}
// One user operation at a time in this page; session operations are also
// serialized inside the controller.
let operations = Promise.resolve();
// `reload`: 'state' (default) re-reads the corrections, 'all' also the
// read-only drafts of earlier versions, 'none' nothing (views, logs, reports).
let operationsPending = 0;
function run(action, { reload: scope = 'state' } = {}) {
  operationsPending++;
  operations = operations.then(async () => {
    busy = true; render();
    const began = Date.now();
    diagnostics.record('operation.start', { name: action.name || 'anonymous' });
    try { await action(); diagnostics.record('operation.ok', { durationMs: Date.now() - began }); }
    catch (error) { diagnostics.error('operation.error', error); notify(errorText(error), true); }
    finally {
      if (scope !== 'none') await reload({ legacy: scope === 'all' }).catch(error => { diagnostics.error('reload.error', error); message(error.message, true); });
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
// Drafts of earlier versions are read-only here: they are re-read at boot, on
// resume, on an explicit refresh or after another instance changed something,
// never on every editing event. A background instance shows none of them.
let reloading = null, reloadAgain = false, reloadLegacy = false;
async function reload({ legacy: withLegacy = false } = {}) {
  if (withLegacy) reloadLegacy = true;
  if (reloading) { reloadAgain = true; return reloading; }
  reloading = (async () => {
    try {
      do {
        reloadAgain = false;
        state = await store.load();
        if (reloadLegacy && !background) {
          reloadLegacy = false;
          legacy = await readLegacyDrafts(call);
          legacyHistory = await readLegacyHistory(call).catch(() => []);
          legacySignature = `${++legacyGeneration}`;
        }
      } while (reloadAgain);
    } finally { reloading = null; }
    scheduleRender();
    sendVisibility.sync(state, controller.sessions, controller.activeElsewhere).catch(error => message(`לא ניתן לעדכן את סמל השליחה: ${error.message}`, true));
    syncMarks();
    scheduleQueued();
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
  if (highlightGranted) marks.sync(state, marksOn).catch(() => {});
}
async function setMarks(enabled) {
  await call('storage.set', { key: MARK_SETTING_KEY, value: enabled });
  marksOn = enabled;
  if (!enabled) await marks.clearAll();
  syncMarks();
  message(enabled ? 'התיקונים הממתינים יסומנו בירוק בספר.' : 'סימון התיקונים בספר כובה.', false, 5000);
}
// While the user reads, another instance may have changed the marks (sent,
// dismissed, setting): redraw then. One cheap check every few seconds.
async function checkMarks() {
  const now = Date.now();
  if (!highlightGranted || now - refCheck < 3000) return;
  refCheck = now;
  if (!await marks.outdated()) return;
  marksOn = await marksEnabled(call);
  if (!marksOn) await marks.clearAll();
  await reload({ legacy: true });
}
// A report Otzaria queued while offline is sent later by Otzaria's own queue,
// without telling the plugin: ask the host now and then and upgrade the label.
function queued() {
  if (queuedFor !== state) { queuedFor = state; queuedList = queuedReports(state); }
  return queuedList;
}
function refreshQueued() {
  if (queuedRound) return queuedRound;
  if (queuedUnsupported || Date.now() - queuedCheck < 30000 || !queued().length) return Promise.resolve();
  queuedCheck = Date.now();
  queuedRound = (async () => {
    const result = await refreshQueuedStatuses({ call, store, state, queue: queued(), cursor: queuedCursor, backoff: queuedBackoff });
    queuedCursor = result.cursor ?? 0;
    if (!result.supported) { queuedUnsupported = true; return; }
    if (!result.sent) return;
    await reload();
    message(result.sent === 1 ? 'דיווח שהמתין בתור של אוצריא נשלח.' : `${result.sent} דיווחים שהמתינו בתור של אוצריא נשלחו.`, false, 6000);
  })().finally(() => { queuedRound = null; scheduleQueued(); });
  return queuedRound;
}
// A visible page checks once a minute, and only while a report is queued.
function scheduleQueued() {
  const wanted = !!host && !background && !queuedUnsupported && queued().length > 0 && typeof setInterval === 'function';
  if (wanted && queuedTimer === null) queuedTimer = setInterval(() => {
    if (document.visibilityState !== 'hidden') afterBoot(refreshQueued).catch(error => diagnostics.error('queued.error', error));
  }, 60000);
  if (!wanted && queuedTimer !== null) { clearInterval(queuedTimer); queuedTimer = null; }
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
      if (!await confirm('שליחת תיקוני הספר', `לשלוח ${pending.length} הצעות תיקון מהספר? הדיווחים יישלחו עם כתובת המייל המוגדרת בדיווח השגיאות של אוצריא. הספר המקומי אינו משתנה.`)) return;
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
async function sendItems(bookUid, keys) {
  await ensureEmail();
  const live = liveFor(bookUid);
  if (live) {
    const saved = await controller.save(live.snapshot.sessionId);
    if (!saved.saved) throw new Error('שמירת התיקונים עדיין לא הושלמה. נסו שוב לאחר שמירת הטיוטה.');
  }
  let sent = 0, queued = 0, kept = 0, book = null, queue = [], at = 0;
  const unstructured = [];
  const wanted = new Set(keys);
  // One storage read per batch; re-read only after an ID conflict changed an item.
  const load = async () => {
    state = await store.load(); book = state.books.get(bookUid);
    queue = (book?.pending ?? []).filter(candidate => wanted.has(candidate.sectionIndex)); at = 0;
  };
  await load();
  if (!queue.length) {
    // Nothing to send: say so (everything may already be sent or dismissed).
    notify('אין תיקונים ממתינים לשליחה — כל התיקונים בספר כבר נשלחו, נשמרו בתור של אוצריא או נמחקו.');
    return;
  }
  for (;;) {
    const item = queue[at++];
    if (!item) break;
    const peers = samePeers(book, item);
    if (peers.length > 1 && peers[0] === item && !await confirm('כמה הצעות לאותה פסקה', `לפסקה ${item.sectionIndex + 1} יש ${peers.length} הצעות נפרדות. אם יישלחו בנפרד, אחרי שהאתר יחיל את הראשונה ייתכן שהאחרות יידחו כי נוסח הפסקה השתנה. מומלץ לאחד אותן קודם („איחוד לדיווח אחד”). לשלוח בנפרד בכל זאת?`)) {
      kept += peers.length; wanted.delete(item.sectionIndex);
      queue = queue.slice(at).filter(other => other.sectionIndex !== item.sectionIndex); at = 0; continue;
    }
    if (uncertain(item, bookUid) && !await confirm('תיקון שמצבו בקורא אינו ידוע', `העריכה שבה נוצר התיקון לפסקה ${item.sectionIndex + 1} הסתיימה בלי שהתוסף קיבל את מצבה הסופי. ייתכן שהתיקון בוטל בקורא. לשלוח אותו בכל זאת?`)) {
      kept++; wanted.delete(item.sectionIndex); continue;
    }
    let result = await submitItem({ call, store, book, item });
    if (result.status === 'needs_decision') {
      // No free-text fallback: a structured correction anchored to the source is the only kind sent.
      unstructured.push(item.sectionIndex + 1);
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
    if (result.status === 'sent') sent++; else if (result.status === 'queued') queued++; else kept++;
    if (!['sent', 'queued'].includes(result.status)) wanted.delete(item.sectionIndex);
  }
  const parts = [];
  if (sent) parts.push(`${sent} נשלחו דרך אוצריא`); if (queued) parts.push(`${queued} נשמרו בתור של אוצריא וטרם נשלחו לאתר`);
  if (kept) parts.push(`${kept} נשארו לטיפול`);
  if (unstructured.length) parts.push(`בפסקאות ${unstructured.join(', ')} אוצריא לא הצליחה להכין תיקון מובנה, ולכן לא נשלח דבר וההצעה נשמרה. זה עשוי לקרות בשינוי שחוצה תגיות עיצוב, בפסקה ארוכה מדי או בפיצול פסקה לשורות (ירידת שורה). ערכו את הפסקה בקורא בשינוי קטן יותר ונסו שוב`);
  if (parts.length) notify(parts.join('; ') + '.', kept > 0 && !sent && !queued);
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
async function mergeParagraph(bookUid, items) {
  const live = liveFor(bookUid);
  const merged = mergeProposals(items[0].originalText, items.map(item => item.proposedText));
  if (merged === null) throw new Error(`ההצעות לפסקה ${items[0].sectionIndex + 1} משנות את אותן מילים, ולכן אי אפשר לאחד אותן אוטומטית. ערכו את הפסקה בקורא ובחרו נוסח אחד.`);
  if (!live) {
    await store.saveMergedProposal(bookUid, items, merged);
    message('ההצעות אוחדו ונשמרו בתוסף. ההצעה המאוחדת ממתינה לשליחה.', false, 6000);
    return;
  }
  const { sectionIndex, originalSourceText, originalText } = items[0];
  await controller.restore(live.snapshot.sessionId, [{ sectionIndex, originalSourceText, originalText, proposedText: merged }]);
  // The originals stay listed until the merged wording is saved.
  const saved = await controller.save(live.snapshot.sessionId);
  message(saved.saved ? `ההצעות לפסקה ${sectionIndex + 1} אוחדו לנוסח אחד, מוצג בקורא ונשמר בתוסף.`
    : `ההצעות לפסקה ${sectionIndex + 1} אוחדו ומוצגות בקורא. ההצעות הנפרדות יוחלפו אחרי שהשמירה תושלם.`, !saved.saved, 6000);
}
async function restoreConflict(bookUid, conflict) {
  const live = liveFor(bookUid);
  if (!live) throw new Error('כדי להחזיר את התיקון, התחילו קודם עריכה של הספר בקורא.');
  await controller.restore(live.snapshot.sessionId, [conflict]);
  // The conflict stays visible until a saved version contains the restored
  // proposal; a host write failure or crash leaves it actionable.
  const saved = await controller.save(live.snapshot.sessionId);
  message(saved.saved ? `התיקון לפסקה ${conflict.sectionIndex + 1} הוחזר לקורא ונשמר בתוסף.`
    : `התיקון לפסקה ${conflict.sectionIndex + 1} הוחזר לקורא. ההתנגשות תוסר מהרשימה רק אחרי שהשמירה תושלם.`, !saved.saved, 6000);
}
async function migrateLegacy(draft) {
  const bookUid = draft.bookUid, live = bookUid ? liveFor(bookUid) : null;
  if (!live) throw new Error('כדי להעביר את הטיוטה, התחילו קודם עריכה של הספר בקורא.');
  const resolved = state.books.get(bookUid)?.resolutions ?? new Map();
  const items = draft.mapped.filter(change => !resolved.has(change.key));
  if (!items.length) return;
  message('בודק את המקור הנוכחי של הספר…');
  const book = await loadBook(call, { bookId: draft.bookId, bookUid }, undefined, { includeRaw: true });
  if (!book.rawLines) throw new Error('לא ניתן למפות את המקור הגולמי של הספר במדויק. הטיוטה נשמרה כפי שהיא.');
  const ready = [], changed = [];
  for (const change of items) {
    const raw = book.rawLines[change.sectionIndex];
    if (typeof raw === 'string' && sourceText(raw) === change.originalText) ready.push({ ...change, originalSourceText: raw });
    else changed.push(change.sectionIndex + 1);
  }
  let durable = 0;
  if (ready.length) {
    await controller.restore(live.snapshot.sessionId, ready);
    // Marked migrated only once a saved version contains the change; until
    // then the 0.2.2 item stays listed (and its legacy keys are never touched).
    await controller.save(live.snapshot.sessionId);
    const changes = (await store.load()).books.get(bookUid)?.durableChanges ?? [];
    for (const change of ready) {
      if (!legacyCovered(change, changes)) continue;
      await store.resolve(bookUid, change.key, 'migrated'); durable++;
    }
  }
  if (durable < ready.length) message(`${ready.length} תיקונים הועברו לקורא; ${ready.length - durable} יסומנו כמועברים רק אחרי שהשמירה תושלם.`, true, 8000);
  else message(`${ready.length} תיקונים הועברו לקורא.${changed.length ? ` בפסקאות ${changed.join(', ')} המקור השתנה; הן נשארות בטיוטה הקודמת להחלטתכם.` : ''}`, changed.length > 0, 8000);
}
// A 0.2.2 change is covered once a saved version contains the same paragraph,
// source and wording. Indexed once per list of saved changes.
const legacyId = change => `${change.sectionIndex}\u0000${change.originalText}\u0000${change.proposedText}`;
const coveredIndexes = new WeakMap();
function legacyCovered(change, savedChanges) {
  let index = coveredIndexes.get(savedChanges);
  if (!index) { index = new Set(savedChanges.map(legacyId)); coveredIndexes.set(savedChanges, index); }
  return index.has(legacyId(change));
}
async function sendLegacyReport(draft, report) {
  await ensureEmail();
  const bookUid = draft.bookUid ?? `legacy:${draft.bookId}`;
  // Free-text reports are no longer sent (Otzaria removed them, issue 7003).
  if (report.submission.forceFreeText) throw new Error('הדיווח הזה הוכן בגרסה הקודמת כדיווח חופשי, ודיווח חופשי אינו נשלח עוד. העבירו את התיקון לקורא ותקנו אותו שם, או סמנו אותו כטופל.');
  const { allowQueue, forceFreeText, ...submission } = report.submission;
  const params = { ...submission, allowQueue: true, requireTextCorrection: true };
  await store.recordSubmission(bookUid, report.key, report.reportId, 'attempt');
  let result;
  try { result = await call('feedback.submitBookCorrection', params); }
  catch (error) {
    if (codeOf(error) === 'report_id_conflict') throw new Error('דיווח עם אותו מזהה ותוכן שונה כבר קיים — ייתכן שהגרסה הקודמת כבר שלחה אותו לאתר. בדקו וסמנו כטופל במקום לשלוח שוב.');
    if (codeOf(error) === 'text_correction_unavailable') throw new Error('אי אפשר לשלוח את הדיווח הזה כתיקון מובנה. העבירו את התיקון לקורא ותקנו אותו שם, או סמנו אותו כטופל.');
    throw error;
  }
  const record = { reportId: result.reportId ?? report.reportId, reportKind: result.reportKind, correctionSupported: result.correctionSupported ?? null, status: result.status, duplicate: result.duplicate === true };
  await store.recordSubmission(bookUid, report.key, record.reportId, result.status, { result: record });
  await store.resolve(bookUid, report.key, result.status, { result: record, title: draft.title,
    ...(Number.isInteger(report.sectionIndex) ? { sectionIndex: report.sectionIndex } : {}), originalText: report.original, proposedText: report.proposed });
  message(deliveryLabel(record), false, 6000);
}

function renderLive() {
  const cards = [];
  for (const item of controller.sessions.values()) {
    if (item.ended && item.saved) continue;
    const snapshot = item.snapshot, card = node('article', 'card');
    card.append(node('h3', '', snapshot.bookId));
    const draft = snapshot.draft ?? {};
    const saved = item.ended ? (item.saved ? 'נקלט בתוסף' : item.error ? `לא נקלט בתוסף: ${item.error}` : 'ממתין לשמירה באוצריא') :
      draft.error ? `שמירת הטיוטה באוצריא נכשלה: ${draft.error}` : draft.persisted ? 'הטיוטה נשמרה באוצריא' : 'שומר טיוטה…';
    card.append(node('p', '', `${item.ended ? endReasons[item.reason] ?? 'העריכה הסתיימה' : 'בעריכה בקורא'} · ${snapshot.changes.length} פסקאות מתוקנות · ${saved}`));
    if (!item.ended) {
      const actions = node('div', 'actions');
      actions.append(button('חזרה לקורא', () => activateTab(snapshot.tabId), { key: `go:${snapshot.sessionId}`, ghost: false }),
        button('חיפוש והחלפה', () => openReplace(snapshot.sessionId), { key: `replace:${snapshot.sessionId}`, local: true }),
        button('שמירה ושליחה', () => sendItems(snapshot.bookUid, snapshot.changes.map(change => change.sectionIndex)),
          { key: `send-live:${snapshot.sessionId}`, disabled: !snapshot.changes.length }),
        button('סיום עריכה', async () => { await controller.end(snapshot.sessionId); message('העריכה הסתיימה והתיקונים נקלטו בתוסף.', false, 5000); }, { key: `end:${snapshot.sessionId}` }));
      card.append(actions);
    }
    cards.push(card);
  }
  for (const meta of controller.activeElsewhere.values()) {
    const card = node('article', 'card'); card.append(node('h3', '', meta.bookId), node('p', '', 'בעריכה בלשונית או בחלון אחר. התיקונים ייקלטו בסיום העריכה שם.'));
    cards.push(card);
  }
  el('live-list').replaceChildren(...cards);
  const editing = new Set([...controller.sessions.values()].filter(item => !item.ended).map(item => item.snapshot.tabId));
  const rows = openTabs.filter(tab => tab.type === 'text' && !editing.has(tab.tabId)).map(tab => {
    const row = node('div', 'row'); row.append(node('span', 'grow', `${tab.book ?? tab.bookId}${tab.currentRef ? ` — ${tab.currentRef}` : ''}`),
      button('עריכה בקורא', () => beginFor(tab.tabId), { key: `begin:${tab.tabId}`, describe: `עריכת ${tab.book ?? tab.bookId} בקורא` }));
    return row;
  });
  el('tab-list').replaceChildren(...rows);
  el('tab-list').hidden = !rows.length && cards.length > 0;
  if (!rows.length && !cards.length) el('tab-list').append(node('p', '', 'פתחו ספר טקסט באוצריא כדי להתחיל לתקן.'),
    node('p', 'hint', 'אפשר להתחיל גם מתוך הספר: לחיצה ימנית ← תיקון הספר בקורא. לשליחה בלי לפתוח את התוסף: שליחת תיקוני הספר בסרגל הקורא.'));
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
// Deferred diffs (long lists) are computed in slices of about 8 ms, so many
// medium paragraphs never make one long task. A job whose list was rebuilt
// is dropped.
const diffJobs = [];
let diffTimer = null;
function runDiffJobs() {
  diffTimer = null;
  const began = Date.now();
  while (diffJobs.length && Date.now() - began < 8) {
    const job = diffJobs.shift();
    if (job.group.stale) continue;
    appendFormattedDiff(job.box, job.before, job.after, job.raw);
    settleScroll(job.box);
  }
  if (diffJobs.length) diffTimer = setTimeout(runDiffJobs, 0);
}
function diffView(before, after, raw, group = null) {
  const box = node('div', 'diff');
  if (group) {
    diffJobs.push({ box, before: before ?? '', after: after ?? '', raw, group });
    diffTimer ??= setTimeout(runDiffJobs, 0);
    return box;
  }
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
// A book card depends on the book's content (its version), on the live
// session of that book and on which sessions are live or open elsewhere
// (the "uncertain" note). Another book, a new tab or a revision of another
// book reuses the card and its DOM: focus, selection and scroll stay put.
const bookCards = new Map(); // bookUid -> { signature, card, actions }
function bookCardSignature(book, live, liveSessions) {
  const sections = live ? live.snapshot.changes.map(change => change.sectionIndex).join(',') : '';
  return `${state.bookVersions?.get(book.bookUid) ?? state.fingerprint}|${live?.snapshot.sessionId ?? ''}:${sections}|${liveSessions}`;
}
function renderBooks() {
  const cards = [];
  let pendingCount = 0, conflictCount = 0;
  const liveSessions = JSON.stringify([[...controller.sessions.values()].filter(item => !item.ended).map(item => item.snapshot.sessionId).sort(),
    [...controller.activeElsewhere.values()].map(meta => meta.bookUid).sort()]);
  const seen = new Set();
  for (const book of state.books.values()) {
    pendingCount += book.pending.length;
    conflictCount += book.conflicts.length;
    if (!book.pending.length && !book.conflicts.length) continue;
    const live = liveFor(book.bookUid), signature = bookCardSignature(book, live, liveSessions);
    seen.add(book.bookUid);
    let cached = bookCards.get(book.bookUid);
    if (cached?.signature !== signature) {
      const actions = [], previous = buildingActions;
      buildingActions = actions;
      try { cached = { signature, card: bookCard(book, live), actions }; } finally { buildingActions = previous; }
      bookCards.set(book.bookUid, cached);
    }
    buildingActions?.push(...cached.actions);
    cards.push(cached.card);
  }
  for (const uid of [...bookCards.keys()]) if (!seen.has(uid)) bookCards.delete(uid);
  if (!cards.length) cards.push(node('p', 'hint', 'אין תיקונים שממתינים לשליחה.'));
  el('pending-count').textContent = [pendingCount ? `${pendingCount} ממתינים` : '', conflictCount ? `${conflictCount} דורשים החלטה` : ''].filter(Boolean).join(' · ');
  const list = el('book-list');
  // Only a changed list is replaced; reused cards keep their place in the DOM.
  if (list.children.length !== cards.length || cards.some((card, index) => list.children[index] !== card)) list.replaceChildren(...cards);
}
function bookCard(book, live) {
  {
    const card = node('article', 'card');
    card.append(node('h3', '', book.bookId ?? book.bookUid));
    if (book.pending.length) {
      const header = node('div', 'row');
      header.append(node('span', 'grow', `${book.pending.length} תיקונים ממתינים לשליחה`),
        button('שלח הכל', () => sendItems(book.bookUid, book.pending.map(item => item.sectionIndex)), { ghost: false, key: `send:${book.bookUid}`, describe: `שליחת ${book.pending.length} התיקונים של ${book.bookId ?? book.bookUid}` }));
      if (live) {
        // One proposal per paragraph can be shown in the reader at a time.
        const shown = new Set(live.snapshot.changes.map(change => change.sectionIndex));
        const hidden = book.pending.filter(item => !shown.has(item.sectionIndex) && (shown.add(item.sectionIndex), true));
        if (hidden.length) header.append(button('הצג בקורא', () => controller.restore(live.snapshot.sessionId, hidden), { key: `show:${book.bookUid}` }));
      }
      card.append(header);
      for (const item of book.pending) {
        const view = changeView(item), actions = node('div', 'actions');
        const peers = samePeers(book, item);
        if (peers.length > 1 && peers[0] === item) {
          const note = node('div', 'row');
          note.append(node('span', 'grow reason', `לפסקה זו יש ${peers.length} הצעות נפרדות. מומלץ לאחד אותן לדיווח אחד.`),
            button('איחוד לדיווח אחד', () => mergeParagraph(book.bookUid, peers), { key: `merge:${item.key}`,
              describe: `איחוד ${peers.length} ההצעות לפסקה ${item.sectionIndex + 1} לנוסח אחד` }));
          view.append(note);
        }
        if (uncertain(item, book.bookUid)) view.append(node('p', 'reason', 'העריכה הסתיימה בלי שהתוסף קיבל את מצבה הסופי; ייתכן שהתיקון בוטל בקורא. לפני שליחה תתבקשו לאשר.'));
        if (item.idConflict) view.append(node('p', 'reason', 'מזהה הדיווח כבר שייך לתוכן אחר. שליחה תבקש את אישורכם ליצירת מזהה חדש.'));
        if (item.submission?.status === 'attempt') view.append(node('p', 'hint', 'שליחה קודמת לא הסתיימה בוודאות; שליחה חוזרת תשתמש באותו מזהה ולא תיצור כפילות.'));
        actions.append(button('שלח', () => sendItems(book.bookUid, [item.sectionIndex]), { key: `send:${item.key}` }),
          button('מחק הצעה', async () => { if (await confirm('מחיקת הצעה', `למחוק את ההצעה לפסקה ${item.sectionIndex + 1}? היא לא תישלח.`)) await store.resolve(book.bookUid, item.key, 'dismissed'); }, { key: `dismiss:${item.key}` }));
        view.append(actions); card.append(view);
      }
    }
    if (book.conflicts.length) {
      card.append(node('h4', '', 'התנגשויות — דורשות החלטה'));
      for (const conflict of book.conflicts) {
        const view = changeView(conflict), actions = node('div', 'actions');
        view.classList.add('conflict');
        view.insertBefore(node('p', 'reason', reasons[conflict.reason] ?? conflict.reason), view.children[1]);
        if (live && conflict.reason !== 'not_found' && conflict.reason !== 'invalid') {
          actions.append(button('החזר לקורא', () => restoreConflict(book.bookUid, conflict), { key: `restore:${conflict.key}`, describe: `החזרת התיקון לפסקה ${conflict.sectionIndex + 1} לקורא, אם המקור תואם` }));
        }
        actions.append(button('סמן כטופל', async () => { if (await confirm('סימון התנגשות כטופלה', 'התיקון לא יוחזר ולא יישלח. להמשיך?')) await store.resolve(book.bookUid, conflict.key, 'dismissed'); }, { key: `drop:${conflict.key}` }));
        view.append(actions); card.append(view);
      }
    }
    return card;
  }
}
function renderLegacy() {
  const cards = [];
  for (const draft of legacy.drafts) {
    const bookUid = draft.bookUid ?? `legacy:${draft.bookId}`, resolved = state.books.get(bookUid)?.resolutions ?? new Map();
    const card = node('article', 'card'); card.append(node('h3', '', draft.title));
    const durable = state.books.get(bookUid)?.durableChanges ?? [];
    const mapped = draft.mapped.filter(change => !resolved.has(change.key) && !legacyCovered(change, durable));
    if (mapped.length) {
      const row = node('div', 'row'); row.append(node('span', 'grow', `${mapped.length} תיקונים שאפשר להעביר לקורא`),
        button('העבר לקורא', () => migrateLegacy(draft), { key: `migrate:${draft.id}`, disabled: !draft.bookUid || !liveFor(draft.bookUid), describe: 'העברה לעריכה הפעילה של הספר בקורא' }));
      card.append(row);
      if (!draft.bookUid || !liveFor(draft.bookUid)) card.append(node('p', 'hint', 'כדי להעביר, התחילו קודם עריכה של הספר בקורא.'));
      for (const change of mapped) card.append(changeView(change));
    }
    for (const change of draft.unmappable.filter(change => !resolved.has(change.key))) {
      const view = node('div', 'change conflict');
      view.append(node('strong', '', change.sectionIndex != null ? `פסקה ${change.sectionIndex + 1}` : 'שינוי'), node('p', 'reason', `לא ניתן להעביר: ${reasons[change.reason] ?? change.reason}`),
        diffView(change.original ?? change.originalText, change.proposed ?? change.proposedText));
      const actions = node('div', 'actions');
      actions.append(button('סמן כטופל', async () => { if (await confirm('סימון כטופל', 'השינוי יוסתר מהרשימה. הטיוטה הקודמת עצמה אינה נמחקת. להמשיך?')) await store.resolve(bookUid, change.key, 'dismissed'); }, { key: `legacy-drop:${change.key}` }));
      view.append(actions); card.append(view);
    }
    for (const report of draft.queue) {
      const record = resolved.get(report.key)?.[0];
      const view = node('div', 'change');
      view.append(node('strong', '', `דיווח ${report.reportId ?? ''}${report.sectionIndex != null ? ` · פסקה ${report.sectionIndex + 1}` : ''}`),
        diffView(report.original, report.proposed));
      if (report.sent) view.append(node('p', 'hint', legacyDeliveryLabel(report)));
      else if (record) view.append(node('p', 'hint', record.status === 'dismissed' ? 'סומן כטופל' : deliveryLabel(record.result) ?? record.status));
      else {
        const actions = node('div', 'actions');
        if (report.submission) actions.append(button('שלח', () => sendLegacyReport(draft, report), { key: `legacy-send:${report.key}` }));
        else view.append(node('p', 'hint', 'דיווח מגרסה ישנה מאוד שאינו כולל את פרטי המקור הנדרשים לשליחה דרך אוצריא.'));
        actions.append(button('סמן כטופל', async () => { if (await confirm('סימון כטופל', 'הדיווח לא יישלח. הטיוטה הקודמת אינה נמחקת. להמשיך?')) await store.resolve(bookUid, report.key, 'dismissed'); }, { key: `legacy-report-drop:${report.key}` }));
        view.append(actions);
      }
      card.append(view);
    }
    if (card.children.length > 1) cards.push(card);
  }
  for (const failure of legacy.failures) cards.push(node('p', 'hint error', `לא ניתן לקרוא טיוטה קודמת (${failure.key}). הנתונים לא שונו.`));
  el('legacy-area').hidden = !cards.length;
  el('legacy-list').replaceChildren(...cards);
}
// The history can grow without bound: its cards are built a page at a time,
// the next page when the list's end comes near while scrolling, so the number
// of cards follows what was viewed and not the whole history.
const HISTORY_PAGE = 40;
let historyEntries = [], historyShown = 0, historyGroup = { stale: false };
function historyCard(entry) {
  const row = node('article', 'card');
  if (entry.legacy) {
    const item = entry.legacy;
    row.append(node('h3', '', `${item.title} — ${item.location ?? ''}`), node('p', 'after', item.submission?.proposed || '(מחיקה)'),
      node('p', 'hint', `נשלח בגרסה הקודמת · ${new Date(item.sentAt).toLocaleDateString('he-IL')} · ${item.id}`));
    return row;
  }
  const { item, book } = entry, record = item.record;
  let body;
  if (item.cold) {
    // The texts of a sent report stay in storage until its card is shown.
    const group = historyGroup;
    body = node(record.textual ? 'div' : 'p', record.textual ? 'diff' : 'after');
    store.historyDetail(record).then(detail => {
      if (group.stale) return;
      if (record.textual) { diffJobs.push({ box: body, before: detail.originalText ?? '', after: detail.proposedText ?? '', raw: detail.originalSourceText, group }); diffTimer ??= setTimeout(runDiffJobs, 0); }
      else body.textContent = detail.proposedText || '(מחיקה)';
    }, () => { if (!group.stale) body.textContent = 'לא ניתן לקרוא כעת את נוסח הדיווח.'; });
  } else body = typeof item.originalText === 'string' ? diffView(item.originalText, item.proposedText, item.originalSourceText, historyGroup) : node('p', 'after', item.proposedText || '(מחיקה)');
  row.append(node('h3', '', `${item.title ?? book.bookId ?? book.bookUid}${Number.isInteger(item.sectionIndex) ? ` — פסקה ${item.sectionIndex + 1}` : ''}`), body,
    node('p', 'hint', `${deliveryLabel(record.result) ?? record.status} · ${new Date(record.at).toLocaleDateString('he-IL')} · ${record.result?.reportId ?? ''}`));
  return row;
}
function renderHistory() {
  historyGroup.stale = true; historyGroup = { stale: false };
  // Built from resolution records, which compaction never removes.
  historyEntries = [];
  for (const book of state.books.values()) for (const item of book.history) historyEntries.push({ item, book });
  for (const item of legacyHistory) historyEntries.push({ legacy: item });
  el('history-count').textContent = historyEntries.length ? String(historyEntries.length) : '';
  historyShown = Math.min(historyEntries.length, Math.max(HISTORY_PAGE, historyShown));
  const rows = historyEntries.slice(0, historyShown).map(historyCard);
  if (!rows.length) rows.push(node('p', 'hint', 'אין עדיין תיקונים שנשלחו.'));
  el('history-list').replaceChildren(...rows);
  queueMicrotask(extendHistory);
}
function releaseHistory() {
  historyGroup.stale = true;
  historyEntries = [];
  el('history-list').replaceChildren();
  renderedGroups.delete('history');
}
// One page per call: each scroll near the end (or a list too short to
// scroll) adds the next page.
function extendHistory() {
  const panel = el('panel');
  if (currentScreen !== 'history' || historyShown >= historyEntries.length ||
      panel.scrollHeight - panel.scrollTop - panel.clientHeight > 1200) return;
  const next = historyEntries.slice(historyShown, historyShown + HISTORY_PAGE);
  historyShown += next.length;
  el('history-list').append(...next.map(historyCard));
  // A page that still leaves the list unscrollable is followed by the next.
  if (panel.scrollHeight - panel.clientHeight <= 0) queueMicrotask(extendHistory);
}
function renderSettings() {
  el('marks-toggle').checked = marksOn;
  el('marks-toggle').disabled = busy || !highlightGranted;
  el('marks-permission').hidden = highlightGranted;
}
function renderGroup(name, signature, action) {
  let cached = renderedGroups.get(name);
  if (cached?.signature !== signature) {
    const actions = [], previous = buildingActions;
    buildingActions = actions;
    try { action(); } finally { buildingActions = previous; }
    cached = { signature, actions }; renderedGroups.set(name, cached);
  }
}
function renderControls() {
  for (const cached of renderedGroups.values()) {
    for (const { item, disabled } of cached.actions) item.disabled = disabled || busy;
  }
  renderSettings(); renderReport(); renderReplace();
  el('refresh').disabled = busy;
}
function render() {
  if (background) return;
  if (document.visibilityState === 'hidden') { renderDeferred = true; return; }
  renderDeferred = false;
  const focused = document.activeElement?.dataset?.focusKey;
  const shown = mainScreens.includes(currentScreen) ? currentScreen : lastMainScreen;
  const liveKey = JSON.stringify([[...controller.sessions.values()].map(item => [item.ended, item.saved, item.reason, item.error,
    item.snapshot.sessionId, item.snapshot.revision, item.snapshot.draft?.version, item.snapshot.draft?.persisted,
    item.snapshot.draft?.displaced, item.snapshot.draft?.error, item.snapshot.changes.length]),
    [...controller.activeElsewhere.values()], openTabs]);
  // Book cards depend on live sessions' shown paragraphs, not on tabs,
  // revisions or draft flags; legacy cards only on which books are live.
  const active = [...controller.sessions.values()].filter(item => !item.ended);
  const booksKey = JSON.stringify([active.map(item => [item.snapshot.sessionId, item.snapshot.bookUid, item.snapshot.changes.map(change => change.sectionIndex)]),
    [...controller.activeElsewhere.values()].map(meta => meta.bookUid)]);
  const liveBooks = active.map(item => item.snapshot.bookUid).sort().join('\n');
  // Hidden screens keep their old signature and are rebuilt when opened.
  if (shown === 'work') {
    renderGroup('live', liveKey, renderLive);
    renderGroup('books', `${state.fingerprint ?? ''}:${booksKey}`, renderBooks);
    renderGroup('legacy', `${state.fingerprint ?? ''}:${liveBooks}:${legacySignature}`, renderLegacy);
  }
  if (shown === 'history') renderGroup('history', `${state.historyFingerprint ?? ''}:${legacySignature}`, renderHistory);
  renderControls();
  if (focused) (document.querySelector(`[data-focus-key="${CSS.escape(focused)}"]`) ?? el('refresh')).focus({ preventScroll: true });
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
  marksOn = await marksEnabled(call);
  if (Array.isArray(permissions) && !permissions.includes('reader.local_edit')) {
    message('כדי לערוך בקורא יש לאשר לתוסף את ההרשאה „עריכה מקומית בקורא” בניהול התוספים.', true);
  } else if (Array.isArray(permissions) && !background && !permissions.includes('app.run_on_startup')) {
    message('כדי ש„תיקון הספר בקורא” יפתח את העריכה בלי לעבור לדף התוסף, אשרו לתוסף בניהול התוספים את ההרשאה להפעלה ברקע.');
  }
  const recover = () => controller.recoverOrphans().catch(error => { message(errorText(error), true); return null; });
  let report = null;
  if (background) { report = await recover(); markEditable(); }
  await reload({ legacy: true });
  refreshQueued().catch(error => diagnostics.error('queued.error', error));
  await refreshTabs();
  if (!background) report = await recover();
  if (report?.saved) message(`נקלטו ${report.saved} טיוטות שנשמרו באוצריא מעריכה קודמת.`, false, 6000);
  if (report?.failed.length) message(`לא ניתן היה לקלוט ${report.failed.length} טיוטות; הן נשארו באוצריא וייקלטו בפעם הבאה.`, true);
  else if (!report?.saved && el('status').textContent === 'טוען…') message();
}
// Read the choice now: run() renders first, which resets the box to the stored value.
el('panel').addEventListener('scroll', () => { if (currentScreen === 'history') extendHistory(); }, { passive: true });
el('marks-toggle').addEventListener('change', event => { const enabled = event.target.checked; run(() => setMarks(enabled)); });
for (const [index, screen] of mainScreens.entries()) {
  el(`nav-${screen}`).addEventListener('click', () => showScreen(screen));
  el(`nav-${screen}`).addEventListener('keydown', event => {
    let next;
    if (event.key === 'ArrowLeft') next = (index + 1) % mainScreens.length;
    if (event.key === 'ArrowRight') next = (index + mainScreens.length - 1) % mainScreens.length;
    if (event.key === 'Home') next = 0;
    if (event.key === 'End') next = mainScreens.length - 1;
    if (next !== undefined) { event.preventDefault(); showScreen(mainScreens[next], true); }
  });
}
el('nav-report').addEventListener('click', () => {
  showScreen('report');
  if (el('report-details').disabled) afterBoot(() => operations).then(() => { if (currentScreen === 'report') el('report-details').focus(); }).catch(() => {});
  else el('report-details').focus();
});
el('report-back').addEventListener('click', () => showScreen(lastMainScreen, true));
el('report-details').addEventListener('input', () => { if (currentScreen === 'report') message(); renderReport(); });
el('report-send').addEventListener('click', () => { afterBoot(() => run(reportToDeveloper, { reload: 'none' })).catch(error => notify(errorText(error), true)); });
el('report-logs').addEventListener('click', () => afterBoot(() => run(async () => {
  const files = await diagnostics.files();
  el('log-file').replaceChildren();
  const all = node('option', '', 'כל הלוגים הזמינים'); all.value = ''; el('log-file').append(all);
  for (const file of files) { const option = node('option', '', file.path); option.value = file.path; el('log-file').append(option); }
  el('log-file').value = '';
  el('log-folder-status').textContent = files.length ? `${files.length} קובצי לוג זמינים בתיקייה.` : 'קובצי הלוג אינם זמינים כרגע. מוצג עותק האבחון השמור בתוסף.';
  el('log-content').value = await diagnostics.exportText();
  showScreen('logs'); el('log-content').focus();
}, { reload: 'none' })).catch(error => notify(errorText(error), true)));
el('log-file').addEventListener('change', () => afterBoot(() => run(async () => {
  el('log-content').value = el('log-file').value ? await diagnostics.readFile(el('log-file').value) : await diagnostics.exportText();
}, { reload: 'none' })).catch(error => notify(errorText(error), true)));
el('logs-back').addEventListener('click', () => { showScreen('report'); el('report-logs').focus(); });
for (const id of ['replace-query', 'replace-with']) el(id).addEventListener('input', () => invalidateReplacement());
for (const id of ['replace-session', 'replace-whole-words']) el(id).addEventListener('change', () => invalidateReplacement());
el('replace-preview').addEventListener('click', () => { afterBoot(() => run(previewReplacement)).catch(error => notify(errorText(error), true)); });
el('replace-apply').addEventListener('click', () => { afterBoot(() => run(applyReplacement)).catch(error => notify(errorText(error), true)); });
el('replace-back').addEventListener('click', () => { cancelPreview(); showScreen('work', true); });
el('refresh').addEventListener('click', () => { afterBoot(() => run(async () => { await refreshTabs(); await controller.recoverOrphans(); }, { reload: 'all' })).catch(error => notify(errorText(error), true)); });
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
  onHost('reader.current_ref_changed', () => { afterBoot(checkMarks).catch(error => diagnostics.error('marks.error', error)); afterBoot(refreshQueued).catch(error => diagnostics.error('queued.error', error)); });
  onHost('plugin.resumed', () => { afterBoot(() => run(refreshTabs, { reload: 'all' })).catch(error => diagnostics.error('resume.error', error)); afterBoot(refreshQueued).catch(error => diagnostics.error('queued.error', error)); });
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
  else {
    if (renderDeferred) render();
    if (host) afterBoot(refreshQueued).catch(error => diagnostics.error('queued.error', error));
  }
});
window.addEventListener?.('focus', () => { if (host) afterBoot(refreshQueued).catch(error => diagnostics.error('queued.error', error)); });
