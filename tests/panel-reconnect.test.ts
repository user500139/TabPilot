import { afterEach, expect, it, vi } from 'vitest';
import { PanelClient } from '../extension/entrypoints/sidepanel/client';

afterEach(() => vi.unstubAllGlobals());

it('reconnects an idle side panel to its window without replaying an interrupted task', async () => {
  const ports: ReturnType<typeof makePort>[] = [];
  function makePort() {
    let receive: (reply: object) => void;
    let disconnect: () => void;
    return {
      onMessage: { addListener: (cb: typeof receive) => { receive = cb; } },
      onDisconnect: { addListener: (cb: typeof disconnect) => { disconnect = cb; } },
      drop: () => disconnect(),
      postMessage: vi.fn(({ id, method }) => {
        if (method !== 'start') queueMicrotask(() => receive({ id, value: method }));
      }),
    };
  }
  vi.stubGlobal('chrome', { runtime: { connect: () => {
    const port = makePort();
    ports.push(port);
    return port;
  } } });
  const client = new PanelClient();
  client.windowId = 9;
  await expect(client.call('target')).resolves.toBe('target');
  ports[0]!.drop();
  const start = client.call('start');
  const interrupted = expect(start).rejects.toThrow('中断');
  await vi.waitFor(() => expect(ports[1]?.postMessage).toHaveBeenCalledTimes(2));
  ports[1]!.drop();
  await interrupted;
  await expect(client.call('target')).resolves.toBe('target');
  expect(ports.map(p => p.postMessage.mock.calls.map(([msg]) => msg.method))).toEqual([
    ['hello', 'target'], ['hello', 'start'], ['hello', 'target'],
  ]);
  expect(ports[1]!.postMessage.mock.calls[0]![0]).toMatchObject({ params: { windowId: 9 } });
});
