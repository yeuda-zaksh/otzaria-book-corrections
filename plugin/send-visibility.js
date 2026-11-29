import { changeKey } from './correction-store.js';

export const SEND_VISIBILITY_KEY = 'hasPendingCorrections';
export function hasPendingCorrections(state, sessions, activeElsewhere = new Map()) {
  const active = [...sessions.values()].filter(item => !item.ended);
  // Keys of what each live session shows now, computed once per call.
  const shown = new Map(active.map(item => [item, new Set(item.snapshot.changes.map(change => changeKey(item.snapshot.bookUid, change)))]));
  const entryId = (sessionId, draftId, version) => `${sessionId}\u0000${draftId}\u0000${version}`;
  for (const book of state.books.values()) {
    if (!book.pending.length) continue;
    const entries = new Map((book.entries ?? []).map(entry => [entryId(entry.sessionId, entry.draftId, entry.version), entry]));
    for (const pending of book.pending) {
      const entry = entries.get(entryId(pending.sessionId, pending.draftId, pending.version));
      const live = active.find(item => item.snapshot.bookUid === book.bookUid &&
        ((pending.sessionId === item.snapshot.sessionId &&
          !(Number.isInteger(entry?.revision) && Number.isInteger(item.snapshot.revision) &&
            item.snapshot.revision < entry.revision)) ||
          (book.inherited?.get(item.snapshot.sessionId)?.has(pending.sectionIndex) &&
           pending.version <= book.inherited.get(item.snapshot.sessionId).get(pending.sectionIndex))));
      if (!live || shown.get(live).has(pending.key)) return true;
    }
  }
  for (const item of active) {
    const book = state.books.get(item.snapshot.bookUid);
    for (const key of shown.get(item)) if (!book?.resolutions?.has(key)) return true;
  }
  return [...activeElsewhere.values()].some(meta => meta.changeCount > 0);
}
export function createSendVisibility(call) {
  // One active write at a time and only the latest wanted value: intermediate
  // values requested during slow I/O are never written.
  let wanted, running = null;
  async function drain() {
    try {
      for (;;) {
        const value = wanted;
        if (await call('storage.get', { key: SEND_VISIBILITY_KEY }) !== value) {
          await call('storage.set', { key: SEND_VISIBILITY_KEY, value });
        }
        if (wanted === value) return value;
      }
    } finally { running = null; }
  }
  return { sync(state, sessions, activeElsewhere) {
    wanted = hasPendingCorrections(state, sessions, activeElsewhere);
    return running ??= drain();
  } };
}
