import test from 'node:test';
import assert from 'node:assert/strict';
import {
  initDb, db, createUser, setUserEreaderEmail, setUserAccountEmail,
  getEreaderEmail, getUserByResetEmail
} from '../src/db.js';
import { hashPassword } from '../src/auth.js';
import { importUsersBackup } from '../src/services/user-backup.js';
import { MIGRATIONS } from '../src/services/migrations.js';

test('e-reader email is normalized and unique across account and e-reader fields', () => {
  initDb();
  const a = 'ereader_unique_a';
  const b = 'ereader_unique_b';
  createUser({ username: a, password: 'EreaderUnique1!' });
  createUser({ username: b, password: 'EreaderUnique1!' });

  setUserEreaderEmail(a, 'Shared@Example.com');
  assert.equal(getEreaderEmail(a), 'shared@example.com', 'stored normalized');
  assert.throws(() => setUserEreaderEmail(b, 'SHARED@example.com'), /Email already in use/);
  assert.throws(() => setUserAccountEmail(b, 'shared@example.com'), /Email already in use/,
    'account email cannot collide with another user e-reader email');

  setUserEreaderEmail(b, 'b-reader@example.com');
  assert.throws(() => setUserAccountEmail(a, 'b-reader@example.com'), /Email already in use/,
    'e-reader email cannot collide with another user account email');
  assert.throws(() => setUserEreaderEmail(b, 'not-an-email'), /Invalid email/);

  assert.equal(getUserByResetEmail('shared@example.com')?.username, a);
  // Legacy duplicate data bypassing the setter must be treated as ambiguous, not first-match.
  db.exec(`DROP TRIGGER IF EXISTS trg_users_email_identity_update;
    DROP TRIGGER IF EXISTS trg_users_email_identity_update_email;
    DROP TRIGGER IF EXISTS trg_users_email_identity_update_ereader;`);
  try {
    db.prepare('UPDATE users SET ereader_email = ? WHERE username = ?').run('shared@example.com', b);
    assert.equal(getUserByResetEmail('SHARED@example.com'), null);
    db.prepare('UPDATE users SET ereader_email = ? WHERE username = ?').run('b-reader@example.com', b);
  } finally {
    MIGRATIONS.find((migration) => migration.version === 9).up(db);
  }
  assert.equal(getUserByResetEmail('shared@example.com')?.username, a);
});

test('user backup import strips cross-field conflicting email addresses instead of aborting', () => {
  initDb();
  const owner = 'ereader_backup_owner';
  const imported = 'ereader_backup_imported';
  try { db.prepare('DELETE FROM users WHERE username IN (?, ?)').run(owner, imported); } catch { /* ignore */ }
  createUser({ username: owner, password: 'BackupOwner1!' });
  setUserAccountEmail(owner, 'backup-owner-account@example.com');
  setUserEreaderEmail(owner, 'backup-owner-reader@example.com');

  const summary = importUsersBackup({
    version: 1,
    users: [{
      username: imported,
      passwordHash: hashPassword('BackupImported1!'),
      role: 'user',
      email: 'backup-owner-reader@example.com',
      ereaderEmail: 'backup-owner-account@example.com',
      favoriteAuthors: [],
      favoriteSeries: [],
      oauthLinks: []
    }]
  });
  assert.equal(summary.created, 1, 'the import completes despite conflicting email fields');
  const row = db.prepare('SELECT email FROM users WHERE username = ?').get(imported);
  assert.equal(row.email, '', 'conflicting account email is stripped');
  assert.equal(getEreaderEmail(imported), '', 'conflicting e-reader email is stripped');
});
