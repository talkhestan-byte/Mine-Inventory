import test from 'node:test';
import assert from 'node:assert/strict';
import { applyStockCommandToSnapshot } from './stock-command.js';

const actor = { fullName: 'انباردار الف', username: 'store-a' };

test('receipt and issue posting transition the source document exactly once', () => {
  const snapshot = { inventoryDocState: {
    receipt: [{ id: 'r1', no: 'RC-1', date: '1405/01/01', status: 'در انتظار تأیید', history: [] }],
    issue: [{ id: 'i1', no: 'IS-1', date: '1405/01/01', status: 'در انتظار تأیید', history: [] }]
  } };
  assert.equal(applyStockCommandToSnapshot(snapshot, { sourceType: 'receipt', sourceId: 'r1', documentNo: 'RC-1', date: '1405/01/01' }, actor), true);
  assert.equal(snapshot.inventoryDocState.receipt[0].status, 'تأیید شده');
  assert.equal(applyStockCommandToSnapshot(snapshot, { sourceType: 'receipt', sourceId: 'r1' }, actor), false);
  assert.equal(applyStockCommandToSnapshot(snapshot, { sourceType: 'issue', sourceId: 'i1', documentNo: 'IS-1', date: '1405/01/01' }, actor), true);
  assert.equal(snapshot.inventoryDocState.issue[0].status, 'آماده تحویل');
});

test('transfer is completed with receiver metadata in one command', () => {
  const snapshot = { transferState: { records: [{ id: 't1', no: 'TR-1', date: '1405/01/02', status: 'dispatched', lines: [{ code: 'P1', qty: 4 }] }] } };
  const input = { sourceType: 'transfer', sourceId: 't1', documentNo: 'TR-1', date: '1405/01/02', completion: { receiver: 'اپراتور مقصد', receiveTime: '1405/01/02 12:00', receiveNote: '' } };
  assert.equal(applyStockCommandToSnapshot(snapshot, input, actor), true);
  assert.equal(snapshot.transferState.records[0].status, 'completed');
  assert.equal(snapshot.transferState.records[0].lines[0].receivedQty, 4);
  assert.equal(snapshot.transferState.records[0].receiver, 'اپراتور مقصد');
  assert.equal(applyStockCommandToSnapshot(snapshot, input, actor), false);
});

test('machine and fuel usage records are persisted into the snapshot by the command', () => {
  const snapshot = { machineState: { machines: [], usage: [] }, fuelOilState: { records: [] } };
  const machineRecord = { id: 'u1', store: 'انبار سوخت', itemCode: 'P1', itemName: 'بلبرینگ', unit: 'عدد', qty: 2 };
  assert.equal(applyStockCommandToSnapshot(snapshot, { sourceType: 'machine_usage', sourceId: 'u1', record: machineRecord, lines: [{ itemCode: 'P1', itemName: 'بلبرینگ', unit: 'عدد', warehouse: 'انبار سوخت', direction: 'OUT', quantity: 2 }] }, actor), true);
  assert.equal(snapshot.machineState.usage.length, 1);
  const fuelRecord = { id: 'f1', store: 'انبار سوخت', itemCode: 'D1', itemName: 'گازوئیل', unit: 'لیتر', qty: 20 };
  const usageRecord = { id: 'f1', store: 'انبار سوخت', itemCode: 'D1', qty: 20 };
  assert.equal(applyStockCommandToSnapshot(snapshot, { sourceType: 'fuel_usage', sourceId: 'f1', record: fuelRecord, usageRecord, lines: [{ itemCode: 'D1', itemName: 'گازوئیل', unit: 'لیتر', warehouse: 'انبار سوخت', direction: 'OUT', quantity: 20 }] }, actor), true);
  assert.equal(snapshot.fuelOilState.records.length, 1);
  assert.equal(snapshot.machineState.usage.length, 2);
});

test('stocktake approval is attached to the same command', () => {
  const snapshot = { stocktakeState: { sessions: [{ id: 's1', status: 'در حال شمارش', lines: [{ itemCode: 'P1', actual: 8, applied: false }] }] } };
  assert.equal(applyStockCommandToSnapshot(snapshot, { sourceType: 'stocktake', sourceId: 's1', completion: { approver: 'مدیر', reason: 'شمارش مجدد' } }, actor), true);
  assert.equal(snapshot.stocktakeState.sessions[0].status, 'اصلاح‌شده');
  assert.equal(snapshot.stocktakeState.sessions[0].lines[0].applied, true);
});

test('invalid or incomplete command metadata is rejected', () => {
  const snapshot = { transferState: { records: [{ id: 't1', status: 'dispatched', lines: [] }] } };
  assert.throws(() => applyStockCommandToSnapshot(snapshot, { sourceType: 'transfer', sourceId: 't1' }, actor), { status: 400 });
});
