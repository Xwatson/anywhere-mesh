import type { NormalizedQuestion } from '../../../questions.ts';

export interface AcpInteractiveRequest {
  kind: 'elicitation_form' | 'interaction_permission';
  questions: NormalizedQuestion[];
  encodeReply: (answers: Record<string, string[]>, skipped: boolean, cancelled?: boolean) => Record<string, unknown>;
}

export interface AcpDialect {
  readonly name: string;
  readonly clientCapabilities: Record<string, unknown>;
  readonly strictMcpSchema: boolean;
  systemPromptMeta(appendText: string): Record<string, unknown>;
  parseInteractiveRequest(method: string, params: any): AcpInteractiveRequest | null;
  escapePromptText(text: string): string;
  isSessionLostError(error: any, sessionId: string | null): boolean;
  isSessionLostNotice(text: string): boolean;
  isScheduleToolUpdate(update: any): boolean;
  extractScheduleWaitMs(update: any, idleTimeoutMs: number, maxScheduleIdleMs: number): number;
}
