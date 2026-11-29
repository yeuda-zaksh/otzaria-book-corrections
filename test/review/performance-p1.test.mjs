// Work counts and equivalence for the P1 storage tasks of the performance plan
// (issue #1, tasks 07-10). The reference is the 0.3.3 store, kept verbatim.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createCorrectionStore } from '../../plugin/correction-store.js';
import { createCorrectionStore as createReferenceStore } from '../reference/correction-store-0.3.3.js';
import { createDraftStorage } from '../../plugin/draft-storage.js';
import * as legacyDrafts from '../../plugin/legacy-drafts.js';
const { readLegacyDrafts } = legacyDrafts;
// A namespace read, so this file still loads (and fails per test) on 0.3.3.
const legacyReads = { get full() { return legacyDrafts.legacyReads?.full ?? 0; } };
import { createStorage } from '../fake-otzaria.mjs';

function counted(storage) {
  const calls = [];
  return { calls, call: (method, args) => { calls.push(method); return storage.call(method, args); } };
}
// Small immutable records written directly (resolutions of distinct items).
function seedResolutions(storage, count) {
  for (let i = 0; i < count; i++) {
    storage.data.set(`nc:r:id%3A1:item${i}:dismissed`, { schema: 1, bookUid: 'id:1', itemKey: `item${i}`, status: 'dismissed', at: i });
  }
}

// A capacity of 256 records shows the scan behaviour with small fixtures.
const small = { records: 256 };
test('P1-07: scans larger than the cache do not evict the cache they read', async () => {
  for (const [count, misses] of [[256, 0], [259, 3], [300, 44], [1000, 744]]) {
    const storage = createStorage(); seedResolutions(storage, count);
    const f = counted(storage), store = createCorrectionStore(f.call, { cacheLimits: small });
    await store.load();
    for (let round = 0; round < 3; round++) {
      f.calls.length = 0; await store.load();
      assert.equal(f.calls.filter(m => m === 'storage.get').length, misses, `${count} records, round ${round}`);
    }
  }
});

test('P1-07: a removed record frees room, and a new record from another instance is read', async () => {
  const storage = createStorage(); seedResolutions(storage, 300);
  const f = counted(storage), store = createCorrectionStore(f.call, { cacheLimits: small });
  await store.load();
  for (let i = 0; i < 50; i++) storage.data.delete(`nc:r:id%3A1:item${i}:dismissed`);
  storage.data.set('nc:r:id%3A1:fresh:sent', { schema: 1, bookUid: 'id:1', itemKey: 'fresh', status: 'sent', at: 1000, result: { reportId: 'r' } });
  f.calls.length = 0;
  const state = await store.load();
  assert.equal(state.books.get('id:1').history.length, 1, 'new foreign record discovered');
  assert.ok(f.calls.filter(m => m === 'storage.get').length <= 45);
  f.calls.length = 0; await store.load();
  assert.equal(f.calls.filter(m => m === 'storage.get').length, 0, 'everything fits after the removal');
});

test('P1-07: with the default size bound, 10,000 small history records are not read again', async () => {
  const storage = createStorage(); seedResolutions(storage, 10000);
  const f = counted(storage), store = createCorrectionStore(f.call);
  await store.load(); f.calls.length = 0; await store.load();
  assert.equal(f.calls.filter(m => m === 'storage.get').length, 0);
});

const proposal = (sectionIndex, text) => ({ sectionIndex, originalSourceText: `מקור ${sectionIndex}`, originalText: `מקור ${sectionIndex}`, proposedText: text });
test('P1-08: an unchanged refresh recomputes no book; a new record recomputes only its book', async () => {
  const storage = createStorage(), store = createCorrectionStore(storage.call);
  for (const uid of ['id:1', 'id:2', 'id:3']) {
    await store.saveVersion({ bookUid: uid, bookId: uid, libraryVersion: '1', draftId: `d-${uid}`, version: 1, conflicts: [], changes: [proposal(0, 'א'), proposal(1, 'ב')] });
  }
  const first = await store.load();
  assert.equal(store.stats.booksComputed, 3);
  const again = await store.load();
  assert.equal(store.stats.booksComputed, 3, 'nothing recomputed');
  assert.equal(again.fingerprint, first.fingerprint); assert.equal(again.historyFingerprint, first.historyFingerprint);
  await store.resolve('id:2', first.books.get('id:2').pending[0].key, 'sent', { result: { reportId: 'x' }, sectionIndex: 0 });
  const after = await store.load();
  assert.equal(store.stats.booksComputed, 4, 'only id:2 recomputed');
  assert.notEqual(after.fingerprint, first.fingerprint); assert.notEqual(after.historyFingerprint, first.historyFingerprint);
  // Callers receive copies: changing one never reaches the next load.
  after.books.get('id:1').pending.length = 0; after.books.get('id:1').resolutions.set('x', []);
  const fresh = (await store.load()).books.get('id:1');
  assert.equal(fresh.pending.length, 2); assert.equal(fresh.resolutions.has('x'), false);
});

// Deterministic pseudo-random scenarios through the public store API, then
// the same storage is loaded by the 0.3.3 store and by the current one.
function random(seed) { return () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; }; }
async function scenario(seed) {
  const rnd = random(seed), pick = list => list[Math.floor(rnd() * list.length)];
  const storage = createStorage();
  let clock = 0;
  const store = createCorrectionStore(storage.call, { now: () => ++clock, nonce: () => `n${clock}` });
  let version = 0;
  const sessions = [];
  const texts = ['אלף', 'בית', 'גימל', 'דלת'];
  for (let step = 0; step < 14; step++) {
    const action = rnd();
    const uid = pick(['id:1', 'id:1', 'id:2']);
    if (action < 0.35 || !sessions.length) {
      const sessionId = rnd() < 0.2 ? null : `s${step}`;
      if (sessionId) { await store.recordSession({ sessionId, bookUid: uid }, null); sessions.push({ sessionId, uid }); }
      const sections = [...new Set(Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => Math.floor(rnd() * 4)))];
      const conflicts = rnd() < 0.3 ? [{ ...proposal(Math.floor(rnd() * 4), pick(texts)), reason: 'source_changed' }] : [];
      await store.saveVersion({ bookUid: uid, bookId: uid, libraryVersion: '1', draftId: `d${step}`, version: ++version, conflicts,
        changes: sections.map(index => proposal(index, pick(texts))) }, { sessionId, revision: step });
    } else if (action < 0.5) {
      const session = pick(sessions);
      await store.markInherited(session.sessionId, session.uid, [Math.floor(rnd() * 4)], rnd() < 0.5 ? version : null);
    } else if (action < 0.62) {
      const session = pick(sessions);
      await store.recordFinal({ sessionId: session.sessionId, bookUid: session.uid, changes: [{ sectionIndex: Math.floor(rnd() * 4) }] }, 'user');
    } else if (action < 0.8) {
      const book = (await store.load()).books.get(uid);
      const item = book && pick([...book.pending, ...book.conflicts]);
      if (item) await store.resolve(uid, item.key, pick(['sent', 'queued', 'dismissed']), { result: { reportId: `r${step}` }, sectionIndex: item.sectionIndex, at: step });
    } else if (action < 0.88) {
      const book = (await store.load()).books.get(uid);
      const item = book?.pending[0];
      if (item) await store.recordSubmission(uid, item.key, `r${step}`, pick(['attempt', 'queued', 'id_conflict']));
    } else if (action < 0.94) {
      const book = (await store.load()).books.get(uid);
      const peers = book?.pending.filter(item => item.sectionIndex === book.pending[0].sectionIndex && item.originalSourceText === book.pending[0].originalSourceText);
      if (peers?.length > 1) await store.saveMergedProposal(uid, peers, `${peers[0].proposedText}!`);
    } else {
      await store.compact(await store.load(), uid);
    }
  }
  return storage;
}

const COLD_FIELDS = ['originalText', 'originalSourceText', 'proposedText', 'cold', 'textual'];
function withoutColdTexts(value, cold = false) {
  if (Array.isArray(value)) return value.map(item => withoutColdTexts(item, cold));
  if (value instanceof Map) return new Map([...value].map(([key, item]) => [key, withoutColdTexts(item, cold)]));
  if (value instanceof Set || value === null || typeof value !== 'object') return value;
  const isCold = cold || ((value.status === 'sent' || value.status === 'dismissed') && 'itemKey' in value) || value.fromHistory === true;
  const copy = {};
  for (const [key, item] of Object.entries(value)) {
    if (isCold && COLD_FIELDS.includes(key)) continue;
    // A history item's texts come from its (cold) record.
    copy[key] = withoutColdTexts(item, key === 'history' ? 'history' : false);
  }
  return copy;
}
test('P1-08/09: the current store equals the 0.3.3 store on 300 varied scenarios', async () => {
  let pending = 0, conflicts = 0, history = 0;
  for (let seed = 1; seed <= 300; seed++) {
    const storage = await scenario(seed);
    const expected = (await createReferenceStore(storage.call).load()).books;
    const current = createCorrectionStore(storage.call), actual = (await current.load()).books;
    // Texts of sent and dismissed decisions are cold (read on demand); the
    // rest must be identical, and on-demand reads return the same texts.
    for (const [uid, book] of expected) for (const [index, item] of book.history.entries()) {
      const detail = await current.historyDetail(actual.get(uid).history[index].record);
      assert.deepEqual([detail.originalText, detail.originalSourceText, detail.proposedText], [item.originalText, item.originalSourceText, item.proposedText], `seed ${seed} history texts`);
    }
    assert.deepEqual(withoutColdTexts(actual), withoutColdTexts(expected), `seed ${seed}`);
    for (const book of actual.values()) { pending += book.pending.length; conflicts += book.conflicts.length; history += book.history.length; }
  }
  // The scenarios really exercise the merge rules.
  assert.ok(pending > 300 && conflicts > 20 && history > 100, JSON.stringify({ pending, conflicts, history }));
});

function legacyBook(lines) {
  let start = 0;
  const sections = lines.map((text, index) => { const section = { index, start, end: start + text.length, text }; start += text.length + 1; return section; });
  return { identity: { bookId: 'ספר גדול', bookUid: 'id:9' }, details: { title: 'ספר גדול', source: 'library', type: 'text', id: 9 }, originalText: lines.join('\n'), sections };
}

test('P1-10: an unchanged large 0.2.2 draft is not read or diffed again; a real change is', async () => {
  const storage = createStorage();
  const lines = Array.from({ length: 34000 },(_, i) => `פסקה מספר ${i} בספר הגדול לבדיקת עומס של טיוטה ישנה עם טקסט ארוך למדי כדי להגיע לגודל רב`);
  const book = legacyBook(lines);
  let id = 0;
  const legacy = createDraftStorage(storage.call, () => `x-${++id}`, { indexKey: 'book-session' });
  const session = { id: 'a', book, editedText: book.originalText.replace('פסקה מספר 7 ', 'פסקה מספר שבע '), queue: null, completed: false };
  await legacy.write({ schemaVersion: 2, activeId: 'a', libraryTabs: [], sessions: [session] });
  assert.ok(book.originalText.length > 3000000, `${book.originalText.length} chars`);
  const f = counted(storage);
  const before = legacyReads.full;
  const first = await readLegacyDrafts(f.call);
  assert.equal(first.drafts[0].mapped.length, 1);
  assert.equal('book' in first.drafts[0], false, 'the summary holds no book text');
  assert.equal(legacyReads.full - before, 1);
  for (let i = 0; i < 100; i++) await readLegacyDrafts(f.call);
  assert.equal(legacyReads.full - before, 1, 'no full read or diff while unchanged');
  // A caller changing a summary does not change the next read.
  first.drafts[0].mapped.length = 0;
  assert.equal((await readLegacyDrafts(f.call)).drafts[0].mapped.length, 1);
  // An older version in another window changes the draft: the change is seen.
  await legacy.write({ schemaVersion: 2, activeId: 'a', libraryTabs: [], sessions: [{ ...session, editedText: session.editedText.replace('פסקה מספר 9 ', 'פסקה מספר תשע ') }] });
  const changed = await readLegacyDrafts(f.call);
  assert.equal(changed.drafts[0].mapped.length, 2);
  assert.equal(legacyReads.full - before, 2);
});
