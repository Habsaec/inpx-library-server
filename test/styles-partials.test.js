import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('src/styles/*.css partials reassemble cleanly to public/styles.css', () => {
  const partialsDir = path.join(root, 'src', 'styles');
  const files = fs.readdirSync(partialsDir)
    .filter((name) => name.endsWith('.css'))
    .sort();
  assert.ok(files.length >= 4, 'expected multiple thematic CSS partials');
  const publicCss = fs.readFileSync(path.join(root, 'public', 'styles.css'), 'utf8');
  const eol = publicCss.includes('\r\n') ? '\r\n' : '\n';
  const assembled = files
    .map((name) => fs.readFileSync(path.join(partialsDir, name), 'utf8').replace(/\r?\n/g, eol))
    .join(eol);
  assert.equal(assembled, publicCss, 'Run `node scripts/build-assets.js` after editing src/styles/*.css');
});

test('src/client/*.js partials reassemble cleanly to public/app.js', () => {
  const partialsDir = path.join(root, 'src', 'client');
  const files = fs.readdirSync(partialsDir)
    .filter((name) => name.endsWith('.js'))
    .sort();
  assert.ok(files.length >= 4, 'expected multiple thematic client JS partials');
  const publicJs = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
  const eol = publicJs.includes('\r\n') ? '\r\n' : '\n';
  const assembled = files
    .map((name) => fs.readFileSync(path.join(partialsDir, name), 'utf8').replace(/\r?\n/g, eol))
    .join(eol);
  assert.equal(assembled, publicJs, 'Run `node scripts/build-assets.js` after editing src/client/*.js');
});
