import { workingSetSample } from '../../services/working-set.js';
import { asyncHandler } from '../../utils/async-handler.js';
import fs from 'node:fs';
import { ApiErrorCode, apiFail } from '../../api-errors.js';
import { requireAdminApi } from '../../middleware/auth.js';
import {
  parseSystemEventsFilters, flushSystemEventsQueue, getRecentSystemEvents, subscribeSystemEvents
} from '../../services/system-events.js';
import { getRecentRuntimeLogs, subscribeRuntimeLogs, getRuntimeLogFilePath } from '../../services/runtime-logs.js';
import { markStreamingResponse } from '../../services/perf-metrics.js';
import { createSseWriter } from '../../services/sse-writer.js';
import { getIndexStatus } from '../../inpx.js';
import { SYSTEM_EVENTS_MAX_COUNT } from '../../constants.js';

export function registerAdminMonitoringRoutes(app, { getOperationsSnapshot, getServiceValidation }) {
  app.get('/monitoring/snapshot', requireAdminApi, asyncHandler(async (req, res) => {
    await flushSystemEventsQueue();
    if (res.destroyed) return;
    const indexStatus = getIndexStatus({ refreshFts: false });
    const validation = getServiceValidation();
    const ready = {
      ok: !indexStatus.error && validation.ok,
      indexing: indexStatus.active,
      indexedAt: indexStatus.indexedAt,
      error: indexStatus.error || '',
      validation
    };
    res.json({
      health: { ok: true, service: 'inpx-library', time: new Date().toISOString() },
      ready, indexStatus, operations: getOperationsSnapshot(), events: getRecentSystemEvents()
    });
  }));

  app.get('/api/operations', requireAdminApi, asyncHandler(async (req, res) => {
    await flushSystemEventsQueue();
    if (res.destroyed) return;
    res.json({
      indexStatus: getIndexStatus({ refreshFts: false }),
      operations: getOperationsSnapshot(),
      ...(req.query.memory === '1' ? { workingSet: workingSetSample() } : {}),
      events: getRecentSystemEvents()
    });
  }));

  app.get('/api/admin/system-events', requireAdminApi, asyncHandler(async (req, res) => {
    await flushSystemEventsQueue();
    if (res.destroyed) return;
    const filters = parseSystemEventsFilters(req.query);
    const result = getRecentSystemEvents({
      page: 1, pageSize: SYSTEM_EVENTS_MAX_COUNT,
      level: filters.level, category: filters.category
    });
    res.json({ ok: true, events: result.items, total: result.total });
  }));

  app.get('/api/admin/system-events/stream', requireAdminApi, asyncHandler(async (req, res) => {
    await flushSystemEventsQueue();
    if (res.destroyed) return;
    const filters = parseSystemEventsFilters(req.query);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
    markStreamingResponse(res);
    const initial = getRecentSystemEvents({
      page: 1, pageSize: SYSTEM_EVENTS_MAX_COUNT,
      level: filters.level, category: filters.category
    });

    let unsubscribe = null;
    let heartbeat = null;
    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (heartbeat !== null) clearInterval(heartbeat);
      if (unsubscribe !== null) unsubscribe();
    };

    res.on('error', cleanup);
    res.on('close', cleanup);
    req.on('close', cleanup);

    const sse = createSseWriter(res, cleanup);
    if (!sse.write(`data: ${JSON.stringify({ type: 'snapshot', events: initial.items, total: initial.total })}\n\n`)) {
      return;
    }

    unsubscribe = subscribeSystemEvents((event) => {
      if (filters.level && event.level !== filters.level) return;
      if (filters.category && event.category !== filters.category) return;
      sse.write(`data: ${JSON.stringify({ type: 'event', event })}\n\n`);
    });
    heartbeat = setInterval(() => {
      sse.write(': ping\n\n');
    }, 15000);
  }));

  app.get('/api/admin/runtime-logs', requireAdminApi, (req, res) => {
    const limit = Math.max(50, Math.min(5000, Math.floor(Number(req.query.limit) || 500)));
    res.json({ ok: true, logs: getRecentRuntimeLogs(limit) });
  });

  app.get('/api/admin/runtime-logs/stream', requireAdminApi, (req, res) => {
    const limit = Math.max(50, Math.min(5000, Math.floor(Number(req.query.limit) || 500)));
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
    markStreamingResponse(res);

    let unsubscribe = null;
    let heartbeat = null;
    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (heartbeat !== null) clearInterval(heartbeat);
      if (unsubscribe !== null) unsubscribe();
    };

    res.on('error', cleanup);
    res.on('close', cleanup);
    req.on('close', cleanup);

    const sse = createSseWriter(res, cleanup);
    if (!sse.write(`data: ${JSON.stringify({ type: 'snapshot', logs: getRecentRuntimeLogs(limit) })}\n\n`)) {
      return;
    }

    unsubscribe = subscribeRuntimeLogs((entry) => {
      sse.write(`data: ${JSON.stringify({ type: 'log', entry })}\n\n`);
    });
    heartbeat = setInterval(() => {
      sse.write(': ping\n\n');
    }, 15000);
  });

  app.get('/api/admin/runtime-logs/download', requireAdminApi, (req, res) => {
    try {
      const logPath = getRuntimeLogFilePath();
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const fileName = `runtime-logs-${stamp}.log`;
      if (!fs.existsSync(logPath)) {
        const lines = getRecentRuntimeLogs(2000)
          .map((item) => {
            let line = `[${item.createdAt}]${item.createdAtIso ? ` (${item.createdAtIso})` : ''} ${String(item.level || '').toUpperCase()} [${item.source}]${item.pid != null ? ` pid=${item.pid}` : ''}${item.hostname ? ` host=${item.hostname}` : ''} ${item.message}`;
            if (item.meta && typeof item.meta === 'object') {
              try { line += ` | ${JSON.stringify(item.meta)}`; } catch { line += ' | [meta]'; }
            }
            return line;
          })
          .join('\n');
        res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
        res.type('text/plain; charset=utf-8');
        return res.send(`${lines}\n`);
      }
      res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
      res.type('text/plain; charset=utf-8');
      const logStream = fs.createReadStream(logPath);
      logStream.on('error', () => { logStream.destroy(); if (!res.headersSent) res.status(500).end(); });
      res.on('close', () => { if (!res.writableFinished) logStream.destroy(); });
      logStream.pipe(res);
    } catch (error) {
      return apiFail(res, 500, ApiErrorCode.INTERNAL, `Failed to export logs: ${error.message}`);
    }
  });
}
