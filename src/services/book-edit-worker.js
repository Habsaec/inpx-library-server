import { parentPort, workerData } from 'node:worker_threads';
import path from 'node:path/posix';
import { crc32 } from 'node:zlib';
import { DOMParser, XMLSerializer } from '@xmldom/xmldom';
import unzipper from 'unzipper';
import iconv from 'iconv-lite';
import { scanFb2Xml, decodeFb2ForPatch } from '../fb2-xml.js';
import { zipBuffers } from '../utils/zip-buffers.js';
import { readZipEntryBuffer } from '../archives.js';
import { getSharp } from './sharp-loader.js';

const DC = 'http://purl.org/dc/elements/1.1/';
const XLINK = 'http://www.w3.org/1999/xlink';
const serializer = new XMLSerializer();
const children = (parent, name) => Array.from(parent.childNodes).filter(n => n.nodeType === 1 && (!name || n.localName === name));
const remove = node => node.parentNode.removeChild(node);
function parse(text) {
  if (/<!DOCTYPE|<!ENTITY/i.test(text) || text.includes('\uFFFD')) throw Error('Unsupported XML');
  return new DOMParser({ onError(level, message) { throw Error(message); } }).parseFromString(text, 'application/xml');
}

function append(parent, name, text, attrs = {}, ns = parent.namespaceURI) {
  const prefix = ns === DC ? 'dc' : parent.prefix;
  const node = parent.ownerDocument.createElementNS(ns, prefix ? prefix + ':' + name : name);
  if (text) node.textContent = text;
  for (const [k, v] of Object.entries(attrs)) if (v) node.setAttribute(k, v);
  parent.appendChild(node);
  return node;
}

async function coverImage(bytes, format = 'jpeg') {
  const sharp = await getSharp();
  if (!sharp) throw Error('Image processing disabled');
  return sharp(Buffer.from(bytes), { limitInputPixels: 24_000_000 }).flatten({ background: 'white' })
    .toFormat(format, { quality: 92 }).toBuffer();
}

async function fb2(input, m) {
  const { text, encode, encoding } = decodeFb2ForPatch(input);
  const info = { children: [], captureDescription: true };
  if (!encode(text).equals(input) || !scanFb2Xml(text, info) || !info.descriptionEnd ||
      !/^(?:[\w.-]+:)?FictionBook$/.test(info.root) || info.descriptionEnd > 4 * 1024 * 1024) throw Error('Invalid FB2');
  // Parse only the header. Preserve the body, notes and original binary payloads verbatim.
  const close = '</' + info.root + '>';
  const root = parse(text.slice(0, info.descriptionEnd) + close).documentElement;
  const [desc] = children(root, 'description');
  const [title] = children(desc, 'title-info');
  const original = children(title);
  const order = ['genre', 'author', 'book-title', 'annotation', 'keywords', 'date', 'coverpage', 'lang', 'src-lang', 'translator', 'sequence'];
  const edited = new Set(['genre', 'author', 'book-title', 'keywords', 'date', 'lang', 'sequence']);
  if (m.cover) edited.add('coverpage');
  for (const node of original) if (edited.has(node.localName)) remove(node);
  for (const genre of m.genres) append(title, 'genre', genre);
  for (const author of m.authors) {
    const node = append(title, 'author');
    const [last, first, ...middle] = author.split(author.includes(',') ? ',' : /\s+/).map(s => s.trim());
    if (!first) append(node, 'nickname', author);
    else {
      append(node, 'first-name', first);
      if (middle.join(' ')) append(node, 'middle-name', middle.join(' '));
      append(node, 'last-name', last);
    }
  }
  append(title, 'book-title', m.title);
  if (m.keywords) append(title, 'keywords', m.keywords);
  if (m.date) append(title, 'date', m.date, { value: /^\d{4}-\d\d-\d\d$/.test(m.date) ? m.date : '' });
  if (m.lang) append(title, 'lang', m.lang);
  for (const { name, number } of m.series) append(title, 'sequence', '', { name, number });
  for (const n of children(desc, 'custom-info')) {
    if (['inpx:work', 'inpx:rating'].includes(n.getAttribute('info-type'))) remove(n);
  }
  for (const work of m.works) append(desc, 'custom-info', work, { 'info-type': 'inpx:work' });
  if (m.libRate) append(desc, 'custom-info', m.libRate, { 'info-type': 'inpx:rating' });
  let tail = text.slice(info.descriptionEnd);
  if (m.cover) {
    const image = append(append(title, 'coverpage'), 'image');
    image.setAttributeNS(XLINK, 'l:href', '#inpx-editor-cover.jpg');
    const prefix = root.prefix ? root.prefix + ':' : '';
    const data = (await coverImage(m.cover)).toString('base64');
    const binary = '<' + prefix + 'binary id="inpx-editor-cover.jpg" content-type="image/jpeg">' + data + '</' + prefix + 'binary>';
    if (info.coverStart != null && (!info.coverEnd || info.coverStart < info.descriptionEnd || info.coverEnd < info.coverStart)) throw Error('Invalid binary');
    const start = info.coverStart ?? info.rootEnd;
    tail = text.slice(info.descriptionEnd, start) + binary + text.slice(info.coverEnd ?? info.rootEnd);
  }
  for (const n of children(title).sort((a, b) => order.indexOf(a.localName) - order.indexOf(b.localName))) title.appendChild(n);
  let header = serializer.serializeToString(root.ownerDocument).slice(0, -close.length);
  if (encoding === 'win1251') header = header.replace(/[^\x00-\x7f]/gu, ch =>
    iconv.decode(iconv.encode(ch, encoding), encoding) === ch ? ch : '&#' + ch.codePointAt(0) + ';');
  parse(header + close);
  const result = header + tail;
  if (!scanFb2Xml(result, { children: [] })) throw Error('Invalid result');
  return encode(result);
}

async function epub(input, m) {
  const zip = await unzipper.Open.buffer(input);
  const files = new Map();
  let remaining = 96 * 1024 * 1024;
  if (zip.files.length > 10000) throw Error('Too many entries');
  for (const entry of zip.files) {
    if (entry.type === 'Directory') continue;
    const name = entry.path;
    if (!name || name.includes('\\') || name.startsWith('/') || path.normalize(name) !== name ||
        name.startsWith('../') || files.has(name) || entry.flags & 1 || /^(?:META-INF\/(?:signatures|encryption)\.xml)$/i.test(name)) throw Error('Unsafe EPUB');
    const data = await readZipEntryBuffer(entry, { maxBytes: remaining });
    if (data.length !== entry.uncompressedSize || crc32(data) !== (entry.crc32 >>> 0)) throw Error('Invalid entry');
    remaining -= data.length;
    files.set(name, data);
  }
  if (files.get('mimetype')?.toString().trim() !== 'application/epub+zip') throw Error('Invalid EPUB');
  const xml = name => {
    const data = files.get(name);
    if (!data || data.length > 4 * 1024 * 1024) throw Error('Missing or oversized XML');
    const text = data.toString('utf8');
    const declared = text.match(/^\uFEFF?<\?xml[^?]*encoding\s*=\s*["']([^"']+)/i)?.[1];
    if (declared && !/^utf-?8$/i.test(declared)) throw Error('Unsupported EPUB encoding');
    return parse(text);
  };
  const container = xml('META-INF/container.xml');
  const opf = container.getElementsByTagNameNS('*', 'rootfile')[0].getAttribute('full-path');
  const doc = xml(opf);
  const pkg = doc.documentElement;
  const [meta] = children(pkg, 'metadata');
  const [manifest] = children(pkg, 'manifest');
  if (pkg.localName !== 'package' || !manifest || !meta || !children(pkg, 'spine').length) throw Error('Invalid package');
  const v3 = pkg.getAttribute('version')?.startsWith('3');
  const refs = new Set();
  for (const node of children(meta)) {
    const field = node.getAttribute('name');
    const prop = node.getAttribute('property');
    if ((node.namespaceURI === DC && ['title','creator','subject','language','date'].includes(node.localName)) ||
        (node.localName === 'meta' && (['calibre:series','calibre:series_index','calibre:rating','inpx:keywords','inpx:work'].includes(field) ||
        ['belongs-to-collection','dcterms:modified','inpx:keywords','inpx:work','inpx:rating'].includes(prop)))) {
      if (node.getAttribute('id')) refs.add('#' + node.getAttribute('id'));
      remove(node);
    }
  }
  for (const node of children(meta)) if (refs.has(node.getAttribute('refines'))) remove(node);
  const dc = (key, value) => append(meta, key, value, {}, DC);
  const tag = (name, content) => append(meta, 'meta', '', { name, content });
  const custom = (name, value) => v3 ? append(meta, 'meta', value, { property: name }) : tag(name, value);
  dc('title', m.title);
  for (const author of m.authors) dc('creator', author.split(',').map(s => s.trim()).filter(Boolean).join(' '));
  for (const genre of m.genres) dc('subject', genre);
  if (m.lang) dc('language', m.lang);
  if (m.date) dc('date', m.date);
  if (v3) {
    const prefix = pkg.getAttribute('prefix') || '';
    if (!prefix.includes('inpx:')) pkg.setAttribute('prefix', (prefix + ' inpx: urn:inpx:metadata:').trim());
    append(meta, 'meta', new Date().toISOString().slice(0, 19) + 'Z', { property: 'dcterms:modified' });
  }
  if (m.keywords) custom('inpx:keywords', m.keywords);
  if (m.libRate) custom(v3 ? 'inpx:rating' : 'calibre:rating', v3 ? m.libRate : String(Number(m.libRate) * 2));
  for (const work of m.works) custom('inpx:work', work);
  for (const [i, { name, number }] of m.series.entries()) {
    if (v3) {
      const id = 'inpx-series-' + i;
      append(meta, 'meta', name, { property: 'belongs-to-collection', id });
      append(meta, 'meta', 'series', { property: 'collection-type', refines: '#' + id });
      if (number) append(meta, 'meta', number, { property: 'group-position', refines: '#' + id });
    }
    if (!v3 || !i) {
      tag('calibre:series', name);
      if (number) tag('calibre:series_index', number);
    }
  }
  if (m.cover) {
    const old = children(meta, 'meta').filter(n => n.getAttribute('name') === 'cover');
    const items = children(manifest, 'item');
    let item = items.find(n => (n.getAttribute('properties') || '').split(/\s+/).includes('cover-image')) ||
      items.find(n => n.getAttribute('id') === old[0]?.getAttribute('content'));
    const dir = path.dirname(opf);
    if (!item || !['image/jpeg','image/png'].includes(item.getAttribute('media-type'))) {
      if (item) item.setAttribute('properties', (item.getAttribute('properties') || '').replace(/\bcover-image\b/g, '').trim());
      let id = 'inpx-cover';
      while (files.has(path.join(dir, id + '.jpg')) || items.some(n => n.getAttribute('id') === id)) id += '-1';
      item = append(manifest, 'item', '', { id, href: id + '.jpg', 'media-type': 'image/jpeg' });
    }
    const href = decodeURIComponent(item.getAttribute('href'));
    const name = path.join(dir, href);
    if (name.startsWith('../') || name.startsWith('/') || href.includes('\\') || name === opf || name.startsWith('META-INF/') || name === 'mimetype') throw Error('Invalid cover path');
    const existing = files.get(name);
    if (existing && existing.readUInt16BE() !== 0xffd8 && existing.readUInt32BE() !== 0x89504e47) throw Error('Not a cover image');
    files.set(name, await coverImage(m.cover, item.getAttribute('media-type') === 'image/png' ? 'png' : 'jpeg'));
    if (v3) item.setAttribute('properties', [...new Set(((item.getAttribute('properties') || '') + ' cover-image').trim().split(/\s+/))].join(' '));
    old.forEach(remove);
    tag('cover', item.getAttribute('id'));
  }
  files.set(opf, Buffer.from(serializer.serializeToString(doc)));
  xml(opf);
  files.delete('mimetype');
  return zipBuffers([{ name: 'mimetype', data: Buffer.from('application/epub+zip'), store: true },
    ...Array.from(files, ([name, data]) => ({ name, data }))]);
}

export async function makeEditedBook(input, ext, fields) {
  if (ext !== 'fb2' && ext !== 'epub') throw Error('Unsupported format');
  const list = value => [value ?? ''].flat().map(x => String(x).trim());
  const m = {
    ...fields,
    works: [...new Set(list(fields.workTitles).filter(Boolean))],
    authors: fields.authors.split(':').filter(Boolean),
    genres: fields.genres.split(':').filter(Boolean),
    series: list(fields.series).map((name, i) => ({ name, number: fields.seriesNo[i] })).filter(s => s.name)
  };
  // XML 1.0 disallows control characters in both text and attributes.
  if (/\\u00(?:0[0-8bef]|1[0-9a-f])/i.test(JSON.stringify({ ...m, cover: undefined }))) throw Error('Invalid text');
  return ext === 'fb2' ? fb2(input, m) : epub(input, m);
}

if (parentPort && workerData?.job === 'edit-book') {
  const { data, ext, fields } = workerData;
  const output = await makeEditedBook(Buffer.from(data.buffer, data.byteOffset, data.byteLength), ext, fields);
  parentPort.postMessage(output);
}
