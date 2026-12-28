import { ZipArchive } from 'archiver';

export function zipBuffers(entries) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const archive = new ZipArchive({ zlib: { level: 9 } });
    archive.on('error', reject);
    archive.on('data', (chunk) => chunks.push(chunk));
    archive.on('end', () => resolve(Buffer.concat(chunks)));
    for (const entry of entries) {
      archive.append(entry.data, { name: entry.name, store: entry.store === true });
    }
    archive.finalize().catch(reject);
  });
}
