import { createTaskLimiter } from './heavy-task-limiter.js';
import { lookupLocalDictionary, normalizeDictionaryWord } from './stardict-dictionary.js';
import { decodeXmlEntities } from '../folder-sidecar-meta.js';

const limiter = createTaskLimiter({ name: 'dictionary', max: 4, maxQueue: 12, timeoutMs: 2000 });
const userAgent = 'INPX Library Server (https://github.com/Habsaec/inpx-library-server)';
const MAX_BYTES = 3 * 1024 * 1024;
const MAX_SENSES = 5;
const MAX_CACHED_WORDS = 600;
const entriesCache = new Map();
const pendingLookups = new Map();
const retryAt = new Map(); // Only the three fixed provider hosts can become keys.

export function dictionaryQuery({ word, lang, target }) {
  if (typeof word !== 'string' || word.length > 120) return null;
  word = normalizeDictionaryWord(word);
  if (!word || !/^\p{L}[\p{L}\p{M}]*(?:[-‐‑'’][\p{L}\p{M}]+)*$/u.test(word)) return null;
  if (target !== 'en' && target !== 'ru') return null;
  if (lang && (typeof lang !== 'string' || lang.length > 40)) return null;
  try {
    lang = lang ? new Intl.Locale(lang).language : '';
  } catch {
    return null;
  }
  if (!lang || lang === 'und') lang = /\p{Script=Cyrillic}/u.test(word) ? 'ru' : 'en';
  return { word, lang, target };
}

async function requestArticle(url, signal) {
  const host = new URL(url).hostname;
  if (retryAt.get(host) > Date.now()) throw new Error('Dictionary provider busy');
  const res = await fetch(url, {
    headers: { 'User-Agent': userAgent, Accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]),
  });
  if (!res.ok) {
    await res.body?.cancel();
    if (res.status === 404) return null;
    if (res.status === 429) {
      const after = res.headers.get('retry-after');
      const delay = /^\d+$/.test(after) ? Number(after) * 1000 : Date.parse(after) - Date.now();
      retryAt.set(host, Date.now() + Math.min(3600_000, Math.max(1000, delay || 60_000)));
    }
    throw new Error('Dictionary provider unavailable');
  }
  if (!res.body) return null;
  const chunks = [];
  let bytes = 0;
  for await (const chunk of res.body) {
    bytes += chunk.length;
    if (bytes > MAX_BYTES) throw new Error('Dictionary response too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function plainSense(html) {
  // Parsoid includes original wikitext inside quoted attributes.
  const text = decodeXmlEntities(html.replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, '').replace(/<(?:[^<>"']|"[^"]*"|'[^']*')*>/g, '')
    .replace(/&nbsp;/g, ' ')).replace(/\s+/gu, ' ').trim();
  return text.length > 400 ? text.slice(0, 399) + '…' : text;
}

function russianSenses(html, lang) {
  const senses = [];
  // Each h1 uses a language template, e.g. {{-fr-}}. Later languages may have
  // independent meanings for the same spelling ("chat" in English and French).
  for (const section of html.split(/(?=<h1\s)/i)) {
    const header = section.match(/^<h1\b[\s\S]*?<\/h1>/i)?.[0];
    if (!header?.includes('"wt":"-' + lang + '-"')) continue;
    for (const block of section.split(/(?=<h[2-6]\b)/i)) {
      if (!/^<h[2-6]\b[^>]*\bid="Значение(?:_\d+)?"/.test(block)) continue;
      for (const item of block.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)) {
        const definition = plainSense(item[1].split(/<span\b[^>]*class="example-fullblock\b/i, 1)[0]);
        if (definition && !senses.includes(definition)) senses.push(definition);
        if (senses.length === MAX_SENSES) return senses;
      }
    }
  }
  return senses;
}

const asArray = value => Array.isArray(value) ? value : [];

async function readEntry(provider, word, lang, signal) {
  const term = encodeURIComponent(word);
  let definitions;
  const russian = provider === 'ru-wiktionary';
  const free = provider === 'free-dictionary';
  const language = russian ? 'ru' : 'en';
  let licenseVersion = '4.0';
  if (russian) {
    const data = await requestArticle('https://ru.wiktionary.org/w/rest.php/v1/page/' + term + '/with_html', signal);
    definitions = typeof data?.html === 'string' ? russianSenses(data.html, lang) : [];
  } else if (free) {
    const data = await requestArticle('https://api.dictionaryapi.dev/api/v2/entries/en/' + term, signal);
    definitions = asArray(data).flatMap(entry => asArray(entry?.meanings).flatMap(m => asArray(m?.definitions).map(d => d?.definition)));
    const licenseName = data?.[0]?.license?.name;
    licenseVersion = typeof licenseName === 'string' && licenseName.includes('4.0') ? '4.0' : '3.0';
  } else {
    const data = await requestArticle('https://en.wiktionary.org/api/rest_v1/page/definition/' + term, signal);
    definitions = asArray(data?.[lang]).flatMap(group => asArray(group?.definitions).map(d => d?.definition));
  }
  definitions = [...new Set(definitions.filter(d => typeof d === 'string').map(d => russian ? d : plainSense(d)).filter(Boolean))].slice(0, MAX_SENSES).map(d => d.slice(0, 400));
  if (!definitions.length) return null;
  return {
    definitions, language,
    source: free ? 'Free Dictionary' : 'Wiktionary',
    sourceUrl: 'https://' + language + '.wiktionary.org/wiki/' + term,
    license: 'CC BY-SA ' + licenseVersion,
    licenseUrl: 'https://creativecommons.org/licenses/by-sa/' + licenseVersion + '/',
  };
}

async function fetchEntry(query) {
  const { word, lang, target } = query;
  const providers = target === 'ru' ? ['ru-wiktionary', 'en-wiktionary'] : ['en-wiktionary'];
  if (lang === 'en') providers.push('free-dictionary');
  const spellings = new Set([word, word.toLocaleLowerCase(lang)]);
  const signal = AbortSignal.timeout(12000);
  let failure;
  for (const provider of providers) {
    for (const spelling of spellings) {
      try {
        const entry = await readEntry(provider, spelling, lang, signal);
        if (entry) return { result: { ...query, ...entry }, degraded: Boolean(failure) };
      } catch (error) {
        failure = error;
        break;
      }
    }
    if (signal.aborted) break;
  }
  const local = (await lookupLocalDictionary(word))?.entries[0];
  if (!local && failure) throw failure;
  return {
    degraded: Boolean(failure || local),
    result: {
      ...query, language: null, definitions: local?.definitions || [],
      source: local?.dictionary || null, sourceUrl: null, license: null, licenseUrl: null,
    },
  };
}

export function lookupDictionary(query) {
  const key = `reader-dict:${query.lang}:${query.target}:${query.word}`;
  const cached = entriesCache.get(key);
  if (cached?.expires > Date.now()) return Promise.resolve(cached.result);
  if (pendingLookups.has(key)) return pendingLookups.get(key);
  const lookup = limiter.run(() => fetchEntry(query)).then(({ result, degraded }) => {
    if (!degraded) {
      entriesCache.delete(key);
      if (entriesCache.size >= MAX_CACHED_WORDS) entriesCache.delete(entriesCache.keys().next().value);
      entriesCache.set(key, { result, expires: Date.now() + 24 * 60 * 60 * 1000 });
    }
    return result;
  }).finally(() => pendingLookups.delete(key));
  pendingLookups.set(key, lookup);
  return lookup;
}
