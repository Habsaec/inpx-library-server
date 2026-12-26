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

test('src/styles/admin/*.css partials reassemble cleanly to public/admin.css', () => {
  const partialsDir = path.join(root, 'src', 'styles', 'admin');
  const files = fs.readdirSync(partialsDir)
    .filter((name) => name.endsWith('.css'))
    .sort();
  assert.ok(files.length >= 2, 'expected multiple admin CSS partials');
  const publicCss = fs.readFileSync(path.join(root, 'public', 'admin.css'), 'utf8');
  const eol = publicCss.includes('\r\n') ? '\r\n' : '\n';
  const assembled = files
    .map((name) => fs.readFileSync(path.join(partialsDir, name), 'utf8').replace(/\r?\n/g, eol))
    .join(eol);
  assert.equal(assembled, publicCss, 'Run `node scripts/build-assets.js` after editing src/styles/admin/*.css');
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

test('src/client/admin/*.js partials reassemble cleanly to public/admin.js', () => {
  const partialsDir = path.join(root, 'src', 'client', 'admin');
  const files = fs.readdirSync(partialsDir)
    .filter((name) => name.endsWith('.js'))
    .sort();
  assert.ok(files.length >= 2, 'expected multiple admin client JS partials');
  const publicJs = fs.readFileSync(path.join(root, 'public', 'admin.js'), 'utf8');
  const eol = publicJs.includes('\r\n') ? '\r\n' : '\n';
  const assembled = files
    .map((name) => fs.readFileSync(path.join(partialsDir, name), 'utf8').replace(/\r?\n/g, eol))
    .join(eol);
  assert.equal(assembled, publicJs, 'Run `node scripts/build-assets.js` after editing src/client/admin/*.js');
});

test('src/reader/*.js partials reassemble cleanly to public/reader.js', () => {
  const partialsDir = path.join(root, 'src', 'reader');
  const files = fs.readdirSync(partialsDir)
    .filter((name) => name.endsWith('.js'))
    .sort();
  assert.ok(files.length >= 4, 'expected multiple thematic reader partials');
  const publicJs = fs.readFileSync(path.join(root, 'public', 'reader.js'), 'utf8');
  const eol = publicJs.includes('\r\n') ? '\r\n' : '\n';
  const assembled = files
    .map((name) => fs.readFileSync(path.join(partialsDir, name), 'utf8').replace(/\r?\n/g, eol))
    .join(eol);
  assert.equal(assembled, publicJs, 'Run `node scripts/build-assets.js` after editing src/reader/*.js');
});

test('mouse/stylus page swipe follows the RTL reading direction', () => {
  const source = fs.readFileSync(path.join(root, 'public', 'reader.js'), 'utf8');
  assert.match(source, /function goSwipePage\(dx\)/);
  assert.match(source, /book\?\.dir === 'rtl'/);
  assert.doesNotMatch(source, /if \(dx < 0\) goNextPage\(\)/, 'pointer swipe must use goSwipePage()');
});
