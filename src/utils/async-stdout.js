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
 * (threadpool): порядок сохраняется, на выходе процесса очередь дописывается синхронно.
 *
 * TTY и pipe (Docker, терминал) не трогаем: там запись либо уже неблокирующая (Linux pipe),
 * либо нужна интерактивность, а менять поведение логирования без нужды нельзя.
 *
 * Очередь ограничена `MAX_PENDING_BYTES` на поток: если диск завис надолго, вместо роста памяти
 * очередь дописывается синхронно и новые данные пишутся как раньше (деградация, не потеря).
 */
import fs from 'node:fs';

const MAX_PENDING_BYTES = 4 * 1024 * 1024;

/** fd → состояние очереди (по одному писателю на поток). */
const queues = new Map();
/** Потоки, которые уже обёрнуты (fd может переиспользоваться между тестами). */
const installedStreams = new WeakSet();
let installed = false;
let exitHookInstalled = false;

function normalizeChunk(chunk, encoding) {
  if (typeof chunk === 'string') {
    return Buffer.from(chunk, encoding && encoding !== 'buffer' ? encoding : 'utf8');
  }
  if (Buffer.isBuffer(chunk)) return chunk;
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

function flushQueueSync(queue) {
  if (!queue.chunks.length) return;
  const data = Buffer.concat(queue.chunks);
  queue.chunks = [];
  queue.bytes = 0;
  try {
    queue.origWrite(data);
  } catch {
    /* best-effort, как и асинхронная запись */
  }
}

function flushQueue(queue) {
  if (queue.writing || !queue.chunks.length) return;
  queue.writing = true;
  const data = Buffer.concat(queue.chunks);
  queue.chunks = [];
  queue.bytes = 0;
  writeAll(queue.fd, data, () => {
    queue.writing = false;
    if (queue.chunks.length) flushQueue(queue);
  });
}

function scheduleQueue(queue) {
  if (queue.scheduled || queue.writing) return;
  queue.scheduled = true;
  setImmediate(() => {
    queue.scheduled = false;
    flushQueue(queue);
  });
}

function enqueue(queue, buffer) {
  if (queue.bytes + buffer.length > MAX_PENDING_BYTES) {
    /* Диск завис: не растим память бесконечно — дописываем накопленное синхронно,
       дальше ведём себя как прежний синхронный stdout. Порядок строк сохраняется. */
    flushQueueSync(queue);
    try {
      queue.origWrite(buffer);
    } catch {
      /* best-effort */
    }
    return;
  }
  queue.chunks.push(buffer);
  queue.bytes += buffer.length;
  scheduleQueue(queue);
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

  const queue = {
    fd,
    chunks: [],
    bytes: 0,
    writing: false,
    scheduled: false,
    origWrite: stream.write.bind(stream)
  };
  installedStreams.add(stream);
  queues.set(fd, queue);

  stream.write = (chunk, encoding, callback) => {
    if (typeof encoding === 'function') {
      callback = encoding;
      encoding = undefined;
    }
    if (chunk !== null && chunk !== undefined) enqueue(queue, normalizeChunk(chunk, encoding));
    if (typeof callback === 'function') process.nextTick(callback);
    /* Синхронный stdout всегда возвращал true; контракт Writable сохраняем. */
    return true;
  };
  return true;
}

/** Досинхронизирует всё, что осталось в очередях (вешается на `process.exit`). */
function flushAllSync() {
  for (const queue of queues.values()) flushQueueSync(queue);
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
