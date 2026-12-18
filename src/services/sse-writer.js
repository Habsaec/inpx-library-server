/**
 * Backpressure-aware writer for long-lived admin SSE streams.
 *
 * res.write() only queues bytes when its buffer is above the high-water mark; ignoring its
 * boolean result lets a slow (or deliberately non-reading) client grow the ServerResponse
 * buffer without bound. While the socket is backpressured we stop enqueueing live updates
 * (they are a monitoring feed, so dropping intermediate ones is fine until 'drain').
 * If the already buffered data exceeds maxBufferedBytes the connection is closed; an
 * EventSource client reconnects and receives a fresh snapshot.
 */
export function createSseWriter(res, onClose, { maxBufferedBytes = 4 * 1024 * 1024 } = {}) {
  let blocked = false;
  let closed = false;

  const close = () => {
    if (closed) return;
    closed = true;
    try { onClose?.(); } catch { /* ignore */ }
  };

  return {
    get blocked() { return blocked; },
    write(chunk) {
      if (closed || res.destroyed || res.writableEnded) {
        close();
        return false;
      }
      if (blocked) {
        if ((Number(res.writableLength) || 0) > maxBufferedBytes) {
          close();
          try { res.destroy?.(); } catch { /* ignore */ }
          return false;
        }
        return true; // dropped this live update until the client drains the buffer
      }
      try {
        if (res.write(chunk) === false) {
          blocked = true;
          res.once?.('drain', () => { blocked = false; });
        }
        return true;
      } catch {
        close();
        try { res.destroy?.(); } catch { /* ignore */ }
        return false;
      }
    }
  };
}
