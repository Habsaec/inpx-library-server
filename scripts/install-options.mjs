import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

export async function checkPort(port) {
  if (!/^\d{1,5}$/.test(String(port)) || Number(port) < 1 || Number(port) > 65535) throw new RangeError('1–65535');
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(Number(port), () => server.close(resolve));
  });
}

export function saveOptions(root, port, input) {
  if (!/^\d{1,5}$/.test(String(port)) || Number(port) < 1 || Number(port) > 65535) throw new RangeError('1–65535');
  const dir = path.resolve(root, input);
  if (/["\r\n\0]/.test(dir) || (process.platform !== 'win32' && dir.includes('\\'))) throw new Error('Invalid data path');
  if (fs.existsSync(path.join(dir, 'library.db'))) throw new Error('library.db already exists');
  fs.mkdirSync(dir, { recursive: true });
  fs.accessSync(dir, fs.constants.W_OK | fs.constants.R_OK);
  const data = process.platform === 'win32' ? dir.replaceAll('\\', '/') : dir;
  fs.writeFileSync(path.join(root, '.env'), 'PORT=' + Number(port) + '\nDATA_DIR="' + data + '"\n',
    { flag: 'wx', mode: 0o600 });
}

async function configure() {
  const root = process.cwd();
  if (!process.stdin.isTTY || !process.stdout.isTTY || process.env.INPX_BOOTSTRAP_ADMIN_PASSWORD ||
      process.env.DATA_DIR || process.env.PORT || ['.env', '.env.local', 'data/library.db'].some(file => fs.existsSync(file))) return;
  const en = process.argv.includes('--en');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (;;) {
      const port = (await rl.question(en ? 'Server port [3000]: ' : 'Порт сервера [3000]: ')).trim() || '3000';
      try { await checkPort(port); } catch {
        console.log(en ? 'Enter a free port (1–65535).' : 'Укажите свободный порт от 1 до 65535.');
        continue;
      }
      const dir = (await rl.question(en ? 'New data folder [data]: ' : 'Новая папка данных [data]: ')).trim() || 'data';
      try {
        saveOptions(root, port, dir);
        return;
      } catch (error) {
        if (error.code === 'EEXIST' || error.path === path.join(root, '.env')) throw error;
        console.error(en ? 'Choose a writable folder without library.db.' : 'Укажите доступную для записи папку без library.db.', error.message);
      }
    }
  } finally { rl.close(); }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) await configure();
