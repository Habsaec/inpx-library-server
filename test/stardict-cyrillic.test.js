import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { initDb } from '../src/db.js';
import {
  getDictionariesDir, invalidateDictionaryCache, lookupLocalDictionary, stardictCompare
} from '../src/services/stardict-dictionary.js';

/**
 * Independent StarDict comparison (ASCII-only case fold, then raw UTF-8 bytes), used to
 * verify the fixture ordering without reusing the implementation under test.
 */
function specCompare(a, b) {
  const fold = (value) => value.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  const folded = Buffer.compare(Buffer.from(fold(a), 'utf8'), Buffer.from(fold(b), 'utf8'));
  return folded !== 0 ? folded : Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/**
 * StarDict `.idx` places every capitalised Cyrillic headword (А–Я) before every lowercase
 * one (а–я). 128 «Аа…» words put «Ялта» exactly on the second sparse anchor, so a search
 * that used Unicode lowercasing saw a non-monotonic anchor list and read the wrong block.
 */
function writeCyrillicDictionary(dir) {
  const words = [];
  for (let i = 0; i < 128; i += 1) words.push(`Аа${String(i).padStart(3, '0')}`);
  words.push('Ялта');
  for (let i = 0; i < 100; i += 1) words.push(`аа${String(i).padStart(3, '0')}`);
  words.push('привет', 'ялта');
  words.sort(specCompare);

  const definitions = [];
  const indexParts = [];
  let offset = 0;
  for (const word of words) {
    const definition = Buffer.from(`def:${word}`, 'utf8');
    const meta = Buffer.alloc(8);
    meta.writeUInt32BE(offset, 0);
    meta.writeUInt32BE(definition.length, 4);
    indexParts.push(Buffer.from(`${word}\0`, 'utf8'), meta);
    definitions.push(definition);
    offset += definition.length;
  }

  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'cyrillic.ifo'), [
    "StarDict's dict ifo file",
    'version=2.4.2',
    `wordcount=${words.length}`,
    'bookname=Cyrillic test',
    'sametypesequence=m',
    ''
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'cyrillic.idx'), Buffer.concat(indexParts));
  fs.writeFileSync(path.join(dir, 'cyrillic.dict'), Buffer.concat(definitions));
  return words;
}

function headwords(result) {
  return result.entries.map((entry) => entry.headword);
}

test('StarDict binary search finds Russian words in lower, upper and title case', async () => {
  initDb();
  const words = writeCyrillicDictionary(getDictionariesDir());
  invalidateDictionaryCache();

  for (let i = 1; i < words.length; i += 1) {
    assert.ok(specCompare(words[i - 1], words[i]) <= 0, 'fixture must be in StarDict order');
  }
  // The ordering rule this test protects: uppercase Cyrillic sorts before lowercase.
  assert.ok(stardictCompare('Ялта', 'абажур') < 0);
  assert.ok(stardictCompare('Аа000', 'Ялта') < 0);

  // The fixture reproduces the old bug condition: Unicode lowercasing is not monotonic here.
  let legacyBreak = false;
  for (let i = 1; i < words.length; i += 1) {
    if (words[i - 1].toLowerCase() > words[i].toLowerCase()) legacyBreak = true;
  }
  assert.ok(legacyBreak, 'fixture must expose the non-monotonic Unicode-lowercase order');

  const lowercase = await lookupLocalDictionary('привет');
  assert.deepEqual(headwords(lowercase), ['привет']);
  assert.deepEqual(lowercase.entries[0].definitions, ['def:привет']);

  const uppercase = await lookupLocalDictionary('ПРИВЕТ');
  assert.deepEqual(headwords(uppercase), ['привет'], 'all-caps query folds to the lowercase headword');

  assert.deepEqual(headwords(await lookupLocalDictionary('Ялта')), ['Ялта']);
  assert.deepEqual(headwords(await lookupLocalDictionary('ялта')), ['ялта']);
});
