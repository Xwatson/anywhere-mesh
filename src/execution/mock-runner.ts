import { TERMINAL, resultDigest, fail } from './protocol.ts';
import type { OperationRecord } from './protocol.ts';
import type { Journal } from './journal.ts';

export type AcknowledgeFn = (params: { operationId: string; digest: string; stage: 'consumed' }) => Promise<any>;

// Trusted deterministic harness; this is NOT an implementation of either CLI's
// history/resume protocol. It models a consumer that can persist receipt atomically.
export class MockRunner {
  journal: Journal;

  constructor(journal: Journal) {
    this.journal = journal;
  }

  async consume(operation: OperationRecord, acknowledge: AcknowledgeFn): Promise<any> {
    if (
      !TERMINAL.has(operation.state) ||
      operation.receivedSeq !== operation.lastSeq ||
      operation.resultDigest !== resultDigest(operation)
    ) {
      fail('RESULT_NOT_READY');
    }
    this.journal.tx(() => {
      const prior = this.journal.get<{ digest: string }>('consumed', operation.operationId);
      if (prior && prior.digest !== operation.resultDigest) fail('RESULT_CONFLICT');
      if (!prior) {
        this.journal.put('consumed', operation.operationId, {
          operationId: operation.operationId,
          digest: operation.resultDigest,
          requestHash: operation.requestHash,
          scope: operation.request.scope,
          result: operation.result,
          state: operation.state,
          lastSeq: operation.lastSeq,
          gaps: operation.gaps,
          acceptedIntoMockHistory: true,
        });
      }
    });
    // A crash/lost acknowledgement here only repeats the ack, not the task or
    // insertion into mock history. Displayed is intentionally not sufficient.
    return acknowledge({ operationId: operation.operationId, digest: operation.resultDigest!, stage: 'consumed' });
  }
}
