// Work counts for the books, search and marks tasks of the performance plan
// (issue #1, tasks 11-13). Each fails on the commit before them.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as marks from '../../plugin/reader-marks.js';
import * as replace from '../../plugin/find-replace.js';
import * as bookModule from '../../plugin/book.js';

const pendingState = count => ({ books: new Map([['id:1', { bookUid: 'id:1', bookId: 'ספר', pending: Array.from({ length: count }, (_, i) => ({
  key: `k${i}`, sectionIndex: i, originalText: `מילה ${i} כאן`, proposedText: `מילה ${i} שם` })) }]]) });
const diffs = () => marks.markStats?.diffs ?? NaN;

test('P1-13: 1,000 proposals with one target each diff only what the 300 marks need', () => {
  const before = diffs();
  const targets = marks.markTargets(pendingState(1000));
  assert.equal(targets.length, 300);
  assert.equal(diffs() - before, 300);
  assert.equal(targets[299].sectionIndex, 299, 'the same first 300, in order');
});

test('P1-13: an unchanged sync does not diff again; a changed proposal is diffed alone', async () => {
  const calls = [];
  const reader = marks.createReaderMarks(async (method, args) => {
    calls.push(method);
    if (method === 'reader.findTextOccurrences') return { results: [{ range: { start: { utf16: 5 }, end: { utf16: 8 } } }] };
    return true;
  });
  const state = pendingState(50);
  const first = diffs(); await reader.sync(state, true);
  assert.equal(diffs() - first, 50);
  const second = diffs(); await reader.sync(pendingState(50), true);
  assert.equal(diffs() - second, 0, 'nothing diffed again');
  const changed = pendingState(50); changed.books.get('id:1').pending[7].proposedText = 'מילה 7 אחרת';
  const third = diffs(); await reader.sync(changed, true);
  assert.equal(diffs() - third, 1);
});

function lineBook(lines) {
  return { identity: { bookId: 'ספר', bookUid: 'id:1' }, rawLines: lines, sections: lines.map((text, index) => ({ index, text })) };
}
const snapshot = (changes = [], capabilities) => ({ sessionId: 's', bookUid: 'id:1', bookId: 'ספר', libraryVersion: '1', revision: 1, changes, ...(capabilities ? { capabilities } : {}) });

test('P1-12: a provable paragraph-limit overflow stops the scan early', () => {
  const lines = Array.from({ length: 20000 }, (_, i) => `שורה ${i} עם מילה`);
  const before = replace.planStats?.sectionsScanned ?? NaN;
  assert.throws(() => replace.planReplacements(lineBook(lines), snapshot(), { query: 'מילה', replacement: 'תיבה' }),
    error => error.code === 'error.limit_exceeded');
  const scanned = (replace.planStats?.sectionsScanned ?? NaN) - before;
  assert.ok(scanned <= 501, `${scanned} paragraphs scanned`);
});

test('P1-12: an overflow that later paragraphs undo is not rejected early', () => {
  const lines = Array.from({ length: 1000 }, () => 'אלף');
  // 600 earlier changes, every one reverted by this replacement.
  const changes = Array.from({ length: 600 }, (_, i) => ({ sectionIndex: i, originalSourceText: 'אלף', originalText: 'אלף', proposedText: 'בית' }));
  const plan = replace.planReplacements(lineBook(lines), snapshot(changes), { query: 'בית', replacement: 'אלף' });
  assert.equal(plan.changes.length, 0);
  assert.equal(plan.occurrences, 600);
});

test('P1-12: an aborted plan stops before the next slice, and the async plan equals the sync one', async () => {
  const lines = Array.from({ length: 5000 }, (_, i) => i % 3 ? `שורה ${i}` : `שורה ${i} מילה`);
  const book = lineBook(lines), options = { query: 'מילה', replacement: 'תיבה' };
  assert.equal(typeof replace.planReplacementsAsync, 'function');
  const expected = replace.planReplacements(book, snapshot([], { maxChanges: 5000 }), options);
  const actual = await replace.planReplacementsAsync(book, snapshot([], { maxChanges: 5000 }), options, { sliceMs: 0 });
  assert.deepEqual(actual, expected);
  const abort = new AbortController();
  const before = replace.planStats.sectionsScanned;
  let pauses = 0;
  await assert.rejects(replace.planReplacementsAsync(book, snapshot([], { maxChanges: 5000 }), options,
    { signal: abort.signal, sliceMs: 0, pause: async () => { if (++pauses === 2) abort.abort(); } }), { name: 'AbortError' });
  assert.ok(replace.planStats.sectionsScanned - before < 1000, 'stopped early');
});

function hostBook(text, { hang = false } = {}) {
  const reads = [];
  const call = async (method, args) => {
    if (method === 'library.getBookDetails') return { source: 'library', type: 'text', lineCount: text.split('\n').length };
    if (method === 'library.getBookContent') {
      reads.push(args.offset);
      if (hang && args.offset > 0) return new Promise(() => {});
      return text.slice(args.offset, args.offset + args.limit);
    }
    throw new Error(method);
  };
  return { call, reads };
}

test('P1-11/12: the replacement loader keeps no joined text, shares a load, and stops it when its last user cancels', async () => {
  const text = Array.from({ length: 4000 }, (_, i) => `פסקה ${i}`).join('\n');
  const host = hostBook(text);
  const loader = replace.createReplacementBookLoader(host.call, { schedule: () => 0, cancel: () => {} });
  const live = { sessionId: 's', bookUid: 'id:1', bookId: 'ספר', libraryVersion: '1' };
  const book = await loader.load(live);
  assert.equal('originalText' in book, false, 'no joined copy of the book');
  assert.equal('start' in book.sections[0], false);
  assert.equal(book.sections[5].text, 'פסקה 5'); assert.equal(book.rawLines[5], 'פסקה 5');
  // Reused while the session is live, released when it is not.
  const reads = host.reads.length;
  await loader.load(live); assert.equal(host.reads.length, reads);
  loader.retain(() => false); await loader.load(live); assert.ok(host.reads.length > reads);

  const slow = hostBook(text.repeat(3), { hang: true });
  const shared = replace.createReplacementBookLoader(slow.call, { schedule: () => 0, cancel: () => {} });
  const first = new AbortController(), second = new AbortController();
  const a = shared.load(live, undefined, { signal: first.signal }), b = shared.load(live, undefined, { signal: second.signal });
  await new Promise(resolve => setTimeout(resolve, 10));
  first.abort(); await assert.rejects(a, { name: 'AbortError' });
  assert.equal(shared.loaded, false);
  second.abort(); await assert.rejects(b, { name: 'AbortError' });
  const stopped = slow.reads.length;
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(slow.reads.length, stopped, 'no further chunk requested after the last user left');
});

test('P1-11: an idle source is released by its timer', async () => {
  const host = hostBook('אלף\nבית');
  let fire;
  const loader = replace.createReplacementBookLoader(host.call, { schedule: fn => { fire = fn; return 1; }, cancel: () => {} });
  const live = { sessionId: 's', bookUid: 'id:1', bookId: 'ספר', libraryVersion: '1' };
  await loader.load(live); assert.equal(loader.loaded, true);
  fire(); assert.equal(loader.loaded, false);
});

test('P1-11: UTF-8 size is counted without an encoded copy and matches TextEncoder', () => {
  assert.equal(typeof bookModule.utf8Length, 'function');
  for (const text of ['', 'abc', 'שלום', 'אָ֑בג', '😀x😀', '\uD800', 'a\uDC00b', '\uD83D', 'x😀\uD83D']) {
    assert.equal(bookModule.utf8Length(text), new TextEncoder().encode(text).length, JSON.stringify(text));
  }
});
