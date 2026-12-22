import type { AgentMessage as Message } from '@earendil-works/pi-agent-core';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync, lstatSync } from 'node:fs';
import path from 'node:path';
import type {
  Run,
  Assessment,
  RunStatus,
  ActionStatus,
  Conversation,
  NewMessage,
} from './history-types.js';
import { Journal, check, live, sent, unresolved } from './journal.js';
import { publicRoute } from './shared/mask.js';
import { isSensitiveUrl } from './redaction.js';

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const digest = /^[a-f0-9]{64}$/;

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
      journal = new Journal(manager);
      for (const run of journal.runs.values()) this.owners.set(run.id, id);
      this.journals.set(id, journal);
      // Inactive conversations can be reconstructed from Pi at any time.
      for (const [key, old] of this.journals) {
        if (this.journals.size <= 8) break;
        if (key !== id && old.evictable) this.journals.delete(key);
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
    return [...this.owner(runId).actions].filter((a) => a.runId === runId);
  }
  getRun(runId: string) {
    return this.owner(runId).runs.get(runId)!;
  }
  startRun(conversationId: string, input: string) {
    const j = this.open(conversationId);
    check(!j.hasLiveRun, '当前对话仍在运行');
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
    return j.run({ ...run, ...patch, updatedAt: Date.now() });
  }
  appendMessage(id: string, message: NewMessage) {
    const run = this.getRun(message.runId);
    check(run.conversationId === id && live(run), '当前对话已变化，请重新发送');
    return this.owner(run.id).display(message);
  }
  finishWithReply(id: string, text: string, patch: Pick<Run, 'status' | 'detail'>, data?: unknown) {
    const j = this.owner(id);
    check(live(this.getRun(id)), '本轮未运行');
    // Pi already retains the assistant's report_partial_result arguments.
    // A custom message would repeat that answer as user input on the next turn.
    const reply = j.display({ role: 'assistant', runId: id, text, data });
    this.updateRun(id, patch);
    return reply;
  }
  readHistory(id: string, ids: string[], radius = 0) {
    check(Array.isArray(ids) && ids.length > 0 && ids.length <= 10 &&
      ids.every(item => typeof item === 'string' && item.trim()), '请指定 1 至 10 个消息编号');
    const messages = this.listMessages(id);
    const selected = new Set(ids);
    const indices = messages.filter((m) => selected.has(m.id)).map((m) => m.seq);
    return messages.filter((m) => indices.some((i) => Math.abs(m.seq - i) <= Math.min(3, radius)));
  }
  searchHistory(id: string, query: string, limit = 8, offset?: number) {
    check(Number.isSafeInteger(limit) && limit > 0 && (offset === undefined ||
      Number.isSafeInteger(offset) && offset >= 0), '搜索范围无效');
    const terms = query.toLowerCase().trim().split(/\s+/);
    const hits = this.listMessages(id)
      .slice()
      .reverse()
      .flatMap(({ id, seq, text, data, createdAt, role }) => {
        const value = text + (data ? ' ' + JSON.stringify(data) : '');
        const lower = value.toLowerCase();
        if (!terms.every((term) => lower.includes(term))) return [];
        const pos = lower.indexOf(terms[0]);
        return [{ id, seq, createdAt, role, snippet: value.slice(Math.max(0, pos - 100), pos + 180) }];
      });
    if (offset === undefined) return hits.slice(0, limit);
    const matches = hits.slice(offset, offset + limit);
    const end = offset + matches.length;
    return { matches, total: hits.length, offset, nextOffset: end < hits.length ? end : null };
  }
  reserveAction(
    runId: string,
    callId: string,
    tool: string,
    args: { fingerprint: string },
    sequence?: number,
  ) {
    const j = this.owner(runId);
    const existing = j.findAction(runId, callId);
    if (existing) {
      check(
        existing.tool === tool && (existing.args as typeof args).fingerprint === args.fingerprint,
        '重复调用编号的工具或参数不一致',
      );
      // Reuse the original Pi receipt, including the error flag. The action
      // journal stores only diagnostics and cannot reconstruct a page.
      const message = this.receipt(runId, callId);
      const result = { fresh: false, action: existing };
      if (message?.role !== 'toolResult' || message.toolName !== tool || message.content[0]?.type !== 'text')
        return result;
      const image = message.content.find(part => part.type === 'image');
      return { ...result, replay: {
        text: message.content[0].text, error: message.isError,
        ...(image && { image: 'data:' + image.mimeType + ';base64,' + image.data }),
      } };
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
    return [...this.owner(id).actions].some(
      (a) => a.runId !== id && a.submissionKey === key && sent(a),
    );
  }
  beginDispatched(id: string, callId: string, submissionKey?: string, repeat = false) {
    const j = this.owner(id);
    const run = this.getRun(id);
    const a = j.findAction(id, callId);
    if (run.status !== 'running' || a?.status !== 'reserved') return false;
    for (const journal of this.journals.values()) {
      if (journal.blocksDispatch(run)) return false;
    }
    if (submissionKey) {
      check(digest.test(submissionKey), '提交指纹无效');
      for (const item of j.actions) {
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
    return this.owner(id).markAction(id, callId, status, result);
  }
  recentSubmissions(id: string, limit = 5) {
    return [...this.open(id).actions]
      .filter(sent)
      .reverse()
      .slice(0, limit)
      .map((a) => ({
        ...a,
        args: {},
        result: { summary: (a.result as { summary?: string })?.summary,
          browserStatus: (a.result as { browserStatus?: string })?.browserStatus },
      }));
  }
  recordAssessment(id: string, source: string, callId: string, assessment: Assessment) {
    const j = this.open(id);
    const run = j.runs.get(assessment.runId);
    const a = j.findAction(source, callId);
    const observation = j.findAction(assessment.runId, assessment.observedBy);
    check(run?.status === 'running' && j.runs.has(source), '核验须在同一对话的当前运行中完成');
    check(a && sent(a), '未找到已派发的提交');
    if (assessment.outcome === 'confirmed' && (a.tool === 'cdp_download' || a.tool === 'cdp_dialog')) {
      let status = (a.result as { browserStatus?: string } | undefined)?.browserStatus;
      // Older journals only kept the native status in the original receipt.
      if (!status) {
        const saved = this.receipt(source, callId);
        const part = saved?.role === 'toolResult' && saved.content[0];
        if (part && part.type === 'text') {
          try { status = JSON.parse(part.text)?.data?.action?.status; } catch { /* legacy text */ }
        }
      }
      // A subsequent observation cannot change the outcome of that native event.
      check(status !== 'canceled' && status !== 'mismatch',
        '该次下载已取消或弹窗与预期不符，不能登记成功。请单独核对其他操作的结果。');
    }
    check(!a.siteKey || a.siteKey === run.siteKey, '需要在原网站核对操作');
    const observationId = (observation?.result as { observationId?: number })?.observationId;
    // Turn numbers are optional in older receipts. Reservation order also
    // distinguishes reads before a write in the same millisecond.
    const timeline = source === run.id ? this.listActions(run.id) : undefined;
    check(
      observation?.status === 'succeeded' && /^(dom|cdp|pw)_/.test(observation.tool) &&
        observation.siteKey === run.siteKey && observation.updatedAt >= a.createdAt &&
        (!timeline || timeline.indexOf(observation) >= timeline.indexOf(a)) &&
        ((Number.isSafeInteger(observationId) && Number(observationId) > 0) ||
          ['cdp_screenshot', 'cdp_inspect_control', 'cdp_crop'].includes(observation.tool)),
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
    if (!url || !/^https?:$/.test(url.protocol) || url.href !== raw || (url.hash && !publicRoute(url.hash)) || isSensitiveUrl(url))
      return false;
    if (createHash('sha256').update(url.origin).digest('hex') !== run.siteKey) return false;

    for (const entry of journal.manager.getEntries().reverse()) {
      if (entry.type !== 'message' || entry.message.role !== 'toolResult') continue;
      const message = entry.message;
      const source = (message.details as { runId?: string } | undefined)?.runId;
      if (!source || message.isError || !/^(dom|cdp|pw)_/.test(message.toolName)) continue;
      const action = journal.findAction(source, message.toolCallId);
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
    const receipt = this.receipt(id, callId);
    if (receipt) return recordedPage(receipt);
  }

  // A batch is evidence, not a page snapshot or authority for a later URL.
  reading(id: string, callId: string) {
    const action = this.owner(id).findAction(id, callId);
    if (action?.status !== 'succeeded' || !['dom_scan','dom_read','dom_find'].includes(action.tool)) return;
    const receipt = this.receipt(id, callId);
    if (receipt?.role !== 'toolResult' || receipt.toolName !== action.tool || receipt.isError) return;
    const part = receipt.content[0];
    if (part?.type !== 'text') return;
    try {
      return JSON.parse(part.text)?.data;
    } catch {
      return;
    }
  }

  private receipt(id: string, callId: string) {
    const entry = this.owner(id)
      .manager.getEntries()
      .find(
        (e) =>
          e.type === 'message' &&
          e.message.role === 'toolResult' &&
          e.message.toolCallId === callId &&
          (e.message.details as { runId?: string } | undefined)?.runId === id,
      );
    if (entry?.type === 'message') return entry.message;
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
