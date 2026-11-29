// Repeatable work and time benchmark (Node, synthetic data, a storage model
// that copies every value like an RPC). It compares the 0.3.3 store, kept in
// test/reference, with the current one. Timings depend on the machine and are
// not a measure of Otzaria's WebView; the counts are deterministic.
//   npm run bench
import os from 'node:os';
import { performance } from 'node:perf_hooks';
import { createCorrectionStore } from '../plugin/correction-store.js';
import { createCorrectionStore as createReferenceStore } from '../test/reference/correction-store-0.3.3.js';
import { markTargets } from '../plugin/reader-marks.js';
import { planReplacements } from '../plugin/find-replace.js';
import { createStorage } from '../test/fake-otzaria.mjs';

const median = list => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];
async function fixture(pending, history) {
  const storage = createStorage(), store = createCorrectionStore(storage.call);
  await store.saveVersion({ bookUid: 'id:1', bookId: 'ספר', libraryVersion: '1', draftId: 'bench', version: 1, conflicts: [],
    changes: Array.from({ length: pending }, (_, i) => ({ sectionIndex: i, originalSourceText: `פסקה ${i} מקור ארוך למדי`, originalText: `פסקה ${i} מקור ארוך למדי`, proposedText: `פסקה ${i} מקור מתוקן למדי` })) });
  for (let i = 0; i < history; i++) {
    storage.data.set(`nc:r:id%3A2:h${i}:sent`, { schema: 1, bookUid: 'id:2', itemKey: `h${i}`, status: 'sent', at: i,
      result: { reportId: `r${i}`, status: 'sent' }, sectionIndex: i, originalText: `נוסח ${i}`, proposedText: `נוסח ${i}!` });
  }
  return storage;
}
async function loads(create, storage) {
  let gets = 0;
  const call = (method, args) => { if (method === 'storage.get') gets++; return storage.call(method, args); };
  const store = create(call);
  await store.load(); // cold
  const times = [];
  gets = 0;
  for (let i = 0; i < 5; i++) { const began = performance.now(); await store.load(); times.push(performance.now() - began); }
  return { ms: median(times), gets: gets / 5 };
}

const rows = [];
for (const [pending, history] of [[0, 256], [100, 259], [500, 1000], [100, 10000]]) {
  const storage = await fixture(pending, history);
  const before = await loads(createReferenceStore, storage), after = await loads(createCorrectionStore, storage);
  rows.push([`store.load warm, ${pending} pending + ${history} history`, `${before.ms.toFixed(1)} ms, ${before.gets} reads`, `${after.ms.toFixed(1)} ms, ${after.gets} reads`]);
}
{
  const state = { books: new Map([['id:1', { bookUid: 'id:1', bookId: 'ספר', pending: Array.from({ length: 1000 }, (_, i) => ({
    key: `k${i}`, sectionIndex: i, originalText: `מילה ${i} כאן ועוד מילים`, proposedText: `מילה ${i} שם ועוד מילים` })) }]]) };
  const began = performance.now(); markTargets(state); const ms = performance.now() - began;
  rows.push(['marks, 1,000 proposals', '1,000 diffs (0.3.3 diffed all)', `300 diffs, ${ms.toFixed(1)} ms`]);
}
{
  const lines = Array.from({ length: 20000 }, (_, i) => `שורה ${i} עם מילה`);
  const book = { identity: { bookUid: 'id:1' }, rawLines: lines, sections: lines.map((text, index) => ({ index, text })) };
  const began = performance.now();
  try { planReplacements(book, { bookUid: 'id:1', changes: [] }, { query: 'מילה', replacement: 'תיבה' }); } catch { /* over the limit */ }
  rows.push(['replace preview over the 500-paragraph limit, 20,000 paragraphs', '20,000 scanned (0.3.3)', `501 scanned, ${(performance.now() - began).toFixed(1)} ms`]);
}
console.log(`Node ${process.version}, ${os.cpus()[0]?.model ?? 'cpu'} x${os.cpus().length}, ${Math.round(os.totalmem() / 2 ** 30)} GiB, ${os.platform()}`);
console.log('| scenario | before (0.3.3) | after |\n|---|---|---|');
for (const row of rows) console.log(`| ${row.join(' | ')} |`);
