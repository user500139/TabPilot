export class HostError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new HostError('INVALID_PARAMS', '消息参数必须是对象。');
  }
  return value as Record<string, unknown>;
}

export function string(value: unknown, max: number, name: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new HostError('INVALID_PARAMS', name + ' 缺失或过长。');
  }
  return value;
}

export function publicError(error: unknown) {
  if (error instanceof HostError) return { code: error.code, message: error.message };
  return { code: 'HOST_ERROR', message: '本机组件未完成这次请求。' };
}
