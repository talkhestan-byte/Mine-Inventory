const rows = value => Array.isArray(value) ? value : [];
function indexed(value) {
  return new Map(rows(value).filter(item => item && item.id != null).map(item => [String(item.id), item]));
}
export function collectWorkflowTransitions(previous = {}, next = {}) {
  const groups = [
    ['receipt', previous?.inventoryDocState?.receipt, next?.inventoryDocState?.receipt],
    ['issue', previous?.inventoryDocState?.issue, next?.inventoryDocState?.issue],
    ['transfer', previous?.transferState?.records, next?.transferState?.records],
    ['requisition', previous?.stockRequestState, next?.stockRequestState]
  ];
  const events = [];
  for (const [kind, beforeRows, afterRows] of groups) {
    const before = indexed(beforeRows), after = indexed(afterRows);
    for (const [id, document] of after) {
      const old = before.get(id);
      const fromStatus = old?.status == null ? '' : String(old.status);
      const toStatus = document?.status == null ? '' : String(document.status);
      if (fromStatus === toStatus) continue;
      events.push({
        kind,
        id,
        number: String(document.no || document.number || id),
        fromStatus,
        toStatus,
        note: String(document.reviewNote || document.note || '').slice(0, 500)
      });
    }
  }
  return events;
}
