import { fork } from 'node:child_process';
import { setPriority, constants } from 'node:os';

const children = new Set();

export function launchBackground(url, args = []) {
  const child = fork(url, args, {
    windowsHide: true, execArgv: [], serialization: 'advanced'
  });
  children.add(child);
  child.once('close', () => children.delete(child));
  return child;
}

export function stopBackgroundProcesses() {
  for (const child of children) child.kill();
}

export function startBackgroundProcess() {
  // A slow disk or shared CPU can still affect readers. Prefer interactive work.
  try { setPriority(0, constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* restricted host */ }
  process.once('disconnect', () => process.exit(1));
}

export function serveJob(run) {
  startBackgroundProcess();
  process.once('message', async input => {
    const report = progress => process.send({ progress });
    try {
      const result = await run(input, report);
      process.send({ result }, () => process.exit(0));
    } catch (error) {
      process.send({ error: error.message || String(error), code: error.code }, () => process.exit(1));
    }
  });
}

// Wait for exit even after the last message: release file handles before rename.
export function runBackground(url, input, onProgress) {
  return new Promise((resolve, reject) => {
    const child = launchBackground(url);
    let response, failure;
    function abort(error) {
      failure ??= error;
      if (child.pid) child.kill();
      else reject(error);
    }
    child.once('error', abort);
    child.on('message', message => {
      if ('progress' in message) {
        try { onProgress?.(message.progress, child.pid); } catch (error) { abort(error); }
      } else response = message;
    });
    child.once('close', (code, signal) => {
      if (failure) reject(failure);
      else if (response?.error) reject(Object.assign(Error(response.error), { code: response.code }));
      else if (code !== 0 || !response) reject(Error(`Background process exited (${signal || code})`));
      else resolve(response.result);
    });
    try { child.send(input, error => { if (error) abort(error); }); }
    catch (error) { abort(error); }
  });
}
