/**
 * Per-user daily reading time tracker and streak calculator.
 * Stores one compact row per (username, book_id, YYYY-MM-DD UTC day).
 */

export const MAX_READING_TIME_BATCH_SEC = 1800; // 30 min max per heartbeat
const MIN_STREAK_DAY_SECONDS = 60; // >= 1 min counts as an active reading day

function utcDayString(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

function addDaysUtc(dayStr, deltaDays) {
  const d = new Date(`${dayStr}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return utcDayString(d);
}

export function computeReadingStreaks(activeDaysAsc = [], today = utcDayString()) {
  const unique = [...new Set(activeDaysAsc)].filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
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
  const yesterday = addDaysUtc(today, -1);
  let anchor = daySet.has(today) ? today : (daySet.has(yesterday) ? yesterday : null);
  let current = 0;
  while (anchor && daySet.has(anchor)) {
    current += 1;
    anchor = addDaysUtc(anchor, -1);
  }
  return { currentStreakDays: current, longestStreakDays: longest };
}

export function createReadingTimeStore({ db }) {
  function recordReadingTime(username, bookId, seconds, day = utcDayString()) {
    const cleanUser = String(username || '').trim();
    const cleanBook = String(bookId || '').trim();
    const sec = Math.min(MAX_READING_TIME_BATCH_SEC, Math.floor(Number(seconds) || 0));
    if (!cleanUser || !cleanBook || sec <= 0) return 0;
    const cleanDay = /^\d{4}-\d{2}-\d{2}$/.test(String(day || '')) ? String(day) : utcDayString();
    db.prepare(`
      INSERT INTO reading_time_daily(username, book_id, day, seconds, updated_at)
      VALUES(?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(username, book_id, day) DO UPDATE SET
        seconds = seconds + excluded.seconds,
        updated_at = CURRENT_TIMESTAMP
    `).run(cleanUser, cleanBook, cleanDay, sec);
    return sec;
  }

  function getReadingTimeSummary(username, { today = utcDayString() } = {}) {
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
    const weekStart = addDaysUtc(today, -6);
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
      const sec = Number(row.seconds) || 0;
      totalSeconds += sec;
      if (row.day === today) todaySeconds += sec;
      if (row.day >= weekStart && row.day <= today) weekSeconds += sec;
      if (sec >= MIN_STREAK_DAY_SECONDS) streakDays.push(row.day);
    }
    const { currentStreakDays, longestStreakDays } = computeReadingStreaks(streakDays, today);
    return {
      totalSeconds,
      todaySeconds,
      weekSeconds,
      currentStreakDays,
      longestStreakDays,
      activeDays: streakDays.length
    };
  }

  return {
    recordReadingTime,
    getReadingTimeSummary
  };
}
