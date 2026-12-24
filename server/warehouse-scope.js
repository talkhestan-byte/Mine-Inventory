const clone = value => JSON.parse(JSON.stringify(value ?? {}));
const rowId = row => String(row?.id ?? '');

function rowWarehouse(row) {
  return String(row?.store ?? row?.warehouse ?? row?.storeName ?? row?.warehouseName ?? '');
}

function isWarehouseRow(row, allowed) {
  return allowed.has(rowWarehouse(row));
}

function isTransferRow(row, allowed) {
  return allowed.has(String(row?.source ?? '')) || allowed.has(String(row?.destination ?? ''));
}

function projectRows(rows, predicate) {
  return (Array.isArray(rows) ? rows : []).filter(row => predicate(row)).map(clone);
}

function mergeScopedRows(currentRows, incomingRows, predicate, label) {
  const current = Array.isArray(currentRows) ? currentRows : [];
  if (currentRows !== undefined && !Array.isArray(incomingRows)) {
    const error = new Error('ساختار فهرست ' + label + ' نامعتبر است.'); error.status = 400; throw error;
  }
  const incoming = Array.isArray(incomingRows) ? incomingRows : [];
  const hidden = current.filter(row => !predicate(row));
  const visibleIds = new Set();
  for (const row of incoming) {
    if (!predicate(row)) {
      const error = new Error('ارسال اطلاعات خارج از انبارهای مجاز در ' + label + ' مجاز نیست.');
      error.status = 403;
      throw error;
    }
    const id = rowId(row);
    if (!id || visibleIds.has(id)) {
      const error = new Error('شناسه تکراری یا نامعتبر در ' + label + '.');
      error.status = 400;
      throw error;
    }
    visibleIds.add(id);
  }
  return [...hidden.map(clone), ...incoming.map(clone)];
}

function mergeTransferRows(currentRows, incomingRows, allowed) {
  const current = Array.isArray(currentRows) ? currentRows : [];
  const previous = new Map(current.map(row => [rowId(row), row]));
  for (const row of Array.isArray(incomingRows) ? incomingRows : []) {
    const id = rowId(row);
    const old = previous.get(id);
    if (!old && (!allowed.has(String(row?.source ?? '')) || !allowed.has(String(row?.destination ?? '')))) {
      const error = new Error('ثبت انتقال جدید فقط بین انبارهای مجاز حساب شما امکان‌پذیر است.');
      error.status = 403;
      throw error;
    }
  }
  return mergeScopedRows(currentRows, incomingRows, row => isTransferRow(row, allowed), 'انتقال بین انبارها');
}

function projectMasterState(masterState, allowed) {
  const master = clone(masterState || {});
  if (Array.isArray(master.items)) {
    master.items = master.items.map(item => {
      const next = clone(item);
      const stock = next.stockByStore && typeof next.stockByStore === 'object' ? next.stockByStore : {};
      next.stockByStore = Object.fromEntries(Object.entries(stock).filter(([warehouse]) => allowed.has(warehouse)));
      return next;
    });
  }
  return master;
}

function mergeMasterState(currentMaster, incomingMaster, allowed) {
  const current = clone(currentMaster || {});
  if (!incomingMaster || typeof incomingMaster !== 'object') return current;
  const incoming = incomingMaster;
  const oldItems = new Map((Array.isArray(current.items) ? current.items : []).map(item => [String(item.code), item]));
  const nextItems = Array.isArray(incoming.items) ? incoming.items : [];
  if (nextItems.length !== oldItems.size) {
    const error = new Error('تعریف یا حذف کالا فقط از مسیر مدیریتی مجاز است.');
    error.status = 403;
    throw error;
  }
  const mergedItems = [];
  for (const submitted of nextItems) {
    const code = String(submitted?.code ?? '');
    const old = oldItems.get(code);
    if (!old) {
      const error = new Error('تغییر شناسنامه کالا فقط در اختیار مدیر معدن است.');
      error.status = 403;
      throw error;
    }
    const oldBase = clone(old);
    const nextBase = clone(submitted);
    const oldStock = oldBase.stockByStore || {};
    const nextStock = nextBase.stockByStore || {};
    delete oldBase.stockByStore;
    delete nextBase.stockByStore;
    if (JSON.stringify(oldBase) !== JSON.stringify(nextBase)) {
      const error = new Error('تغییر مشخصات پایه کالا فقط در اختیار مدیر معدن است.');
      error.status = 403;
      throw error;
    }
    const mergedStock = { ...oldStock };
    for (const warehouse of allowed) {
      if (Object.prototype.hasOwnProperty.call(nextStock, warehouse)) mergedStock[warehouse] = nextStock[warehouse];
      else delete mergedStock[warehouse];
    }
    mergedItems.push({ ...clone(old), stockByStore: mergedStock });
  }
  return { ...current, items: mergedItems };
}

export function projectSnapshotForUser(snapshot, user, assignedWarehouses) {
  if (user?.role !== 'storekeeper') return clone(snapshot);
  const allowed = new Set(assignedWarehouses || []);
  if (!allowed.size) {
    const error = new Error('هنوز هیچ انباری برای حساب شما مجاز نشده است.');
    error.status = 403;
    throw error;
  }
  const result = clone(snapshot);
  result.masterState = projectMasterState(result.masterState, allowed);
  const docs = result.inventoryDocState || {};
  for (const type of ['receipt', 'issue']) docs[type] = projectRows(docs[type], row => isWarehouseRow(row, allowed));
  result.inventoryDocState = docs;
  result.stockRequestState = projectRows(result.stockRequestState, row => isWarehouseRow(row, allowed));
  if (result.machineState) {
    result.machineState.usage = projectRows(result.machineState.usage, row => isWarehouseRow(row, allowed));
    if (Array.isArray(result.machineState.machines)) {
      result.machineState.machines = projectRows(result.machineState.machines, row => !rowWarehouse(row) || isWarehouseRow(row, allowed));
    }
  }
  if (result.fuelOilState) result.fuelOilState.records = projectRows(result.fuelOilState.records, row => isWarehouseRow(row, allowed));
  if (result.stocktakeState) result.stocktakeState.sessions = projectRows(result.stocktakeState.sessions, row => isWarehouseRow(row, allowed));
  if (result.transferState) result.transferState.records = projectRows(result.transferState.records, row => isTransferRow(row, allowed));
  return result;
}

export function mergeSnapshotForUser(currentSnapshot, incomingSnapshot, user, assignedWarehouses) {
  if (user?.role !== 'storekeeper') return clone(incomingSnapshot);
  const allowed = new Set(assignedWarehouses || []);
  if (!allowed.size) {
    const error = new Error('هنوز هیچ انباری برای حساب شما مجاز نشده است.');
    error.status = 403;
    throw error;
  }
  const current = clone(currentSnapshot || {});
  const incoming = clone(incomingSnapshot || {});
  const merged = { ...current, schemaVersion: incoming.schemaVersion ?? current.schemaVersion, savedAt: incoming.savedAt ?? current.savedAt };
  merged.masterState = mergeMasterState(current.masterState, incoming.masterState, allowed);
  const oldDocs = current.inventoryDocState || {}, nextDocs = incoming.inventoryDocState || {};
  merged.inventoryDocState = { ...oldDocs };
  for (const type of ['receipt', 'issue']) {
    merged.inventoryDocState[type] = mergeScopedRows(oldDocs[type], nextDocs[type], row => isWarehouseRow(row, allowed), 'اسناد انبار');
  }
  merged.stockRequestState = mergeScopedRows(current.stockRequestState, incoming.stockRequestState, row => isWarehouseRow(row, allowed), 'درخواست‌های کالا');
  if (current.machineState || incoming.machineState) {
    merged.machineState = { ...current.machineState, ...incoming.machineState };
    merged.machineState.machines = clone(current.machineState?.machines || []);
    merged.machineState.usage = mergeScopedRows(current.machineState?.usage, incoming.machineState?.usage,
      row => isWarehouseRow(row, allowed), 'مصرف ماشین‌آلات');
  }
  if (current.fuelOilState || incoming.fuelOilState) {
    merged.fuelOilState = { ...current.fuelOilState, ...incoming.fuelOilState };
    merged.fuelOilState.records = mergeScopedRows(current.fuelOilState?.records, incoming.fuelOilState?.records,
      row => isWarehouseRow(row, allowed), 'سوخت و روغن');
  }
  if (current.stocktakeState || incoming.stocktakeState) {
    merged.stocktakeState = { ...current.stocktakeState, ...incoming.stocktakeState };
    merged.stocktakeState.sessions = mergeScopedRows(current.stocktakeState?.sessions, incoming.stocktakeState?.sessions,
      row => isWarehouseRow(row, allowed), 'انبارگردانی');
  }
  if (current.transferState || incoming.transferState) {
    merged.transferState = { ...current.transferState, ...incoming.transferState };
    merged.transferState.records = mergeTransferRows(current.transferState?.records, incoming.transferState?.records, allowed);
  }
  // Storekeepers may update operational records only; global settings and other master data stay server-owned.
  merged.inventorySettings = clone(current.inventorySettings || {});
  // mergeMasterState intentionally preserves every master field except ledger-mirrored balances.
  return merged;
}
