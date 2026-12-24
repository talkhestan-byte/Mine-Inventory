import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

function verifyDatabase(file) {
  const check = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const result = check.pragma('integrity_check', { simple: true });
    if (result !== 'ok') throw new Error('SQLite integrity check failed: ' + result);
  } finally { check.close(); }
}

export function restoreDatabaseBackup({ supplied, backupDir, dataDir, now = new Date() }) {
  const resolvedBackupDir = path.resolve(backupDir);
  const source = path.resolve(path.isAbsolute(supplied) ? supplied : path.join(resolvedBackupDir, supplied));
  if (!source.startsWith(resolvedBackupDir + path.sep) || !/^mine-inventory-[0-9TZ-]+\\.sqlite$/.test(path.basename(source))) {
    throw new Error('Backup file must be a valid file inside BACKUP_DIR.');
  }
  if (!fs.existsSync(source) || !fs.statSync(source).isFile()) throw new Error('Backup file not found: ' + source);

  const root = path.resolve(dataDir);
  const target = path.join(root, 'mine-inventory.sqlite');
  const attachmentsTarget = path.join(root, 'attachments');
  const attachmentsSource = source.replace(/\\.sqlite$/, '-attachments');
  if (!fs.existsSync(attachmentsSource) || !fs.statSync(attachmentsSource).isDirectory()) {
    throw new Error('Attachment backup is missing; refusing an incomplete restore.');
  }
  verifyDatabase(source);
  fs.mkdirSync(root, { recursive: true });

  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const temp = target + '.restore-' + stamp;
  const recovery = target + '.before-restore-' + stamp;
  const tempAttachments = attachmentsTarget + '.restore-' + stamp;
  const recoveryAttachments = attachmentsTarget + '.before-restore-' + stamp;
  let movedDatabase = false, movedAttachments = false, installedDatabase = false, installedAttachments = false;
  try {
    fs.copyFileSync(source, temp);
    fs.cpSync(attachmentsSource, tempAttachments, { recursive: true });
    verifyDatabase(temp);

    if (fs.existsSync(target)) {
      const current = new Database(target);
      try { current.pragma('wal_checkpoint(TRUNCATE)'); }
      finally { current.close(); }
      fs.renameSync(target, recovery);
      movedDatabase = true;
    }
    for (const suffix of ['-wal', '-shm']) {
      const sidecar = target + suffix;
      if (fs.existsSync(sidecar)) fs.renameSync(sidecar, recovery + suffix);
    }
    if (fs.existsSync(attachmentsTarget)) {
      fs.renameSync(attachmentsTarget, recoveryAttachments);
      movedAttachments = true;
    }
    fs.renameSync(temp, target);
    installedDatabase = true;
    fs.renameSync(tempAttachments, attachmentsTarget);
    installedAttachments = true;
    verifyDatabase(target);
    return {
      database: target,
      attachments: attachmentsTarget,
      previousDatabase: movedDatabase ? recovery : null,
      previousAttachments: movedAttachments ? recoveryAttachments : null
    };
  } catch (error) {
    if (installedDatabase && fs.existsSync(target)) fs.rmSync(target, { force: true });
    if (installedAttachments && fs.existsSync(attachmentsTarget)) fs.rmSync(attachmentsTarget, { recursive: true, force: true });
    if (fs.existsSync(temp)) fs.rmSync(temp, { force: true });
    if (fs.existsSync(tempAttachments)) fs.rmSync(tempAttachments, { recursive: true, force: true });
    if (movedDatabase && fs.existsSync(recovery)) {
      fs.renameSync(recovery, target);
      for (const suffix of ['-wal', '-shm']) {
        if (fs.existsSync(recovery + suffix)) fs.renameSync(recovery + suffix, target + suffix);
      }
    }
    if (movedAttachments && fs.existsSync(recoveryAttachments)) {
      if (fs.existsSync(attachmentsTarget)) fs.rmSync(attachmentsTarget, { recursive: true, force: true });
      fs.renameSync(recoveryAttachments, attachmentsTarget);
    }
    throw error;
  }
}
