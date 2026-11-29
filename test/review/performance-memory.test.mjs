// Retention checks (issue #1, tasks 04, 05, 11 and the final gate): what is no
// longer needed is actually collectable, and the heap settles over many use
// cycles. Node's V8 heap, not Otzaria's WebView.
import test from 'node:test';
import assert from 'node:assert/strict';
import v8 from 'node:v8';
import { runInNewContext } from 'node:vm';
import { createCorrectionStore } from '../../plugin/correction-store.js';
import { createSessionController } from '../../plugin/correction-sessions.js';
import { createReplacementBookLoader } from '../../plugin/find-replace.js';
import { plugin, waitFor, createFakeOtzaria, createStorage } from './page-harness.mjs';

v8.setFlagsFromString('--expose_gc');
const gc = runInNewContext('gc');
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
async function collected(ref) {
  for (let i = 0; i < 20; i++) { await tick(); gc(); if (ref.deref() === undefined) return true; }
  return false;
}

test('memory: a released replacement source is collectable, a retained one is not', async () => {
  const text = Array.from({ length: 2000 }, (_, i) => `פסקה ${i}`).join('\n');
  const call = async (method, args) => method === 'library.getBookDetails' ? { source: 'library', type: 'text', lineCount: 2000 }
    : text.slice(args.offset, args.offset + args.limit);
  const loader = createReplacementBookLoader(call, { schedule: () => 0, cancel: () => {} });
  const live = { sessionId: 's', bookUid: 'id:1', bookId: 'ספר', libraryVersion: '1' };
  let book = await loader.load(live);
  const ref = new WeakRef(book); book = null;
  assert.equal(await collected(ref), false, 'kept while its session is live');
  loader.retain(() => false);
  assert.equal(await collected(ref), true, 'released when the session ended');
});

test('memory: the snapshot of an ended and saved session is collectable', async () => {
  const host = createFakeOtzaria(), storage = createStorage(), call = host.instance(storage);
  const controller = createSessionController({ call, store: createCorrectionStore(call) });
  const { sessionId } = await controller.begin(host.openTab('id:1'));
  host.edit(sessionId, 0, 'נוסח ארוך '.repeat(1000));
  let event = host.endByUser(sessionId);
  const ref = new WeakRef(event.snapshot.changes);
  await controller.ended(event); event = null;
  assert.equal(await collected(ref), true);
});

test('memory: 100 edit cycles settle (heap after 100 is close to after 50)', async () => {
  const host = createFakeOtzaria(), storage = createStorage(), call = host.instance(storage);
  const store = createCorrectionStore(call), controller = createSessionController({ call, store });
  const cycle = async i => {
    const { sessionId } = await controller.begin(host.openTab('id:1'));
    host.edit(sessionId, i % 4, `נוסח ${i} `.repeat(200));
    await controller.ended(host.endByUser(sessionId));
    for (const item of (await store.load()).books.get('id:1').pending) await store.resolve('id:1', item.key, 'dismissed');
    await store.compact(await store.load(), 'id:1');
  };
  for (let i = 0; i < 20; i++) await cycle(i);
  const heap = async () => { for (let i = 0; i < 3; i++) { await tick(); gc(); } return process.memoryUsage().heapUsed; };
  for (let i = 20; i < 50; i++) await cycle(i);
  const at50 = await heap();
  for (let i = 50; i < 100; i++) await cycle(i);
  const at100 = await heap();
  // Tombstones and decision records are small; text payloads must not accumulate.
  assert.ok(at100 - at50 < 2 * 1024 * 1024, `heap grew ${Math.round((at100 - at50) / 1024)} KiB over 50 cycles`);
});

test('memory: leaving the history screen releases its cards', async () => {
  const host = createFakeOtzaria(), storage = createStorage(), store = createCorrectionStore(storage.call);
  await store.saveVersion({ bookUid: 'id:1', bookId: 'ספר', libraryVersion: '1', draftId: 'd', version: 1, conflicts: [],
    changes: Array.from({ length: 20 }, (_, i) => ({ sectionIndex: i, originalSourceText: `מקור ${i}`, originalText: `מקור ${i}`, proposedText: `תיקון ${i}` })) });
  for (const item of (await store.load()).books.get('id:1').pending) {
    await store.resolve('id:1', item.key, 'sent', { result: { reportId: `r${item.sectionIndex}`, status: 'sent' }, sectionIndex: item.sectionIndex,
      originalText: item.originalText, proposedText: item.proposedText });
  }
  const page = await plugin({ host, storage });
  await waitFor(() => page.rpcCalls.some(c => c.method === 'reader.listCorrectionDrafts'), 'booted');
  page.el('nav-history').click();
  await waitFor(() => page.el('history-list').children.length === 20, 'history shown');
  const ref = new WeakRef(page.el('history-list').children[0]);
  page.el('nav-work').click();
  assert.equal(page.el('history-list').children.length, 0);
  assert.equal(await collected(ref), true, 'cards collectable');
  page.el('nav-history').click();
  await waitFor(() => page.el('history-list').children.length === 20, 'rebuilt when reopened');
});
