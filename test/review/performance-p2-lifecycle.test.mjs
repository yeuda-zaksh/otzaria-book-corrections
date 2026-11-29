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
