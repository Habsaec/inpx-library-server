/**
 * Safe integer parsing utilities.
 * Prevents NaN propagation from query parameters.
 */

/**
 * Upper bound for a parsed positive integer. Beyond `Number.MAX_SAFE_INTEGER` a JS number is no
 * longer exact, and SQLite rejects nonsense offsets with "datatype mismatch": `?page=1e21` used to
 * become `OFFSET 2.4e22` and answer 500. Clamping here keeps `(page - 1) * pageSize` inside the
 * signed 64-bit range for every pageSize the server uses (≤ 1024).
 */
export const MAX_SAFE_POSITIVE_INT = Number.MAX_SAFE_INTEGER;

/**
 * Upper bound for a page number: 1e9 pages is already ~12 orders of magnitude past any real list.
 * 1e9 × pageSize 1000 = 1e12 stays an exact JS integer and a valid SQLite OFFSET.
 */
export const MAX_PAGE = 1_000_000_000;

/**
 * Parse a value as a positive integer with a default fallback.
 * Fixes the bug where `Math.max(1, Number(undefined))` returns NaN.
 * @param {any} value
 * @param {number} defaultValue
 * @param {number} [min=1]
 * @returns {number}
 */
export function safePositiveInt(value, defaultValue = 1, min = 1) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < min) return defaultValue;
  return Math.min(MAX_SAFE_POSITIVE_INT, Math.max(min, Math.floor(parsed)));
}

/**
 * Parse a page number from query params.
 * A page past `MAX_PAGE` cannot exist: 1e9 pages × the largest pageSize (1000) is 1e12, far inside
 * both the safe-integer range and SQLite's signed 64-bit OFFSET limit. Without the cap `?page=1e21`
 * produced `OFFSET 2.4e22` and the route answered 500 («datatype mismatch»).
 * @param {any} value
 * @returns {number} Always >= 1 and <= MAX_PAGE
 */
export function safePage(value) {
  return Math.min(MAX_PAGE, safePositiveInt(value, 1, 1));
}
