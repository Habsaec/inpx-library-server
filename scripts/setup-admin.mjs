import fs from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import '../src/load-env.js';

async function choosePassword(english) {
  const silent = new Writable({ write(chunk, encoding, callback) { callback(); } });
  const input = createInterface({ input: process.stdin, output: silent, terminal: true });
  input.on('SIGINT', () => process.exit(1));
  async function ask(prompt) {
    process.stdout.write(prompt);
    const value = await input.question('');
    process.stdout.write('\n');
    return value;
  }
  try {
    for (;;) {
      const password = await ask(english ? 'Choose a password for admin (8+ characters): ' : 'Придумайте пароль для admin (от 8 символов): ');
      if (password.trim().length < 8) continue;
      const repeat = await ask(english ? 'Confirm password: ' : 'Повторите пароль: ');
      if (password === repeat) {
        return password;
      }
      console.log(english ? 'Passwords differ. Try again.' : 'Пароли различаются. Попробуйте ещё раз.');
    }
  } finally {
    input.close();
  }
}

async function setup() {
  const configured = process.env.INPX_BOOTSTRAP_ADMIN_PASSWORD;
  if (!configured && (!process.stdin.isTTY || !process.stdout.isTTY)) return;
  const { config } = await import('../src/config.js');
  if (fs.existsSync(config.dbPath)) return;
  const english = process.argv.includes('--en');
  if (!configured) process.env.INPX_BOOTSTRAP_ADMIN_PASSWORD = await choosePassword(english);
  const { initDb } = await import('../src/db.js');
  initDb();
  if (!configured) console.log(english ? 'Sign in as admin with the password you chose.' : 'Войдите как admin с выбранным паролем.');
}
await setup();
