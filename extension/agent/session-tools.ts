import { historyStore as db, type Action, type Run, type ObservedPage } from '../history';
import { readOperations } from '../history/operations';
import type { Outcomes } from './outcomes';
import {
  assessmentTool, listTool, observationTool, parseList, planTool, type Note, type ToolRequest,
} from './protocol';

// Session tools may consult existing evidence but have no browser execution capability.
type Context = {
  run: Run;
  current?: ObservedPage;
  outcomes: Outcomes;
  rememberUrls: (text: string) => void;
  note: Note;
  check: () => void;
};

function observationId(action: Action) {
  if (action.status === 'succeeded') return (action.result as { observationId?: number })?.observationId;
}

// Validate only public fields. A draft input or a model note cannot verify a list.
async function verifyList(raw: unknown, { run, current, check }: Context) {
  const items = parseList(raw);
  const missing = new Set(items.flatMap(row => [row.label, row.value, row.url]).filter(Boolean));
  function match(page: ObservedPage) {
    const evidence = [
      page.text, page.title, page.url,
      ...(page.controls ?? []).flatMap(c => [c.label, c.rowHint, c.href]),
      ...(page.tables ?? []).flatMap(t => [...t.columns, ...t.rows.flatMap(row => row.cells)]),
      ...(page.rows ?? []).flatMap(row => [row.label, row.value, row.url]),
    ];
    for (const field of missing) if (evidence.some(text => text?.includes(field))) missing.delete(field);
  }
  if (current) match(current);
  if (missing.size) {
    for (const action of (await db.listActions(run.id)).reverse()) {
      check();
      if (!observationId(action)) continue;
      const page = await db.observation(run.id, action.callId);
      if (page) match(page);
      if (!missing.size) break;
    }
  }
  if (missing.size) throw new Error('结果中包含尚未在页面观察中核实的字段，请重新读取页面');
  return items;
}

export async function executeSessionTool({ id, name, args, round }: ToolRequest, context: Context) {
  const { run, note, outcomes, rememberUrls } = context;
  switch (name) {
    case 'read_operations': {
      const data = await readOperations(db, run, args.messageId, args.step);
      return { summary: '已回读历史操作，当前网页未改变', data };
    }
    case 'search_history': {
      if (typeof args.query !== 'string' || !args.query.trim()) throw new Error('缺少搜索词');
      const matches = await db.searchHistory(run.conversationId, args.query, 8);
      return { summary: name, data: { matches, note: '以下为匹配摘录。引用原话前通过 read_history 回读命中的消息。' } };
    }
    case 'read_history': {
      if (!Array.isArray(args.message_ids) || !args.message_ids.every(id => typeof id === 'string'))
        throw new Error('无效的消息编号');
      const data = await db.readHistory(run.conversationId, args.message_ids, 1);
      for (const msg of data) if (msg.role === 'user') rememberUrls(msg.text);
      return { summary: name, data };
    }
    case observationTool.name: {
      const action = (await db.listActions(run.id)).find(a => observationId(a) === args.observationId);
      const data = action && await db.observation(run.id, action.callId);
      if (!data) throw new Error('观察编号不在本轮记录中');
      return { summary: '已回读历史观察 ' + args.observationId + '，当前页面未改变', data };
    }
    case assessmentTool.name:
      return { summary: '已记录模型对操作结果的判断', data: await outcomes.assess(args) };
    case planTool.name: {
      const { steps, progress } = args;
      if (!Array.isArray(steps) || steps.length > 12 ||
          !steps.every(item => typeof item === 'string' && item.trim() && item.length <= 300))
        throw new Error('请提供至多 12 个简短步骤');
      if (typeof progress !== 'string' || progress.length > 3000)
        throw new Error('进度笔记最多 3000 字符');
      note({ type: 'progress', detail: steps[0] || '已完成计划', round });
      return { summary: '更新了本轮计划，剩余 ' + steps.length + ' 步', data: { steps, progress } };
    }
    case listTool.name: {
      const data = await verifyList(args.items, context);
      await db.appendMessage(run.conversationId, {
        role: 'tool', runId: run.id, callId: id, text: '网页候选列表（未逐项核验详情）', data,
      });
      return { summary: name, data };
    }
    default:
      throw new Error('未知的会话工具');
  }
}
