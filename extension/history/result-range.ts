import type { Action, HistoryStore, Run } from './index';
import { readOperations } from './operations';

// Limit serialized bytes as well as item count. A row can itself exceed the
// model's entire result budget, so a single item can be paged as JSON text.
const MAX_BYTES = 4_096;
const utf8 = new TextEncoder();
const size = (value: unknown) => utf8.encode(JSON.stringify(value)).length;

function textRange(text: string, offset: number, limit: number) {
  if (offset > text.length || offset && text.codePointAt(offset - 1)! > 0xffff)
    throw new Error('offset 超出文字范围或切分了字符，请使用上次的 nextOffset');
  let end = Math.min(text.length, offset + limit);
  while (size(text.slice(offset, end)) > MAX_BYTES) end = offset + Math.floor((end - offset) / 2);
  if (end && text.codePointAt(end - 1)! > 0xffff) {
    if (end - offset === 1) throw new Error('当前位置的字符占两个 UTF-16 单元，请把 limit 提高到至少 2');
    end--;
  }
  return { text: text.slice(offset, end), total: text.length, nextOffset: end < text.length ? end : null };
}

function sectionRange(source: unknown, section: string, offset: number, limit: number) {
  if (!source || typeof source !== 'object') throw new Error('该记录没有可回读的网页或批次');
  if (section === 'json') return textRange(JSON.stringify(source), offset, limit);
  const data = source as Record<string, unknown>;
  if (section === 'text' && typeof data.text === 'string') return textRange(data.text, offset, limit);
  // Allow only these known paths. Never interpret arbitrary object keys.
  const path = /^(controls|rows|tables\[(\d+)\]\.rows)(?:\[(\d+)\])?$/.exec(section);
  if (!path) throw new Error('该范围不可用，请用 controls、rows、tables[0].rows、text 或 json');
  const [, key, tableIndex, itemIndex] = path;
  const items = tableIndex === undefined ? data[key!]
    : Array.isArray(data.tables) ? data.tables[Number(tableIndex)]?.rows : undefined;
  if (!Array.isArray(items)) throw new Error('该记录没有此范围，请检查字段和表格下标，或用 json 回读');
  if (itemIndex !== undefined) {
    if (Number(itemIndex) >= items.length) throw new Error('下标超出已记录范围');
    return textRange(JSON.stringify(items[Number(itemIndex)]), offset, limit);
  }
  if (offset > items.length) throw new Error('offset 超出已记录范围');
  let end = offset, bytes = 2;
  while (end < Math.min(items.length, offset + limit)) {
    bytes += size(items[end]) + 1;
    if (bytes > MAX_BYTES) break;
    end++;
  }
  if (end === offset && end < items.length)
    throw new Error('单项过长，请改用 section=' + key + '[' + offset + ']，offset=0 按文字分段读取此项');
  return { items: items.slice(offset, end), total: items.length, nextOffset: end < items.length ? end : null };
}

export function observationId(action: Action) {
  if (action.status === 'succeeded') return (action.result as { observationId?: number })?.observationId;
}

export async function readObservation(db: HistoryStore, run: Run, id: unknown) {
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) throw new Error('请指定本轮观察编号');
  const action = (await db.listActions(run.id)).find(a => observationId(a) === id);
  const page = action && await db.observation(run.id, action.callId);
  if (!page) throw new Error('观察编号不在本轮记录中');
  return page;
}

export async function readResultRange(db: HistoryStore, run: Run, args: Record<string, unknown>) {
  const { messageId, observationId: id, step, section, offset, limit } = args;
  if (typeof messageId !== 'string' || typeof section !== 'string' ||
      typeof step !== 'number' || typeof id !== 'number' || typeof offset !== 'number' || typeof limit !== 'number' ||
      ![step, id, offset, limit].every(n => Number.isSafeInteger(n) && n >= 0) || limit < 1 || limit > 2000)
    throw new Error('请指定有效来源、非负整数 offset 和 1 至 2000 的 limit');
  let source: unknown;
  if (id) {
    if (messageId || step) throw new Error('本轮观察需传空 messageId 和 step=0');
    source = await readObservation(db, run, id);
  } else if (messageId && step) {
    const result = await readOperations(db, run, messageId, step);
    if ('historicalPage' in result && typeof result.historicalPage === 'object') source = result.historicalPage;
    else if ('historicalData' in result && result.historicalData) source = result.historicalData;
    else if ('action' in result) source = result.action;
  } else if (step) {
    const action = (await db.listActions(run.id)).find(call => call.sequence === step);
    if (action) source = await db.reading(run.id, action.callId);
  } else if (messageId) {
    const [message] = await db.readHistory(run.conversationId, [messageId]);
    if (message) source = { text: message.text, data: message.data };
  }
  return { messageId, step, observationId: id, section, offset, ...sectionRange(source, section, offset, limit) };
}
