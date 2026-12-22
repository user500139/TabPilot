import type { Action, Assessment, HistoryMessage, HistoryStore, Run } from './index';
import type { ScrollReceipt } from '../browser';

// History references identify messages, never executable browser handles. The
// action journal also covers turns interrupted before a reply.
type Result = {
  summary?: string;
  target?: { label?: string };
  code?: string;
  progress?: { outcome?: string };
  observationId?: number;
  dispatched?: boolean;
  browserStatus?: string;
  observationStatus?: string;
  screenshotMode?: string;
  verified?: boolean;
  outcome?: Assessment['outcome'];
  actionId?: string;
  note?: { progress: string; steps: string[] };
  scroll?: Omit<ScrollReceipt, 'target'>;
};

function operation(action: Action, index: number) {
  const result = action.result as Result | undefined;
  const args = action.args as { axis?: 'x' | 'y'; delta?: number; key?: string; direction?: string; modifiers?: string; deltaX?: number; deltaY?: number } | undefined;
  return {
    step: index + 1,
    tool: action.tool,
    key: args?.key,
    ...(args?.modifiers && { modifiers: args.modifiers }),
    ...(args?.direction && { direction: args.direction }),
    ...(args?.deltaX !== undefined && { deltaX: args.deltaX, deltaY: args.deltaY }),
    axis: args?.axis,
    delta: args?.delta,
    target: result?.target?.label?.slice(0, 100) ?? result?.scroll?.label,
    status: action.status,
    dispatched: result?.dispatched,
    browserStatus: result?.browserStatus,
    observationStatus: result?.observationStatus,
    screenshotMode: result?.screenshotMode,
    verified: result?.verified,
    ...(action.assessment && { assessment: { source: 'model', outcome: action.assessment.outcome } }),
    ...(action.tool === 'record_outcome' && result?.outcome &&
      { recordedAssessment: { source: 'model', outcome: result.outcome, actionId: result.actionId } }),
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
  const calls = await db.listActions(turn.id);
  const actions = calls.map(operation);
  return {
    turn,
    calls,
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

async function evidence(db: HistoryStore, record: NonNullable<Awaited<ReturnType<typeof prior>>>, judgment: Assessment) {
  const sameTurn = judgment.runId === record.turn.id;
  const messageId = sameTurn ? record.header.messageId
    : (await db.listMessages(record.turn.conversationId)).find(m => m.runId === judgment.runId)?.id;
  if (!messageId) return;
  const actions = sameTurn ? record.calls : await db.listActions(judgment.runId);
  const index = actions.findIndex(a => a.callId === judgment.observedBy);
  if (index < 0) return;
  const { step, tool, observation, browserStatus, observationStatus, screenshotMode, verified } = operation(actions[index]!, index);
  return { messageId, step, tool, observation, browserStatus, observationStatus, screenshotMode, verified };
}

export async function readOperations(db: HistoryStore, current: Run, messageId: unknown, step: unknown) {
  if (typeof messageId !== 'string' || typeof step !== 'number' || !Number.isSafeInteger(step) || step < 0)
    throw new Error('请指定历史消息编号和非负整数步骤');
  const [message] = await db.readHistory(current.conversationId, [messageId]);
  const record = await prior(db, current, message);
  if (!record) throw new Error('未找到当前对话中的历史操作');
  const { header, actions, turn, calls } = record;
  if (!step)
    return {
      ...header,
      steps: actions.map(({ step, tool, status, target, observation, dispatched, browserStatus, observationStatus, verified, assessment, recordedAssessment }) =>
        ({ step, tool, status, target, observation, dispatched, browserStatus, observationStatus, verified, assessment, recordedAssessment })),
    };
  const call = calls[step - 1];
  if (!call) throw new Error('操作步骤不存在');
  const action = {
    ...actions[step - 1]!,
    ...(call.assessment && { evidence: await evidence(db, record, call.assessment) }),
  };
  if (!action.observation) {
    if (action.status === 'succeeded' && ['dom_scan','dom_read','dom_find'].includes(action.tool)) {
      return { ...header, action, historicalData: await db.reading(turn.id, call.callId) };
    }
    return { ...header, action };
  }
  const page = await db.observation(turn.id, call.callId);
  return { ...header, action, historicalPage: page ?? '此步骤没有可用的网页摘录' };
}
