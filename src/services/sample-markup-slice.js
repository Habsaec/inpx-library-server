/**
 * Format-preserving XML/XHTML markup character counting, slicing, and reference extraction
 * for native FB2 and EPUB guest book samples.
 */

const HTML_ENTITIES = Object.freeze({
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  shy: '',
  mdash: '\u2014',
  ndash: '\u2013',
  laquo: '\u00AB',
  raquo: '\u00BB',
  hellip: '\u2026',
  ldquo: '\u201C',
  rdquo: '\u201D',
  lsquo: '\u2018',
  rsquo: '\u2019',
  sbquo: '\u201A',
  bdquo: '\u201E',
  lsaquo: '\u2039',
  rsaquo: '\u203A',
  copy: '\u00A9',
  reg: '\u00AE',
  trade: '\u2122',
  sect: '\u00A7',
  para: '\u00B6',
  bull: '\u2022',
  middot: '\u00B7',
  deg: '\u00B0',
  times: '\u00D7',
  divide: '\u00F7',
  minus: '\u2212',
  plusmn: '\u00B1',
  frac12: '\u00BD',
  frac14: '\u00BC',
  frac34: '\u00BE',
  euro: '\u20AC',
  pound: '\u00A3',
  yen: '\u00A5',
  cent: '\u00A2',
  numero: '\u2116',
  dagger: '\u2020',
  Dagger: '\u2021',
  prime: '\u2032',
  Prime: '\u2033',
  larr: '\u2190',
  rarr: '\u2192',
  uarr: '\u2191',
  darr: '\u2193',
  harr: '\u2194'
});

const HTML_VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr'
]);

const BLOCK_TAGS = new Set([
  // HTML / XHTML block, sectioning, list, table, and break elements
  'address', 'article', 'aside', 'blockquote', 'body', 'br', 'caption',
  'dd', 'details', 'dialog', 'div', 'dl', 'dt', 'fieldset', 'figcaption',
  'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'header', 'hgroup', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'pre',
  'section', 'summary', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead',
  'tr', 'ul',
  // FB2 block and break elements
  'annotation', 'cite', 'empty-line', 'epigraph', 'poem', 'stanza',
  'subtitle', 'text-author', 'title', 'v'
]);

const OPAQUE_SKIP_TAGS = new Set(['script', 'style', 'svg', 'binary']);
const SCRIPT_OPAQUE_TAGS = new Set(['script']);
const SCRIPT_TAG_HINT_RE = /<\/?(?:[\w.-]+:)?script(?=[\s/>]|$)/i;
const EXTERNAL_SCHEME_RE = /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|\/\/)/;
const WS_CHAR_RE = /\s/;
const ENTITY_NAME_RE = /^[a-zA-Z][a-zA-Z0-9]+$/;

function isNameStartChar(code) {
  return (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) ||     // a-z
    code === 95 ||                     // _
    code === 58;                       // :
}

function isNameChar(code) {
  return isNameStartChar(code) ||
    (code >= 48 && code <= 57) ||      // 0-9
    code === 45 ||                     // -
    code === 46;                       // .
}

function localTagName(rawName) {
  const colon = rawName.indexOf(':');
  return (colon >= 0 ? rawName.slice(colon + 1) : rawName).toLowerCase();
}

function isAsciiWs(code) {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11;
}

function isWhitespaceString(str) {
  if (!str) return false;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code < 128) {
      if (!isAsciiWs(code)) return false;
    } else if (!WS_CHAR_RE.test(str[i])) {
      return false;
    }
  }
  return true;
}

function countCodePoints(str) {
  let count = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0xD800 && code <= 0xDBFF && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xDC00 && next <= 0xDFFF) i++;
    }
    count++;
  }
  return count;
}

function decodeNumericEntity(body) {
  let code = NaN;
  if (body.length > 2 && (body[1] === 'x' || body[1] === 'X')) {
    const hex = body.slice(2);
    if (/^[0-9a-fA-F]+$/.test(hex)) code = Number.parseInt(hex, 16);
  } else if (body.length > 1) {
    const dec = body.slice(1);
    if (/^\d+$/.test(dec)) code = Number.parseInt(dec, 10);
  }
  if (!Number.isFinite(code) || code <= 0 || code > 0x10FFFF || (code >= 0xD800 && code <= 0xDFFF)) {
    return null;
  }
  if (code === 0x00AD) return '';
  return String.fromCodePoint(code);
}

function decodeEntityBody(body) {
  if (!body) return null;
  if (body[0] === '#') return decodeNumericEntity(body);
  if (Object.prototype.hasOwnProperty.call(HTML_ENTITIES, body)) return HTML_ENTITIES[body];
  const lower = body.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(HTML_ENTITIES, lower)) return HTML_ENTITIES[lower];
  return null;
}

function decodeMarkupEntities(value) {
  return String(value || '').replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]+);/g, (whole, body) => {
    const decoded = decodeEntityBody(body);
    return decoded === null ? whole : decoded;
  });
}

/**
 * Read one atomic text unit starting at `pos` within `str[0..end]`.
 * Never splits UTF-16 surrogate pairs or XML/HTML entities.
 * Writes result into `out` to avoid per-character allocations.
 */
function readTextUnit(str, pos, end, decodeEntities, out) {
  const code = str.charCodeAt(pos);

  if (decodeEntities && code === 38) { // '&'
    const limit = Math.min(end, pos + 34);
    let semi = -1;
    for (let j = pos + 1; j < limit; j++) {
      const c = str.charCodeAt(j);
      if (c === 59) { // ';'
        semi = j;
        break;
      }
      if (c === 38 || c === 60 || isAsciiWs(c)) break;
    }
    if (semi > pos + 1) {
      const body = str.slice(pos + 1, semi);
      const decoded = decodeEntityBody(body);
      if (decoded !== null) {
        out.end = semi + 1;
        out.charCount = decoded.length === 0 ? 0 : countCodePoints(decoded);
        out.isWhitespace = decoded.length > 0 && isWhitespaceString(decoded);
        return;
      }
      if (ENTITY_NAME_RE.test(body)) {
        // Keep unrecognized named entity atomic so slicing never breaks `&custom;`
        out.end = semi + 1;
        out.charCount = semi + 1 - pos;
        out.isWhitespace = false;
        return;
      }
    }
    out.end = pos + 1;
    out.charCount = 1;
    out.isWhitespace = false;
    return;
  }

  if (code < 128) {
    out.end = pos + 1;
    out.charCount = 1;
    out.isWhitespace = isAsciiWs(code);
    return;
  }

  if (code >= 0xD800 && code <= 0xDBFF && pos + 1 < end) {
    const next = str.charCodeAt(pos + 1);
    if (next >= 0xDC00 && next <= 0xDFFF) {
      out.end = pos + 2;
      out.charCount = 1;
      out.isWhitespace = false;
      return;
    }
  }

  out.end = pos + 1;
  out.charCount = 1;
  out.isWhitespace = WS_CHAR_RE.test(str[pos]);
}

/**
 * Find the closing `>` of a tag starting at `start` (pointing at `<`),
 * ignoring `>` inside quoted attribute values. Returns -1 if unclosed.
 */
function findTagEnd(markup, start) {
  const len = markup.length;
  let quote = 0;
  for (let i = start + 1; i < len; i++) {
    const c = markup.charCodeAt(i);
    if (quote) {
      if (c === quote) quote = 0;
    } else if (c === 34 || c === 39) { // '"' or "'"
      quote = c;
    } else if (c === 62) { // '>'
      return i;
    }
  }
  return -1;
}

/**
 * Find end of a `<!DOCTYPE ...>` or similar declaration starting at `start`,
 * respecting quotes and bracketed internal subsets `[...]`.
 */
function findDeclarationEnd(markup, start) {
  const len = markup.length;
  let quote = 0;
  let bracketDepth = 0;
  for (let i = start + 2; i < len; i++) {
    const c = markup.charCodeAt(i);
    if (quote) {
      if (c === quote) quote = 0;
    } else if (c === 34 || c === 39) {
      quote = c;
    } else if (c === 91) { // '['
      bracketDepth++;
    } else if (c === 93 && bracketDepth > 0) { // ']'
      bracketDepth--;
    } else if (c === 62 && bracketDepth === 0) { // '>'
      return i;
    }
  }
  return len - 1;
}

/**
 * Parse a tag slice `markup[start..tagEnd]` (inclusive of `<` and `>`).
 */
function parseTagToken(markup, start, tagEnd) {
  let i = start + 1;
  const isClosing = markup.charCodeAt(i) === 47; // '/'
  if (isClosing) i++;
  const nameStart = i;
  while (i < tagEnd && isNameChar(markup.charCodeAt(i))) i++;
  const rawName = markup.slice(nameStart, i);
  const local = localTagName(rawName);
  let isSelfClosing = false;
  let attrEnd = tagEnd;
  if (!isClosing && tagEnd > start + 1) {
    let k = tagEnd - 1;
    while (k > i && isAsciiWs(markup.charCodeAt(k))) k--;
    if (markup.charCodeAt(k) === 47) {
      isSelfClosing = true;
      attrEnd = k;
    }
  }
  return {
    type: 'tag',
    raw: markup.slice(start, tagEnd + 1),
    rawName,
    localName: local,
    isClosing,
    isSelfClosing,
    attrStart: i,
    attrEnd,
    end: tagEnd + 1
  };
}

/**
 * Find the matching closing tag for an opaque container (`script`, `style`, `binary`, or nested `svg`).
 * Returns `{ contentEnd, blockEnd, closed }`:
 * - `contentEnd`: start index of closing tag (or `markup.length` if unclosed)
 * - `blockEnd`: index right after closing `>` (or `markup.length` if unclosed)
 * - `closed`: whether a matching closing tag was found
 */
function findOpaqueBlockEnd(markup, contentStart, localName) {
  const len = markup.length;
  const allowNesting = localName === 'svg';
  let depth = 1;
  let pos = contentStart;

  while (pos < len) {
    const lt = markup.indexOf('<', pos);
    if (lt < 0) break;

    if (allowNesting) {
      if (markup.startsWith('<!--', lt)) {
        const endComment = markup.indexOf('-->', lt + 4);
        pos = endComment >= 0 ? endComment + 3 : len;
        continue;
      }
      if (markup.startsWith('<![CDATA[', lt)) {
        const endCdata = markup.indexOf(']]>', lt + 9);
        pos = endCdata >= 0 ? endCdata + 3 : len;
        continue;
      }
    }

    const nextCode = lt + 1 < len ? markup.charCodeAt(lt + 1) : 0;
    if (nextCode === 47) { // '</'
      let i = lt + 2;
      const nameStart = i;
      while (i < len && isNameChar(markup.charCodeAt(i))) i++;
      if (i > nameStart && localTagName(markup.slice(nameStart, i)) === localName) {
        let j = i;
        while (j < len && isAsciiWs(markup.charCodeAt(j))) j++;
        if (j < len && markup.charCodeAt(j) === 62) {
          depth--;
          if (depth === 0) {
            return { contentEnd: lt, blockEnd: j + 1, closed: true };
          }
          pos = j + 1;
          continue;
        }
      }
    } else if (allowNesting && isNameStartChar(nextCode)) {
      const tagEnd = findTagEnd(markup, lt);
      if (tagEnd > lt) {
        const innerTag = parseTagToken(markup, lt, tagEnd);
        if (innerTag.localName === localName && !innerTag.isSelfClosing) {
          depth++;
        }
        pos = tagEnd + 1;
        continue;
      }
    }

    pos = lt + 1;
  }

  return { contentEnd: len, blockEnd: len, closed: false };
}

/**
 * Generator yielding tokens from XML/XHTML markup in linear time.
 * Token kinds:
 * - `{ type: 'text', start, end, isCdata: false }`
 * - `{ type: 'cdata', contentStart, contentEnd, rawStart, rawEnd }`
 * - `{ type: 'comment', start, end }`
 * - `{ type: 'pi', start, end }`
 * - `{ type: 'decl', start, end }`
 * - `{ type: 'tag', raw, rawName, localName, isClosing, isSelfClosing, attrStart, attrEnd, start, end }`
 * - `{ type: 'opaque', rawName, localName, openEnd, contentEnd, end, closed, raw }`
 */
function* tokenizeMarkup(markup, { opaqueTags = OPAQUE_SKIP_TAGS } = {}) {
  const len = markup.length;
  let pos = 0;

  while (pos < len) {
    const lt = markup.indexOf('<', pos);
    if (lt < 0) {
      if (pos < len) yield { type: 'text', start: pos, end: len };
      break;
    }

    // Consume plain text before `<` (plus any stray `<` that doesn't start valid markup)
    if (lt > pos) {
      yield { type: 'text', start: pos, end: lt };
      pos = lt;
    }

    // Check what follows `<`
    if (markup.startsWith('<!--', pos)) {
      const endIdx = markup.indexOf('-->', pos + 4);
      const nextPos = endIdx >= 0 ? endIdx + 3 : len;
      yield { type: 'comment', start: pos, end: nextPos };
      pos = nextPos;
      continue;
    }

    if (markup.startsWith('<![CDATA[', pos)) {
      const contentStart = pos + 9;
      const endIdx = markup.indexOf(']]>', contentStart);
      const contentEnd = endIdx >= 0 ? endIdx : len;
      const nextPos = endIdx >= 0 ? endIdx + 3 : len;
      yield { type: 'cdata', contentStart, contentEnd, rawStart: pos, rawEnd: nextPos };
      pos = nextPos;
      continue;
    }

    if (markup.startsWith('<?', pos)) {
      const endIdx = markup.indexOf('?>', pos + 2);
      const nextPos = endIdx >= 0 ? endIdx + 2 : len;
      yield { type: 'pi', start: pos, end: nextPos };
      pos = nextPos;
      continue;
    }

    if (markup.startsWith('<!', pos)) {
      const endIdx = findDeclarationEnd(markup, pos);
      const nextPos = endIdx + 1;
      yield { type: 'decl', start: pos, end: nextPos };
      pos = nextPos;
      continue;
    }

    const nextCode = pos + 1 < len ? markup.charCodeAt(pos + 1) : 0;
    const looksLikeClosing = nextCode === 47 && pos + 2 < len && isNameStartChar(markup.charCodeAt(pos + 2));
    const looksLikeOpening = isNameStartChar(nextCode);

    if (!looksLikeClosing && !looksLikeOpening) {
      // Stray `<` in text — treat as literal text up to next `<`
      const nextLt = markup.indexOf('<', pos + 1);
      const textEnd = nextLt >= 0 ? nextLt : len;
      yield { type: 'text', start: pos, end: textEnd };
      pos = textEnd;
      continue;
    }

    const tagEnd = findTagEnd(markup, pos);
    if (tagEnd < 0) {
      // Unclosed tag at EOF — drop incomplete tag safely
      break;
    }

    const tag = parseTagToken(markup, pos, tagEnd);
    tag.start = pos;

    if (!tag.isClosing && !tag.isSelfClosing && opaqueTags.has(tag.localName)) {
      const block = findOpaqueBlockEnd(markup, tag.end, tag.localName);
      yield {
        type: 'opaque',
        rawName: tag.rawName,
        localName: tag.localName,
        start: pos,
        openEnd: tag.end,
        contentEnd: block.contentEnd,
        end: block.blockEnd,
        closed: block.closed,
        raw: markup.slice(pos, block.blockEnd)
      };
      pos = block.blockEnd;
      continue;
    }

    yield tag;
    pos = tag.end;
  }
}

/**
 * Strip all `<script>...</script>`, self-closing `<script/>`, namespaced `<ns:script>`,
 * and stray `</script>` tags from XML/XHTML markup while preserving comments and CDATA.
 */
export function stripScriptElements(markup) {
  const src = String(markup ?? '');
  if (!src || !SCRIPT_TAG_HINT_RE.test(src)) return src;

  const out = [];
  for (const token of tokenizeMarkup(src, { opaqueTags: SCRIPT_OPAQUE_TAGS })) {
    if (token.type === 'opaque') continue;
    if (token.type === 'tag') {
      if (token.localName === 'script') continue;
      out.push(token.raw);
      continue;
    }
    if (token.type === 'cdata') {
      out.push(src.slice(token.rawStart, token.rawEnd));
      continue;
    }
    out.push(src.slice(token.start, token.end));
  }
  return out.join('');
}

/**
 * Count visible Unicode code points in an XML/XHTML body fragment up to `maxCount`.
 */
export function countMarkupChars(markup, { maxCount = Infinity } = {}) {
  const src = String(markup ?? '');
  const cap = Number.isFinite(maxCount) ? Math.max(0, Math.floor(maxCount)) : (maxCount === Infinity ? Infinity : 0);
  if (!src || cap <= 0) return 0;

  let count = 0;
  let atBoundary = true;
  let pendingSpace = false;
  const unit = { end: 0, charCount: 0, isWhitespace: false };

  for (const token of tokenizeMarkup(src)) {
    if (token.type === 'comment' || token.type === 'pi' || token.type === 'decl' || token.type === 'opaque') {
      continue;
    }

    if (token.type === 'tag') {
      if (BLOCK_TAGS.has(token.localName)) {
        atBoundary = true;
        pendingSpace = false;
      }
      continue;
    }

    const decodeEntities = token.type === 'text';
    const start = decodeEntities ? token.start : token.contentStart;
    const end = decodeEntities ? token.end : token.contentEnd;

    let i = start;
    while (i < end) {
      readTextUnit(src, i, end, decodeEntities, unit);
      i = unit.end;
      if (unit.charCount === 0) continue;
      if (unit.isWhitespace) {
        if (!atBoundary) pendingSpace = true;
        continue;
      }
      const needed = (pendingSpace ? 1 : 0) + unit.charCount;
      count += needed;
      atBoundary = false;
      pendingSpace = false;
      if (count >= cap) return cap;
    }
  }

  return count;
}

function findMatchingStackIndex(stack, rawName, localName) {
  const lowerRaw = rawName.toLowerCase();
  for (let i = stack.length - 1; i >= 0; i--) {
    if (stack[i].rawName.toLowerCase() === lowerRaw) return i;
  }
  for (let i = stack.length - 1; i >= 0; i--) {
    if (stack[i].localName === localName) return i;
  }
  return -1;
}

function applyOpenTag(out, stack, raw, rawName, localName, isSelfClosing, isVoid) {
  out.push(raw);
  if (!isSelfClosing && !isVoid) {
    stack.push({ rawName, localName });
  }
}

function applyCloseTag(out, stack, raw, rawName, localName) {
  const idx = findMatchingStackIndex(stack, rawName, localName);
  if (idx < 0) return; // Tolerate stray closing tag without corrupting stack
  for (let i = stack.length - 1; i > idx; i--) {
    out.push(`</${stack[i].rawName}>`);
  }
  const matched = stack[idx];
  stack.length = idx;
  out.push(matched.rawName === rawName ? raw : `</${matched.rawName}>`);
}

function closeRemainingStack(out, stack) {
  for (let i = stack.length - 1; i >= 0; i--) {
    out.push(`</${stack[i].rawName}>`);
  }
  stack.length = 0;
}

/**
 * Slice an XML/XHTML body fragment to at most `limit` visible Unicode code points,
 * preserving tags, attributes, namespaces, inline/block formatting, and `<style>` blocks,
 * stripping `<script>` and comments, never splitting tags/entities/surrogate pairs,
 * trimming at word boundaries cleanly, and closing all open tags in reverse order.
 */
export function sliceMarkup(markup, limit, { htmlVoidTags = false, selfCloseVoidTags = false } = {}) {
  const src = String(markup ?? '');
  const maxChars = limit === Infinity
    ? Infinity
    : (Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0);

  if (!src) return { markup: '', chars: 0, truncated: false };

  const out = [];
  const stack = [];
  const pending = [];

  let count = 0;
  let atBoundary = true;
  let pendingSpace = false;
  const unit = { end: 0, charCount: 0, isWhitespace: false };

  const isAtLimit = () => count >= maxChars || (pendingSpace && count + 1 >= maxChars);

  const flushPending = () => {
    for (const item of pending) {
      if (item.kind === 'raw') {
        out.push(item.text);
      } else if (item.kind === 'open') {
        applyOpenTag(out, stack, item.raw, item.rawName, item.localName, item.isSelfClosing, item.isVoid);
      } else if (item.kind === 'close') {
        applyCloseTag(out, stack, item.raw, item.rawName, item.localName);
      }
    }
    pending.length = 0;
  };

  const finishTruncated = () => {
    pending.length = 0;
    closeRemainingStack(out, stack);
    return { markup: out.join(''), chars: count, truncated: true };
  };

  for (const token of tokenizeMarkup(src)) {
    if (token.type === 'comment' || token.type === 'pi' || token.type === 'decl') {
      continue;
    }

    if (token.type === 'opaque') {
      if (token.localName === 'script') continue; // Strip <script>...</script> completely
      const openTag = src.slice(token.start, token.openEnd);
      const rawInner = src.slice(token.openEnd, token.contentEnd);
      const closeTag = token.closed ? src.slice(token.contentEnd, token.end) : `</${token.rawName}>`;
      const safeInner = token.localName === 'binary' ? rawInner : stripScriptElements(rawInner);
      const rawBlock = `${openTag}${safeInner}${closeTag}`;
      if (isAtLimit()) {
        pending.push({ kind: 'raw', text: rawBlock });
      } else {
        out.push(rawBlock);
      }
      continue;
    }

    if (token.type === 'tag') {
      if (token.localName === 'script') continue; // Strip self-closing <script/> or stray </script>

      const isBlock = BLOCK_TAGS.has(token.localName);
      if (isBlock) {
        atBoundary = true;
        pendingSpace = false;
      }

      const isVoid = !token.isClosing && !token.isSelfClosing && htmlVoidTags && HTML_VOID_TAGS.has(token.localName);
      const openRaw = isVoid && selfCloseVoidTags
        ? `${token.raw.slice(0, -1)}/>`
        : token.raw;

      if (isAtLimit()) {
        pending.push(
          token.isClosing
            ? { kind: 'close', raw: token.raw, rawName: token.rawName, localName: token.localName }
            : { kind: 'open', raw: openRaw, rawName: token.rawName, localName: token.localName, isSelfClosing: token.isSelfClosing, isVoid }
        );
      } else {
        if (pending.length) flushPending();
        if (token.isClosing) {
          applyCloseTag(out, stack, token.raw, token.rawName, token.localName);
        } else {
          applyOpenTag(out, stack, openRaw, token.rawName, token.localName, token.isSelfClosing, isVoid);
        }
      }
      continue;
    }

    // Text or CDATA node
    const isCdata = token.type === 'cdata';
    const decodeEntities = !isCdata;
    const start = isCdata ? token.contentStart : token.start;
    const end = isCdata ? token.contentEnd : token.end;
    const wrapSegment = (s, e) => {
      if (e <= s) return '';
      const slice = src.slice(s, e);
      return isCdata ? `<![CDATA[${slice}]]>` : slice;
    };

    if (isAtLimit()) {
      let i = start;
      let sawWs = false;
      while (i < end) {
        readTextUnit(src, i, end, decodeEntities, unit);
        i = unit.end;
        if (unit.charCount === 0) continue;
        if (unit.isWhitespace) {
          sawWs = true;
          continue;
        }
        // Any remaining visible character exceeds the limit -> truncate cleanly
        return finishTruncated();
      }
      if (sawWs && !atBoundary) pendingSpace = true;
      const rawNode = isCdata ? `<![CDATA[${src.slice(start, end)}]]>` : src.slice(start, end);
      if (rawNode) pending.push({ kind: 'raw', text: rawNode });
      continue;
    }

    if (pending.length) flushPending();

    let i = start;
    let nodeChars = 0;
    let hadNonWs = false;
    let hasWsAfterLastNonWs = false;
    let lastNonWsEnd = start;
    let lastNonWsCount = count;
    let lastNonWsNodeChars = 0;
    let wordBoundaryEnd = -1;
    let wordBoundaryCount = -1;
    let wordBoundaryNodeChars = -1;

    while (i < end) {
      readTextUnit(src, i, end, decodeEntities, unit);
      const unitEnd = unit.end;
      i = unitEnd;

      if (unit.charCount === 0) {
        continue;
      }

      if (unit.isWhitespace) {
        if (!atBoundary) {
          if (hadNonWs && !hasWsAfterLastNonWs) {
            wordBoundaryEnd = lastNonWsEnd;
            wordBoundaryCount = count;
            wordBoundaryNodeChars = nodeChars;
          }
          pendingSpace = true;
          hasWsAfterLastNonWs = true;
        }
        continue;
      }

      const needed = (pendingSpace ? 1 : 0) + unit.charCount;
      if (count + needed > maxChars) {
        if (hadNonWs) {
          let cutEnd = lastNonWsEnd;
          let cutCount = lastNonWsCount;
          if (!hasWsAfterLastNonWs && wordBoundaryEnd >= 0 && wordBoundaryNodeChars > lastNonWsNodeChars * 0.8) {
            cutEnd = wordBoundaryEnd;
            cutCount = wordBoundaryCount;
          }
          count = cutCount;
          const emitted = wrapSegment(start, cutEnd);
          if (emitted) out.push(emitted);
        }
        return finishTruncated();
      }

      count += needed;
      nodeChars += needed;
      atBoundary = false;
      pendingSpace = false;
      hadNonWs = true;
      hasWsAfterLastNonWs = false;
      lastNonWsEnd = unitEnd;
      lastNonWsCount = count;
      lastNonWsNodeChars = nodeChars;
    }

    // Entire text node fit within limit
    if (isAtLimit()) {
      if (hadNonWs) {
        const prefix = wrapSegment(start, lastNonWsEnd);
        if (prefix) out.push(prefix);
        if (lastNonWsEnd < end) {
          const tail = wrapSegment(lastNonWsEnd, end);
          if (tail) pending.push({ kind: 'raw', text: tail });
        }
      } else {
        const rawNode = wrapSegment(start, end);
        if (rawNode) pending.push({ kind: 'raw', text: rawNode });
      }
    } else {
      const rawNode = isCdata ? `<![CDATA[${src.slice(start, end)}]]>` : src.slice(start, end);
      if (rawNode) out.push(rawNode);
    }
  }

  // Whole fragment fit within limit
  if (pending.length) flushPending();
  closeRemainingStack(out, stack);
  return { markup: out.join(''), chars: count, truncated: false };
}

function safeDecodeUriComponent(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function normalizeRelativeAssetRef(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed || trimmed.startsWith('#') || EXTERNAL_SCHEME_RE.test(trimmed)) return null;
  const noHash = trimmed.split('#')[0];
  const noQuery = noHash.split('?')[0].trim();
  if (!noQuery) return null;
  return safeDecodeUriComponent(noQuery);
}

function addMarkupRef(raw, fragmentIds, assetRefs) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return;
  if (trimmed.startsWith('#')) {
    const id = safeDecodeUriComponent(trimmed.slice(1)).trim();
    if (id) fragmentIds.add(id);
    return;
  }
  const asset = normalizeRelativeAssetRef(trimmed);
  if (asset) assetRefs.add(asset);
}

function addSrcsetRefs(raw, fragmentIds, assetRefs) {
  const text = String(raw || '');
  const len = text.length;
  let i = 0;
  while (i < len) {
    while (i < len && (isAsciiWs(text.charCodeAt(i)) || text.charCodeAt(i) === 44)) i++;
    if (i >= len) break;

    const urlStart = i;
    const isDataUri = text.slice(urlStart, urlStart + 5).toLowerCase() === 'data:';
    while (i < len && !isAsciiWs(text.charCodeAt(i)) && (isDataUri || text.charCodeAt(i) !== 44)) i++;
    const url = text.slice(urlStart, i);

    if (url) addMarkupRef(url, fragmentIds, assetRefs);

    if (i < len && text.charCodeAt(i) === 44) {
      i++;
      continue;
    }

    // Skip optional descriptor (e.g. `2x`, `480w`) up to next comma
    while (i < len && text.charCodeAt(i) !== 44) i++;
    if (i < len && text.charCodeAt(i) === 44) i++;
  }
}

function stripCssComments(css) {
  const len = css.length;
  let out = '';
  let i = 0;
  let quote = 0;
  while (i < len) {
    const c = css.charCodeAt(i);
    if (quote) {
      out += css[i];
      if (c === 92 && i + 1 < len) { // '\\'
        out += css[i + 1];
        i += 2;
        continue;
      }
      if (c === quote) quote = 0;
      i++;
      continue;
    }
    if (c === 34 || c === 39) {
      quote = c;
      out += css[i];
      i++;
      continue;
    }
    if (c === 47 && i + 1 < len && css.charCodeAt(i + 1) === 42) { // '/*'
      const close = css.indexOf('*/', i + 2);
      if (close < 0) break;
      out += ' ';
      i = close + 2;
      continue;
    }
    out += css[i];
    i++;
  }
  return out;
}

function unescapeCssString(value) {
  return String(value || '').replace(/\\(.)/g, '$1');
}

/**
 * Extract relative asset paths from CSS `url(...)` and `@import "..."` / `@import url(...)`,
 * ignoring `data:`, `http:`, `https:`, other external schemes, and `#` fragments.
 */
export function collectCssRefs(cssText) {
  const refs = new Set();
  const src = String(cssText || '');
  if (!src) return refs;

  const cleaned = stripCssComments(src);

  const urlRe = /\burl\s*\(\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|([^)'"\s][^)]*?))\s*\)/gi;
  for (const m of cleaned.matchAll(urlRe)) {
    const raw = m[1] !== undefined
      ? unescapeCssString(m[1])
      : (m[2] !== undefined ? unescapeCssString(m[2]) : unescapeCssString(m[3].trim()));
    const asset = normalizeRelativeAssetRef(raw);
    if (asset) refs.add(asset);
  }

  const importRe = /@import\s+(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)')/gi;
  for (const m of cleaned.matchAll(importRe)) {
    const raw = unescapeCssString(m[1] !== undefined ? m[1] : m[2]);
    const asset = normalizeRelativeAssetRef(raw);
    if (asset) refs.add(asset);
  }

  return refs;
}

const REF_OPAQUE_TAGS = new Set(['script', 'style', 'binary']);
const ATTR_RE = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;

/**
 * Scan XML/XHTML markup tags (ignoring comments, CDATA, `<script>`, `<binary>`) for
 * `href`, `l:href`, `xlink:href`, `src`, `poster`, `srcset`, inline `style="..."`,
 * and `<style>...</style>` references.
 */
export function collectMarkupRefs(markup) {
  const fragmentIds = new Set();
  const assetRefs = new Set();
  const src = String(markup || '');
  if (!src) return { fragmentIds, assetRefs };

  for (const token of tokenizeMarkup(src, { opaqueTags: REF_OPAQUE_TAGS })) {
    if (token.type === 'opaque') {
      if (token.localName === 'style') {
        const css = src.slice(token.openEnd, token.contentEnd);
        for (const ref of collectCssRefs(css)) assetRefs.add(ref);
      }
      continue;
    }

    if (token.type !== 'tag' || token.isClosing || token.localName === 'script') continue;

    const attrText = src.slice(token.attrStart, token.attrEnd);
    if (!attrText || !attrText.includes('=')) continue;

    ATTR_RE.lastIndex = 0;
    let m;
    while ((m = ATTR_RE.exec(attrText)) !== null) {
      const name = m[1].toLowerCase();
      const rawVal = decodeMarkupEntities(m[2] ?? m[3] ?? m[4] ?? '');
      if (!rawVal) continue;

      if (name === 'href' || name === 'l:href' || name === 'xlink:href' || name.endsWith(':href') ||
          name === 'src' || name === 'poster') {
        addMarkupRef(rawVal, fragmentIds, assetRefs);
      } else if (name === 'srcset') {
        addSrcsetRefs(rawVal, fragmentIds, assetRefs);
      } else if (name === 'style') {
        for (const ref of collectCssRefs(rawVal)) assetRefs.add(ref);
      }
    }
  }

  return { fragmentIds, assetRefs };
}
