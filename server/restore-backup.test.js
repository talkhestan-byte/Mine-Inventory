import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { restoreDatabaseBackup } from './restore-backup-core.js';

function createDb(file, value) {
  const db = new Database(file);
  db.exec('CREATE TABLE IF NOT EXISTS sample(value TEXT)');
  db.prepare('DELETE FROM sample').run();
  db.prepare('INSERT INTO sample(value) VALUES(?)').run(value);
  db.close();
}
function readDb(file) {
  const db = new Database(file, { readonly: true });
  try { return db.prepare('SELECT value FROM sample').get().value; }
  finally { db.close(); }
}

test('restore validates backup and preserves previous database and attachments', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'mine-restore-'));
  const backupDir = path.join(root, 'external-backups');
  const dataDir = path.join(root, 'live-data');
  await fsp.mkdir(backupDir, { recursive: true });
  await fsp.mkdir(path.join(dataDir, 'attachments'), { recursive: true });
  await fsp.writeFile(path.join(dataDir, 'attachments', 'current.txt'), 'current');
  const filename = 'mine-inventory-2026-12-24T00-00-00-000Z.sqlite';
  const backup = path.join(backupDir, filename);
  createDb(path.join(dataDir, 'mine-inventory.sqlite'), 'current-db');
  createDb(backup, 'backup-db');
  await fsp.mkdir(path.join(backupDir, filename.replace(/\\.sqlite$/, '-attachments')));
  await fsp.writeFile(path.join(backupDir, filename.replace(/\\.sqlite$/, '-attachments'), 'restored.txt'), 'restored');
  try {
    const result = restoreDatabaseBackup({ supplied: filename, backupDir, dataDir, now: new Date('2026-12-24T01:02:03.000Z') });
    assert.equal(readDb(path.join(dataDir, 'mine-inventory.sqlite')), 'backup-db');
    assert.equal(await fsp.readFile(path.join(dataDir, 'attachments', 'restored.txt'), 'utf8'), 'restored');
    assert.equal(readDb(result.previousDatabase), 'current-db');
    assert.equal(await fsp.readFile(path.join(result.previousAttachments, 'current.txt'), 'utf8'), 'current');
  } finally { await fsp.rm(root, { recursive: true, force: true }); }
});

test('restore refuses a missing attachment archive without changing live data', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'mine-restore-incomplete-'));
  const backupDir = path.join(root, 'backups'), dataDir = path.join(root, 'data');
  await fsp.mkdir(backupDir, { recursive: true });
  await fsp.mkdir(path.join(dataDir, 'attachments'), { recursive: true });
  const filename = 'mine-inventory-2026-12-24T00-00-00-000Z.sqlite';
  createDb(path.join(dataDir, 'mine-inventory.sqlite'), 'keep-me');
  createDb(path.join(backupDir, filename), 'candidate');
  try {
    assert.throws(() => restoreDatabaseBackup({ supplied: filename, backupDir, dataDir }), /Attachment backup is missing/);
    assert.equal(readDb(path.join(dataDir, 'mine-inventory.sqlite')), 'keep-me');
    assert.equal(fs.readFileSync(path.join(dataDir, 'attachments'), 'utf8').length, 0);
  } finally { await fsp.rm(root, { recursive: true, force: true }); }
});

test('restore rejects traversal and paths outside configured BACKUP_DIR', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'mine-restore-path-'));
  const backupDir = path.join(root, 'backups'), dataDir = path.join(root, 'data');
  await fsp.mkdir(backupDir, { recursive: true });
  try {
    assert.throws(() => restoreDatabaseBackup({ supplied: '../outside.sqlite', backupDir, dataDir }), /inside BACKUP_DIR/);
    assert.throws(() => restoreDatabaseBackup({ supplied: path.join(root, 'outside.sqlite'), backupDir, dataDir }), /inside BACKUP_DIR/);
  } finally { await fsp.rm(root, { recursive: true, force: true }); }
});
