// Priorities: `urgent` (storage and unsaved-change state: saving a draft),
// `normal` (user actions and background reads) and `low` (diagnostics). At
// most four requests run; normal and low together take at most three, so one
// slot is always left for a save. Low work starts only when no normal work
// waits. A queued request whose signal aborts is dropped before it starts;
// a started one is never assumed cancelled in the host.
export function createRpcCall(host, { interval = 20, retryDelay = 100, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  now = () => Date.now(), onRetry = () => {}, contentLimit = 4 } = {}) {
  const urgent = [], normal = [], low = [];
  let running = 0, background = 0, pumping = false;
  let startGate = Promise.resolve(), lastStart = -Infinity;
  // Starts are spaced by `interval`; after a longer pause the next one starts at once.
  function reserveStart() {
    const ready = startGate.then(async () => {
      if (now() - lastStart < interval) await sleep(interval);
      lastStart = now();
    });
    startGate = ready.catch(() => {});
    return ready;
  }
  async function invoke(method, args, limited = true) {
    for (let attempt = 0; attempt < 4; attempt++) {
      if (limited) await reserveStart();
      let result;
      try { result = await host.call(method, args); }
      catch (error) {
        if (error.code !== 'error.rate_limited' && error.message !== 'Rate limit exceeded') throw error;
        result = { success: false, error: { code: 'error.rate_limited' } };
      }
      if (result.success) return result.data;
      const code = result.error?.code?.replace(/^error\./, '');
      if (code === 'rate_limited' && attempt < 3) {
        try { if (!method.startsWith('storage.') && !method.startsWith('fs.')) onRetry({ method, attempt: attempt + 1, delayMs: retryDelay * (attempt + 1), code }); } catch { /* Diagnostics cannot break retries. */ }
        await sleep(retryDelay * (attempt + 1)); continue;
      }
      const error = new Error(code === 'permission_denied'
        ? 'חסרה הרשאה לתוסף. הפעילו אותה בניהול התוספים.'
        : code === 'rate_limited' ? 'אוצריא מגבילה זמנית את קצב הבקשות. נסו שוב בעוד רגע.'
        : result.error?.message ?? 'הפעולה נכשלה.');
      error.code = result.error?.code;
      throw error;
    }
  }
  const abortError = () => new DOMException('הבקשה בוטלה.', 'AbortError');
  function enqueue(queue, item, signal) {
    if (signal?.aborted) { item.reject(abortError()); return; }
    queue.push(item);
    signal?.addEventListener('abort', () => {
      const at = queue.indexOf(item);
      if (at >= 0) { queue.splice(at, 1); item.reject(abortError()); }
    }, { once: true });
  }
  async function pump() {
    if (pumping) return;
    pumping = true;
    try {
      while (running < 4 && (urgent.length || (background < 3 && (normal.length || low.length)))) {
        const priority = urgent.length > 0;
        const item = (priority ? urgent : normal.length ? normal : low).shift();
        running++; if (!priority) background++;
        // Space request starts, not completions. Slow library reads cannot
        // occupy the slot reserved for persistence and unsaved-change state.
        invoke(item.method, item.args).then(item.resolve, item.reject).finally(() => {
          running--; if (!priority) background--; pump();
        });
      }
    } finally { pumping = false; }
  }
  // Content chunks are exempt from pacing in the host, but bounded here.
  const content = [];
  let contentRunning = 0;
  function pumpContent() {
    while (contentRunning < contentLimit && content.length) {
      const item = content.shift();
      contentRunning++;
      invoke(item.method, item.args, false).then(item.resolve, item.reject).finally(() => { contentRunning--; pumpContent(); });
    }
  }
  const call = (method, args = {}, { priority: wanted = false, signal } = {}) => new Promise((resolve, reject) => {
    const item = { method, args, resolve, reject };
    if (method === 'library.getBookContent') { enqueue(content, item, signal); pumpContent(); return; }
    const level = wanted === 'low' ? 'low' : wanted === 'normal' ? 'normal' : wanted === true || method.startsWith('storage.') || method === 'ui.setUnsavedChanges' ? 'urgent' : 'normal';
    enqueue(level === 'urgent' ? urgent : level === 'low' ? low : normal, item, signal);
    pump();
  });
  call.stats = () => ({ running, background, contentRunning, queued: { urgent: urgent.length, normal: normal.length, low: low.length, content: content.length } });
  return call;
}
