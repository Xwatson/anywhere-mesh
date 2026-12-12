export type EngineName = 'codex' | 'antigravity' | 'claude';

export interface EngineModelEntry {
  id: string;
  name: string;
  efforts: string[];
  defaultEffort?: string;
  isDefault?: boolean;
}

export interface EnginePendingQuestion {
  id: string;
  questions: any[];
}

export interface TurnEngine {
  readonly name: EngineName;
  readonly active: Map<string, any>;
  listModels(): Promise<{ models: EngineModelEntry[] }>;
  refreshModels?(): Promise<{ models: EngineModelEntry[] }>;
  readQuota(): Promise<any>;
  run(turn: any): Promise<void>;
  interrupt(turnId: string): Promise<void>;
  reconcile(turn: any): Promise<void>;
  compact?(session: any): Promise<any>;
  canCompact?(session: any): boolean;
  hasPendingQuestion?(questionId: string): boolean;
  pendingQuestionForTurn?(turnId: string): EnginePendingQuestion | null;
  answerQuestion?(sessionId: string, questionId: string, rawAnswers?: any, skipped?: boolean): any;
  canNativeSteer?(turnId: string): boolean;
  steer?(turnId: string, payload: any): Promise<any>;
  settleWorkspaceOp?(ownerTurn: any, opId: string, callId: string, callRec: any, exec: any): Promise<boolean>;
  capture?(turn: any, call: any, host: any, operationId: string, result: any, opts?: any): Promise<any>;
  close(): Promise<void>;
}
