import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { createDatabaseBackup, listDatabaseBackups } from './backup-manager.js';

test('online SQLite backup is readable and listed', async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'mine-inventory-backup-'));
  const db = new Database(':memory:');
  try {
    db.exec("CREATE TABLE sample(id INTEGER PRIMARY KEY, value TEXT); INSERT INTO sample(value) VALUES('persisted');");
    const result = await createDatabaseBackup(db, temp);
    assert.match(result.filename, /^mine-inventory-[0-9TZ-]+\.sqlite$/);
    const backups = await listDatabaseBackups(temp);
    assert.equal(backups.length, 1);
    const copy = new Database(path.join(temp, result.filename), { readonly: true, fileMustExist: true });
    try { assert.equal(copy.prepare('SELECT value FROM sample').get().value, 'persisted'); }
    finally { copy.close(); }
  } finally {
    db.close();
    await fs.rm(temp, { recursive: true, force: true });
  }
});
