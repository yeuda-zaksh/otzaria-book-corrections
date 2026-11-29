export const MAX_BOOK_BYTES = 10 * 1024 * 1024;
const CHUNK_SIZE = 5000;
const breakingTags = /<\/?(?:address|article|aside|blockquote|br|caption|center|dd|div|dl|dt|figcaption|figure|footer|h[1-6]|header|hr|li|main|nav|ol|p|pre|section|table|tbody|td|tfoot|th|thead|tr|ul)(?:[^>a-zA-Z0-9][^>]*)?>/gi;
const entityPattern = /&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g;
const namedEntities = new Set(['amp', 'lt', 'gt', 'quot', 'apos', 'hellip', 'ndash', 'mdash', 'laquo', 'raquo', 'middot']);
const spaces = new Set(['nbsp', 'thinsp', 'ensp', 'emsp']);
const decoded = new Map();

// Match Otzaria's stripHtmlIfNeeded, not generic HTML textContent: block tags
// become spaces, inline tags disappear, and unknown named entities disappear.
// DOMParser receives only whitelisted entity tokens, never book HTML or URLs.
export function sourceText(raw) {
  return raw.replace(breakingTags, ' ').replace(/<[^>]*>/g, '').replace(entityPattern, (_, token) => {
    if (token.startsWith('#')) {
      const hex = token[1] === 'x' || token[1] === 'X';
      const digits = token.slice(hex ? 2 : 1);
      if (!(hex ? /^[0-9a-f]+$/i : /^\d+$/).test(digits)) return '';
      const value = Number.parseInt(digits, hex ? 16 : 10);
      return value >= 0x20 && value <= 0x10ffff ? String.fromCodePoint(value) : '';
    }
    const name = token.toLowerCase();
    if (spaces.has(name)) return ' ';
    if (!namedEntities.has(name)) return '';
    if (!decoded.has(name)) {
      if (typeof DOMParser === 'undefined') throw new Error('מפענח הטקסט אינו זמין.');
      decoded.set(name, new DOMParser().parseFromString(`<body>&${name};</body>`, 'text/html').body.textContent);
    }
    return decoded.get(name);
  });
}

function aborted(signal) {
  if (signal?.aborted) throw new DOMException('הטעינה בוטלה.', 'AbortError');
}

async function request(call, method, args, signal) {
  aborted(signal);
  if (!signal) return call(method, args);
  let listener;
  try {
    return await Promise.race([
      // The signal also drops the request from the plugin's queue if it has not started.
      call(method, args, { signal }),
      new Promise((_, reject) => {
        listener = () => reject(new DOMException('הטעינה בוטלה.', 'AbortError'));
        signal.addEventListener('abort', listener, { once: true });
      })
    ]);
  } finally { signal.removeEventListener('abort', listener); }
}

function tooLarge() { throw new Error('הספר גדול מדי לעריכה בתוסף (עד 10 MB).'); }
/** UTF-8 length without allocating an encoded copy (as TextEncoder counts it:
 * a lone surrogate is a 3-byte replacement character). */
export function utf8Length(text, from = 0, to = text.length) {
  let total = 0;
  for (let i = from; i < to; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) total += 1;
    else if (code < 0x800) total += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < to && text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff) { total += 4; i++; }
    else total += 3;
  }
  return total;
}
const bytes = text => utf8Length(text);

/** call resolves SDK data (not the RPC envelope). identity: {bookId, bookUid?}.
 * Returned offsets are UTF-16 offsets into originalText, end exclusive.
 * Do not derive later section indexes from edited text; retain these anchors.
 */
/** `lean` (replacement only): sections carry only index and text, and no
 * joined originalText is built, so a large book is held once, not twice. */
export async function loadBook(call, identity, onProgress = () => {}, { signal, includeRaw = false, deferSourceValidation = false, lean = false } = {}) {
  if (deferSourceValidation && !includeRaw) throw new Error('Deferred validation requires raw source.');
  if (typeof identity?.bookId !== 'string' || !identity.bookId) throw new Error('חסר זיהוי של הספר.');
  const details = await request(call, 'library.getBookDetails', identity, signal);
  if (details?.source !== 'library' || details?.type !== 'text') throw new Error('אפשר לערוך ספרי טקסט מספריית אוצריא בלבד.');
  const bookIdentity = { bookId: identity.bookId, ...(identity.bookUid ? { bookUid: identity.bookUid } : details.bookUid ? { bookUid: details.bookUid } : {}) };
  const chunks = [];
  // UTF-8 size counted as chunks arrive, so an oversized book stops early.
  // A surrogate pair split between two chunks is counted once, as 4 bytes.
  let offset = 0, size = 0, carry = '';
  for (;;) {
    // Start with one read so small books and the host cache are not loaded four
    // times. Then overlap bounded batches; consume in source order, never in
    // response order. Promise.all observes failures in every speculative read.
    const batch = await Promise.all(Array.from({ length: offset ? 4 : 1 }, (_, i) =>
      request(call, 'library.getBookContent', { ...bookIdentity, offset: offset + i * CHUNK_SIZE, limit: CHUNK_SIZE }, signal)));
    let finished = false;
    for (const chunk of batch) {
      if (typeof chunk !== 'string' || chunk.length > CHUNK_SIZE) throw new Error('תוכן הספר שהתקבל אינו תקין.');
      if (finished) continue;
      chunks.push(chunk); offset += chunk.length;
      if (offset > MAX_BOOK_BYTES) tooLarge();
      const text = carry + chunk, last = text.charCodeAt(text.length - 1);
      carry = last >= 0xd800 && last <= 0xdbff ? text.slice(-1) : '';
      size += utf8Length(text, 0, text.length - carry.length);
      if (size > MAX_BOOK_BYTES) tooLarge();
      finished = chunk.length < CHUNK_SIZE;
    }
    // Progress consumers update the UI. Report the completed batch once rather
    // than repainting for each response already available in this same turn.
    onProgress({ phase: 'content', loaded: offset, total: null });
    if (finished) break;
  }
  size += utf8Length(carry);
  if (size > MAX_BOOK_BYTES) tooLarge();
  const raw = chunks.join('');
  chunks.length = 0;
  const count = details.lineCount;
  if (!Number.isSafeInteger(count) || count < 1 || count > MAX_BOOK_BYTES) throw new Error('לא התקבל מספר פסקאות אמין; לא ניתן למפות דיווחים לספר.');
  const rawLines = raw.split('\n');
  // A file's terminating newline is not necessarily a DB paragraph. Only
  // remove that one empty tail when the authoritative count excludes it;
  // preserve real empty sections and confirm endpoint source maps below.
  if (rawLines.length === count + 1 && rawLines.at(-1) === '') rawLines.pop();
  let lines = rawLines.map(sourceText);
  const mapFor = index => request(call, 'reader.getSectionTextMap', { ...bookIdentity, sectionIndex: index, layer: 'source' }, signal);
  // A DB section may contain an embedded newline. A matching count plus source
  // checks guards the fast path; mismatches use authoritative section maps.
  let trusted = lines.length === count;
  // Correction restore validates every changed raw paragraph against the DB,
  // atomically, including library version and revision. Reader source maps
  // can refer to empty placeholders in a lazily loaded tab. They cannot be
  // used to validate whole-book replacement previews in that session.
  if (deferSourceValidation && !trusted) {
    throw new Error('גבולות הפסקאות בתוכן הספר אינם תואמים למספר הפסקאות. אי אפשר להכין החלפה בטוחה; לא נעשה שינוי.');
  }
  if (trusted && !deferSourceValidation) {
    for (const index of new Set([0, count - 1])) {
      const map = await mapFor(index);
      if (map?.sourceText !== lines[index]) { trusted = false; break; }
    }
  }
  if (!trusted) {
    lines = new Array(count);
    let next = 0, completed = 0, totalBytes = 0, failed = false;
    await Promise.all(Array.from({ length: Math.min(4, count) }, async () => {
      try {
        while (!failed && next < count) {
          const index = next++;
          const map = await mapFor(index);
          if (failed) return;
          if (typeof map?.sourceText !== 'string') throw new Error('לא ניתן למפות פסקה בספר.');
          totalBytes += bytes(map.sourceText) + 1;
          if (totalBytes > MAX_BOOK_BYTES) tooLarge();
          lines[index] = map.sourceText;
          onProgress({ phase: 'sections', loaded: ++completed, total: count });
        }
      } catch (error) { failed = true; throw error; }
    }));
  }
  aborted(signal);
  if (lean) {
    let total = 0;
    for (const text of lines) total += utf8Length(text) + 1;
    if (total - 1 > MAX_BOOK_BYTES) tooLarge();
    const sections = lines.map((text, index) => ({ index, text }));
    onProgress({ phase: 'done', loaded: sections.length, total: sections.length });
    return { details, identity: bookIdentity, sections, ...(includeRaw ? { rawLines: trusted ? rawLines : null } : {}) };
  }
  let position = 0;
  const sections = lines.map((text, index) => {
    const start = position;
    position += text.length + 1;
    return { index, start, end: start + text.length, text };
  });
  const originalText = lines.join('\n');
  if (bytes(originalText) > MAX_BOOK_BYTES) tooLarge();
  onProgress({ phase: 'done', loaded: sections.length, total: sections.length });
  return { details, identity: bookIdentity, originalText, sections,
    ...(includeRaw ? { rawLines: trusted ? rawLines : null } : {}) };
}
