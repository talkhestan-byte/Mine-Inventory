import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { restoreDatabaseBackup } from './restore-backup-core.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = path.resolve(process.env.DATA_DIR || path.join(root, 'data'));
const backupDir = path.resolve(process.env.BACKUP_DIR || path.join(dataDir, 'backups'));
const supplied = process.argv[2];
if (!supplied) {
  console.error('Usage: node server/restore-backup.js <backup-filename>');
  process.exit(2);
}
try {
  const result = restoreDatabaseBackup({ supplied, backupDir, dataDir });
  console.log('Database and attachments restored successfully.');
  if (result.previousDatabase) console.log('Previous database preserved at:', result.previousDatabase);
  if (result.previousAttachments) console.log('Previous attachments preserved at:', result.previousAttachments);
} catch (error) {
  console.error('Restore failed:', error.message);
  process.exitCode = 1;
}
