export function listWorkflowEvents(db, role, warehouses = [], requestedLimit = 200) {
  const limit = Math.max(1, Math.min(1000, Number(requestedLimit) || 200));
  const select = `SELECT a.username,a.action AS eventType,a.module AS documentType,
    a.record_id AS documentId,a.details,a.created_at AS createdAt
    FROM audit_logs a WHERE a.action='workflow_transition'`;
  const roleName = typeof role === 'string' ? role : role?.role;
  if (roleName !== 'storekeeper') {
    return db.prepare(select + ' ORDER BY a.id DESC LIMIT ?').all(limit);
  }
  const allowed = [...new Set((Array.isArray(warehouses) ? warehouses : []).map(String).filter(Boolean))];
  if (!allowed.length) return [];
  const placeholders = allowed.map(() => '?').join(',');
  const sql = select + ` AND EXISTS (
    SELECT 1 FROM warehouse_documents wd
    WHERE wd.document_type=a.module
      AND wd.document_id=a.record_id
      AND wd.warehouse IN (${placeholders})
  ) ORDER BY a.id DESC LIMIT ?`;
  return db.prepare(sql).all(...allowed, limit);
}
