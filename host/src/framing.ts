import { endianness } from 'node:os';
import { HostError } from './validation.js';

const littleEndian = endianness() === 'LE';
const maxInput = 16 * 1024 * 1024;
const maxOutput = 1024 * 1024;

// Allocate only after validating the length, then copy each chunk once (screenshots can be large).
export class FrameReader {
  private header = Buffer.alloc(4);
  private body?: Buffer;
  private offset = 0;

  push(chunk: Buffer, receive: (message: unknown) => void) {
    let at = 0;
    while (at < chunk.length) {
      const target = this.body || this.header;
      const bytes = Math.min(chunk.length - at, target.length - this.offset);
      chunk.copy(target, this.offset, at, at + bytes);
      at += bytes;
      this.offset += bytes;
      if (this.offset !== target.length) continue;
      this.offset = 0;
      if (this.body) {
        this.body = undefined;
        receive(JSON.parse(target.toString('utf8')));
      } else {
        const size = littleEndian ? target.readUInt32LE() : target.readUInt32BE();
        if (size === 0 || size > maxInput)
          throw new HostError('FRAME_SIZE', '本机消息过大，请缩小页面观察或截图。');
        this.body = Buffer.allocUnsafe(size);
      }
    }
  }
}

export function frame(value: unknown) {
  const bytes = Buffer.from(JSON.stringify(value), 'utf8');
  if (bytes.length > maxOutput)
    throw new HostError('FRAME_SIZE', '本机响应超过 Chrome 消息上限，请缩短本轮输出。');
  const packet = Buffer.allocUnsafe(4 + bytes.length);
  if (littleEndian) packet.writeUInt32LE(bytes.length);
  else packet.writeUInt32BE(bytes.length);
  bytes.copy(packet, 4);
  return packet;
}
