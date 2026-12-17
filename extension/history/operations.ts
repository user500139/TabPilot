import type { Action, HistoryMessage, HistoryStore, Run } from './index';
import type { ScrollReceipt } from '../browser';

// History references identify messages, never executable browser handles. The
// action journal also covers turns interrupted before a reply.
type Result = {
  summary?: string;
  target?: { label?: string };
  code?: string;
  progress?: { outcome?: string };
  observationId?: number;
  note?: { progress: string; steps: string[] };
  scroll?: Omit<ScrollReceipt, 'target'>;
};

function operation(action: Action, index: number) {
  const result = action.result as Result | undefined;
  const args = action.args as { delta?: number; key?: string } | undefined;
  return {
    step: index + 1,
    tool: action.tool,
    key: args?.key,
    delta: args?.delta,
    target: result?.target?.label?.slice(0, 100) ?? result?.scroll?.label,
    status: action.status,
    code: result?.code,
    summary: result?.summary?.slice(0, 320),
    change: result?.progress?.outcome,
    scroll: result?.scroll,
    observation: result?.observationId,
    modelNote: result?.note,
  };
}

async function prior(db: HistoryStore, current: Run, message: HistoryMessage | undefined) {
  if (!message?.runId || message.runId === current.id || message.conversationId !== current.conversationId)
    return;
  const turn = await db.getRun(message.runId);
  if (!turn || turn.conversationId !== current.conversationId) return;
  const actions = (await db.listActions(turn.id)).map(operation);
  return {
    turn,
    actions,
    header: {
      messageId: message.id,
      seq: message.seq,
      status: turn.status,
      detail: turn.detail?.slice(0, 500),
      count: actions.length,
    },
  };
}

export async function readOperations(db: HistoryStore, current: Run, messageId: unknown, step: unknown) {
  if (typeof messageId !== 'string' || typeof step !== 'number' || !Number.isSafeInteger(step) || step < 0)
    throw new Error('请指定历史消息编号和非负整数步骤');
  const [message] = await db.readHistory(current.conversationId, [messageId]);
  const record = await prior(db, current, message);
  if (!record) throw new Error('未找到当前对话中的历史操作');
  const { header, actions, turn } = record;
  if (!step)
    return { ...header, steps: actions.map((a) => [a.step, a.tool, a.status, a.target, a.observation]) };
  const action = actions[step - 1];
  if (!action) throw new Error('操作步骤不存在');
  if (!action.observation) return { ...header, action };
  const call = (await db.listActions(turn.id))[step - 1]!;
  const page = await db.observation(turn.id, call.callId);
  return { ...header, action, historicalPage: page ?? '此步骤没有可用的网页摘录' };
}
