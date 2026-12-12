import { HistoryDatabase } from './storage';
import type {
  ContextOptions,
  HistoryContext,
  HistoryHit,
  HistoryMessage,
  HistorySegment,
  SummaryFact,
} from './types';

const encoder = new TextEncoder();
// A UTF-8 byte bound is conservative for byte-level tokenizers and works without shipping a model vocabulary.
const size = (text: string) => encoder.encode(text).length;
const fit = (value: number | undefined, initial: number, maximum: number) =>
  Number.isFinite(value) ? Math.max(0, Math.min(maximum, Math.floor(value!))) : initial;
const normalize = (s: string) => s.normalize('NFKC').toLowerCase();

function terms(text: string): string[] {
  const tokens = new Set<string>();
  for (const part of normalize(text).match(/[\p{Script=Han}]+|[\p{L}\p{N}_-]+/gu) ?? []) {
    if (/^\p{Script=Han}/u.test(part)) {
      const letters = [...part];
      if (letters.length < 2) tokens.add(part);
      for (let i = 1; i < letters.length; i++) tokens.add(letters.slice(i - 1, i + 1).join(''));
    } else tokens.add(part);
  }
  return [...tokens];
}

function matchScore(query: string, keys: string[], value: string) {
  const text = normalize(value);
  let score = query && text.includes(query) ? 12 : 0;
  for (const k of keys) if (text.includes(k)) score += k.length === 1 ? 1 : 3;
  return score;
}

export async function search(
  db: HistoryDatabase,
  conversationId: string,
  query: string,
  limit?: number,
): Promise<HistoryHit[]> {
  const phrase = normalize(query.trim().slice(0, 500));
  const keys = terms(phrase);
  if (!phrase || !keys.length) return [];
  const count = fit(limit, 6, 16);
  if (count === 0) return [];
  const hits: (HistoryHit & { score: number })[] = [];
  await db.visitMessages(conversationId, (m) => {
    const content = m.text + (m.data == null ? '' : ' ' + JSON.stringify(m.data));
    const score = matchScore(phrase, keys, content);
    if (!score) return;
    const normalized = normalize(content);
    const phrasePos = normalized.indexOf(phrase);
    const term = keys.filter((k) => normalized.includes(k)).sort((a, b) => b.length - a.length)[0];
    const start = Math.max(0, (phrasePos >= 0 ? phrasePos : normalized.indexOf(term ?? '')) - 45);
    hits.push({
      id: m.id,
      role: m.role,
      seq: m.seq,
      createdAt: m.createdAt,
      snippet: (start ? '…' : '') + content.slice(start, start + 220),
      score,
    });
    hits.sort((a, b) => b.score - a.score || b.seq - a.seq);
    if (hits.length > count) hits.pop();
  });
  return hits.map(({ score: _, ...hit }) => hit);
}

function fallbackFacts(messages: HistoryMessage[]): SummaryFact[] {
  const users = messages.filter((m) => m.role === 'user').slice(-3);
  const assistant = messages.filter((m) => m.role === 'assistant').at(-1);
  return [...users, ...(assistant ? [assistant] : [])].map((m) => ({
    text: m.role + ' 原话节选 ' + m.text.slice(0, 160),
    sourceIds: [m.id],
  }));
}

function cleanFacts(facts: SummaryFact[], messages: HistoryMessage[]): SummaryFact[] {
  const ids = new Set(messages.map((m) => m.id));
  return facts
    .filter(
      (f) =>
        typeof f?.text === 'string' &&
        f.text.trim() &&
        Array.isArray(f.sourceIds) &&
        f.sourceIds.length > 0 &&
        f.sourceIds.every((id) => ids.has(id)),
    )
    .slice(0, 16)
    .map((f) => ({ text: f.text.slice(0, 450), sourceIds: [...new Set(f.sourceIds)].slice(0, 8) }));
}

function oldBlock(messages: HistoryMessage[], liveIds: Set<string>): HistoryMessage[] {
  // A later user turn closes earlier turns. Keep every message in a live run, including steering.
  const latestUser = messages.findLast((m) => m.role === 'user');
  if (!latestUser) return [];
  const closed = [];
  for (const m of messages) {
    if (m.seq >= latestUser.seq || (m.taskId && liveIds.has(m.taskId))) break;
    closed.push(m);
  }
  // Keep each tool request and its result in the same segment, even if a block is longer than usual.
  let end = 0,
    used = 0;
  for (let i = 0; i < closed.length; i++) {
    const m = closed[i]!;
    if (end && (used > 8_000 || end >= 24) && (!m.callId || closed[end - 1]?.callId !== m.callId)) break;
    used += size(m.text);
    end = i + 1;
  }
  return closed.slice(0, end);
}

function raw(m: HistoryMessage) {
  const cid = m.callId ? ' call=' + m.callId : '';
  return '[' + m.seq + ' ' + m.role + ' ' + m.id + cid + '] ' + m.text;
}

class Window {
  readonly lines: { key: string; seq: number; line: string }[] = [];
  private used = 0;
  constructor(private budget: number) {}
  get left() {
    return this.budget - this.used;
  }
  has(key: string) {
    return this.lines.some((l) => l.key === key);
  }
  add(key: string, seq: number, line: string, cap = Infinity) {
    if (this.has(key)) return false;
    const cost = size(line) + (this.lines.length ? 1 : 0);
    if (cost > this.left || cost > cap) return false;
    this.lines.push({ key, seq, line });
    this.used += cost;
    return true;
  }
  result(): HistoryContext {
    const text = this.lines
      .sort((a, b) => a.seq - b.seq)
      .map((it) => it.line)
      .join('\n');
    return { text, estimatedTokens: size(text) };
  }
}

function addGroup(win: Window, group: HistoryMessage[], cap = Infinity) {
  const m = group[0];
  if (!m) return false;
  return win.add(m.id, m.seq, group.map(raw).join('\n'), cap);
}

function groupCalls(messages: HistoryMessage[]) {
  const groups: HistoryMessage[][] = [];
  const calls = new Map<string, HistoryMessage[]>();
  for (const m of messages) {
    const key = m.callId && JSON.stringify([m.taskId, m.callId]);
    const group = key && calls.get(key);
    if (group) {
      group.push(m);
      continue;
    }
    const next = [m];
    groups.push(next);
    if (key) calls.set(key, next);
  }
  return groups;
}

export async function context(
  db: HistoryDatabase,
  conversationId: string,
  options: ContextOptions = {},
): Promise<HistoryContext> {
  const budget = fit(options.budgetTokens, 16_000, 1_000_000);
  let segments = await db.listSegments(conversationId);
  let messages = await db.listMessages(conversationId, segments.at(-1)?.end);
  const lastUser = messages.findLast((m) => m.role === 'user');
  if (options.currentRunId)
    messages = messages.filter(m => m.taskId !== options.currentRunId);
  const results = await db.recentResults(conversationId);
  const summarySize = segments.reduce(
    (n, s) => n + s.facts.reduce((a, f) => a + size(f.text) + 80, 0),
    0,
  );
  const rawSize = messages.reduce((n, m) => n + size(raw(m)), 0);
  // At most one model request per build. Persist contiguous coverage once, then move to the next block.
  if (summarySize + rawSize > budget) {
    const runs = await db.listRuns(conversationId);
    const liveIds = new Set(
      runs
        .filter((t) => t.status === 'running' || t.status === 'awaiting_confirmation')
        .map((t) => t.id),
    );
    const older = oldBlock(messages, liveIds);
    if (older.length) {
      const inputs = older.map((m) => ({
        id: m.id,
        role: m.role,
        seq: m.seq,
        createdAt: m.createdAt,
        conversationId: m.conversationId,
        text: m.text.slice(0, 6000),
      }));
      let facts: SummaryFact[] = [];
      if (options.summarize) {
        try {
          facts = cleanFacts(await options.summarize({ messages: inputs }), older);
        } catch {
          /* The original messages remain available if the model is offline. */
        }
      }
      const segment: HistorySegment = {
        conversationId,
        start: older[0]!.seq,
        end: older.at(-1)!.seq,
        facts: facts.length ? facts : fallbackFacts(older),
      };
      if (facts.length) {
        await db.saveSegment(segment);
        segments = await db.listSegments(conversationId);
      } else {
        // Extractive fallback is for this window only: retry the original block when the model is available.
        segments = [...segments, segment];
      }
      messages = messages.filter((m) => m.seq > (segments.at(-1)?.end ?? 0));
    }
  }

  const win = new Window(budget);
  if (lastUser && (!options.currentRunId || lastUser.taskId !== options.currentRunId) && !addGroup(win, [lastUser])) {
    // Extremely long inputs remain retrievable by ID. Truncate at a Unicode character boundary.
    const prefix = '[' + lastUser.seq + ' user ' + lastUser.id + '，原文可回查] ';
    let remaining = win.left - size(prefix) - size('…');
    let excerpt = '';
    for (const c of lastUser.text) {
      remaining -= size(c);
      if (remaining < 0) break;
      excerpt += c;
    }
    win.add(lastUser.id, lastUser.seq, prefix + excerpt + '…');
  }
  const initial = win.left;
  const query = normalize(lastUser?.text.slice(0, 500) ?? '');
  const keys = terms(query);
  const seen = new Set<string>();
  const exact = results
    .map((m) => ({ m, text: JSON.stringify(m.data) }))
    .filter(({ text }) => {
      if (seen.has(text)) return false;
      seen.add(text);
      return true;
    })
    .map((item) => ({ ...item, score: matchScore(query, keys, item.text) }))
    .sort((a, b) => b.score - a.score || b.m.seq - a.m.seq);
  const addExact = (cap: number) => {
    let left = cap;
    for (const { m, text } of exact) {
      const before = win.left;
      win.add('result:' + m.id, m.seq + 0.1, '[结构化结果 ' + m.id + '] ' + text, left);
      left -= before - win.left;
    }
  };
  const facts = segments
    .flatMap((s) => s.facts.map((f) => ({ f, seq: s.end, score: matchScore(query, keys, f.text) })))
    .sort((a, b) => b.score - a.score || b.seq - a.seq);
  const addFacts = (cap: number) => {
    let left = cap;
    for (const { f, seq } of facts) {
      const before = win.left;
      const line = '[历史摘要 ' + f.sourceIds.join(',') + '] ' + f.text;
      win.add(line, seq, line, left);
      left -= before - win.left;
    }
  };
  addExact(initial * 0.35);
  // Keep a source pointer even when an ordered result set is too large to inline.
  for (const { m } of exact.slice(0, 3)) {
    if (!win.has('result:' + m.id))
      win.add('ref:' + m.id, m.seq + 0.1, '[完整结构化结果可回查 ' + m.id + ']');
  }
  addFacts(initial * 0.25);
  const groups = groupCalls(messages).reverse();
  for (const group of groups) addGroup(win, group);
  addExact(Infinity);
  addFacts(Infinity);
  // Large result sets can still be recovered using a concrete source ID.
  for (const { m, text } of exact) {
    if (!win.has('result:' + m.id))
      win.add('ref:' + m.id, m.seq + 0.1, '[完整结构化结果可回查 ' + m.id + '] ' + text.slice(0, 40));
  }
  return win.result();
}
