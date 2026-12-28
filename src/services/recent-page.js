import { getRecentArrivals } from '../inpx.js';
import { getStaleOrScheduleAsync } from './cache.js';

// All three clients pass resolved language constraints. Keep the read marker
// suffix compatible with invalidateUserPageCaches and out of shared pages.
export function getCachedRecentPage(options) {
  const { hideReadUser = '', ...filters } = options;
  const key = `library:recent:grouped:${JSON.stringify(filters)}:r:${hideReadUser}`;
  return getStaleOrScheduleAsync(key, () => getRecentArrivals(options, { background: true }));
}
