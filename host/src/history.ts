import type { AgentMessage as Message } from '@earendil-works/pi-agent-core';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync, lstatSync, readFileSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import type {
  Run,
  Action,
  Assessment,
  RunStatus,
  ActionStatus,
  HistoryMessage,
  Conversation,
  NewMessage,
} from './history-types.js';
import { HostError } from './validation.js';
import { cleanEvidence, cleanToolText, isSensitiveUrl } from './redaction.js';

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const digest = /^[a-f0-9]{64}$/;
const live = (r: Run) => r.status === 'running' || r.status === 'awaiting_confirmation';
const sent = (a: Action) => !!a.submissionKey && ['dispatched', 'succeeded', 'unknown'].includes(a.status);
const unresolved = (a: Action) => !a.assessment || a.assessment.outcome === 'unknown';
function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new HostError('SESSION_STATE', message);
}

// The live Pi agent sees the actual result, including images. Only the safe
// projection enters the file, so reopening a session cannot restore live handles.
type AppendedMessage = Parameters<SessionManager['appendMessage']>[0];
function durable(message: AppendedMessage): AppendedMessage {
  if (message.role === 'assistant') {
    return {
      ...message,
      errorMessage: message.errorMessage ? '模型请求未完成' : undefined,
      content: message.content.flatMap<(typeof message.content)[number]>((part) => {
        if (part.type === 'thinking') return [];
        if (part.type !== 'toolCall') return [part];
        const args = { ...part.arguments };
        for (const key of [
          'ref',
          'snapshot',
          'target',
          'value',
          'text',
          'password',
          'html',
          'cookie',
          'authorization',
          'apiKey',
        ])
          if (key in args) args[key] = '[已省略]';
        return [{ ...part, arguments: args }];
      }),
    };
  }
  if (message.role === 'toolResult') {
    const runId = (message.details as { runId?: string } | undefined)?.runId;
    const part = message.content[0];
    // Errors produced by Pi's schema validation can echo the invalid arguments.
    const text = runId && part?.type === 'text'
      ? storedToolText(message.toolName, part.text)
      : '工具请求失败，参数或执行状态无效';
    return { ...message, content: [{ type: 'text', text }], details: runId ? { runId } : undefined };
  }
  return message;
}

// Chrome supplies one result. Keep the page structure intact, removing only
// transient capabilities, geometry and editable contents before appending it.
function storedToolText(name: string, text: string) {
  if (!/^(dom|cdp|pw)_/.test(name)) return text;
  try {
    const result = JSON.parse(text);
    // A row value is extracted from visible text. Form and option values are private.
    const rows = new Set(Array.isArray(result.page?.rows) ? result.page.rows : []);
    return JSON.stringify(result, function (key, value) {
      if (/^(ref|targetRef|snapshot|rect|imageBounds|cropCss|detectedSlider|pageVisit)$/.test(key) ||
          (key === 'target' && typeof value === 'string' && this !== result) ||
          (key === 'value' && !rows.has(this))) return undefined;
      if (typeof value !== 'string') return value;
      if (value.startsWith('data:image/')) return undefined;
      return value.replace(/\b[rs]-[a-f0-9]{24}\b/gi, '[历史引用]');
    });
  } catch {
    return '工具返回格式无效';
  }
}

// Only this prompt can resolve the live counterparts of saved messages. Pi
// selects entries and applies edits first. Never revive omitted or edited data.
// The journal, history tools and answer review always use the underlying manager.
export function promptManager(manager: SessionManager, compacting: () => boolean): SessionManager {
  const liveMessages = new WeakMap<Message, Message>();
  return new Proxy(manager, {
    get(target, key) {
      if (key === 'appendMessage') return (message: AppendedMessage) => {
        const saved = durable(message);
        const id = target.appendMessage(saved);
        if (saved !== message) liveMessages.set(saved, message);
        return id;
      };
      if (key === 'buildSessionProjection') return () => {
        const projection = target.buildSessionProjection();
        if (compacting()) return projection;
        const restore = (m: Message) => liveMessages.get(m) ?? m;
        for (const entry of projection.entries) entry.messages = entry.messages.map(restore);
        projection.messages = projection.messages.map(restore);
        return projection;
      };
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

type Event =
  | { kind: 'run'; run: Run }
  | { kind: 'action'; action: Action }
  | { kind: 'message'; message: HistoryMessage };
const eventType = 'tab-pilot';

// Older builds stored webpage text verbatim. Scrub before the first projection,
// including evidence before a compaction boundary. Keep unrelated lines intact.
function cleanArchive(file: string, manager: SessionManager) {
  const updates = new Map<string, string>();
  for (const entry of manager.getEntries()) {
    if (entry.type !== 'message' && entry.type !== 'custom' && entry.type !== 'compaction') continue;
    if (entry.type === 'message' && entry.message.role !== 'toolResult') continue;
    const original = JSON.stringify(entry);
    if (entry.type === 'message' && entry.message.role === 'toolResult') {
      for (const part of entry.message.content) {
        if (part.type === 'text') part.text = cleanToolText(part.text);
      }
    } else if (entry.type === 'custom' && entry.customType === eventType) {
      const event = entry.data as Event;
      if (event.kind === 'action' && event.action.result)
        event.action.result = cleanEvidence(event.action.result);
      else if (event.kind === 'message' && event.message.data)
        event.message.data = cleanEvidence(event.message.data);
      else continue;
    } else if (entry.type === 'compaction') entry.summary = cleanToolText(entry.summary);
    else continue;
    const cleaned = JSON.stringify(entry);
    if (original !== cleaned) updates.set(original, cleaned);
  }
  if (!updates.size) return;
  const before = readFileSync(file, 'utf8');
  const after = before.split('\n').map((line) => {
    if (!line) return line;
    try {
      return updates.get(line) ?? updates.get(JSON.stringify(JSON.parse(line))) ?? line;
    } catch {
      return line; // Pi tolerates incomplete lines after an interruption.
    }
  }).join('\n');
  if (before === after) return;
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(tmp, after, { mode: 0o600, flag: 'wx', flush: true });
    check(readFileSync(file, 'utf8') === before, '会话正在被修改，请重新打开');
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}

class Journal {
  readonly runs = new Map<string, Run>();
  readonly actions = new Map<string, Action>();
  readonly messages: HistoryMessage[] = [];
  constructor(readonly manager: SessionManager) {
    for (const entry of manager.getEntries()) {
      if (entry.type === 'custom' && entry.customType === eventType) this.apply(entry.data as Event);
    }
  }
  private apply(event: Event) {
    if (event.kind === 'run') this.runs.set(event.run.id, event.run);
    else if (event.kind === 'action')
      this.actions.set(event.action.runId + ':' + event.action.callId, event.action);
    else this.messages.push(event.message);
  }
  save(event: Event) {
    this.manager.appendCustomEntry(eventType, event);
    this.apply(event);
  }
  // UI events are not fed to the LLM. Pi appends its own native messages.
  display(input: NewMessage) {
    const message = {
      ...input,
      ...(input.data !== undefined && { data: cleanEvidence(input.data) }),
      conversationId: this.manager.getSessionId(),
      id: randomUUID(),
      createdAt: Date.now(),
      seq: this.messages.length + 1,
    };
    this.save({ kind: 'message', message });
    return message;
  }
  run(run: Run) {
    this.save({ kind: 'run', run });
    return run;
  }
  action(action: Action) {
    this.save({ kind: 'action', action });
    return action;
  }
  recover() {
    for (const run of this.runs.values()) {
      if (!live(run)) continue;
      const unknown: string[] = [];
      for (let a of this.actions.values()) {
        if (a.runId !== run.id) continue;
        if (a.status === 'dispatched' || a.status === 'reserved')
          a = this.action({
            ...a,
            status: a.status === 'dispatched' ? 'unknown' : 'rejected',
            updatedAt: Date.now(),
          });
        if ((sent(a) || a.status === 'unknown') && unresolved(a))
          unknown.push(a.tool + ' (' + a.callId + ')');
      }
      const detail = unknown.length
        ? '操作已发出，结果待核对，请勿重复提交。' + unknown.join('、')
        : '本轮已中断，可以在对话中继续';
      this.run({ ...run, status: unknown.length ? 'uncertain' : 'paused', detail, updatedAt: Date.now() });
      this.manager.appendCustomMessageEntry('interrupted', detail, false);
    }
  }
}

// One Native Messaging connection per profile. Checks and appends are synchronous:
// a second browser request cannot interleave between claiming and recording a dispatch.
export class PiHistory {
  private journals = new Map<string, Journal>();
  private owners = new Map<string, string>();
  readonly dir: string;
  constructor(root: string, profile: string) {
    check(uuid.test(profile), '无效的浏览器配置编号');
    this.dir = path.join(root, 'sessions', profile);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
  }
  private open(id: string) {
    check(uuid.test(id), '无效的对话编号');
    let journal = this.journals.get(id);
    if (!journal) {
      const file = path.join(this.dir, id + '.jsonl');
      check(lstatSync(file, { throwIfNoEntry: false })?.isFile(), '对话不存在');
      const manager = SessionManager.open(file, this.dir);
      check(manager.getSessionId() === id, '对话文件编号不一致');
      cleanArchive(file, manager);
      journal = new Journal(manager);
      journal.recover();
      for (const run of journal.runs.values()) this.owners.set(run.id, id);
      this.journals.set(id, journal);
      // Inactive conversations can be reconstructed from Pi at any time.
      for (const [key, old] of this.journals) {
        if (this.journals.size <= 8) break;
        if (key !== id && ![...old.runs.values()].some(live)) this.journals.delete(key);
      }
    }
    return journal;
  }
  private owner(runId: string) {
    const id = this.owners.get(runId);
    check(id, '运行记录不存在');
    return this.open(id);
  }
  manager(runId: string) {
    return this.owner(runId).manager;
  }
  createConversation(title = '新对话'): Conversation {
    const header = SessionManager.inMemory(path.parse(this.dir).root).getHeader()!;
    // Create the header immediately so an empty conversation also survives restart.
    writeFileSync(path.join(this.dir, header.id + '.jsonl'), JSON.stringify(header) + '\n', {
      mode: 0o600,
      flag: 'wx',
    });
    this.open(header.id).manager.appendSessionInfo(title);
    const now = Date.parse(header.timestamp);
    return { id: header.id, title, createdAt: now, updatedAt: now };
  }
  async listConversations(): Promise<Conversation[]> {
    const sessions = await SessionManager.list(path.parse(this.dir).root, this.dir);
    return sessions
      .filter((s) => uuid.test(s.id) && path.basename(s.path) === s.id + '.jsonl')
      .map((s) => ({ id: s.id, title: s.name || '新对话', createdAt: +s.created, updatedAt: +s.modified }))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }
  listMessages(id: string) {
    return this.open(id).messages;
  }
  listRuns(id: string) {
    return [...this.open(id).runs.values()];
  }
  listActions(runId: string) {
    return [...this.owner(runId).actions.values()].filter((a) => a.runId === runId);
  }
  getRun(runId: string) {
    return this.owner(runId).runs.get(runId)!;
  }
  startRun(conversationId: string, input: string) {
    const j = this.open(conversationId);
    check(![...j.runs.values()].some(live), '当前对话仍在运行');
    if (!j.messages.length && j.manager.getSessionName() === '新对话')
      j.manager.appendSessionInfo(input.slice(0, 40));
    const now = Date.now();
    const run = j.run({
      id: randomUUID(),
      conversationId,
      input,
      status: 'running',
      createdAt: now,
      updatedAt: now,
    });
    this.owners.set(run.id, conversationId);
    j.display({ role: 'user', runId: run.id, text: input });
    return run;
  }
  updateRun(
    id: string,
    patch: Partial<Pick<Run, 'status' | 'detail' | 'siteKey' | 'tabId'>>,
    expected?: RunStatus,
  ) {
    const run = this.getRun(id);
    check(live(run) && (!expected || expected === run.status), '运行状态已变化');
    if (patch.siteKey !== undefined)
      check(
        digest.test(patch.siteKey) && (!run.siteKey || run.siteKey === patch.siteKey),
        '网页授权范围已变化',
      );
    if (patch.tabId !== undefined) {
      check(Number.isSafeInteger(patch.tabId) && patch.tabId >= 0, '无效的标签页');
      for (const j of this.journals.values())
        for (const r of j.runs.values())
          check(r.id === id || !live(r) || r.tabId !== patch.tabId, '该标签页正在运行其他操作');
    }
    const j = this.owner(id);
    const next = j.run({ ...run, ...patch, updatedAt: Date.now() });
    if (!live(next) && next.detail) j.manager.appendCustomMessageEntry('status', next.detail, false);
    return next;
  }
  appendMessage(id: string, message: NewMessage) {
    check(
      message.runId &&
        this.getRun(message.runId).conversationId === id &&
        live(this.getRun(message.runId)),
      '当前对话已变化，请重新发送',
    );
    return this.open(id).display(message);
  }
  finishWithReply(id: string, text: string, patch: Pick<Run, 'status' | 'detail'>, data?: unknown) {
    const j = this.owner(id);
    check(live(this.getRun(id)), '本轮未运行');
    if (patch.status === 'paused' || patch.detail?.endsWith('执行已暂停'))
      j.manager.appendCustomMessageEntry('partial', text, false);
    const reply = j.display({ role: 'assistant', runId: id, text, data });
    this.updateRun(id, patch);
    return reply;
  }
  readHistory(id: string, ids: string[], radius = 0) {
    const messages = this.listMessages(id);
    const selected = new Set(ids.slice(0, 10));
    const indices = messages.filter((m) => selected.has(m.id)).map((m) => m.seq);
    return messages.filter((m) => indices.some((i) => Math.abs(m.seq - i) <= Math.min(3, radius)));
  }
  searchHistory(id: string, query: string, limit = 8) {
    const terms = query.toLowerCase().trim().split(/\s+/);
    return this.listMessages(id)
      .slice()
      .reverse()
      .flatMap(({ id, seq, text, data, createdAt, role }) => {
        const value = text + (data ? ' ' + JSON.stringify(data) : '');
        const lower = value.toLowerCase();
        if (!terms.every((term) => lower.includes(term))) return [];
        const offset = lower.indexOf(terms[0]);
        return [{ id, seq, createdAt, role, snippet: value.slice(Math.max(0, offset - 100), offset + 180) }];
      })
      .slice(0, limit);
  }
  reserveAction(
    runId: string,
    callId: string,
    tool: string,
    args: { fingerprint: string },
    sequence?: number,
  ) {
    const j = this.owner(runId);
    const existing = j.actions.get(runId + ':' + callId);
    if (existing) {
      check(
        existing.tool === tool && (existing.args as typeof args).fingerprint === args.fingerprint,
        '重复调用编号的工具或参数不一致',
      );
      return { fresh: false, action: existing };
    }
    check(this.getRun(runId).status === 'running' && digest.test(args.fingerprint), '本轮未运行或参数无效');
    const now = Date.now();
    return {
      fresh: true,
      action: j.action({
        runId,
        callId,
        tool,
        args,
        sequence,
        status: 'reserved',
        createdAt: now,
        updatedAt: now,
      }),
    };
  }
  hasPriorSubmission(id: string, key: string) {
    return [...this.owner(id).actions.values()].some(
      (a) => a.runId !== id && a.submissionKey === key && sent(a),
    );
  }
  beginDispatched(id: string, callId: string, submissionKey?: string, repeat = false) {
    const j = this.owner(id);
    const run = this.getRun(id);
    const a = j.actions.get(id + ':' + callId);
    if (run.status !== 'running' || a?.status !== 'reserved') return false;
    for (const journal of this.journals.values())
      for (const item of journal.actions.values()) {
        if (
          item.status === 'dispatched' &&
          (item.runId === id ||
            (run.tabId !== undefined && journal.runs.get(item.runId)?.tabId === run.tabId))
        )
          return false;
      }
    if (submissionKey) {
      check(digest.test(submissionKey), '提交指纹无效');
      for (const item of j.actions.values()) {
        if (item.runId === id && item.status === 'unknown' && unresolved(item)) return false;
        if (
          sent(item) &&
          item.submissionKey === submissionKey &&
          (item.runId === id || item.status === 'dispatched' || !repeat)
        )
          return false;
      }
    }
    j.action({ ...a, status: 'dispatched', submissionKey, siteKey: run.siteKey, updatedAt: Date.now() });
    return true;
  }
  markAction(id: string, callId: string, status: ActionStatus, result?: unknown) {
    const j = this.owner(id);
    const a = j.actions.get(id + ':' + callId);
    check(a, '动作不存在');
    if (a.status === status) return a;
    const allowed: Partial<Record<ActionStatus, ActionStatus[]>> = {
      reserved: ['rejected', 'failed'],
      dispatched: ['unknown', 'succeeded', 'failed', 'rejected'],
      unknown: ['succeeded', 'failed'],
    };
    check(allowed[a.status]?.includes(status), '动作状态已变化');
    // UI diagnostics must not carry live DOM references or screenshot payloads.
    const safe =
      result &&
      JSON.parse(
        JSON.stringify(result, (key, value) =>
          /^(ref|targetRef|snapshot|imageBase64|screenshot|apiKey|password|cookie|authorization)$/i.test(
            key,
          ) ||
          (typeof value === 'string' && value.startsWith('data:image/'))
            ? undefined
            : value,
        ),
      );
    return j.action({ ...a, status, result: cleanEvidence(safe), updatedAt: Date.now() });
  }
  recentSubmissions(id: string, limit = 5) {
    return [...this.open(id).actions.values()]
      .filter(sent)
      .reverse()
      .slice(0, limit)
      .map((a) => ({
        ...a,
        args: {},
        result: { summary: (a.result as { summary?: string })?.summary },
      }));
  }
  recordAssessment(id: string, source: string, callId: string, assessment: Assessment) {
    const j = this.open(id);
    const run = j.runs.get(assessment.runId);
    const a = j.actions.get(source + ':' + callId);
    const observation = j.actions.get(assessment.runId + ':' + assessment.observedBy);
    check(run?.status === 'running' && j.runs.has(source), '核验须在同一对话的当前运行中完成');
    check(a && sent(a), '未找到已派发的提交');
    check(!a.siteKey || a.siteKey === run.siteKey, '需要在原网站核对操作');
    check(
      observation?.status === 'succeeded' && observation.updatedAt >= a.createdAt,
      '请使用本轮提交后成功的网页观察核验',
    );
    j.action({ ...a, assessment });
  }
  // The current run selects the profile, conversation and bound origin. Only
  // the signed-off action and its own browser receipt can attest to a URL.
  // Use the journal rather than Pi's compacted prompt or generated summaries.
  hasObservedUrl(id: string, raw: string): boolean {
    const journal = this.owner(id);
    const run = journal.runs.get(id);
    if (run?.status !== 'running' || !run.siteKey || run.tabId === undefined) return false;
    const url = typeof raw === 'string' && URL.parse(raw);
    if (!url || !/^https?:$/.test(url.protocol) || url.href !== raw || url.hash || isSensitiveUrl(url))
      return false;
    if (createHash('sha256').update(url.origin).digest('hex') !== run.siteKey) return false;

    for (const entry of journal.manager.getEntries().reverse()) {
      if (entry.type !== 'message' || entry.message.role !== 'toolResult') continue;
      const message = entry.message;
      const source = (message.details as { runId?: string } | undefined)?.runId;
      if (!source || source === id || message.isError || !/^(dom|cdp|pw)_/.test(message.toolName)) continue;
      const action = journal.actions.get(source + ':' + message.toolCallId);
      if (
        action?.status !== 'succeeded' ||
        action.siteKey !== run.siteKey ||
        action.tool !== message.toolName ||
        !(action.result as { observationId?: number } | undefined)?.observationId
      ) continue;
      const page = recordedPage(message);
      if (!page || URL.parse(page.url)?.origin !== url.origin) continue;
      if (page.url === raw || page.controls?.some(control => control?.href === raw) ||
          page.links?.some(link => Array.isArray(link) && link[1] === raw))
        return true;
    }
    return false;
  }
  observation(id: string, callId: string) {
    const entry = this.owner(id)
      .manager.getEntries()
      .reverse()
      .find(
        (e) =>
          e.type === 'message' &&
          e.message.role === 'toolResult' &&
          e.message.toolCallId === callId &&
          (e.message.details as { runId?: string } | undefined)?.runId === id,
      );
    if (entry?.type === 'message') return recordedPage(entry.message);
  }
}

function recordedPage(message: Message) {
  if (message.role !== 'toolResult') return;
  const part = message.content[0];
  if (part?.type !== 'text') return;
  try {
    const result = JSON.parse(part.text);
    const page = result.page ?? result.historicalPage; // v0.6.2 and earlier
    if (typeof page?.url !== 'string') return;
    if (page.controls !== undefined && !Array.isArray(page.controls)) return;
    if (page.links !== undefined && !Array.isArray(page.links)) return;
    return page as { url: string; links?: string[][]; controls?: { href?: string }[]; text: string };
  } catch {
    // Missing and malformed tool receipts cannot establish a link's source.
  }
}
