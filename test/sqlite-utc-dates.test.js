import test from 'node:test';
import assert from 'node:assert/strict';
import { initDb, db, getScheduleLog } from '../src/db.js';
import { formatLocaleDateLong, formatLocaleDateShort, formatLocaleDateTimeShort, getLocale } from '../src/i18n.js';

function withTz(tz, fn) {
  const previous = process.env.TZ;
  process.env.TZ = tz;
  try { return fn(); } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
}

test('account and note SQLite UTC timestamps format in the local calendar date', () => {
  withTz('Europe/Minsk', () => {
    const loc = getLocale() === 'en' ? 'en-US' : 'ru-RU';
    const stamp = '2026-12-18 22:30:00'; // UTC => 19 Dec 01:30 in Minsk
    assert.equal(formatLocaleDateLong(stamp), new Date('2026-12-18T22:30:00Z').toLocaleDateString(loc, { day: 'numeric', month: 'long', year: 'numeric' }));
    assert.equal(formatLocaleDateShort(stamp), new Date('2026-12-18T22:30:00Z').toLocaleDateString(loc, { day: 'numeric', month: 'short', year: 'numeric' }));
    assert.notEqual(formatLocaleDateLong(stamp), new Date('2026-12-18T22:30:00').toLocaleDateString(loc, { day: 'numeric', month: 'long', year: 'numeric' }));
  });
});

test('scan schedule log exposes ranAt as an explicit UTC ISO timestamp for server and browser', () => {
  initDb();
  withTz('Europe/Minsk', () => {
    db.prepare("INSERT INTO scan_schedule_log(ran_at, mode, full, status, message) VALUES(?, 'full', 1, 'started', 'utc-test')")
      .run('2026-12-18 22:30:00');
    const row = getScheduleLog(1)[0];
    assert.equal(row.ranAt, '2026-12-18T22:30:00Z');
    assert.equal(new Date(row.ranAt).toISOString(), '2026-12-18T22:30:00.000Z');
    assert.match(formatLocaleDateTimeShort(row.ranAt), /19/);
  });
});
