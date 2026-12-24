import test from 'node:test';
import assert from 'node:assert/strict';
import { collectWorkflowTransitions } from './workflow-audit.js';

test('workflow audit captures only status changes and keeps document identity', () => {
  const previous = {
    inventoryDocState: { receipt:[{id:'r1',no:'RC-1',status:'پیش‌نویس'}], issue:[{id:'i1',no:'IS-1',status:'در انتظار تأیید'}] },
    transferState: { records:[{id:'t1',no:'TR-1',status:'pending'}] },
    stockRequestState:[{id:'q1',no:'RQ-1',status:'در انتظار بررسی'}]
  };
  const next = {
    inventoryDocState: { receipt:[{id:'r1',no:'RC-1',status:'در انتظار تأیید'}], issue:[{id:'i1',no:'IS-1',status:'در انتظار تأیید'}] },
    transferState: { records:[{id:'t1',no:'TR-1',status:'approved'}] },
    stockRequestState:[{id:'q1',no:'RQ-1',status:'تأیید شد',reviewNote:'مجاز'}]
  };
  const events = collectWorkflowTransitions(previous,next);
  assert.equal(events.length,3);
  assert.deepEqual(events.map(x=>x.kind),['receipt','transfer','requisition']);
  assert.equal(events[1].fromStatus,'pending');
  assert.equal(events[1].toStatus,'approved');
});
