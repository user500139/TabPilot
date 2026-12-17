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
  runId: string;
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
  sequence?: number;
  runId: string;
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

export interface HistoryHit {
  id: string;
  role: Role;
  seq: number;
  snippet: string;
  createdAt: number;
}
