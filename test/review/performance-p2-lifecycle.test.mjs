// Background lifetime, compaction and recovery cost: tasks 17-19 of the
// performance plan (issue #1).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionController } from '../../plugin/correction-sessions.js';
import { plugin, waitFor, editInReader, find, createFakeOtzaria, createStorage, createCorrectionStore } from './page-harness.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const background = { app: { runMode: 'background' } };
const done = page => page.rpcCalls.filter(c => c.method === 'plugin.backgroundDone').length;

test('P2-17: an idle background instance ends itself', async () => {
  const host = createFakeOtzaria(), storage = createStorage();
  const page = await plugin({ host, storage, boot: background, sdkOverrides: { 'plugin.backgroundDone': () => true } });
  await waitFor(() => done(page) === 1, 'backgroundDone called');
  await sleep(200);
  assert.equal(done(page), 1, 'called once');
});

test('P2-17: it stays while its session is open, and ends after the session ended and was saved', async () => {
  const host = createFakeOtzaria(), storage = createStorage();
  const page = await plugin({ host, storage, boot: background, sdkOverrides: { 'plugin.backgroundDone': () => true } });
  const session = await editInReader(page, host, [[0, 'נוסח חדש']]);
  await sleep(6000);
  assert.equal(done(page), 0, 'not while editing');
  page.emit('reader.correctionSessionEnded', host.endByUser(session.sessionId));
  await waitFor(() => host.acks.length > 0, 'final version saved and acknowledged');
  await waitFor(() => done(page) === 1, 'ended after the session');
});

test('P2-17: it stays while it holds reader marks', async () => {
  const host = createFakeOtzaria(), storage = createStorage();
  const page = await plugin({ host, storage, boot: background, permissions: ['reader.local_edit', 'reader.highlight'],
    sdkOverrides: { 'plugin.backgroundDone': () => true } });
  const session = await editInReader(page, host, [[0, 'אלף מתוקן']]);
  page.emit('reader.correctionSessionEnded', host.endByUser(session.sessionId));
  await waitFor(() => host.highlights?.size > 0, 'mark drawn');
  await sleep(6000);
  assert.equal(done(page), 0, 'marks keep the instance');
});

test('P2-18: dismissing the last proposal compacts the book without a send', async () => {
  const host = createFakeOtzaria(), storage = createStorage();
  const page = await plugin({ host, storage });
  const session = await editInReader(page, host, [[2, 'דלת!']]);
  page.emit('reader.correctionSessionEnded', host.endByUser(session.sessionId));
  await waitFor(() => [...storage.data.keys()].some(key => key.startsWith('nc:e:')), 'version saved');
  await waitFor(() => find(page, 'book-list', 'מחק הצעה') && !find(page, 'book-list', 'מחק הצעה').disabled, 'dismiss enabled');
  find(page, 'book-list', 'מחק הצעה').click();
  await waitFor(() => ![...storage.data.keys()].some(key => key.startsWith('nc:e:')), 'compacted after dismissal');
  assert.ok([...storage.data.keys()].some(key => key.startsWith('nc:floor:')), 'a floor guards against late copies');
  assert.ok([...storage.data.keys()].some(key => key.startsWith('nc:r:')), 'the decision record is kept');
  assert.equal(host.submissions.size, 0);
});

test('P2-19: inherited paragraphs are written in parallel, all before the call returns', async () => {
  const storage = createStorage();
  let active = 0, peak = 0;
  const call = async (method, args) => {
    active++; peak = Math.max(peak, active);
    await sleep(1);
    try { return await storage.call(method, args); } finally { active--; }
  };
  const store = createCorrectionStore(call);
  await store.markInherited('s1', 'id:1', Array.from({ length: 200 }, (_, i) => i), 3);
  assert.equal([...storage.data.keys()].filter(key => key.startsWith('nc:inh:')).length, 200);
  assert.ok(peak > 1, `peak ${peak}`);
  assert.ok(peak <= 4, `peak ${peak}`);
  storage.failSet = true;
  await assert.rejects(store.markInherited('s2', 'id:1', [1, 2, 3], 3));
});

test('P2-19: recovering 100 orphan drafts reads each stored record about once', async () => {
  const host = createFakeOtzaria({ books: Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`id:${i + 1}`, { bookId: `ספר ${i}`, lines: ['אלף', 'בית'] }])) });
  const storage = createStorage(), native = host.instance(storage);
  const seedStore = createCorrectionStore(native), seed = createSessionController({ call: native, store: seedStore });
  for (let i = 1; i <= 100; i++) {
    const { sessionId } = await seed.begin(host.openTab(`id:${i}`));
    host.edit(sessionId, 0, `אלף ${i}`);
    await native('reader.endCorrectionSession', { sessionId, expectedRevision: host.sessions.get(sessionId).revision });
  }
  const gets = [];
  const call = (method, args) => { if (method === 'storage.get') gets.push(args.key); return native(method, args); };
  const store = createCorrectionStore(call), controller = createSessionController({ call, store });
  const report = await controller.recoverOrphans();
  assert.equal(report.saved, 100);
  const records = [...storage.data.keys()].filter(key => key.startsWith('nc:')).length;
  // Saving needs a check and a readback per draft; attribution reuses the record cache.
  assert.ok(gets.length < records + 4 * 100, `${gets.length} reads for ${records} records`);
});

// Task 18: compaction safety and cold history.
async function handledBook(storage, versions = 2) {
  const store = createCorrectionStore(storage.call);
  for (let version = 1; version <= versions; version++) {
    await store.saveVersion({ bookUid: 'id:1', bookId: 'ספר', libraryVersion: '1', draftId: `d${version}`, version, conflicts: [],
      changes: [{ sectionIndex: version, originalSourceText: `מקור ${version}`, originalText: `מקור ${version}`, proposedText: `תיקון ${version}` }] });
  }
  for (const item of (await store.load()).books.get('id:1').pending) {
    await store.resolve('id:1', item.key, 'sent', { result: { reportId: `r${item.sectionIndex}`, status: 'sent' }, sectionIndex: item.sectionIndex,
      originalText: item.originalText, originalSourceText: item.originalSourceText, proposedText: item.proposedText });
  }
  return store;
}

test('P2-18: a crash between the floor and the removals leaves a consistent state; late copies stay inert, new versions count', async () => {
  const storage = createStorage(), store = await handledBook(storage);
  const before = (await store.load()).books.get('id:1');
  // The floor is written, then every removal fails (a crash right after the floor).
  const crashing = createCorrectionStore(async (method, args) => {
    if (method === 'storage.remove') throw new Error('crash');
    return storage.call(method, args);
  });
  assert.equal(await crashing.compact(await crashing.load(), 'id:1'), 0);
  assert.ok([...storage.data.keys()].some(key => key.startsWith('nc:floor:')));
  const after = (await createCorrectionStore(storage.call).load()).books.get('id:1');
  assert.deepEqual(after.pending, []); assert.deepEqual(after.conflicts, []);
  assert.deepEqual(after.history.map(item => item.key).sort(), before.history.map(item => item.key).sort(), 'history kept');
  // A late copy of an already handled version (version <= floor) is inert.
  await store.saveVersion({ bookUid: 'id:1', bookId: 'ספר', libraryVersion: '1', draftId: 'late', version: 2, conflicts: [],
    changes: [{ sectionIndex: 9, originalSourceText: 'ישן', originalText: 'ישן', proposedText: 'ישן!' }] });
  assert.deepEqual((await store.load()).books.get('id:1').pending, []);
  // A real new version above the floor is kept and pending.
  await store.saveVersion({ bookUid: 'id:1', bookId: 'ספר', libraryVersion: '1', draftId: 'new', version: 3, conflicts: [],
    changes: [{ sectionIndex: 7, originalSourceText: 'חדש', originalText: 'חדש', proposedText: 'חדש!' }] });
  assert.deepEqual((await store.load()).books.get('id:1').pending.map(item => item.proposedText), ['חדש!']);
  // The next compaction completes the removals.
  await store.resolve('id:1', (await store.load()).books.get('id:1').pending[0].key, 'dismissed');
  assert.ok(await store.compact(await store.load(), 'id:1') > 0);
  assert.equal([...storage.data.keys()].filter(key => key.startsWith('nc:e:')).length, 0);
});

test('P2-18: two instances: one compacts while the other loads and writes', async () => {
  const storage = createStorage(), first = await handledBook(storage, 3), second = createCorrectionStore(storage.call);
  const seen = (await second.load()).books.get('id:1').history.length;
  const [removed, during] = await Promise.all([first.compact(await first.load(), 'id:1'), second.load()]);
  assert.ok(removed > 0);
  assert.equal(during.books.get('id:1').history.length, seen);
  assert.deepEqual(during.books.get('id:1').pending, []);
  await second.saveVersion({ bookUid: 'id:1', bookId: 'ספר', libraryVersion: '1', draftId: 'b', version: 4, conflicts: [],
    changes: [{ sectionIndex: 5, originalSourceText: 'ה', originalText: 'ה', proposedText: 'ה!' }] });
  for (const instance of [first, second]) {
    const book = (await instance.load()).books.get('id:1');
    assert.deepEqual(book.pending.map(item => item.proposedText), ['ה!']);
    assert.equal(book.history.length, seen);
  }
});

test('P2-18: sent history texts are not held by the everyday state', async () => {
  const storage = createStorage(), store = await handledBook(storage, 3);
  const book = (await store.load()).books.get('id:1');
  assert.equal(book.history.length, 3);
  for (const item of book.history) {
    assert.equal(item.cold, true);
    assert.equal(item.proposedText, null);
    assert.equal('proposedText' in item.record, false);
    assert.match((await store.historyDetail(item.record)).proposedText, /^תיקון \d$/);
  }
});

test('P2-17: the background bundle runs a whole reader flow without the page modules', async () => {
  const host = createFakeOtzaria(), storage = createStorage();
  const page = await plugin({ host, storage, boot: background, variant: 'background', confirm: true,
    sdkOverrides: { 'plugin.backgroundDone': () => true, 'feedback.hasReporterEmail': () => ({ hasEmail: true }) } });
  const session = await editInReader(page, host, [[0, 'אלף מתוקן']]);
  page.emit('reader.correctionSessionEnded', host.endByUser(session.sessionId));
  await waitFor(() => host.acks.length > 0, 'saved and acknowledged');
  page.emit('reader.toolbar_item_clicked', { itemId: 'send-book-corrections', bookUid: 'id:1' });
  await waitFor(() => host.submissions.size === 1, 'sent from the background');
  assert.equal(page.created, 0, 'no views built');
  await waitFor(() => done(page) === 1, 'ended when idle');
});
