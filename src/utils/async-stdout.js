/**
 * Неблокирующая запись `process.stdout` / `process.stderr`, когда они перенаправлены
 * в регулярный файл.
 *
 * Зачем: `scripts/server-control.js` запускает сервер с `stdio: ['ignore', logFd, logFd]`,
 * поэтому `console.*` пишет в `data/server.log`. Node выполняет запись в файл синхронно
 * (файлы — sync и на Windows, и на POSIX), и когда ОС/антивирус/медленный носитель задерживает
 * запись, main thread (event loop) встаёт на 2–4 с — те самые `[perf] event loop stalled`.
 * `aa24d56` уже сделал асинхронной запись в `runtime.log`/`index.log`, но stdout-поток остался
 * синхронным. Здесь строки копятся в памяти и уходят в fd через асинхронный `fs.write`
 * (threadpool): штатное завершение ждёт, пока очередь допишется.
 *
 * Очередь одна на все обёрнутые потоки. Раньше stdout и stderr имели каждая свою очередь и
 * два `fs.write` в threadpool могли завершиться в любом порядке: строки 1 (stdout), 2 (stderr),
 * 3 (stdout) попадали в общий `server.log` как 1, 3, 2. Один писатель и FIFO сохраняют
 * последовательность вызовов, даже когда оба fd указывают на один файл.
 *
 * TTY и pipe (Docker, терминал) не трогаем: там запись либо уже неблокирующая (Linux pipe),
 * либо нужна интерактивность, а менять поведение логирования без нужды нельзя.
 *
 * При переполнении без активной записи можно дописать очередь синхронно.
 * Если асинхронная запись уже идёт, пропускаем лишние записи и отмечаем это в журнале.
 */
import fs from 'node:fs';

const MAX_PENDING_BYTES = 4 * 1024 * 1024;
const MAX_PENDING_RECORDS = 4096;

/** FIFO записей всех обёрнутых потоков: `{ fd, buffer, origWrite }`. */
let pending = [];
let pendingBytes = 0;
let writing = false;
let scheduled = false;
let dropped = null;
const drainWaiters = [];
/** Потоки, которые уже обёрнуты (fd может переиспользоваться между тестами). */
const installedStreams = new WeakSet();
let installed = false;
let exitHookInstalled = false;

function normalizeChunk(chunk, encoding) {
  if (typeof chunk === 'string') {
    return Buffer.from(chunk, encoding && encoding !== 'buffer' ? encoding : 'utf8');
  }
  if (ArrayBuffer.isView(chunk)) {
    return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  return Buffer.from(String(chunk), 'utf8');
}

/** Дописывает весь буфер; частичная запись (короткий write) дозаливается повторно. */
function writeAll(fd, data, done) {
  let offset = 0;
  const step = () => {
    fs.write(fd, data, offset, data.length - offset, null, (error, written) => {
      /* stdout — best-effort: ошибка диска/закрытый fd не должны ронять процесс. */
      if (error || !written) {
        done();
        return;
      }
      offset += written;
      if (offset < data.length) {
        step();
        return;
      }
      done();
    });
  };
  step();
}

function flushNext() {
  if (writing) return;
  if (!pending.length && dropped) {
    const { fd, count } = dropped;
    dropped = null;
    const buffer = Buffer.from(`[log] dropped ${count} stdout/stderr writes (log backlog limit)\n`);
    pending.push({ fd, buffer });
    pendingBytes += buffer.length;
  }
  if (!pending.length) {
    for (const resolve of drainWaiters.splice(0)) resolve();
    return;
  }
  writing = true;
  const record = pending.shift();
  writeAll(record.fd, record.buffer, () => {
    pendingBytes -= record.buffer.length;
    writing = false;
    flushNext();
  });
}

function scheduleFlush() {
  if (scheduled || writing) return;
  scheduled = true;
  setImmediate(() => {
    scheduled = false;
    flushNext();
  });
}

function enqueue(record, copyBytes) {
  if (!record.buffer.length) return;
  if (pendingBytes + record.buffer.length > MAX_PENDING_BYTES || pending.length >= MAX_PENDING_RECORDS) {
    if (writing) {
      dropped ??= { fd: record.fd, count: 0 };
      dropped.count += 1;
      return;
    }
    flushAllSync();
    try {
      record.origWrite(record.buffer);
    } catch {
      /* best-effort */
    }
    return;
  }
  // The callback allows reuse before fs.write runs. Copy only accepted binary chunks.
  if (copyBytes) record.buffer = Buffer.from(record.buffer);
  pending.push(record);
  pendingBytes += record.buffer.length;
  scheduleFlush();
}

/**
 * Оборачивает запись одного потока, если `fd` — регулярный файл.
 * Экспортируется отдельно для тестов (в рантайме вызывается из `installAsyncStdout`).
 * @returns {boolean} true, если поток обёрнут
 */
export function installAsyncStream(stream, fd) {
  if (!stream || typeof stream.write !== 'function' || installedStreams.has(stream)) return false;
  let stat = null;
  try {
    stat = fs.fstatSync(fd);
  } catch {
    return false;
  }
  /* TTY, pipe и сокеты не трогаем: там поведение прежнее. */
  if (!stat.isFile() || stream.isTTY) return false;

  const origWrite = stream.write.bind(stream);
  installedStreams.add(stream);

  stream.write = (chunk, encoding, callback) => {
    if (typeof encoding === 'function') {
      callback = encoding;
      encoding = undefined;
    }
    if (chunk !== null && chunk !== undefined) {
      enqueue({ fd, buffer: normalizeChunk(chunk, encoding), origWrite }, ArrayBuffer.isView(chunk));
    }
    if (typeof callback === 'function') process.nextTick(callback);
    /* Синхронный stdout всегда возвращал true; контракт Writable сохраняем. */
    return true;
  };
  return true;
}

/** Точка принудительного выхода. Активную запись нельзя обогнать синхронным сбросом. */
function flushAllSync() {
  if (writing || !pending.length) return;
  const rest = pending;
  pending = [];
  pendingBytes = 0;
  for (const record of rest) {
    try {
      record.origWrite(record.buffer);
    } catch {
      /* best-effort, как и асинхронная запись */
    }
  }
}

export function drainAsyncStdout() {
  return new Promise((resolve) => {
    drainWaiters.push(resolve);
    flushNext();
  });
}

/**
 * Ставит асинхронную обёртку над `process.stdout`/`process.stderr`, если они — файлы.
 * Идемпотентна; при TTY/pipe ничего не делает.
 * @returns {boolean} true, если хотя бы один поток обёрнут
 */
export function installAsyncStdout() {
  if (installed) return false;
  installed = true;
  let wrapped = 0;
  if (installAsyncStream(process.stdout, 1)) wrapped += 1;
  if (installAsyncStream(process.stderr, 2)) wrapped += 1;
  if (wrapped > 0 && !exitHookInstalled) {
    exitHookInstalled = true;
    process.on('exit', flushAllSync);
  }
  return wrapped > 0;
}
