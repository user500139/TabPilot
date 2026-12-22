import { expect, it, vi } from 'vitest';
import { ActiveTurn } from '../extension/entrypoints/sidepanel/active-turn';

function panel() {
  const decision = Promise.withResolvers<{ done: boolean }>();
  const client = {
    call: vi.fn(async (method: string) => method === 'confirm' ? decision.promise : undefined),
  };
  const render = vi.fn(), error = vi.fn(), refresh = vi.fn();
  const turn = new ActiveTurn(client, render, error, refresh);
  turn.start('first');
  turn.receive({ type: 'confirmation', runId: 'first', callId: 'call', preview: '发送预览' });
  return { turn, client, render, error, refresh, decision };
}

it('closes an idle confirmation as soon as its tab is invalidated, even without a transcript reload', async () => {
  const { turn, client, render, refresh } = panel();
  turn.receive({ type: 'finished', runId: 'first' });
  await turn.confirm(true);
  expect(render).toHaveBeenLastCalledWith();
  expect(refresh).toHaveBeenCalledOnce();
  expect(client.call).toHaveBeenCalledExactlyOnceWith('drive', { runId: 'first' });
});

it('keeps the next turn isolated from a previous decision, confirmation card and terminal event', async () => {
  const { turn, client, render, error, decision } = panel();
  const approving = turn.confirm(true);
  turn.receive({ type: 'finished', runId: 'first' });
  turn.start('second');
  turn.receive({ type: 'confirmation', runId: 'first', callId: 'old', preview: '过时的预览' });
  turn.receive({ type: 'finished', runId: 'first' });
  decision.resolve({ done: false });
  await approving;
  expect(error).toHaveBeenCalledExactlyOnceWith('');
  expect(turn.id).toBe('second');
  expect(render).toHaveBeenLastCalledWith({ id: 'second', progress: '正在处理消息' });
  expect(client.call.mock.calls.map(([method]) => method)).toEqual(['drive', 'confirm', 'drive']);
});

it('never resumes a stopped driver when a confirmation resolves late', async () => {
  const { turn, client, decision } = panel();
  const approving = turn.confirm(true);
  await turn.confirm(true);
  await turn.stop();
  decision.resolve({ done: false });
  await approving;
  expect(client.call.mock.calls.map(([method]) => method)).toEqual(['drive', 'confirm', 'stop']);
});

it('reports disconnect once and ignores a later rejection for the same confirmation', async () => {
  const { turn, error, decision } = panel();
  const approving = turn.confirm(false);
  turn.receive({ type: 'disconnect', detail: '连接中断' });
  decision.reject(new Error('迟到的错误'));
  await approving;
  expect(error.mock.calls).toEqual([[''], ['连接中断']]);
  expect(turn.id).toBeUndefined();
});

it('reports a finalization failure before discarding the active turn', async () => {
  const { turn, error, decision } = panel();
  const approving = turn.confirm(true);
  turn.receive({ type: 'finished', runId: 'first', error: '写入中断' });
  decision.reject(new Error('迟到的错误'));
  await approving;
  expect(error.mock.calls).toEqual([[''], ['写入中断']]);
  expect(turn.id).toBeUndefined();
});

it('only attaches files selected in a matching upload confirmation', async () => {
  const { turn, client, error, decision } = panel();
  turn.receive({type:'confirmation', runId:'first', callId:'upload', preview:'选择文件', upload:true});
  await turn.confirm(true);
  expect(error).toHaveBeenLastCalledWith('请先选择要上传的文件');
  expect(client.call).toHaveBeenCalledTimes(1);
  decision.resolve({done:true});
  await turn.confirm(true, [new File(['content'],'example.txt',{type:'text/plain'})] as unknown as FileList);
  expect(client.call).toHaveBeenLastCalledWith('confirm', {
    runId:'first', callId:'upload', approved:true,
    files:[{name:'example.txt',type:'text/plain',data:btoa('content')}],
  });
});
