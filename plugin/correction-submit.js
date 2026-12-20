import { reportIdFor } from './correction-store.js';
import { codeOf } from './correction-sessions.js';
// Paragraph proposals become feedback.submitBookCorrection requests (0.9.99).
// Offsets are UTF-16 units in the stripped paragraph text (snapshots[].text).
const high = /[\uD800-\uDBFF]/, low = /[\uDC00-\uDFFF]/;
function minimalRange(before, after) {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let end = 0;
  while (end < before.length - start && end < after.length - start &&
    before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
  // Never split a surrogate pair.
  if (start > 0 && high.test(before[start - 1])) start--;
  if (end > 0 && low.test(before[before.length - end])) end--;
  return { start, end: before.length - end, insert: after.slice(start, after.length - end) };
}
function insideTag(raw, index) {
  const open = raw.lastIndexOf('<', index), close = raw.lastIndexOf('>', index - 1);
  return open > close;
}
/** The host builds a structured correction for HTML paragraphs only when the
 * original wording occurs once in the raw source outside tags. Widen with
 * unchanged neighbouring text until that holds; the host verifies again. */
export function correctionRange(change) {
  const plain = change.originalText, raw = change.originalSourceText;
  const { start, end, insert } = minimalRange(plain, change.proposedText);
  // Otzaria (dev, issue 7003) accepts book reports only as corrections of
  // existing source text: an empty `original` (a pure insertion) carries no
  // anchored text, so it is widened to a neighbouring word below.
  const anchored = plain.trim() !== '';
  const usable = (a, b) => {
    const original = plain.slice(a, b);
    if (raw === plain) return original.length > 0 || !anchored;
    if (!original || original.includes('<') || original.includes('&')) return false;
    const at = raw.indexOf(original);
    return at >= 0 && at === raw.lastIndexOf(original) && !insideTag(raw, at);
  };
  let a = start, b = end;
  if (a === b && anchored) {
    // Prefer the word before the insertion point (with the space between);
    // at the start of the paragraph, the word after it.
    while (a > 0 && /\s/.test(plain[a - 1])) a--;
    while (a > 0 && !/\s/.test(plain[a - 1])) a--;
    if (a === b) { while (b < plain.length && /\s/.test(plain[b])) b++; while (b < plain.length && !/\s/.test(plain[b])) b++; }
    if (a > 0 && low.test(plain[a])) a--;
    if (b < plain.length && low.test(plain[b])) b++;
  }
  for (let step = 0; step <= 128 && !usable(a, b); step++) {
    if (a > 0) a--; if (b < plain.length) b++;
    if (a > 0 && low.test(plain[a])) a--;
    if (b < plain.length && low.test(plain[b])) b++;
    if (a === 0 && b === plain.length) break;
  }
  if (!usable(a, b)) { a = start; b = end; }
  return { sourceStart: a, sourceEnd: b, original: plain.slice(a, b), proposed: plain.slice(a, start) + insert + plain.slice(end, b) };
}

export function submissionParams(book, item, reportId) {
  const range = correctionRange(item);
  return { reportId, bookId: book.bookId, bookUid: book.bookUid, sectionIndex: item.sectionIndex,
    snapshots: [{ index: item.sectionIndex, text: item.originalText }],
    original: range.original, proposed: range.proposed, sourceStart: range.sourceStart, sourceEnd: range.sourceEnd,
    details: `הצעת תיקון בפסקה ${item.sectionIndex + 1}. נשלח באמצעות תוסף תיקוני ספרים.`,
    allowQueue: true,
    // Otzaria removed free-text book reports (issue 7003): the site routes them to
    // email only, outside the correction queue. Never sent, not even on consent.
    requireTextCorrection: true };
}

// correctionSupported only says the site did not reject a text_correction; the
// site also answers true for reports it routes to email only. Nothing in the
// result tells whether a report entered the site's correction queue, was
// approved or was published, so no label claims any of that. Labels are
// derived on display, so stored history records are never rewritten.
export function deliveryLabel(record) {
  const result = record?.result ?? record;
  if (!result?.status) return null;
  if (result.status === 'queued') return 'בתור הדיווחים של אוצריא — טרם נשלח לאתר';
  // Sent later by Otzaria's own queue: the host only confirms that it was sent.
  if (result.fromQueue) return 'נשלח מהתור של אוצריא — סטטוס הטיפול באתר אינו ידוע';
  if (result.reportKind === 'free_text') return 'נשלח כדיווח חופשי לבדיקה ידנית — סטטוס הטיפול אינו ידוע';
  if (result.correctionSupported === true) return 'השליחה דרך אוצריא הושלמה — סטטוס הטיפול באתר אינו ידוע';
  return 'נשלח, אך האתר לא אישר קליטה כתיקון מובנה';
}
// 0.2.2 stored correctionSupported from the same site answer.
export const legacyDeliveryLabel = () => 'נשלח בגרסה הקודמת — סטטוס הטיפול באתר אינו ידוע';

/** Sends one stored proposal. An attempt record is written first, so after a
 * timeout or restart the same report ID is reused and Otzaria deduplicates. */
export async function submitItem({ call, store, book, item }) {
  if (item.resolution) return { status: 'already', record: item.resolution };
  const reportId = reportIdFor(item.key, item.generation ?? 0);
  // Detected conflict without the user's consent: nothing is sent, and the
  // same question is asked again after a refusal or a restart.
  if (item.idConflict) return { status: 'id_conflict', reportId };
  await store.recordSubmission(book.bookUid, item.key, reportId, 'attempt');
  let result;
  try {
    result = await call('feedback.submitBookCorrection', submissionParams(book, item, reportId));
  } catch (error) {
    const code = codeOf(error);
    if (code === 'text_correction_unavailable') return { status: 'needs_decision', reportId };
    if (code === 'report_id_conflict') {
      // The ID already names different content (in Otzaria's queue or at the
      // site). Only a later consent record (consentNewReportId) advances it.
      await store.recordSubmission(book.bookUid, item.key, reportId, 'id_conflict', { generation: item.generation ?? 0 });
      return { status: 'id_conflict', reportId };
    }
    if (code === 'source_changed') return { status: 'source_changed', reportId };
    if (code === 'report_email_required') return { status: 'email_required', reportId };
    throw error;
  }
  if (result?.status !== 'sent' && result?.status !== 'queued') throw new Error('אוצריא החזירה תשובה לא מוכרת לשליחה. התיקון נשמר.');
  const record = { reportId: result.reportId ?? reportId, nativeReportId: result.nativeReportId ?? null,
    reportKind: result.reportKind ?? null, correctionSupported: result.correctionSupported ?? null,
    duplicate: result.duplicate === true, status: result.status };
  await store.recordSubmission(book.bookUid, item.key, record.reportId, result.status, { result: record });
  // The resolution keeps what was sent: history survives compaction.
  await store.resolve(book.bookUid, item.key, result.status, { result: record, sectionIndex: item.sectionIndex,
    originalText: item.originalText, originalSourceText: item.originalSourceText, proposedText: item.proposedText, title: book.bookId ?? null });
  return { status: result.status, record };
}
