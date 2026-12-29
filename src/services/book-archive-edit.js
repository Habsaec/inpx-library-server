import { tempDirPath } from '../utils/temp-dir.js';
import path from 'node:path';
import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { crc32 } from 'node:zlib';
import { getSevenZipBinary, withSevenZipSlot } from '../seven-zip.js';
import { readArchiveEntryBuffer, invalidateArchiveReadCache } from '../archives.js';

function run(args, cwd) {
  return withSevenZipSlot(() => new Promise((resolve, reject) => {
    const child = execFile(getSevenZipBinary(), ['-sccUTF-8', '-bd', '-mmt=2', ...args], {
      cwd, env: { ...process.env, LC_ALL: 'C.UTF-8', LANG: 'C.UTF-8' }, windowsHide: true, timeout: 900000, maxBuffer: 64 * 1024 * 1024
    }, (err, output) => err ? reject(err) : resolve(output));
    child.stdin.end();
  }));
}

async function inventory(file) {
  const listing = await run(['l', '-slt', '-ba', file]);
  const entries = new Map();
  let i = 0;
  for (const block of listing.split(/\r?\n\r?\n/)) {
    if (!block.trim()) continue;
    if (++i % 250 === 0) await new Promise(resolve => setImmediate(resolve));
    const name = block.match(/^Path = (.+)$/m)?.[1].replaceAll('\\', '/');
    const size = Number(block.match(/^Size = (\d+)$/m)?.[1]);
    const crc = block.match(/^CRC = ([a-f0-9]{8})$/im)?.[1];
    if (!name || entries.has(name.toLowerCase()) || !Number.isSafeInteger(size) ||
        (size && !crc) || /^Encrypted = \+/m.test(block)) throw Error('Ambiguous or encrypted archive');
    entries.set(name.toLowerCase(), {
      name, size, crc: parseInt(crc || '0', 16)
    });
  }
  return entries;
}

function find(entries, name) {
  const key = name.replaceAll('\\', '/').toLowerCase();
  if (entries.has(key)) return entries.get(key);
  const hits = [...entries.values()].filter(e => e.name.toLowerCase().endsWith('/' + key));
  if (hits.length > 1) throw Error('Ambiguous entry');
  return hits[0];
}

// 7-Zip copies untouched members directly when possible. Never extract paths supplied by the archive.
async function replace(file, output, entries, entry, bytes, report) {
  report('packing');
  const type = path.extname(file).toLowerCase();
  if (!['.zip', '.7z'].includes(type) || /[\x00-\x1f:*?]/.test(entry.name) ||
      entry.name.split('/').some(s => !s || s === '..' || s === '.')) throw Error('Invalid archive path');
  // Bundled p7zip 16 cannot update a ZIP from stdin. Stage only the edited member.
  const cwd = await fs.mkdtemp(path.join(tempDirPath(), 'inpx-member-'));
  try {
    const member = path.join(cwd, entry.name);
    await fs.mkdir(path.dirname(member), { recursive: true });
    await fs.writeFile(member, bytes, { flag: 'wx', mode: 0o600 });
    await run(['u', '-t' + type.slice(1), file, '-u-', '-up1q1r2x2y2z2w2!' + output, '-mx=3', ...(type === '.zip' ? ['-mcu=on'] : []), '-spd', '--', entry.name], cwd);
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
  // Compare directory records only. Testing payloads would decompress entire solid blocks.
  report('checking');
  const after = await inventory(output);
  if (entries.size !== after.size) throw Error('Archive member count changed');
  for (const [key, prior] of entries) {
    const next = after.get(key);
    const expected = prior === entry ? { size: bytes.length, crc: crc32(bytes) } : prior;
    if (next?.name !== prior.name || next.size !== expected.size || next.crc !== expected.crc) throw Error('Archive verification failed');
  }
}

export async function editArchive(file, output, book, convert, limit, report = () => {}) {
  const entries = await inventory(file);
  const wanted = book.fileName + '.' + book.ext;
  const entry = find(entries, wanted);
  async function read(name, item) {
    if (!item || item.size > limit) throw Error('Missing or oversized member');
    const bytes = await readArchiveEntryBuffer(name, item.name, { maxBytes: limit });
    if (bytes.length !== item.size || crc32(bytes) !== item.crc) throw Error('Archive read mismatch');
    return bytes;
  }
  if (entry) {
    const bytes = await convert(await read(file, entry));
    await replace(file, output, entries, entry, bytes, report);
    return bytes.length;
  }
  // Libruks stores each book in its own ZIP inside the range archive.
  const nested = find(entries, book.fileName + '.zip');
  const data = await read(file, nested);
  const dir = await fs.mkdtemp(path.join(tempDirPath(), 'inpx-edit-'));
  const inner = path.join(dir, 'inner.zip');
  const edited = path.join(dir, 'edited.tmp');
  try {
    await fs.writeFile(inner, data, { flag: 'wx', mode: 0o600 });
    const children = await inventory(inner);
    const only = children.size === 1 && children.values().next().value;
    const target = find(children, wanted) || (only && only.name.toLowerCase().endsWith('.' + book.ext) && only);
    const bytes = await convert(await read(inner, target));
    await replace(inner, edited, children, target, bytes, report);
    if ((await fs.stat(edited)).size > limit) throw Error('Nested ZIP too large');
    await replace(file, output, entries, nested, await fs.readFile(edited), report);
    return bytes.length;
  } finally {
    invalidateArchiveReadCache(inner);
    await fs.rm(dir, { recursive: true, force: true });
  }
}
