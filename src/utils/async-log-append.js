import fs from 'node:fs';

/*
 * Неблокирующая запись строк лога. `fs.appendFileSync` в логгере останавливал event loop
 * на 2–3 с (профиль: writeFileUtf8 из logSystemEvent), когда ОС/антивирус задерживали запись
 * в большой runtime.log. Строки копятся в памяти и пишутся пачкой через fs.promises.appendFile
 * (open-append-close, как раньше, чтобы ротация по rename продолжала работать).
 */

const MAX_PENDING_BYTES = 8 * 1024 * 1024;
const queues = new Map();

function getQueue(filePath) {
  let q = queues.get(filePath);
  if (!q) {
    q = { chunks: [], bytes: 0, pending: null };
    queues.set(filePath, q);
  }
  return q;
}

function takeAll(q) {
  const data = q.chunks.join('');
  q.chunks = [];
  q.bytes = 0;
  return data;
}

async function flush(filePath, q) {
  try {
    while (q.chunks.length) {
      const data = takeAll(q);
      try { await fs.promises.appendFile(filePath, data, 'utf8'); } catch { /* best-effort */ }
    }
  } finally {
    queues.delete(filePath);
  }
}

export function appendLineAsync(filePath, text) {
  if (!filePath || !text) return;
  /* Диск завис — не растим память бесконечно, теряем новые строки. */
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > MAX_PENDING_BYTES) return;
  const q = getQueue(filePath);
  if (q.bytes + bytes > MAX_PENDING_BYTES) return;
  q.chunks.push(text);
  q.bytes += bytes;
  q.pending ??= new Promise(resolve => setImmediate(resolve)).then(() => flush(filePath, q));
}

export async function drainAsyncLogs() {
  while (queues.size) await Promise.all(Array.from(queues.values(), q => q.pending));
}

/** Синхронно дописывает всё, что ещё не ушло на диск (вызывается на выходе процесса). */
export function flushAsyncLogsSync() {
  for (const [filePath, q] of queues) {
    const data = takeAll(q);
    if (!data) continue;
    try { fs.appendFileSync(filePath, data, 'utf8'); } catch { /* best-effort */ }
  }
}

process.on('exit', flushAsyncLogsSync);
