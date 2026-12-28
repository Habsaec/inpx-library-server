import iconv from 'iconv-lite';

function findXmlTagEnd(xml, from) {
  let quote = '';
  for (let i = from; i < xml.length; i += 1) {
    const ch = xml[i];
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

/**
 * Conservative well-formedness check (no external XML parser needed): balanced
 * tags, quoted attributes, comments/CDATA/PI/DOCTYPE skipped properly. It is
 * deliberately strict enough to reject broken FB2 before any string surgery.
 */
// Collect only direct children of the first description/title-info during validation.
export function scanFb2Xml(xml, info) {
  let pending = null;
  let pos = 0;
  const stack = [];
  let sawRoot = false;
  const len = xml.length;
  while (pos < len) {
    const lt = xml.indexOf('<', pos);
    const text = lt < 0 ? xml.slice(pos) : xml.slice(pos, lt);
    if (text.trim() && !stack.length) return false;
    if (lt < 0) break;
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      if (end < 0) return false;
      pos = end + 3;
      continue;
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      if (!stack.length) return false;
      const end = xml.indexOf(']]>', lt + 9);
      if (end < 0) return false;
      pos = end + 3;
      continue;
    }
    if (xml.startsWith('<?', lt)) {
      const end = xml.indexOf('?>', lt + 2);
      if (end < 0) return false;
      pos = end + 2;
      continue;
    }
    if (xml.startsWith('<!', lt)) {
      let depth = 0;
      let quote = '';
      let end = -1;
      for (let i = lt + 2; i < len; i += 1) {
        const ch = xml[i];
        if (quote) {
          if (ch === quote) quote = '';
          continue;
        }
        if (ch === '"' || ch === "'") quote = ch;
        else if (ch === '[') depth += 1;
        else if (ch === ']') depth = Math.max(0, depth - 1);
        else if (ch === '>' && depth === 0) { end = i; break; }
      }
      if (end < 0) return false;
      pos = end + 1;
      continue;
    }
    const gt = findXmlTagEnd(xml, lt + 1);
    if (gt < 0) return false;
    const raw = xml.slice(lt + 1, gt).trim();
    if (!raw) return false;
    const closing = raw.startsWith('/');
    if (closing) {
      const name = raw.slice(1).trim();
      if (!/^[A-Za-z_][\w:.-]*$/.test(name) || stack.pop() !== name) return false;
    } else {
      const selfClosing = raw.endsWith('/');
      const body = (selfClosing ? raw.slice(0, -1) : raw).trim();
      const nameMatch = body.match(/^([A-Za-z_][\w:.-]*)/);
      if (!nameMatch) return false;
      const name = nameMatch[1];
      let rest = body.slice(name.length);
      for (;;) {
        rest = rest.replace(/^\s+/, '');
        if (!rest) break;
        const attr = rest.match(/^([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/);
        if (!attr) return false;
        rest = rest.slice(attr[0].length);
      }
      if (!stack.length) {
        if (sawRoot) return false; // second root element
        sawRoot = true;
      }
      if (!selfClosing) stack.push(name);
    }
    if (info.captureDescription) {
      if (!closing && stack.length === 1 && !raw.endsWith('/')) info.root = stack[0];
      if (closing && stack.length === 1 && /^(?:.*:)?description$/.test(raw.slice(1).trim())) info.descriptionEnd = gt + 1;
      if (closing && !stack.length) info.rootEnd = lt;
      if (!closing && stack.length === 2 && /^(?:.*:)?binary$/.test(stack[1]) &&
          /\sid\s*=\s*["']inpx-editor-cover\.jpg["']/.test(raw)) info.coverStart = lt;
      if (closing && stack.length === 1 && info.coverStart != null && !info.coverEnd) info.coverEnd = gt + 1;
    }
    if (!closing && info.start == null && stack.length === 3 &&
        /^(?:.*:)?description$/i.test(stack[1]) && /^(?:.*:)?title-info$/i.test(stack[2])) {
      info.start = gt + 1;
      info.prefix = stack[2].slice(0, -'title-info'.length);
    } else if (info.start != null && info.end == null) {
      if (closing && stack.length === 2) info.end = lt;
      else if (!closing && !pending && (stack.length === 4 || (stack.length === 3 && raw.endsWith('/')))) {
        pending = { tag: raw.split(/[\s/]/, 1)[0].split(':').pop().toLowerCase(), start: lt };
      }
      if (pending && stack.length === 3) {
        info.children.push({ ...pending, end: gt + 1 });
        pending = null;
      }
    }
    pos = gt + 1;
  }
  return sawRoot && stack.length === 0;
}

export function decodeFb2ForPatch(buffer) {
  const raw = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer ?? '');
  let buf = raw;
  let bom = Buffer.alloc(0);
  if (raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf) {
    bom = raw.subarray(0, 3);
    buf = raw.subarray(3);
  } else if (raw.length >= 2 && raw[0] === 0xff && raw[1] === 0xfe) {
    bom = raw.subarray(0, 2);
    buf = raw.subarray(2);
  } else if (raw.length >= 2 && raw[0] === 0xfe && raw[1] === 0xff) {
    bom = raw.subarray(0, 2);
    buf = raw.subarray(2);
  }
  const head = buf.subarray(0, 300).toString('latin1');
  const declared = (head.match(/encoding\s*=\s*["']([^"']+)["']/i)?.[1] || '').toLowerCase().replace(/[_\s]/g, '');
  let encoding = 'utf8';
  if (bom[0] === 0xff && bom[1] === 0xfe) encoding = 'utf16le';
  else if (bom[0] === 0xfe && bom[1] === 0xff) encoding = 'utf16be';
  else if (['windows-1251', 'cp1251', 'win-1251', 'win1251'].includes(declared)) encoding = 'win1251';
  else if (declared.startsWith('utf16')) encoding = 'utf8'; // handled by BOM only; keep conservative
  let text;
  if (encoding === 'utf16le') {
    try { text = new TextDecoder('utf-16le').decode(buf); } catch { encoding = 'utf8'; }
  } else if (encoding === 'utf16be') {
    try { text = new TextDecoder('utf-16be').decode(buf); } catch { encoding = 'utf8'; }
  }
  if (text === undefined) {
    text = buf.toString('utf8');
    if (encoding === 'utf8' && text.includes('\uFFFD')) {
      const cp = iconv.decode(buf, 'win1251');
      if (!cp.includes('\uFFFD')) { text = cp; encoding = 'win1251'; }
    } else if (encoding === 'win1251') {
      text = iconv.decode(buf, 'win1251');
    }
  }
  return {
    text,
    encoding,
    encode(nextText) {
      let out;
      if (encoding === 'win1251') out = iconv.encode(nextText, 'win1251');
      else if (encoding === 'utf16le') out = Buffer.from(nextText, 'utf16le');
      else if (encoding === 'utf16be') out = Buffer.from(nextText, 'utf16le').swap16();
      else out = Buffer.from(nextText, 'utf8');
      return bom.length ? Buffer.concat([bom, out]) : out;
    }
  };
}
