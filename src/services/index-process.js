import { receiveIndexPressure } from './index-pressure.js';
import { serveJob } from './background-process.js';

serveJob(async (job, report) => {
  process.on('message', receiveIndexPressure);
  const { mirrorIndexingLogsToDataFile } = await import('./file-log.js');
  mirrorIndexingLogsToDataFile();
  const { executeIndexScan, mergeSeriesQualifierDuplicates } = await import('../inpx.js');
  if (job.type === 'mergeSeries') return mergeSeriesQualifierDuplicates();
  const { useParentIndexLease } = await import('../db/fts-maintenance.js');
  useParentIndexLease();
  return executeIndexScan(job, report);
});
