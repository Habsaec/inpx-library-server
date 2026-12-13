import cluster from 'node:cluster';

/**
 * Returns true in single-process mode or in the active cluster leader worker.
 * Uses INPX_CLUSTER_LEADER (assigned and re-assigned on leader crash by server-entry.js)
 * with a fallback to worker.id === 1 for custom cluster launchers.
 */
export function isClusterLeader() {
  if (!cluster.isWorker) return true;
  if ('INPX_CLUSTER_LEADER' in process.env) {
    return process.env.INPX_CLUSTER_LEADER === '1';
  }
  return cluster.worker?.id === 1;
}
