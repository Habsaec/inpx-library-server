import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { MIGRATIONS, runMigrations, setSchemaVersion } from '../src/services/migrations.js';

test('migration v8 enforces cross-field email uniqueness atomically for inserts and updates', () => {
  const db = new Database(':memory:');
  try {
    db.exec(`
      CREATE TABLE users (
        username TEXT PRIMARY KEY,
        password_hash TEXT DEFAULT '',
        role TEXT DEFAULT 'user',
        email TEXT DEFAULT '',
        ereader_email TEXT DEFAULT ''
      );
      INSERT INTO users(username, email) VALUES ('alice', 'alice@example.com');
      INSERT INTO users(username, ereader_email) VALUES ('bob', 'bob-reader@example.com');
      -- legacy duplicates remain loadable; triggers protect new writes only
      INSERT INTO users(username, ereader_email) VALUES ('legacy1', 'legacy@example.com');
      INSERT INTO users(username, ereader_email) VALUES ('legacy2', 'LEGACY@example.com');
    `);
    setSchemaVersion(db, 7);
    const result = runMigrations(db, MIGRATIONS.filter((migration) => migration.version >= 8));
    assert.ok(result.applied.includes(8));
    assert.ok(result.applied.includes(9));

    assert.throws(
      () => db.prepare('INSERT INTO users(username, email) VALUES (?, ?)').run('carol', 'BOB-READER@example.com'),
      /Email already in use/,
      'account email cannot match another user e-reader email'
    );
    assert.throws(
      () => db.prepare('INSERT INTO users(username, ereader_email) VALUES (?, ?)').run('dave', 'alice@example.com'),
      /Email already in use/,
      'e-reader email cannot match another user account email'
    );
    assert.throws(
      () => db.prepare('INSERT INTO users(username, ereader_email) VALUES (?, ?)').run('erin', 'legacy@example.com'),
      /Email already in use/
    );
    assert.throws(
      () => db.prepare("UPDATE users SET email = 'bob-reader@example.com' WHERE username = 'alice'").run(),
      /Email already in use/
    );
    assert.doesNotThrow(() => db.prepare("UPDATE users SET password_hash = 'x' WHERE username = 'legacy1'").run(),
      'unrelated updates of pre-existing legacy duplicates still work');
    assert.doesNotThrow(() => db.prepare("UPDATE users SET email = 'fresh-legacy1@example.com' WHERE username = 'legacy1'").run(),
      'changing one identity field is not blocked by an old duplicate on the other field');
    assert.doesNotThrow(() => db.prepare("UPDATE users SET ereader_email = 'fresh-legacy1-reader@example.com' WHERE username = 'legacy1'").run());
    assert.doesNotThrow(() => db.prepare("INSERT INTO users(username, email, ereader_email) VALUES ('frank', 'frank@example.com', 'frank-r@example.com')").run());
  } finally {
    db.close();
  }
});
