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

export type TaskStatus =
  | 'running'
  | 'awaiting_confirmation'
  | 'paused'
  | 'uncertain'
  | 'completed'
  | 'failed'
  | 'stopped';

export interface Task {
  id: string;
  conversationId: string;
  tabId: number;
  goal: string;
  status: TaskStatus;
  detail?: string;
  createdAt: number;
  updatedAt: number;
}

export type ActionStatus = 'reserved' | 'dispatched' | 'succeeded' | 'failed' | 'unknown' | 'rejected';

export interface Action {
  taskId: string;
  callId: string;
  tool: string;
  args: unknown;
  submissionKey?: string;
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
