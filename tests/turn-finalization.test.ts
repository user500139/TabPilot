import { afterEach, expect, it, vi } from 'vitest';
import { PiTurn } from '../extension/agent/turn';
import { BrowserSession } from '../extension/agent/browser-session';
import { historyStore as db } from '../extension/history';
import { native, respondWith } from './pi-harness';

afterEach(() => vi.restoreAllMocks());

async function start() {
  const conversation = await db.createConversation();
  const record = await db.startRun(conversation.id, '简单对话');
  respondWith(async () => ({ text: '完成' }));
  const note = vi.fn();
  const release = vi.spyOn(BrowserSession.prototype, 'release');
  const turn = new PiTurn(record, undefined, native, note);
  return { conversation, record, turn, note, release };
}

it('settles exactly once if stop races the acknowledgement of a completed answer', async () => {
  const { turn, record, conversation, note, release } = await start();
  const written = Promise.withResolvers<void>();
  const ack = Promise.withResolvers<void>();
  const finish = db.finishWithReply.bind(db);
  vi.spyOn(db, 'finishWithReply').mockImplementationOnce(async (...args) => {
    const reply = await finish(...args);
    written.resolve();
    await ack.promise;
    return reply;
  });
  const drive = turn.drive();
  await written.promise;
  const stop = turn.stop();
  ack.resolve();
  await Promise.all([stop, drive]);
  expect((await db.getRun(record.id)).status).toBe('completed');
  expect((await db.listMessages(conversation.id)).map(m => m.text)).toEqual(['简单对话', '完成']);
  expect(release).toHaveBeenCalledExactlyOnceWith(true);
  expect(note.mock.calls.filter(([event]) => event.type === 'finished')).toHaveLength(1);
});

it('delivers a persistence error to the panel even when no drive request is waiting', async () => {
  const { turn, note, release } = await start();
  vi.spyOn(db, 'updateRun').mockRejectedValueOnce(new Error('记录写入中断'));
  await turn.stop();
  expect(note).toHaveBeenCalledExactlyOnceWith({
    type: 'finished', error: expect.stringContaining('记录写入中断'),
  });
  expect(release).toHaveBeenCalledOnce();
});
