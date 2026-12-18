import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

test('unreferenced custom fonts are GCed even when the vignette directory does not exist', async () => {
  const { saveFontFile, gcVignetteImages, getFontDir, getVignetteDir } = await import('../src/fb2cng-options.js');
  assert.equal(fs.existsSync(getVignetteDir()), false, 'fresh DATA_DIR has no vignette directory');
  const ttf = Buffer.concat([Buffer.from([0, 1, 0, 0]), Buffer.alloc(64, 7)]);
  const token = await saveFontFile(ttf, 'Old.ttf');
  const hash = token.slice(5, 21);
  const fontPath = path.join(getFontDir(), token.slice(5));
  const metaPath = path.join(getFontDir(), `${hash}.json`);
  assert.ok(fs.existsSync(fontPath));
  assert.ok(fs.existsSync(metaPath));
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
  fs.utimesSync(fontPath, old, old);
  fs.utimesSync(metaPath, old, old);
  await gcVignetteImages({});
  assert.equal(fs.existsSync(fontPath), false, 'unreferenced .ttf is removed without a vignette dir');
  assert.equal(fs.existsSync(metaPath), false, 'unreferenced font .json is removed without a vignette dir');
});
