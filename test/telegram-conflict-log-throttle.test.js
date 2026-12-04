import { test } from 'node:test';
import assert from 'node:assert/strict';
import { telegramConflictLogIntervalMs } from '../src/services/telegram-bot.js';

test('telegram 409 conflict logging backs off from 1 minute to 10 minutes after a series', () => {
  /* Первые конфликты пишем не чаще раза в минуту (как раньше), серия > 3 — раз в 10 минут.
     Сам polling и sleep(5s) не меняются: throttle касается только записи в system_events/лог. */
  assert.equal(telegramConflictLogIntervalMs(1), 60_000);
  assert.equal(telegramConflictLogIntervalMs(3), 60_000);
  assert.equal(telegramConflictLogIntervalMs(4), 10 * 60_000);
  assert.equal(telegramConflictLogIntervalMs(1000), 10 * 60_000);
});
