import { createHash } from 'node:crypto';

const SOURCES = [
  { type:'receipt', path:'inventoryDocState.receipt', rows:s=>s.inventoryDocState?.receipt },
  { type:'issue', path:'inventoryDocState.issue', rows:s=>s.inventoryDocState?.issue },
  { type:'transfer', path:'transferState.records', rows:s=>s.transferState?.records },
  { type:'machine_usage', path:'machineState.usage', rows:s=>s.machineState?.usage },
  { type:'fuel_usage', path:'fuelOilState.records', rows:s=>s.fuelOilState?.records },
  { type:'stocktake', path:'stocktakeState.sessions', rows:s=>s.stocktakeState?.sessions }
];

export function initializeDocumentStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS stock_documents (
      document_type TEXT NOT NULL,
      document_id TEXT NOT NULL,
      source_module TEXT NOT NULL DEFAULT 'app-state',
      source_path TEXT NOT NULL,
      document_no TEXT NOT NULL DEFAULT '',
      document_date TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT '',
      warehouse TEXT NOT NULL DEFAULT '',
      source_warehouse TEXT NOT NULL DEFAULT '',
      destination_warehouse TEXT NOT NULL DEFAULT '',
      data_json TEXT NOT NULL,
      legacy_hash TEXT NOT NULL,
      migrated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY(document_type, document_id)
    );
    CREATE INDEX IF NOT EXISTS idx_stock_documents_type_date
      ON stock_documents(document_type, document_date DESC);
    CREATE INDEX IF NOT EXISTS idx_stock_documents_warehouse
      ON stock_documents(warehouse, document_type);
    CREATE TABLE IF NOT EXISTS stock_document_migrations (
      migration_key TEXT PRIMARY KEY,
      completed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      imported_count INTEGER NOT NULL DEFAULT 0
    );
  `);
}

export function migrateLegacyStockDocuments(db) {
  initializeDocumentStore(db);
  const marker = 'legacy-app-state-documents-v1';
  if (db.prepare('SELECT 1 FROM stock_document_migrations WHERE migration_key=?').get(marker))
    return { migrated:false, imported:0 };

  const row = db.prepare("SELECT data_json FROM records WHERE module='app-state' AND id='singleton'").get();
  const snapshot = row ? (JSON.parse(row.data_json).snapshot || {}) : {};
  const insert = db.prepare(`
    INSERT OR IGNORE INTO stock_documents
      (document_type,document_id,source_path,document_no,document_date,status,warehouse,source_warehouse,destination_warehouse,data_json,legacy_hash)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)
  `);
  let imported = 0;
  const run = db.transaction(() => {
    for (const source of SOURCES) {
      const documents = source.rows(snapshot);
      if (!Array.isArray(documents)) continue;
      for (const document of documents) {
        if (!document || document.id == null) continue;
        const json = JSON.stringify(document);
        const hash = createHash('sha256').update(json).digest('hex');
        const result = insert.run(
          source.type, String(document.id), source.path,
          String(document.no ?? document.number ?? ''),
          String(document.date ?? ''), String(document.status ?? ''),
          String(document.store ?? document.warehouse ?? ''),
          String(document.source ?? ''), String(document.destination ?? ''),
          json, hash
        );
        imported += result.changes;
      }
    }
    db.prepare('INSERT INTO stock_document_migrations(migration_key,imported_count) VALUES(?,?)').run(marker, imported);
  });
  run();
  return { migrated:true, imported };
}
