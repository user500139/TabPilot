import { native, respondWith } from './pi-harness';
import { afterEach, expect, it, vi } from 'vitest';
import { PiTurn } from '../extension/agent/turn';
import { connectPlaywright, releaseBrowser, type Binding } from '../extension/browser';
import { historyStore as db } from '../extension/history';
import type { NativeClient } from '../extension/native';

afterEach(() => vi.unstubAllGlobals());

it('stops between batch fields on a new user instruction without replaying a partial write', async () => {
  const binding: Binding = { tabId: 223, origin: 'https://fixture.invalid', marker: crypto.randomUUID(), documentId: 'doc' };
  const fields = [1, 2, 3].map(i => ({ ref: 'r-example00' + i, value: '草稿' + i }));
  const page = { text: '草稿', url: binding.origin, controls: fields.map(({ ref }) =>
    ({ ref, role: 'text', label: '名称', value: '', disabled: false })) };
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const writes: string[] = [];
  vi.stubGlobal('chrome', { scripting: {
    async executeScript({ args: [op, , action] }: { args: [string, string, { field: { ref: string } }] }) {
      if (op === 'execute') {
        writes.push(action.field.ref);
        entered.resolve();
        await resume.promise;
      }
      const data = op === 'observe' ? page : op === 'execute' ? { dispatched: true, verified: true } : { confirmation: null };
      return [{ frameId: 0, documentId: binding.documentId, result: { ok: true, data } }];
    },
  } });
  const run = await db.startRun((await db.createConversation()).id, '改三个字段');
  const model = respondWith(async () => ({
    name: 'dom_fill_batch', id: 'batch', args: { fields, waitForText: [] },
  }));
  const agent = new PiTurn(run, binding, model, () => {});
  const step = agent.step();
  try {
    await Promise.race([entered.promise, step]);
    expect(writes).toEqual([fields[0].ref]);
    expect(await agent.steer('不要改后两个字段')).toBe(true);
    resume.resolve();
    await step;
    expect(writes).toEqual([fields[0].ref]);
    expect(await db.listActions(run.id)).toMatchObject([{
      callId: 'batch', status: 'unknown', result: { code: 'edit_unverified' },
    }]);
    expect((await db.getRun(run.id))?.status).toBe('paused');
  } finally {
    resume.resolve();
    await step;
    await agent.stop();
  }
});

// Keep the real agent, browser adapter and journal. Pause the bridge immediately
// before or after the point where the click is handed to Playwright.
it.each(['read', 'click'] as const)('handles steering while pw.action(%s) is pending', async stage => {
  const binding: Binding = { tabId: 221, origin: 'https://fixture.invalid', marker: crypto.randomUUID(), documentId: 'doc' };
  const ref = 'r-example123';
  const page = { text: '草稿', url: binding.origin, controls: [{ ref, label: '发送', role: 'button' }] };
  vi.stubGlobal('chrome', {
    webNavigation: { onCreatedNavigationTarget: { addListener() {}, removeListener() {} } },
    scripting: {
      async executeScript({ args: [op] }: { args: unknown[] }) {
        const data = op === 'observe' ? page : op === 'prepare'
          ? { confirmation: '发送预览', submissionKeyMaterial: 'fixture' } : {};
        return [{ frameId: 0, documentId: binding.documentId, result: { ok: true, data } }];
      },
    },
  });
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const calls: string[] = [];
  const request = async (method: string, params: Record<string, unknown>) => {
    if (method.startsWith('pi.')) return native.request(method, params);
    if (method === 'pw.action') {
      calls.push(String(params.op));
      if (params.op === stage) {
        entered.resolve();
        await resume.promise;
      }
    }
    return { ready: true };
  };
  respondWith(async () => ({
    name: 'pw_click', id: 'send',
    args: { ref, externalEffect: true, confirmBeforeAction: false, waitForText: [] },
  }));
  const conversation = await db.createConversation();
  const record = await db.startRun(conversation.id, '请发送');
  const run = await db.updateRun(record.id, { tabId: binding.tabId });
  const agent = new PiTurn(run, binding, { request } as NativeClient, () => {});
  await connectPlaywright(binding, request);
  expect((await agent.step()).awaiting).toBe(true);
  const step = agent.confirm('send', true);
  try {
    await Promise.race([entered.promise, step]);
    expect(calls.at(-1)).toBe(stage);
    expect(await agent.steer('先别发送')).toBe(true);
    resume.resolve();
    await step;
    expect(calls).toEqual(stage === 'read' ? ['read'] : ['read', 'click']);
    expect(await db.listActions(run.id)).toMatchObject([{
      callId: 'send', status: stage === 'read' ? 'rejected' : 'succeeded',
    }]);
    expect(await db.recentSubmissions(conversation.id)).toHaveLength(stage === 'read' ? 0 : 1);
    expect((await db.listMessages(conversation.id)).map(m => m.text)).toEqual(['请发送', '先别发送']);
  } finally {
    resume.resolve();
    await step;
    await agent.stop();
    await releaseBrowser(binding, request);
  }
});
