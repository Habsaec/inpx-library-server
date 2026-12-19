import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../src/config.js';
import { initDb } from '../src/db.js';
import { gcVignetteImages } from '../src/fb2cng-options.js';

test('converter GC removes abandoned generated CSS/YAML but keeps recent files and unrelated files', async () => {
  initDb();
  const dir = path.join(config.dataDir, 'converter');
  fs.mkdirSync(dir, { recursive: true });
  const oldCss = path.join(dir, 'css-0123456789abcdef.css');
  const oldYaml = path.join(dir, 'fb2cng-0123456789ab-1.0.0.yaml');
  const recentCss = path.join(dir, 'css-fedcba9876543210.css');
  const recentYaml = path.join(dir, 'fb2cng-ba9876543210-1.0.0.yaml');
  const unrelated = path.join(dir, 'keep-me.yaml');
  for (const file of [oldCss, oldYaml, recentCss, recentYaml, unrelated]) fs.writeFileSync(file, 'x');
  const old = new Date(Date.now() - 2 * 60 * 60_000);
  fs.utimesSync(oldCss, old, old);
  fs.utimesSync(oldYaml, old, old);
  try {
    await gcVignetteImages({});
    assert.equal(fs.existsSync(oldCss), false, 'old generated CSS is reclaimed');
    assert.equal(fs.existsSync(oldYaml), false, 'old generated YAML is reclaimed');
    assert.equal(fs.existsSync(recentCss), true, 'recent generated CSS is kept for in-flight conversions');
    assert.equal(fs.existsSync(recentYaml), true, 'recent generated YAML is kept for in-flight conversions');
    assert.equal(fs.existsSync(unrelated), true, 'unrelated converter files are never removed');
  } finally {
    for (const file of [oldCss, oldYaml, recentCss, recentYaml, unrelated]) {
      try { fs.unlinkSync(file); } catch { /* absent */ }
    }
  }
});
