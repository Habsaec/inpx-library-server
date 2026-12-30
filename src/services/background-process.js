import { runDispatchedTask } from './task-dispatcher.js';
import { fork } from 'node:child_process';
import { setPriority, constants } from 'node:os';
import { memoryMB } from './resources.js';

const children = new Map();
export function backgroundChildren() {
  return Array.from(children, ([child, name]) => ({ pid: child.pid, name }));
}

export function registerExternalChild(child, label = 'external') {
  if (!child || typeof child.once !== 'function') return () => {};
  const name = String(label || 'external').trim() || 'external';
  children.set(child, name);
  const cleanup = () => { children.delete(child); };
  child.once('close', cleanup);
  child.once('exit', cleanup);
  child.once('error', cleanup);
  return cleanup;
}

export function resolveChildRole(url, explicitRole = null) {
  if (explicitRole && String(explicitRole).trim()) return String(explicitRole).trim();
  const base = String(url || '').split(/[\\/]/).pop() || '';
  if (base.includes('db-maintenance')) return 'db-maintenance';
  if (base.includes('projection')) return 'projection';
  if (base.includes('catalog-counts')) return 'counts';
  if (base.includes('index-process')) return 'index';
  if (base.includes('book-write')) return 'book-write';
  return 'worker';
}

export function resolveChildMemoryCapMb(role, totalMemMb = memoryMB, explicitMaxOldSpaceMb = null) {
  const explicit = Number(explicitMaxOldSpaceMb);
  if (Number.isFinite(explicit) && explicit >= 64) return Math.floor(explicit);
  const mem = Number.isFinite(Number(totalMemMb)) && Number(totalMemMb) > 0 ? Number(totalMemMb) : 1024;
  switch (role) {
    case 'db-maintenance':
      return 128;
    case 'projection':
    case 'counts':
      return 160;
    case 'index':
    case 'book-write':
      return Math.min(384, Math.max(192, Math.floor(mem * 0.35)));
    default:
      return Math.min(256, Math.max(128, Math.floor(mem * 0.25)));
  }
}

export function launchBackground(url, args = [], options = {}) {
  const role = resolveChildRole(url, options?.role);
  const maxOldSpaceMb = resolveChildMemoryCapMb(role, memoryMB, options?.maxOldSpaceMb);
  const childEnv = {
    ...process.env,
    ...(options?.env && typeof options.env === 'object' ? options.env : null),
    INPX_CHILD_ROLE: role
  };
  const child = fork(url, args, {
    windowsHide: true,
    execArgv: [`--max-old-space-size=${maxOldSpaceMb}`],
    env: childEnv,
    serialization: 'advanced'
  });
  children.set(child, String(url).split(/[\\/]/).pop());
  child.once('close', () => children.delete(child));
  return child;
}

export function stopBackgroundProcesses() {
  for (const child of children.keys()) child.kill();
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
export function runBackground(url, input, onProgress, onStart, options = {}) {
  const role = resolveChildRole(url, options.role);
  const lane = role === 'book-write' ? 'file-mutation'
    : role === 'index' || role === 'counts' ? 'catalog-write' : null;
  const start = () => executeBackground(url, input, onProgress, onStart, options);
  return lane ? runDispatchedTask(lane, role, start, { timeoutMs: 120000 }) : start();
}

function executeBackground(url, input, onProgress, onStart, options) {
  return new Promise((resolve, reject) => {
    const child = launchBackground(url, [], options);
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
    try {
      child.send(input, error => { if (error) abort(error); });
      onStart?.(child);
    }
    catch (error) { abort(error); }
  });
}
