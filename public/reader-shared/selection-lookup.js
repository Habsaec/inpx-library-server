// WebView 83 exposes signal.aborted but lacks throwIfAborted() and reason.
function checkAbort(signal) {
  if (signal.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
}

/** Shared by the web and Android Foliate readers. The live DOM range is the only
 * boundary for the current section. A percentage or a TOC item cannot identify
 * which words in the current paragraph are safe to quote. */
const LIMIT = 40;
const CONTEXT = 85;
const BLOCK = 'p,div,section,article,li,blockquote,pre,td,th,h1,h2,h3,h4,h5,h6,figcaption,body';
const OMIT = 'script,style,template,noscript,svg,math,rt,details:not([open]),[hidden],[aria-hidden="true"],[role="doc-footnote"],[role="doc-endnote"],[role="doc-endnotes"]';
// Selection handles often drag in surrounding quotes, dashes and a trailing ellipsis.
const EDGE_PUNCT = /^[\s"'«»“”„‚‘’()[\]{}<>.,;:!?…—–-]+|[\s"'«»“”„‚‘’()[\]{}<>.,;:!?…—–-]+$/gu;

function plainSelection(text) {
  const trimmed = String(text || '').replace(/\s+/gu, ' ').trim();
  const stripped = trimmed.replace(EDGE_PUNCT, '').trim();
  return stripped || trimmed;
}

function mentionPattern(query) {
  const escaped = query.trim().split(/\s+/u).map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+');
  if (!escaped || query.length > 256) throw new RangeError('Invalid search term');
  // CJK text routinely has no separators between words.
  const wordChar = '[\\p{L}\\p{M}\\p{N}_]';
  const bounds = !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(query);
  return new RegExp((bounds ? '(?<!' + wordChar + ')' : '') + escaped +
    (bounds ? '(?!' + wordChar + ')' : ''), 'giu');
}

async function sectionMentions({ doc, boundary, pattern, limit, signal, toCfi }) {
  const items = [];
  let block = null;
  let parts = [];
  function flush() {
    if (!parts.length) return;
    const text = parts.map(p => p.text).join('');
    const hits = [];
    for (const match of text.matchAll(pattern)) {
      hits.push({ start: match.index, end: match.index + match[0].length });
      if (hits.length > limit) hits.shift();
    }
    let partIndex = 0;
    let offset = 0;
    for (const { start, end } of hits) {
      let cfi = null;
      if (toCfi) {
        while (partIndex < parts.length - 1 && start >= offset + parts[partIndex].text.length) {
          offset += parts[partIndex++].text.length;
        }
        const range = doc.createRange();
        range.setStart(parts[partIndex].node, start - offset);
        range.collapse(true);
        cfi = toCfi(range);
      }
      const clean = s => s.replace(/\s+/gu, ' ');
      items.push({
        before: (start > CONTEXT ? '…' : '') + clean(text.slice(Math.max(0, start - CONTEXT), start)),
        match: clean(text.slice(start, end)),
        after: clean(text.slice(end, end + CONTEXT)) + (end + CONTEXT < text.length ? '…' : ''),
        cfi
      });
    }
    if (items.length > limit) items.splice(0, items.length - limit);
    parts = [];
  }

  const root = doc?.body || doc?.querySelector('body');
  if (boundary && !root?.contains(boundary.startContainer)) throw new Error('Unresolved reading position');
  if (!root) return [];
  const walker = doc.createTreeWalker(root, 1 | 4, {
    acceptNode(node) {
      if (node.nodeType !== 1) return 1;
      if (node.matches(OMIT) || node.style?.display === 'none' || node.style?.visibility === 'hidden') return 2;
      const epubType = node.getAttributeNS('http://www.idpf.org/2007/ops', 'type') || node.getAttribute('epub:type') || '';
      if (/(^|\s)(footnote|endnote|rearnote|note)(\s|$)/.test(epubType)) return 2;
      return node.localName === 'br' ? 1 : 3;
    }
  });
  let visited = 0;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (boundary && boundary.comparePoint(node, 0) > 0) break;
    const parentBlock = node.parentElement?.closest(BLOCK);
    if (parentBlock !== block) { flush(); block = parentBlock; }
    const atCutoff = node === boundary?.startContainer;
    const text = node.nodeType === 1 ? ' ' : node.data;
    const prefix = atCutoff ? text.slice(0, boundary.startOffset) : text;
    if (prefix) parts.push({ node, text: prefix });
    if (atCutoff) break;
    if (++visited % 512 === 0) {
      await new Promise(resolve => setTimeout(resolve, 0));
      checkAbort(signal);
    }
  }
  flush();
  return items.reverse();
}

export async function findEarlierMentions({ view, selection, signal, includeCfi = false }) {
  const { doc, range, index, text } = selection;
  const sections = view?.book?.sections;
  if (!sections || !Number.isInteger(index) || index < 0 || index >= sections.length ||
      !doc || range?.startContainer?.ownerDocument !== doc) throw new Error('Missing reading position');
  // Nonlinear notes and appendices can be opened from anywhere in the plot.
  if (sections[index].linear === 'no') throw new Error('Nonlinear reading position');
  const boundary = range.cloneRange();
  boundary.collapse(true);
  const pattern = mentionPattern(text);
  const items = [];
  for (let i = index; i >= 0 && items.length <= LIMIT; i--) {
    checkAbort(signal);
    const section = sections[i];
    if (section.linear === 'no') continue;
    if (i !== index && !section.createDocument) continue;
    let sectionDoc = doc;
    if (i !== index) {
      try {
        sectionDoc = await section.createDocument();
      } catch {
        checkAbort(signal);
        continue;
      }
    }
    checkAbort(signal);
    items.push(...await sectionMentions({
      doc: sectionDoc, boundary: i === index ? boundary : null, pattern,
      limit: LIMIT + 1 - items.length, signal, toCfi: includeCfi ? r => view.getCFI(i, r) : null
    }));
    if (i && items.length <= LIMIT) await new Promise(resolve => setTimeout(resolve, 0));
  }
  return { items: items.slice(0, LIMIT), limited: items.length > LIMIT };
}

export function renderEarlierMentions(container, { items, limited }, t, onGo) {
  container.replaceChildren();
  if (!items.length) { container.textContent = t('readerJs.mentionsEmpty'); return; }
  const doc = container.ownerDocument;
  const list = doc.createElement('ol');
  for (const item of items) {
    const row = doc.createElement('li');
    const hit = doc.createElement('mark');
    hit.textContent = item.match;
    const content = onGo && item.cfi ? doc.createElement('button') : row;
    if (content !== row) {
      content.type = 'button';
      content.className = 'search-item';
      content.addEventListener('click', () => onGo(item.cfi));
      row.append(content);
    }
    content.append(item.before, hit, item.after);
    list.append(row);
  }
  container.append(list);
  if (limited) {
    const limit = doc.createElement('small');
    limit.textContent = t('readerJs.mentionsLimit');
    container.append(limit);
  }
}

/** `lang` in XML/EPUB documents may be stored as `xml:lang` only, which `[lang]` misses. */
function declaredLanguage(element) {
  for (let node = element; node && node.nodeType === 1; node = node.parentElement) {
    const value = node.getAttribute('lang')
      || node.getAttributeNS('http://www.w3.org/XML/1998/namespace', 'lang')
      || node.getAttribute('xml:lang');
    if (value) return value;
  }
  return '';
}

function lookupLanguage(selection, view, word) {
  const element = selection.range?.startContainer;
  const parent = element?.nodeType === 1 ? element : element?.parentElement;
  const declared = declaredLanguage(parent) || view?.language?.canonical;
  let locale;
  try { if (declared) locale = new Intl.Locale(declared).maximize(); } catch { /* missing book metadata */ }
  if (/\p{Script=Cyrillic}/u.test(word) && locale?.script !== 'Cyrl') return 'ru';
  if (/\p{Script=Latin}/u.test(word) && locale?.script !== 'Latn') return 'en';
  return locale?.language || 'und';
}

export function createSelectionLookup({ dialog, t, getLocale, lookupDictionary }) {
  const title = dialog.querySelector('[data-lookup-title]');
  const heading = dialog.querySelector('[data-lookup-word]');
  const results = dialog.querySelector('[data-lookup-results]');
  let request;
  function close() {
    if (!dialog.open) return false;
    request?.abort();
    dialog.close();
    return true;
  }
  dialog.querySelector('[data-lookup-close]').addEventListener('click', close);
  dialog.addEventListener('close', () => { if (!dialog.open) request?.abort(); });
  dialog.addEventListener('click', event => { if (event.target === dialog) {
    const box = dialog.getBoundingClientRect();
    if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) close();
  } });

  function attribution(label, url, license = false) {
    const doc = dialog.ownerDocument;
    try {
      const parsed = new URL(url);
      const allowed = license ? ['creativecommons.org'] : ['ru.wiktionary.org', 'en.wiktionary.org', 'dictionaryapi.dev', 'api.dictionaryapi.dev'];
      if (parsed.protocol === 'https:' && allowed.includes(parsed.hostname)) {
        const link = doc.createElement('a');
        link.href = parsed.href;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = label;
        return link;
      }
    } catch { /* text-only source */ }
    return doc.createTextNode(label);
  }

  async function open(mode, selection, view) {
    request?.abort();
    const { signal } = request = new AbortController();
    const dictionary = mode === 'dictionary';
    const word = plainSelection(selection?.text);
    title.textContent = t(dictionary ? 'readerJs.dictionary' : 'readerJs.earlierMentions');
    heading.textContent = word.length > 256 ? word.slice(0, 256) + '…' : word;
    results.textContent = t('readerJs.lookupLoading');
    if (!dialog.open) dialog.showModal();
    try {
      if (!dictionary) {
        const result = await findEarlierMentions({ view, selection: { ...selection, text: word }, signal });
        if (!signal.aborted) renderEarlierMentions(results, result, t);
        return;
      }
      const clean = word.normalize('NFC');
      if (clean.length > 100 || !/^\p{L}[\p{L}\p{M}]*(?:['’‐‑-][\p{L}\p{M}]+)*$/u.test(clean)) {
        results.textContent = t('readerJs.lookupWordOnly');
        return;
      }
      const data = await lookupDictionary({ word: clean, lang: lookupLanguage(selection, view, clean), target: getLocale() }, signal);
      if (signal.aborted) return;
      results.textContent = '';
      if (!data.definitions?.length) { results.textContent = t('readerJs.lookupNotFound'); return; }
      const doc = dialog.ownerDocument;
      const list = doc.createElement('ol');
      if (data.language) list.lang = data.language;
      for (const definition of data.definitions) {
        const item = doc.createElement('li');
        item.textContent = definition;
        list.append(item);
      }
      results.append(list);
      if (data.source) {
        const source = doc.createElement('small');
        source.append(t('readerJs.lookupSource') + ' · ', attribution(data.source, data.sourceUrl));
        if (data.license) source.append(' · ', attribution(data.license, data.licenseUrl, true));
        results.append(source);
      }
    } catch (error) {
      if (signal.aborted) return;
      results.textContent = t(!dictionary ? 'readerJs.mentionsUnavailable' :
        error?.code === 'OFFLINE' || navigator.onLine === false ? 'readerJs.lookupOffline' : 'readerJs.lookupUnavailable');
    }
  }
  return { open, close };
}
