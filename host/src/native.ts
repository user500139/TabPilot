import { Bridge, connectMcp } from './bridge.js';
import { saveConfig, status } from './config.js';
import { FrameReader, frame } from './framing.js';
import { publicError, summarize, turn } from './model.js';
import { HostError, record, string } from './validation.js';

const bridge: Bridge = new Bridge((target) =>
  connectMcp((url) => {
    if (!closed && target.requestId && pending.has(target.requestId) && bridge.isCurrent(target.marker)) {
      process.stdout.write(frame({ event: 'pw.authorize', ...target, url }));
    }
  }),
);
const pending = new Map<string, AbortController>();
let closed = false;

async function handle(message: unknown) {
  let id: string | null = null;
  let admitted = false;
  try {
    const request = record(message);
    id = string(request.id, 128, 'id');
    const params = record(request.params ?? {});
    if (pending.has(id)) throw new HostError('DUPLICATE_ID', '请求编号正在使用。');
    if (pending.size >= 24) throw new HostError('HOST_BUSY', '本机组件请求过多。');
    const abort = new AbortController();
    pending.set(id, abort);
    admitted = true;
    let result;
    switch (request.method) {
      case 'config.status':
        result = await status();
        break;
      case 'config.save':
        result = await saveConfig(params);
        break;
      case 'model.turn':
        result = await turn(params, abort.signal);
        break;
      case 'model.summarize':
        result = await summarize(params, abort.signal);
        break;
      case 'pw.status':
        result = await bridge.status(params);
        break;
      case 'pw.connect':
        result = await bridge.connect(params, id);
        break;
      case 'pw.action':
        result = await bridge.action(params);
        break;
      case 'pw.release':
        result = await bridge.release(params.marker);
        break;
      case 'model.cancel':
        pending.get(string(params.requestId, 128, 'requestId'))?.abort();
        result = { cancelled: true };
        break;
      default:
        throw new HostError('UNKNOWN_METHOD', '不支持的本机消息方法。');
    }
    if (!closed) process.stdout.write(frame({ id, ok: true, result }));
  } catch (error) {
    if (!closed) process.stdout.write(frame({ id, ok: false, error: publicError(error) }));
  } finally {
    if (id && admitted) pending.delete(id);
  }
}

function shutdown() {
  if (closed) return;
  closed = true;
  process.stdin.destroy();
  for (const pendingRequest of pending.values()) pendingRequest.abort();
  // Chrome owns this process. A disconnected port must not continue waiting or issuing actions.
  void bridge.release().catch(() => {});
}

const reader = new FrameReader();
process.stdin.on('data', (chunk: Buffer) => {
  try {
    reader.push(chunk, (msg) => {
      void handle(msg);
    });
  } catch {
    process.exitCode = 1;
    shutdown();
  }
});
process.stdin.on('end', shutdown);
process.stdin.on('error', shutdown);
process.stdout.on('error', shutdown);
process.on('SIGTERM', shutdown);
