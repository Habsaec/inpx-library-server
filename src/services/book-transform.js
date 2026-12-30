import { Worker } from 'node:worker_threads';

export const limit = 48 * 1024 * 1024;

export async function transform(data, ext, fields) {
  if (!data.length || data.length > limit) throw Error('Invalid size');
  const worker = new Worker(new URL('./book-edit-worker.js', import.meta.url), {
    execArgv: [],
    workerData: { job: 'edit-book', data, ext, fields },
    resourceLimits: { maxOldGenerationSizeMb: 384 }
  });
  let timer, exited = false;
  try {
    const result = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(Error('Edit timeout')), 60000);
      // Let native modules finish cleanup before the staging process exits.
      // An IPC message can arrive while the worker is still tearing down.
      let output, failure;
      worker.once('message', value => { output = value; });
      worker.once('error', error => { failure = error; });
      worker.once('exit', code => {
        exited = true;
        if (failure) reject(failure);
        else if (code !== 0 || !output) reject(Error('Worker exited'));
        else resolve(output);
      });
    });
    if (!result.length || result.length > limit) throw Error('Invalid output size');
    return Buffer.from(result.buffer, result.byteOffset, result.byteLength);
  } finally {
    clearTimeout(timer);
    if (!exited) await worker.terminate();
  }
}
