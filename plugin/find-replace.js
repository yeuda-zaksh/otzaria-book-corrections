import { loadBook } from './book.js';

const abortError = () => new DOMException('הפעולה בוטלה.', 'AbortError');
// Waits for a promise unless the signal aborts first.
function until(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError());
  let listener;
  return Promise.race([promise, new Promise((_, reject) => {
    listener = () => reject(abortError());
    signal.addEventListener('abort', listener, { once: true });
  })]).finally(() => signal.removeEventListener('abort', listener));
}

// Keep only one active session's source, in memory, and only while it is
// used: it is released when its session is no longer live, after an idle
// period, or when nobody waits for a load in progress any more. Every
// application still validates all source paragraphs in Otzaria; the cache
// never authorizes a write.
export function createReplacementBookLoader(call, { idleMs = 300000, schedule = setTimeout, cancel = clearTimeout } = {}) {
  let cached = null, idle = null;
  function clear() {
    if (idle !== null) { cancel(idle); idle = null; }
    if (cached && !cached.done) cached.controller.abort();
    cached = null;
  }
  function touch() {
    if (idle !== null) cancel(idle);
    idle = schedule(() => { idle = null; clear(); }, idleMs);
    idle?.unref?.(); // Never keeps a test process (Node) alive.
  }
  return {
    clear,
    get loaded() { return !!cached?.done; },
    /** Drops the source unless its session is still live. */
    retain(isLive) { if (cached && !isLive(cached.sessionId)) clear(); },
    async load(snapshot, onProgress, { signal } = {}) {
      if (!snapshot?.sessionId || !snapshot.bookUid || !snapshot.libraryVersion) {
        throw new Error('נדרש סשן עריכה פעיל ומזוהה כדי לטעון את הספר להחלפה.');
      }
      const key = JSON.stringify([snapshot.sessionId, snapshot.bookUid, snapshot.libraryVersion]);
      if (cached?.key !== key) {
        clear();
        const controller = new AbortController();
        const entry = { key, sessionId: snapshot.sessionId, controller, waiters: 0, done: false };
        entry.promise = loadBook(call, { bookId: snapshot.bookId, bookUid: snapshot.bookUid }, onProgress,
          { includeRaw: true, deferSourceValidation: true, lean: true, signal: controller.signal });
        entry.promise.then(() => { entry.done = true; }, () => { if (cached === entry) cached = null; });
        cached = entry;
      }
      const entry = cached;
      entry.waiters++;
      try { const book = await until(entry.promise, signal); touch(); return book; }
      finally {
        entry.waiters--;
        // The last consumer gave up before the book arrived: stop reading it.
        if (!entry.done && entry.waiters === 0 && signal?.aborted && cached === entry) clear();
      }
    }
  };
}
const replaceWordCharacter = /[\p{L}\p{N}\p{M}_]/u;
const replaceUnsupportedText = /[<>\r\n\u2028\u2029]|&(?:#[xX]?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/;
function replacementFailure(message, code = 'invalid_params') {
  throw Object.assign(new Error(message), { code: `error.${code}`, userMessage: message });
}
const tooManyChanges = () => replacementFailure('ההחלפה חורגת ממספר הפסקאות המותר בטיוטה. לא נעשה שינוי.', 'limit_exceeded');
function replacementWordAt(text, index) {
  if (index < 0 || index >= text.length) return false;
  if (/[\uDC00-\uDFFF]/.test(text[index]) && index > 0) index--;
  return replaceWordCharacter.test(String.fromCodePoint(text.codePointAt(index)));
}

// Hebrew points and cantillation marks. A query typed without them matches the
// same word whether or not the book is vocalized; a query with them is exact.
const nikudMark = /[֑-ׇֽֿׁׂׅׄ]/;
function withoutNikud(text) {
  let stripped = '';
  const map = [];
  for (let i = 0; i < text.length; i++) if (!nikudMark.test(text[i])) { stripped += text[i]; map.push(i); }
  return { stripped, map };
}

export function replaceLiteral(text, query, replacement, wholeWords = true, { maxLength = Infinity, ignoreNikud = true } = {}) {
  if (!query) replacementFailure('כתבו מילה או ביטוי לחיפוש.');
  const view = ignoreNikud && !nikudMark.test(query) && nikudMark.test(text) ? withoutNikud(text) : null;
  const haystack = view ? view.stripped : text;
  let from = 0, count = 0, skipped = 0, length = text.length;
  const pieces = [];
  for (let found = haystack.indexOf(query); found >= 0;) {
    let at = found, end = found + query.length;
    if (view) {
      at = view.map[found]; end = view.map[found + query.length - 1] + 1;
      // The marks of the last matched letter belong to the match.
      while (end < text.length && nikudMark.test(text[end])) end++;
    }
    const boundary = !wholeWords ||
      ((!replacementWordAt(text, at) || !replacementWordAt(text, at - 1)) &&
       (!replacementWordAt(text, end - 1) || !replacementWordAt(text, end)));
    if (boundary) {
      length += replacement.length - (end - at);
      if (length > maxLength) replacementFailure('נוסח ההחלפה יוצר פסקה ארוכה מהמותר. לא נעשה שינוי.', 'limit_exceeded');
      count++;
    }
    if (!boundary) skipped++;
    pieces.push(text.slice(from, at), boundary ? replacement : text.slice(at, end));
    from = end;
    found = view ? haystack.indexOf(query, found + query.length) : haystack.indexOf(query, from);
  }
  pieces.push(text.slice(from));
  return { text: pieces.join(''), count, skipped };
}

/** The plan, computed synchronously (small books and tests). */
export function planReplacements(book, snapshot, options) {
  const steps = planSteps(book, snapshot, options);
  for (;;) { const step = steps.next(); if (step.done) return step.value; }
}
/** The same plan in slices of about `sliceMs`, yielding to the page between
 * slices; an aborted signal stops it before the next slice. */
export async function planReplacementsAsync(book, snapshot, options, { signal, sliceMs = 8, now = () => Date.now(),
  pause = () => new Promise(resolve => setTimeout(resolve, 0)) } = {}) {
  const steps = planSteps(book, snapshot, options);
  let began = now();
  for (;;) {
    if (signal?.aborted) throw abortError();
    const step = steps.next();
    if (step.done) return step.value;
    if (now() - began >= sliceMs) { await pause(); began = now(); }
  }
}
export const planStats = { sectionsScanned: 0 };
// Yields after each block of sections. Stops as soon as the final plan is
// proven to exceed the paragraph limit: a scanned paragraph's change is
// final, while an unscanned paragraph may still revert an earlier change, so
// only scanned paragraphs count towards the early proof.
function* planSteps(book, snapshot, { query, replacement, wholeWords = true }) {
  if (typeof query !== 'string' || !query) replacementFailure('כתבו מילה או ביטוי לחיפוש.');
  if (typeof replacement !== 'string' || /[\r\n\u2028\u2029]/.test(query) || replaceUnsupportedText.test(replacement) ||
      [query, replacement].some(text => /[\uD800-\uDFFF]/u.test(text))) replacementFailure('אפשר להחליף טקסט פשוט בתוך פסקה, ללא תגיות או מעברי פסקה.');
  if (query === replacement) replacementFailure('הנוסח לחיפוש ולהחלפה זהה.');
  if (book.identity?.bookUid !== snapshot.bookUid) replacementFailure('הספר אינו תואם לסשן העריכה.', 'source_changed');
  if (!Array.isArray(book.rawLines) || book.rawLines.length !== book.sections.length) {
    replacementFailure('אי אפשר למפות בבטחה את פסקאות הספר הזה להחלפה גורפת. לא נעשה שינוי.', 'unsupported_context');
  }
  const current = new Map(snapshot.changes.map(change => [change.sectionIndex, { ...change }]));
  for (const change of current.values()) {
    if (book.rawLines[change.sectionIndex] !== change.originalSourceText || book.sections[change.sectionIndex]?.text !== change.originalText) {
      replacementFailure('מקור הספר השתנה. פתחו תצוגה מקדימה חדשה לפני החלפה.', 'source_changed');
    }
  }
  const previews = [];
  const limits = snapshot.capabilities ?? {};
  let occurrences = 0, skipped = 0, settled = 0;
  const maxChanges = limits.maxChanges ?? 500;
  for (const section of book.sections) {
    planStats.sectionsScanned++;
    if (section.index % 200 === 199) yield;
    const before = current.get(section.index)?.proposedText ?? section.text;
    const result = replaceLiteral(before, query, replacement, wholeWords, { maxLength: limits.maxTextLength ?? 20000 });
    skipped += result.skipped;
    if (!result.count || result.text === before) {
      if (current.has(section.index) && ++settled > maxChanges) tooManyChanges();
      continue;
    }
    occurrences += result.count;
    previews.push({ sectionIndex: section.index, originalText: before, proposedText: result.text,
      originalSourceText: book.rawLines[section.index], occurrences: result.count });
    if (result.text === section.text) current.delete(section.index);
    else {
      current.set(section.index, { sectionIndex: section.index, originalSourceText: book.rawLines[section.index],
        originalText: section.text, proposedText: result.text });
      if (++settled > maxChanges) tooManyChanges();
    }
  }
  const changes = [...current.values()].sort((a, b) => a.sectionIndex - b.sectionIndex);
  if (changes.length > maxChanges) tooManyChanges();
  let bytes = 0;
  for (const change of changes) {
    if (change.originalSourceText.length > (limits.maxTextLength ?? 20000) || change.proposedText.length > (limits.maxTextLength ?? 20000) ||
        !change.originalText || replaceUnsupportedText.test(change.originalText) || replaceUnsupportedText.test(change.proposedText) ||
        [change.originalSourceText, change.proposedText].some(text => /[\uD800-\uDFFF]/u.test(text))) {
      replacementFailure(`פסקה ${change.sectionIndex + 1} אינה נתמכת להחלפה או ארוכה מדי. לא נעשה שינוי.`, 'unsupported_context');
    }
    bytes += new TextEncoder().encode(JSON.stringify(change)).length;
  }
  if (bytes > (limits.maxChangesBytes ?? 1048576)) replacementFailure('ההחלפה חורגת מגודל הטיוטה המותר. לא נעשה שינוי.', 'limit_exceeded');
  return { sessionId: snapshot.sessionId, bookUid: snapshot.bookUid, bookId: snapshot.bookId,
    libraryVersion: snapshot.libraryVersion, revision: snapshot.revision, query, replacement, wholeWords, occurrences, skipped, previews, changes };
}
