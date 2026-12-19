/**
 * Per-user daily reading time tracker and streak calculator.
 * Stores one compact row per (username, book_id, YYYY-MM-DD local day).
 */

export const MAX_READING_TIME_BATCH_SEC = 1800; // 30 min max per heartbeat
const MAX_READING_TIME_DAY_SEC = 86400; // 24 h max per calendar day
const MIN_STREAK_DAY_SECONDS = 60; // >= 1 min counts as an active reading day

export function localDayString(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

// Minutes east of UTC. Derive dates from server time, never from a client-supplied date.
export function readingDay(req, now = new Date()) {
  const raw = req.body?.utcOffsetMinutes ?? req.headers?.['x-utc-offset-minutes'] ?? req.cookies?.readingOffset;
  if (!['number', 'string'].includes(typeof raw) || !/^-?\d{1,3}$/.test(String(raw))) return localDayString(now);
  const minutes = Number(raw);
  if (minutes < -720 || minutes > 840) return localDayString(now);
  return new Date(now.getTime() + minutes * 60_000).toISOString().slice(0, 10);
}

export function isValidIsoDay(dayStr) {
  if (typeof dayStr !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dayStr)) return false;
  const d = new Date(`${dayStr}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === dayStr;
}

function addDaysUtc(dayStr, deltaDays) {
  if (!isValidIsoDay(dayStr)) return '';
  const d = new Date(`${dayStr}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  if (Number.isNaN(d.getTime())) return '';
  return d.toISOString().slice(0, 10);
}

export function computeReadingStreaks(activeDaysAsc = [], today = localDayString()) {
  const safeToday = isValidIsoDay(today) ? today : localDayString();
  const unique = [...new Set(activeDaysAsc)].filter(isValidIsoDay).sort();
  if (!unique.length) return { currentStreakDays: 0, longestStreakDays: 0 };

  let longest = 1;
  let run = 1;
  for (let i = 1; i < unique.length; i++) {
    if (addDaysUtc(unique[i - 1], 1) === unique[i]) {
      run += 1;
      if (run > longest) longest = run;
    } else {
      run = 1;
    }
  }

  const daySet = new Set(unique);
  const yesterday = addDaysUtc(safeToday, -1);
  let anchor = daySet.has(safeToday) ? safeToday : (daySet.has(yesterday) ? yesterday : null);
  let current = 0;
  while (anchor && daySet.has(anchor)) {
    current += 1;
    anchor = addDaysUtc(anchor, -1);
  }
  return { currentStreakDays: current, longestStreakDays: longest };
}

export function createReadingTimeStore({ db }) {
  function recordReadingTime(username, bookId, seconds, day = localDayString()) {
    const cleanUser = String(username || '').trim();
    const cleanBook = String(bookId || '').trim();
    const sec = Math.min(MAX_READING_TIME_BATCH_SEC, Math.floor(Number(seconds) || 0));
    if (!cleanUser || !cleanBook || sec <= 0) return 0;
    const cleanDay = isValidIsoDay(String(day || '')) ? String(day) : localDayString();
    const beforeSeconds = Math.max(0, Math.floor(Number(db.prepare(
      'SELECT seconds FROM reading_time_daily WHERE username = ? AND book_id = ? AND day = ?'
    ).get(cleanUser, cleanBook, cleanDay)?.seconds) || 0));
    /* The 24 h limit belongs to the user's calendar day, not to one book row: clamp against the
       sum of all that day's rows so a second book cannot add time after the day is full. */
    const dayTotal = Math.max(0, Number(db.prepare(
      'SELECT COALESCE(SUM(seconds), 0) AS total FROM reading_time_daily WHERE username = ? AND day = ?'
    ).get(cleanUser, cleanDay)?.total) || 0);
    const remainingDay = Math.max(0, MAX_READING_TIME_DAY_SEC - dayTotal);
    const addSeconds = Math.min(sec, remainingDay);
    if (addSeconds <= 0) return 0;
    db.prepare(`
      INSERT INTO reading_time_daily(username, book_id, day, seconds, updated_at)
      VALUES(?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(username, book_id, day) DO UPDATE SET
        seconds = MIN(86400, seconds + excluded.seconds),
        updated_at = CURRENT_TIMESTAMP
    `).run(cleanUser, cleanBook, cleanDay, addSeconds);
    // The daily cap may swallow part (or all) of this heartbeat — report what was stored.
    const storedBefore = Math.min(MAX_READING_TIME_DAY_SEC, beforeSeconds);
    const storedAfter = Math.min(MAX_READING_TIME_DAY_SEC, beforeSeconds + addSeconds);
    return Math.max(0, storedAfter - storedBefore);
  }

  function getReadingTimeSummary(username, { today = localDayString() } = {}) {
    const cleanUser = String(username || '').trim();
    if (!cleanUser) {
      return {
        totalSeconds: 0,
        todaySeconds: 0,
        weekSeconds: 0,
        currentStreakDays: 0,
        longestStreakDays: 0,
        activeDays: 0
      };
    }
    const safeToday = isValidIsoDay(today) ? today : localDayString();
    const weekStart = addDaysUtc(safeToday, -6);
    const rows = db.prepare(`
      SELECT day, SUM(seconds) AS seconds
      FROM reading_time_daily
      WHERE username = ?
      GROUP BY day
      ORDER BY day ASC
    `).all(cleanUser);

    let totalSeconds = 0;
    let todaySeconds = 0;
    let weekSeconds = 0;
    const streakDays = [];
    for (const row of rows) {
      if (!isValidIsoDay(row.day)) continue;
      const sec = Math.min(MAX_READING_TIME_DAY_SEC, Math.max(0, Number(row.seconds) || 0));
      totalSeconds += sec;
      if (row.day === safeToday) todaySeconds += sec;
      if (row.day >= weekStart && row.day <= safeToday) weekSeconds += sec;
      if (sec >= MIN_STREAK_DAY_SECONDS) streakDays.push(row.day);
    }
    const { currentStreakDays, longestStreakDays } = computeReadingStreaks(streakDays, safeToday);
    return {
      totalSeconds,
      todaySeconds,
      weekSeconds,
      currentStreakDays,
      longestStreakDays,
      activeDays: streakDays.length
    };
  }

  function getBookReadingTimeSeconds(username, bookId) {
    const cleanUser = String(username || '').trim();
    const cleanBook = String(bookId || '').trim();
    if (!cleanUser || !cleanBook) return 0;
    const row = db.prepare(`
      SELECT COALESCE(SUM(seconds), 0) AS total
      FROM reading_time_daily
      WHERE username = ? AND book_id = ?
    `).get(cleanUser, cleanBook);
    return Math.max(0, Math.floor(Number(row?.total) || 0));
  }

  return {
    recordReadingTime,
    getReadingTimeSummary,
    getBookReadingTimeSeconds
  };
}
