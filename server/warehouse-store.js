const TYPES = ['receipt','issue','requisition','machine_usage','fuel_usage','stocktake','transfer'];

function rowsFor(snapshot, type) {
  if (type === 'receipt' || type === 'issue') return snapshot?.inventoryDocState?.[type] || [];
  if (type === 'requisition') return snapshot?.stockRequestState || [];
  if (type === 'machine_usage') return snapshot?.machineState?.usage || [];
  if (type === 'fuel_usage') return snapshot?.fuelOilState?.records || [];
  if (type === 'stocktake') return snapshot?.stocktakeState?.sessions || [];
  if (type === 'transfer') return snapshot?.transferState?.records || [];
  return [];
}

function scopesFor(row, type) {
  if (type === 'transfer') return [...new Set([String(row?.source || ''), String(row?.destination || '')].filter(Boolean))];
  const warehouse = String(row?.store ?? row?.warehouse ?? row?.storeName ?? row?.warehouseName ?? '');
  return warehouse ? [warehouse] : [];
}

export function initializeWarehouseStore(db, snapshot = null) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS warehouse_documents (
      warehouse TEXT NOT NULL,
      document_type TEXT NOT NULL CHECK(document_type IN ('receipt','issue','requisition','machine_usage','fuel_usage','stocktake','transfer')),
      document_id TEXT NOT NULL,
      data_json TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY(warehouse, document_type, document_id)
    );
    CREATE INDEX IF NOT EXISTS idx_warehouse_documents_lookup
      ON warehouse_documents(warehouse, document_type, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_warehouse_documents_id
      ON warehouse_documents(document_type, document_id);
  `);
  if (snapshot && !db.prepare('SELECT 1 FROM warehouse_documents LIMIT 1').get()) syncWarehouseStore(db, snapshot);
}

export function syncWarehouseStore(db, snapshot) {
  const remove = db.prepare('DELETE FROM warehouse_documents WHERE document_type=?');
  const insert = db.prepare(`INSERT INTO warehouse_documents(warehouse,document_type,document_id,data_json)
    VALUES(?,?,?,?) ON CONFLICT(warehouse,document_type,document_id)
    DO UPDATE SET data_json=excluded.data_json,updated_at=CURRENT_TIMESTAMP`);
  for (const type of TYPES) {
    remove.run(type);
    for (const row of rowsFor(snapshot, type)) {
      const id = String(row?.id ?? '');
      if (!id) continue;
      for (const warehouse of scopesFor(row, type)) insert.run(warehouse, type, id, JSON.stringify(row));
    }
  }
}

export function loadWarehouseStore(db, snapshot, warehouses) {
  const allowed = Array.isArray(warehouses) ? warehouses : [];
  const result = JSON.parse(JSON.stringify(snapshot || {}));
  const read = db.prepare(`SELECT DISTINCT document_id,data_json FROM warehouse_documents
    WHERE document_type=? AND warehouse IN (SELECT value FROM json_each(?))
    ORDER BY document_id`);
  const load = type => read.all(type, JSON.stringify(allowed)).map(row => JSON.parse(row.data_json));
  result.inventoryDocState ||= {};
  result.inventoryDocState.receipt = load('receipt');
  result.inventoryDocState.issue = load('issue');
  result.stockRequestState = load('requisition');
  result.machineState ||= { machines: [], usage: [] };
  result.machineState.usage = load('machine_usage');
  result.fuelOilState ||= { records: [] };
  result.fuelOilState.records = load('fuel_usage');
  result.stocktakeState ||= { sessions: [] };
  result.stocktakeState.sessions = load('stocktake');
  result.transferState ||= { records: [] };
  result.transferState.records = load('transfer');
  return result;
}
