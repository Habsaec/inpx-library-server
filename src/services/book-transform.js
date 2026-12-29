import { Worker } from 'node:worker_threads';

export const limit = 48 * 1024 * 1024;

export async function transform(data, ext, fields) {
  if (!data.length || data.length > limit) throw Error('Invalid size');
  const worker = new Worker(new URL('./book-edit-worker.js', import.meta.url), {
    execArgv: [],
    workerData: { job: 'edit-book', data, ext, fields },
    resourceLimits: { maxOldGenerationSizeMb: 384 }
  });
  let timer;
  try {
    const result = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(Error('Edit timeout')), 60000);
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.once('exit', () => reject(Error('Worker exited')));
    });
    if (!result.length || result.length > limit) throw Error('Invalid output size');
    return Buffer.from(result.buffer, result.byteOffset, result.byteLength);
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}
