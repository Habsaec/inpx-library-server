/**
 * Tracks online users with a sliding time window.
 * Single-process mode stays purely in memory (zero SQLite overhead);
 * multi-worker cluster mode shares active-user leases via cluster-shared-state.
 */
import { createSharedOnlineTracker } from './cluster-shared-state.js';

const tracker = createSharedOnlineTracker();

export function trackUser(username) {
  tracker.trackUser(username);
}

export function getOnlineUserCount() {
  return tracker.getOnlineUserCount();
}

export function pruneOfflineUsers() {
  tracker.pruneOfflineUsers();
}
