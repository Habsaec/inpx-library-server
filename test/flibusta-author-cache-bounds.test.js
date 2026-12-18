import assert from 'node:assert/strict';
import test from 'node:test';

process.env.FLIBUSTA_AUTHOR_EXTRAS_CACHE_MAX_ENTRIES = '3';

test('flibusta author portrait and biography caches are bounded and evict old authors', async () => {
  const { initDb } = await import('../src/db.js');
  initDb();
  const {
    readFlibustaAuthorPortraitForAuthorName,
    readFlibustaAuthorBioHtml,
    getFlibustaAuthorExtrasCacheStats
  } = await import('../src/flibusta-sidecar.js');

  const root = '/no-such-sidecar-root-for-cache-test';
  for (let i = 0; i < 10; i += 1) {
    assert.equal(await readFlibustaAuthorPortraitForAuthorName(`Автор ${i}`, root), null);
    assert.equal(await readFlibustaAuthorBioHtml(`Автор ${i}`, root, null), '');
  }

  const stats = getFlibustaAuthorExtrasCacheStats();
  assert.equal(stats.portrait.entries, 3, 'portrait cache keeps at most the configured number of authors');
  assert.equal(stats.bio.entries, 3, 'biography cache keeps at most the configured number of authors');
  assert.ok(stats.portrait.bytes >= 0 && stats.bio.bytes >= 0);
});
