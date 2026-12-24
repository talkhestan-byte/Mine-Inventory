import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = path.resolve(process.env.DATA_DIR || path.join(root, 'data'));
const backupDir = path.resolve(process.env.BACKUP_DIR || path.join(dataDir, 'backups'));
const target = path.join(dataDir, 'mine-inventory.sqlite');
const attachmentsTarget = path.join(dataDir, 'attachments');
const supplied = process.argv[2];
if (!supplied) {
  console.error('Usage: node server/restore-backup.js <backup-filename>');
  process.exit(2);
}
const source = path.resolve(path.isAbsolute(supplied) ? supplied : path.join(backupDir, supplied));
if (!source.startsWith(backupDir + path.sep) || !/^mine-inventory-[0-9TZ-]+\.sqlite$/.test(path.basename(source))) {
  console.error('Backup file must be a valid file inside DATA_DIR/backups.');
  process.exit(2);
}
if (!fs.existsSync(source)) {
  console.error('Backup file not found:', source);
  process.exit(2);
}
function verify(file) {
  const check = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const result = check.pragma('integrity_check', { simple: true });
    if (result !== 'ok') throw new Error('SQLite integrity check failed: ' + result);
  } finally { check.close(); }
}
const attachmentsSource=source.replace(/\.sqlite$/,'-attachments');
if(!fs.existsSync(attachmentsSource)){console.error('Attachment backup is missing; refusing an incomplete restore.');process.exit(2);}
verify(source);
fs.mkdirSync(dataDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const temp = target + '.restore-' + stamp;
const recovery = target + '.before-restore-' + stamp;
const tempAttachments=attachmentsTarget+'.restore-'+stamp;
const recoveryAttachments=attachmentsTarget+'.before-restore-'+stamp;
fs.copyFileSync(source, temp);
fs.cpSync(attachmentsSource,tempAttachments,{recursive:true});
verify(temp);
let movedCurrent = false;
try {
  if (fs.existsSync(target)) {
    const current = new Database(target);
    try { current.pragma('wal_checkpoint(TRUNCATE)'); }
    finally { current.close(); }
    fs.renameSync(target, recovery);
    movedCurrent = true;
  }
  for (const suffix of ['-wal', '-shm']) {
    const sidecar = target + suffix;
    if (fs.existsSync(sidecar)) fs.renameSync(sidecar, recovery + suffix);
  }
  fs.renameSync(temp, target);
  if(fs.existsSync(attachmentsTarget))fs.renameSync(attachmentsTarget,recoveryAttachments);
  fs.renameSync(tempAttachments,attachmentsTarget);
  verify(target);
  console.log('Database restored successfully.');
  if (movedCurrent) console.log('Previous database preserved at:', recovery);
} catch (error) {
  if (fs.existsSync(temp)) fs.rmSync(temp, { force: true });
  if (fs.existsSync(tempAttachments)) fs.rmSync(tempAttachments, { recursive:true, force:true });
  if (movedCurrent && fs.existsSync(recovery)) {
    if (fs.existsSync(target)) fs.rmSync(target, { force: true });
    fs.renameSync(recovery, target);
    if (fs.existsSync(recovery + '-wal')) fs.renameSync(recovery + '-wal', target + '-wal');
    if (fs.existsSync(recovery + '-shm')) fs.renameSync(recovery + '-shm', target + '-shm');
  }
  if(fs.existsSync(recoveryAttachments)){
    if(fs.existsSync(attachmentsTarget))fs.rmSync(attachmentsTarget,{recursive:true,force:true});
    fs.renameSync(recoveryAttachments,attachmentsTarget);
  }
  throw error;
}
