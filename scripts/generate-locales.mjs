import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LOCALE_BUNDLES } from '../src/locale-bundles.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const localesDir = path.join(__dirname, '..', 'src', 'locales');

fs.mkdirSync(localesDir, { recursive: true });
fs.writeFileSync(path.join(localesDir, 'ru.json'), `${JSON.stringify(LOCALE_BUNDLES.ru, null, 2)}\n`, 'utf8');
fs.writeFileSync(path.join(localesDir, 'en.json'), `${JSON.stringify(LOCALE_BUNDLES.en, null, 2)}\n`, 'utf8');
console.log(
  'Generated src/locales/ru.json (%d keys) and en.json (%d keys)',
  Object.keys(LOCALE_BUNDLES.ru).length,
  Object.keys(LOCALE_BUNDLES.en).length
);
