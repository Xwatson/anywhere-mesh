import { TERMINAL, callKey, turnKey } from './protocol.ts';
import type { OperationRecord } from './protocol.ts';
import type { Journal } from './journal.ts';

export const RETAIN_RECENT = 32;

// Both peers retain immutable requests/results; only already consumed output is
// evicted. Unknown, running and undelivered results are never compacted.
export function compactOperations(
  journal: Journal,
  side: 'agent' | 'broker',
  retain = RETAIN_RECENT,
): string[] {
  const archived: string[] = [];
  journal.tx(() => {
    const settled = journal
      .entries<OperationRecord>('ops')
      .filter(
        ({ value: o }) =>
          TERMINAL.has(o.state) &&
          (side === 'agent' ? Boolean(o.resultConsumed) : o.delivery === 'consumed' && Boolean(o.consumeConfirmed)),
      );
    for (const { key, value: op } of settled.slice(0, Math.max(0, settled.length - retain))) {
      journal.archive('ops', key);
      journal.archive('calls', callKey(op.request));
      journal.dropOutput(key);
      archived.push(key);
      for (const r of journal.entries<{ operationId: string }>('cancels')) {
        if (r.value.operationId === key) journal.archive('cancels', r.key);
      }
      for (const r of journal.entries<{ operationId: string }>('reviews')) {
        if (r.value.operationId === key) journal.archive('reviews', r.key);
      }
    }
    const activeTurns = new Set(journal.all<OperationRecord>('ops').map((o) => turnKey(o.request.scope)));
    for (const { key, value } of journal.entries<{ stopped?: boolean; stopConfirmed?: boolean }>('turns')) {
      if (!activeTurns.has(key) && (side === 'agent' || !value.stopped || value.stopConfirmed)) {
        journal.archive('turns', key);
      }
    }
  });
  return archived;
}
