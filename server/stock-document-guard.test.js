import test from 'node:test';
import assert from 'node:assert/strict';
import { validateStockDocumentTransitions } from './stock-document-guard.js';

const base = () => ({
  inventoryDocState:{receipt:[],issue:[]},
  transferState:{records:[]},
  machineState:{usage:[]},
  fuelOilState:{records:[]},
  stocktakeState:{sessions:[]}
});
const has = (type,id) => (type === 'receipt' && id === 'r1') ||
  (type === 'issue' && id === 'i1') || (type === 'transfer' && id === 't1') ||
  (type === 'machine_usage' && id === 'm1') || (type === 'fuel_usage' && id === 'f1') ||
  (type === 'stocktake' && id === 's1');

test('new receipt/issue finalization requires matching ledger transaction', () => {
  const old=base(), next=base();
  next.inventoryDocState.receipt.push({id:'r1',no:'RC-1',status:'تأیید شده',lines:[]});
  assert.throws(()=>validateStockDocumentTransitions(next,old,()=>false),/بدون ثبت گردش/);
  assert.equal(validateStockDocumentTransitions(next,old,has),true);
  const issue=base(); issue.inventoryDocState.issue.push({id:'i1',no:'IS-1',status:'آماده تحویل',lines:[]});
  assert.equal(validateStockDocumentTransitions(issue,old,has),true);
});

test('legacy finalized documents pass unchanged but cannot be removed or have core lines changed', () => {
  const old=base(), next=base();
  const doc={id:'r1',no:'RC-1',status:'تأیید شده',store:'A',lines:[{code:'X',qty:2}]};
  old.inventoryDocState.receipt.push(doc); next.inventoryDocState.receipt.push(JSON.parse(JSON.stringify({...doc,history:[{action:'legacy'}]})));
  assert.equal(validateStockDocumentTransitions(next,old,()=>false),true);
  next.inventoryDocState.receipt[0].lines[0].qty=3;
  assert.throws(()=>validateStockDocumentTransitions(next,old,()=>false),/قابل تغییر نیست/);
  next.inventoryDocState.receipt=[];
  assert.throws(()=>validateStockDocumentTransitions(next,old,()=>false),/حذف سند قطعی/);
});

test('completed transfer requires ledger transaction and is immutable', () => {
  const old=base(), next=base();
  next.transferState.records.push({id:'t1',no:'TR-1',status:'completed',source:'A',destination:'B',lines:[]});
  assert.throws(()=>validateStockDocumentTransitions(next,old,()=>false),/بدون گردش متناظر/);
  assert.equal(validateStockDocumentTransitions(next,old,has),true);
  old.transferState.records.push({...next.transferState.records[0]});
  next.transferState.records[0].lines=[{code:'X',qty:5}];
  assert.throws(()=>validateStockDocumentTransitions(next,old,has),/قابل تغییر نیست/);
});

test('new machine and fuel usage records require ledger transactions', () => {
  const old=base(), next=base();
  next.machineState.usage.push({id:'m1'}); next.fuelOilState.records.push({id:'f1'});
  assert.throws(()=>validateStockDocumentTransitions(next,old,()=>false),/مصرف قطعه/);
  assert.equal(validateStockDocumentTransitions(next,old,has),true);
});

test('newly applied stocktake lines require a stocktake transaction; old applied lines remain valid', () => {
  const old=base(), next=base();
  old.stocktakeState.sessions.push({id:'s1',no:'ST-1',lines:[{itemCode:'X',applied:false}]});
  next.stocktakeState.sessions.push({id:'s1',no:'ST-1',lines:[{itemCode:'X',applied:true}]});
  assert.throws(()=>validateStockDocumentTransitions(next,old,()=>false),/انبارگردانی/);
  assert.equal(validateStockDocumentTransitions(next,old,has),true);
});

test('document histories are append-only for receipts, issues and transfers', () => {
  const old=base(), next=base();
  old.inventoryDocState.receipt.push({id:'r1',no:'RC-1',status:'پیش‌نویس',history:[{action:'created'}],lines:[]});
  next.inventoryDocState.receipt.push({id:'r1',no:'RC-1',status:'پیش‌نویس',history:[],lines:[]});
  assert.throws(()=>validateStockDocumentTransitions(next,old,()=>false),/تاریخچه سند/);
  next.inventoryDocState.receipt[0].history=[{action:'created'},{action:'edited'}];
  assert.equal(validateStockDocumentTransitions(next,old,()=>false),true);
  old.transferState.records.push({id:'t1',no:'TR-1',history:[{action:'created'}],lines:[]});
  next.transferState.records.push({id:'t1',no:'TR-1',history:[{action:'tampered'}],lines:[]});
  assert.throws(()=>validateStockDocumentTransitions(next,old,()=>false),/تاریخچه سند/);
});

test('documents with posted ledger transactions cannot be deleted even if status is not final', () => {
  const old=base(), next=base();
  old.inventoryDocState.issue.push({id:'i1',no:'IS-1',status:'آماده تحویل',lines:[]});
  assert.throws(()=>validateStockDocumentTransitions(next,old,has),/حذف سند قطعی یا دارای گردش/);
  const oldTransfer=base(); oldTransfer.transferState.records.push({id:'t1',no:'TR-1',status:'pending',lines:[]});
  assert.throws(()=>validateStockDocumentTransitions(base(),oldTransfer,has),/حذف انتقال قطعی یا دارای گردش/);
});

test('machine, fuel and stocktake histories cannot be erased after posting', () => {
  for (const [oldKey, id, type, message] of [
    ['machineState','m1','machine_usage','حذف سابقه مصرف'],
    ['fuelOilState','f1','fuel_usage','حذف سابقه تحویل'],
    ['stocktakeState','s1','stocktake','حذف سابقه انبارگردانی']
  ]) {
    const old=base(), next=base();
    const bucket=oldKey==='machineState'?'usage':oldKey==='fuelOilState'?'records':'sessions';
    old[oldKey][bucket].push({id,no:id,lines:[]});
    assert.throws(()=>validateStockDocumentTransitions(next,old,(t,x)=>t===type&&x===id),new RegExp(message));
  }
});

test('receipt, issue and transfer statuses follow the server-side workflow', () => {
  const cases = [
    ['receipt','پیش‌نویس','تأیید شده'],
    ['issue','در انتظار تأیید','تحویل‌شده'],
    ['transfer','pending','completed']
  ];
  for (const [kind, from, to] of cases) {
    const old=base(), next=base();
    if (kind==='transfer') {
      old.transferState.records.push({id:'t1',no:'TR-1',status:from,lines:[]});
      next.transferState.records.push({id:'t1',no:'TR-1',status:to,lines:[]});
    } else {
      old.inventoryDocState[kind].push({id:kind==='receipt'?'r1':'i1',no:'DOC-1',status:from,lines:[]});
      next.inventoryDocState[kind].push({id:kind==='receipt'?'r1':'i1',no:'DOC-1',status:to,lines:[]});
    }
    assert.throws(()=>validateStockDocumentTransitions(next,old,()=>true),/تغییر وضعیت سند/);
  }
});
test('valid adjacent workflow transitions are accepted', () => {
  const old=base(), next=base();
  old.inventoryDocState.receipt.push({id:'r1',no:'RC-1',status:'پیش‌نویس',lines:[],history:[]});
  next.inventoryDocState.receipt.push({id:'r1',no:'RC-1',status:'در انتظار تأیید',lines:[],history:[{action:'ارسال'}]});
  assert.equal(validateStockDocumentTransitions(next,old,()=>false),true);
  const oldTransfer=base(), nextTransfer=base();
  oldTransfer.transferState.records.push({id:'t1',no:'TR-1',status:'pending',lines:[],history:[]});
  nextTransfer.transferState.records.push({id:'t1',no:'TR-1',status:'approved',lines:[],history:[{action:'تأیید'}]});
  assert.equal(validateStockDocumentTransitions(nextTransfer,oldTransfer,()=>false),true);
});
