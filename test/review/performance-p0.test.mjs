// Work counts for the P0 tasks of the performance plan (issue #1): each test
// reproduces a measured problem of 0.3.3 and fails without its fix.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDiagnostics } from '../../plugin/diagnostics.js';
import { createSendVisibility, SEND_VISIBILITY_KEY } from '../../plugin/send-visibility.js';
import { createSessionController } from '../../plugin/correction-sessions.js';
import { queuedReports, refreshQueuedStatuses } from '../../plugin/queued-status.js';
import { plugin, waitFor, createFakeOtzaria, createStorage, createCorrectionStore } from './page-harness.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test('P0-02: a blocked log write followed by 100 flushes with no new event writes once more at most', async () => {
  const writes = { storage: 0, file: 0 };
  let release, blocked = false;
  const call = async method => {
    if (method === 'storage.set') { writes.storage++; if (blocked) await new Promise(resolve => { release = resolve; }); return true; }
    if (method === 'fs.writeFile') { writes.file++; return true; }
    if (method === 'storage.list') return [];
    if (method === 'fs.listDir') return { entries: [] };
    return null;
  };
  const d = createDiagnostics(call, { schedule: () => null, cancel: () => {} });
  await d.start(); writes.storage = writes.file = 0;
  d.record('before.write'); blocked = true;
  const first = d.flush(); await sleep(0);
  const rest = []; for (let i = 0; i < 100; i++) rest.push(d.flush());
  blocked = false; release(); await Promise.all([first, ...rest]);
  assert.equal(writes.storage, 1); assert.equal(writes.file, 1);
  // An event recorded during a write is still stored by the next flush.
  d.record('after.write'); await d.flush();
  assert.equal(writes.storage, 2);
  await d.flush(); await d.flush();
  assert.equal(writes.storage, 2, 'nothing new, nothing written');
});

test('P0-02: deferred log maintenance does not hold up start, and still prunes later', async () => {
  const data = new Map(Array.from({ length: 9 }, (_, i) => [`logs:v1:old${i}`, { schema: 1, entries: [], updatedAt: i }]));
  let gets = 0, scheduled = null;
  const call = async (method, args) => {
    if (method === 'storage.list') return [...data.keys()];
    if (method === 'storage.get') { gets++; return data.get(args.key) ?? null; }
    if (method === 'storage.set') { data.set(args.key, args.value); return true; }
    if (method === 'storage.remove') { data.delete(args.key); return true; }
    if (method === 'fs.listDir') return { entries: [] };
    return true;
  };
  const d = createDiagnostics(call, { id: 'now', deferMaintenance: true, schedule: (fn, ms) => { if (ms > 800) scheduled = fn; return 1; }, cancel: () => {} });
  await d.start();
  assert.equal(gets, 0, 'no old run was read before start finished');
  assert.ok(scheduled, 'maintenance scheduled');
  await scheduled(); await sleep(0); await d.maintain();
  assert.equal([...data.keys()].filter(k => k.startsWith('logs:v1:old')).length, 5);
});

test('P0-02: reading through a book is counted, not written as one log entry per reference', async () => {
  const host = createFakeOtzaria(), storage = createStorage();
  const page = await plugin({ host, storage });
  await waitFor(() => page.rpcCalls.some(c => c.method === 'reader.getCurrentState'), 'booted');
  await sleep(50);
  const before = page.rpcCalls.length;
  for (let i = 0; i < 1000; i++) page.emit('reader.current_ref_changed', { ref: `ref ${i}` });
  await sleep(1200);
  const after = page.rpcCalls.slice(before);
  assert.equal(after.filter(c => c.method === 'feedback.getBookCorrectionStatus').length, 0, 'no status RPC without queued reports');
  assert.ok(after.filter(c => c.method === 'storage.set').length <= 1, 'no log write per reference');
  // The persisted log keeps its room for real events: references are only counted.
  const log = [...storage.data].find(([key]) => key.startsWith('logs:v1:'))?.[1];
  assert.ok(log, 'log persisted');
  assert.ok(log.entries.filter(e => e.event === 'host.event').length < 5, 'no entry per reference');
});

test('P0-03: 100 send-visibility syncs during slow I/O end in the latest value with a bounded number of calls', async () => {
  let stored = false, calls = 0, gate = null;
  const call = async (method, args) => {
    calls++;
    if (gate) await gate;
    if (method === 'storage.get') return stored;
    if (method === 'storage.set') { stored = args.value; return true; }
  };
  const visibility = createSendVisibility(call);
  const book = pending => ({ books: new Map([['b', { bookUid: 'b', pending: pending ? [{ key: 'k', sessionId: 's' }] : [] }]]) });
  let open; gate = new Promise(resolve => { open = resolve; });
  const results = [];
  for (let i = 0; i < 100; i++) results.push(visibility.sync(book(i % 2 === 0), new Map()));
  // false -> true -> false while the first read is still running.
  results.push(visibility.sync(book(true), new Map()), visibility.sync(book(false), new Map()));
  gate = null; open(); await Promise.all(results);
  assert.equal(stored, false);
  assert.ok(calls <= 4, `${calls} storage calls`);
  stored = true; // another instance changed it: the next sync still corrects it
  await visibility.sync(book(false), new Map());
  assert.equal(stored, false);
  assert.equal(SEND_VISIBILITY_KEY, 'hasPendingCorrections');
});

async function seedCorrections(storage, count = 100, sent = 10) {
  const store = createCorrectionStore(storage.call);
  await store.saveVersion({ bookUid: 'id:1', bookId: 'ספר', libraryVersion: '1', draftId: 'seed', version: 1, conflicts: [],
    changes: Array.from({ length: count }, (_, i) => ({ sectionIndex: i, originalSourceText: `מקור ${i}`, originalText: `מקור ${i}`, proposedText: `תיקון ${i}` })) });
  const book = (await store.load()).books.get('id:1');
  for (const item of book.pending.slice(0, sent)) {
    await store.resolve('id:1', item.key, 'sent', { result: { reportId: `r-${item.sectionIndex}`, status: 'sent' },
      sectionIndex: item.sectionIndex, originalText: item.originalText, proposedText: item.proposedText });
  }
}

test('P0-04: a background instance with 100 corrections and 10 history items builds no views', async () => {
  const host = createFakeOtzaria(), storage = createStorage();
  await seedCorrections(storage);
  const page = await plugin({ host, storage, boot: { app: { runMode: 'background' } } });
  await waitFor(() => page.rpcCalls.some(c => c.method === 'reader.listCorrectionDrafts'), 'initialized');
  await sleep(100);
  assert.equal(page.created, 0, `${page.created} DOM nodes created`);
  assert.equal(page.el('book-list').children.length, 0);
  assert.equal(page.el('history-list').children.length, 0);
});

test('P0-04: a visible page builds the history only when it is opened, then shows the current state', async () => {
  const host = createFakeOtzaria(), storage = createStorage();
  await seedCorrections(storage);
  const page = await plugin({ host, storage });
  await waitFor(() => /90 תיקונים ממתינים/.test(page.el('book-list').allText), 'work screen rendered');
  await sleep(50);
  assert.equal(page.el('history-list').children.length, 0, 'hidden history not built');
  page.el('nav-history').click();
  await waitFor(() => page.el('history-list').children.length === 10, 'history rendered on open');
  assert.equal(page.el('history-count').textContent, '10');
});

test('P0-05: 500 ended and saved sessions keep no snapshot text; late and duplicate events are safe', async () => {
  const host = createFakeOtzaria(), storage = createStorage(), call = host.instance(storage);
  const store = createCorrectionStore(call), controller = createSessionController({ call, store });
  let last;
  for (let i = 0; i < 500; i++) {
    const { sessionId } = await controller.begin(host.openTab('id:1'));
    host.edit(sessionId, i % 4, `נוסח ${i}`);
    last = host.endByUser(sessionId);
    await controller.ended(last);
  }
  const retained = [...controller.sessions.values()].filter(item => item.snapshot.changes.length || item.snapshot.draft);
  assert.equal(retained.length, 0);
  assert.ok([...controller.sessions.values()].every(item => item.ended && item.saved));
  // A duplicate end and a late change event neither revive nor break it.
  await controller.ended(last);
  await controller.changed({ sessionId: last.snapshot.sessionId });
  const item = controller.sessions.get(last.snapshot.sessionId);
  assert.equal(item.ended, true); assert.equal(item.saved, true); assert.equal(item.snapshot.changes.length, 0);
});

test('P0-05: a session whose save failed keeps its snapshot for recovery', async () => {
  const host = createFakeOtzaria(), storage = createStorage(), call = host.instance(storage);
  const store = createCorrectionStore(call), controller = createSessionController({ call, store });
  const { sessionId } = await controller.begin(host.openTab('id:1'));
  host.edit(sessionId, 0, 'נוסח');
  storage.failSet = true;
  await controller.ended(host.endByUser(sessionId));
  storage.failSet = false;
  const item = controller.sessions.get(sessionId);
  assert.ok(item.error); assert.equal(item.snapshot.changes.length, 1);
});

test('P0-06: 25 queued reports are all checked within two rounds even if the first 20 stay unknown', async () => {
  const records = Array.from({ length: 25 }, (_, i) => ({ status: 'queued', at: i, result: { reportId: `q${i}`, status: 'queued' } }));
  const state = { books: new Map([['b', { bookUid: 'b', resolutions: new Map(records.map((record, i) => [`k${i}`, [record]])) }]]) };
  const asked = [];
  const call = async (method, args) => { asked.push(args.reportId); return { status: 'unknown' }; };
  const backoff = new Map();
  let clock = 0, cursor = 0;
  for (let round = 0; round < 2; round++) {
    const result = await refreshQueuedStatuses({ call, store: null, state, cursor, backoff, now: () => clock });
    cursor = result.cursor; clock += 30000;
  }
  assert.equal(new Set(asked).size, 25, 'every report asked about');
  assert.ok(asked.length <= 40);
  assert.equal(queuedReports(state).length, 25, 'unknown is not success');
  // Unconfirmed reports back off: asking again immediately skips them.
  const before = asked.length;
  await refreshQueuedStatuses({ call, store: null, state, cursor, backoff, now: () => 0 });
  assert.equal(asked.length, before);
});
