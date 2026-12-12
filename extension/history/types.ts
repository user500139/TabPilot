export interface Conversation {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
}

export type Role = 'user' | 'assistant' | 'tool';

export interface NewMessage {
  role: Role;
  text: string;
  /** The persisted foreign key keeps its original name for existing histories. */
  taskId?: string;
  callId?: string;
  data?: unknown;
}

export interface HistoryMessage extends NewMessage {
  id: string;
  conversationId: string;
  seq: number;
  createdAt: number;
}

export type RunStatus =
  | 'running'
  | 'awaiting_confirmation'
  | 'paused'
  | 'uncertain'
  | 'completed'
  | 'failed'
  | 'stopped';

export interface Run {
  id: string;
  conversationId: string;
  input: string;
  tabId?: number;
  siteKey?: string;
  status: RunStatus;
  detail?: string;
  createdAt: number;
  updatedAt: number;
}

export type ActionStatus = 'reserved' | 'dispatched' | 'succeeded' | 'failed' | 'unknown' | 'rejected';

/** The agent's conclusion about a submission, separate from its dispatch status. */
export interface Assessment {
  runId: string;
  observedBy: string;
  outcome: 'confirmed' | 'failed' | 'unknown';
}

export interface Action {
  taskId: string;
  callId: string;
  tool: string;
  args: unknown;
  submissionKey?: string;
  siteKey?: string;
  assessment?: Assessment;
  status: ActionStatus;
  result?: unknown;
  createdAt: number;
  updatedAt: number;
}

export interface ModelCallInfo {
  responseId?: string;
  callId?: string;
  model?: string;
  elapsedMs: number;
  inputTokens?: number;
  outputTokens?: number;
  error?: string;
}

export interface ModelCallRecord extends ModelCallInfo {
  id: string;
  taskId: string;
  createdAt: number;
}

export interface SummaryFact {
  text: string;
  sourceIds: string[];
}

export interface HistorySegment {
  conversationId: string;
  start: number;
  end: number;
  facts: SummaryFact[];
}

export interface ContextOptions {
  /** Current messages are passed verbatim in the turn, not again in the history. */
  currentRunId?: string;
  /** Budget already net of instructions, page observations, tool schemas and response allowance. */
  budgetTokens?: number;
  summarize?: (input: { messages: HistoryMessage[] }) => Promise<SummaryFact[]>;
}

export interface HistoryContext {
  text: string;
  estimatedTokens: number;
}

export interface HistoryHit {
  id: string;
  role: Role;
  seq: number;
  snippet: string;
  createdAt: number;
}
