import { historyStore as db, type Run, type ObservedPage } from '../history';
import { readOperations } from '../history/operations';
import { observationId, readObservation, readResultRange } from '../history/result-range';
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

// Candidate fields must co-occur in a single record. Never stitch a price
// from one row to a title or link from another, even across observations.
async function verifyList(raw: unknown, { run, current, check }: Context) {
  const items = parseList(raw);
  const missing = new Set(items);
  function matchCells(cells: (string | null)[]) {
    for (const row of missing)
      if (cells.includes(row.label) && (!row.value || cells.includes(row.value)) &&
          (!row.url || cells.includes(row.url))) missing.delete(row);
  }
  function match(page: ObservedPage) {
    for (const row of page.rows ?? [])
      for (const item of missing)
        if (item.label === row.label && (!item.value || item.value === row.value) &&
            (!item.url || item.url === row.url)) missing.delete(item);
    const controls = new Map((page.controls ?? []).map(c => [c.ref, c]));
    for (const table of page.tables ?? []) for (const row of table.rows) {
      const links = row.refs?.flatMap(ref => controls.get(ref)?.href ?? []) ?? [];
      matchCells([...row.cells, ...links]);
    }
    // A single unstructured label can stand alone. Joining it to an
    // arbitrary price, URL or an editable field would have no provenance.
    const labels = new Set([page.title, ...page.text.split('\n')]);
    for (const item of missing)
      if (!item.value && ((!item.url && labels.has(item.label)) ||
          page.controls?.some(c => c.label === item.label && (!item.url || item.url === c.href))))
        missing.delete(item);
  }
  if (current) match(current);
  if (missing.size) {
    for (const action of (await db.listActions(run.id)).reverse()) {
      check();
      if (action.tool === 'dom_scan' && action.status === 'succeeded') {
        const batch = await db.reading(run.id, action.callId) as { rows?: { cells: (string | null)[] }[] } | undefined;
        for (const row of batch?.rows ?? []) matchCells(row.cells);
      } else if (observationId(action)) {
        const page = await db.observation(run.id, action.callId);
        if (page) match(page);
      }
      if (!missing.size) break;
    }
  }
  if (missing.size) throw new Error('第 ' + (items.findIndex(item => missing.has(item)) + 1) +
    ' 项无法在同一行核实，请按原始观察或扫描行填写，无法核实的价格或链接留空');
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
      if (typeof args.offset !== 'number' || !Number.isSafeInteger(args.offset) || args.offset < 0)
        throw new Error('请提供非负整数 offset，首次填 0');
      const page = await db.searchHistoryPage(run.conversationId, args.query, args.offset);
      return { summary: name, data: { ...page, note: '以下为匹配摘录。引用原话前通过 read_history 回读命中的消息。' } };
    }
    case 'read_history': {
      const ids = args.message_ids;
      if (!Array.isArray(ids) || !ids.length || ids.length > 10 ||
          !ids.every(id => typeof id === 'string' && id.trim()))
        throw new Error('请指定 1 至 10 个消息编号');
      const requested = new Set(ids);
      const messages = (await db.readHistory(run.conversationId, ids, 1)).map(({ id, seq, role, text, data, createdAt }) => {
        const source = requested.has(id) ? 'requested' : 'neighbor';
        if (role === 'user') rememberUrls(text);
        return { id, seq, source, role, text, data, createdAt };
      });
      const results = ids.map(id => ({ id, status: messages.some(m => m.id === id) ? 'found' : 'missing' }));
      return { summary: name, data: { results, messages } };
    }
    case 'read_result_range':
      return { summary: '已回读记录片段，当前网页未改变', data: await readResultRange(db, run, args) };
    case observationTool.name: {
      const data = await readObservation(db, run, args.observationId);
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
