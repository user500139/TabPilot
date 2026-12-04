import { afterEach, expect, it, vi } from 'vitest';
import { NativeClient } from '../extension/native';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('allows 187 seconds for model turns and summaries and preserves the 47-second RPC default', async () => {
  vi.useFakeTimers();
  const port = {
    onMessage: { addListener: vi.fn() },
    onDisconnect: { addListener: vi.fn() },
    postMessage: vi.fn(),
  };
  vi.stubGlobal('chrome', { runtime: { connectNative: () => port } });
  const client = new NativeClient();
  const turn = client.request('model.turn');
  const summary = client.request('model.summarize');
  const config = client.request('config.status');
  const configTimeout = expect(config).rejects.toThrow('本机请求超时：config.status');
  const summaryTimeout = expect(summary).rejects.toThrow('本机请求超时：model.summarize');
  vi.advanceTimersByTime(47_000);
  await configTimeout;
  expect(vi.getTimerCount()).toBe(2);

  vi.advanceTimersByTime(138_000);
  const reply = port.onMessage.addListener.mock.calls[0]![0];
  reply({ id: port.postMessage.mock.calls[0]![0].id, ok: true, result: 'completed' });
  await expect(turn).resolves.toBe('completed');
  expect(vi.getTimerCount()).toBe(1);
  vi.advanceTimersByTime(1_999);
  expect(vi.getTimerCount()).toBe(1);
  vi.advanceTimersByTime(1);
  await summaryTimeout;
  expect(vi.getTimerCount()).toBe(0);
});
