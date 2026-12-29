import fs from 'node:fs/promises';
import { serveJob } from './background-process.js';
import { editArchive } from './book-archive-edit.js';
import { limit, transform } from './book-transform.js';

// Only stage a new file. The HTTP owner validates the lease and commits it.
serveJob(async ({ file, tmp, mode, book, meta }, report) => {
  const convert = data => transform(data, book.ext, meta);
  let size, bytes;
  if (book.archiveName) size = await editArchive(file, tmp, book, convert, limit, report);
  else {
    bytes = await convert(await fs.readFile(file));
    size = bytes.length;
  }
  const handle = await fs.open(tmp, bytes ? 'wx' : 'r+', 0o600);
  try {
    if (bytes) await handle.writeFile(bytes);
    await handle.chmod(mode & 0o777);
    await handle.sync();
  } finally { await handle.close(); }
  return size;
});
