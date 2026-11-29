import { codeOf } from './correction-sessions.js';

// A report Otzaria queued (offline) is sent later by Otzaria's own queue; the
// plugin is not told. Ask the host (feedback.getBookCorrectionStatus, 0.9.99)
// and upgrade queued records to sent. Anything unclear leaves the record as it
// is: the label never claims more than the host confirmed.
const MAX_PER_ROUND = 20, BASE_BACKOFF_MS = 30000, MAX_BACKOFF_MS = 600000;
const unsupportedCodes = new Set(['unknown_method', 'method_not_found', 'not_supported', 'unsupported', 'not_implemented', 'permission_denied']);

export function queuedReports(state) {
  const found = [];
  for (const book of state?.books?.values?.() ?? []) {
    for (const [itemKey, list] of book.resolutions ?? []) {
      if (list.some(record => record.status === 'sent')) continue;
      const queued = list.find(record => record.status === 'queued');
      const reportId = queued?.result?.reportId;
      if (typeof reportId === 'string' && reportId) found.push({ bookUid: book.bookUid, itemKey, reportId, record: queued });
    }
  }
  return found.sort((a, b) => (a.record.at ?? 0) - (b.record.at ?? 0));
}

const isUnsupported = error => unsupportedCodes.has(codeOf(error)) ||
  /unknown method|method not found|not supported|unsupported/i.test(String(error?.message ?? ''));

/** Returns how many records were upgraded to sent. `supported` goes false when
 * the host has no such method, and the caller then stops asking. */
export async function refreshQueuedStatuses({ call, store, state, cursor, backoff, now = Date.now, queue = queuedReports(state) }) {
  const result = { sent: 0, supported: true };
  // Rounds advance through the list, so reports after the first 20 are
  // reached even while earlier ones stay unknown. A report that was not
  // confirmed waits (bounded, exponential) before it is asked about again.
  const total = queue.length, start = total ? (cursor ?? 0) % total : 0;
  if (cursor !== undefined) result.cursor = total ? (start + Math.min(MAX_PER_ROUND, total)) % total : 0;
  const round = [];
  for (let step = 0; step < total && round.length < MAX_PER_ROUND; step++) {
    const entry = queue[(start + step) % total];
    if ((backoff?.get(entry.reportId)?.until ?? 0) > now()) continue;
    round.push(entry);
  }
  const unconfirmed = reportId => {
    if (!backoff) return;
    const fails = (backoff.get(reportId)?.fails ?? 0) + 1;
    backoff.set(reportId, { fails, until: now() + Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** (fails - 1)) });
  };
  for (const { bookUid, itemKey, reportId, record } of round) {
    let answer;
    try { answer = await call('feedback.getBookCorrectionStatus', { reportId }); }
    catch (error) {
      if (isUnsupported(error)) { result.supported = false; return result; }
      unconfirmed(reportId);
      continue; // transient: asked again after the backoff
    }
    if (answer?.status !== 'sent') { unconfirmed(reportId); continue; } // queued / rejected / unknown: no change
    backoff?.delete(reportId);
    const sent = { ...record.result, status: 'sent', nativeReportId: answer.nativeReportId ?? record.result.nativeReportId ?? null,
      duplicate: false, fromQueue: true };
    await store.recordSubmission(bookUid, itemKey, reportId, 'sent', { result: sent });
    await store.resolve(bookUid, itemKey, 'sent', { result: sent, sectionIndex: record.sectionIndex, originalText: record.originalText,
      originalSourceText: record.originalSourceText, proposedText: record.proposedText, title: record.title ?? null });
    result.sent++;
  }
  return result;
}
