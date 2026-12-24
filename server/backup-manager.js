import fs from 'node:fs/promises';
import path from 'node:path';

export async function createDatabaseBackup(db, backupDir, { keep = 14 } = {}) {
  await fs.mkdir(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filename = 'mine-inventory-' + stamp + '.sqlite';
  const destination = path.join(backupDir, filename);
  await db.backup(destination);
  const stat = await fs.stat(destination);
  await pruneDatabaseBackups(backupDir, keep);
  return { filename, size: stat.size, createdAt: stat.mtime.toISOString() };
}

export async function listDatabaseBackups(backupDir) {
  await fs.mkdir(backupDir, { recursive: true });
  const entries = await fs.readdir(backupDir, { withFileTypes: true });
  const backups = [];
  for (const entry of entries) {
    if (!entry.isFile() || !/^mine-inventory-[0-9TZ-]+\.sqlite$/.test(entry.name)) continue;
    const stat = await fs.stat(path.join(backupDir, entry.name));
    backups.push({ filename: entry.name, size: stat.size, createdAt: stat.mtime.toISOString() });
  }
  return backups.sort((a,b) => b.createdAt.localeCompare(a.createdAt));
}

export async function pruneDatabaseBackups(backupDir, keep = 14) {
  const backups = await listDatabaseBackups(backupDir);
  for (const backup of backups.slice(Math.max(1, keep))) {
    await fs.unlink(path.join(backupDir, backup.filename));
  }
  return backups.length;
}
