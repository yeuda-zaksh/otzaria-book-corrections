// Targeted DOM, bounded lists and RPC priorities: tasks 14-16 of the
// performance plan (issue #1). Each fails on the commit before them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRpcCall } from '../../plugin/rpc.js';
import { plugin, waitFor, createFakeOtzaria, createStorage, createCorrectionStore } from './page-harness.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const books = { 'id:1': { bookId: 'אלפא', lines: ['אלף', 'בית', 'גימל'] }, 'id:2': { bookId: 'בטא', lines: ['דלת', 'הא', 'וו'] } };
async function seed(storage, uid, count, sent = 0) {
  const store = createCorrectionStore(storage.call);
  await store.saveVersion({ bookUid: uid, bookId: books[uid]?.bookId ?? uid, libraryVersion: '1', draftId: `seed-${uid}`, version: 1, conflicts: [],
    changes: Array.from({ length: count }, (_, i) => ({ sectionIndex: i, originalSourceText: `מקור ${i}`, originalText: `מקור ${i}`, proposedText: `תיקון ${i}` })) });
  const book = (await store.load()).books.get(uid);
  for (const item of book.pending.slice(0, sent)) {
    await store.resolve(uid, item.key, 'sent', { result: { reportId: `r-${uid}-${item.sectionIndex}`, status: 'sent' },
      sectionIndex: item.sectionIndex, originalText: item.originalText, proposedText: item.proposedText, at: item.sectionIndex });
  }
}

test('P2-14: a new tab and a change in another book keep the cards of the first book', async () => {
  const host = createFakeOtzaria({ books }), storage = createStorage();
  await seed(storage, 'id:1', 3); await seed(storage, 'id:2', 3);
  const page = await plugin({ host, storage });
  await waitFor(() => page.el('book-list').children.length === 2, 'two book cards');
  await sleep(50);
  const [alpha, beta] = page.el('book-list').children;
  // A tab of Beta opens (refresh on resume), then one Beta proposal is dismissed elsewhere.
  host.openTab('id:2');
  page.emit('plugin.resumed', {});
  await waitFor(() => page.rpcCalls.filter(c => c.method === 'reader.getCurrentState').length >= 2, 'tabs refreshed');
  await sleep(100);
  assert.equal(page.el('book-list').children[0], alpha, 'Alpha card reused after a new tab');
  const other = createCorrectionStore(storage.call), state = await other.load();
  await other.resolve('id:2', state.books.get('id:2').pending[0].key, 'dismissed');
  page.emit('plugin.resumed', {});
  await waitFor(() => page.el('book-list').children[1] !== beta, 'Beta card rebuilt');
  assert.equal(page.el('book-list').children[0], alpha, 'Alpha card reused after a change in Beta');
});

test('P2-15: a long history builds one page of cards, the next pages on scroll, and diffs in slices', async () => {
  const host = createFakeOtzaria({ books }), storage = createStorage();
  await seed(storage, 'id:1', 200, 200);
  const page = await plugin({ host, storage });
  await waitFor(() => page.rpcCalls.some(c => c.method === 'reader.listCorrectionDrafts'), 'booted');
  const panel = page.el('panel');
  Object.assign(panel, { scrollTop: 0, clientHeight: 800, scrollHeight: 20000 });
  page.el('nav-history').click();
  await waitFor(() => page.el('history-list').children.length > 0, 'history shown');
  assert.equal(page.el('history-count').textContent, '200');
  assert.equal(page.el('history-list').children.length, 40, 'one page of cards');
  // Diffs arrive after the cards, in slices.
  await waitFor(() => [...page.el('history-list').children].every(card => card.children[1].children.length > 0), 'diffs filled');
  panel.scrollTop = 20000 - 800;
  for (const handler of panel.handlers.scroll ?? []) handler({});
  assert.equal(page.el('history-list').children.length, 80, 'next page on scroll');
});

test('P2-16: stalled reads and a slow log write do not keep a draft save from starting', async () => {
  const starts = [], release = [];
  const call = createRpcCall({ call(method, args) {
    starts.push(`${method}:${args.tag ?? ''}`);
    if (args.tag !== 'save') return new Promise(resolve => release.push(() => resolve({ success: true, data: null })));
    return Promise.resolve({ success: true, data: 'saved' });
  } }, { sleep: async () => {} });
  const reads = Array.from({ length: 3 }, () => call('library.getTree', { tag: 'read' }));
  const log = call('storage.set', { tag: 'log' }, { priority: 'low' });
  const save = call('storage.set', { tag: 'save' });
  assert.equal(await Promise.race([save, sleep(200).then(() => 'blocked')]), 'saved');
  assert.ok(!starts.includes('storage.set:log') || starts.indexOf('storage.set:log') > starts.indexOf('storage.set:save'), 'log waits behind reads');
  release.splice(0).forEach(resolve => resolve()); await sleep(0); release.splice(0).forEach(resolve => resolve());
  await Promise.all([...reads, log]);
});

test('P2-16: an aborted queued read never starts', async () => {
  const starts = [], release = [];
  const call = createRpcCall({ call(method) {
    starts.push(method);
    return new Promise(resolve => release.push(() => resolve({ success: true, data: null })));
  } }, { sleep: async () => {} });
  const running = Array.from({ length: 3 }, () => call('library.getTree'));
  const abort = new AbortController();
  const queued = call('reader.getSectionTextMap', {}, { signal: abort.signal });
  await sleep(0); abort.abort();
  const outcome = await Promise.race([queued.then(() => 'resolved', error => error.name), sleep(100).then(() => 'pending')]);
  assert.equal(outcome, 'AbortError');
  release.splice(0).forEach(resolve => resolve()); await Promise.all(running); await sleep(0);
  assert.equal(starts.includes('reader.getSectionTextMap'), false);
});

test('P2-16: book content reads are bounded locally and starts are not delayed after a pause', async () => {
  const started = [];
  const call = createRpcCall({ call(method) { started.push(method); return new Promise(() => {}); } }, { sleep: async () => {} });
  Array.from({ length: 10 }, (_, i) => call('library.getBookContent', { offset: i }));
  await sleep(0);
  assert.equal(started.length, 4);

  let clock = 0; const waits = [];
  const paced = createRpcCall({ async call() { return { success: true, data: 1 }; } }, { now: () => clock, sleep: async ms => { waits.push(ms); clock += ms; } });
  await paced('app.getTheme'); await paced('app.getTheme');
  assert.deepEqual(waits, [20], 'back-to-back starts are spaced');
  clock += 5000; await paced('app.getTheme');
  assert.deepEqual(waits, [20], 'no wait after a long pause');
});
