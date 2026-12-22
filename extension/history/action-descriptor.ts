import { keyCodes } from '../browser/tools';

export async function fingerprint(material: string) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(material));
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function canonicalJson(input: unknown) {
  return JSON.stringify(input, (_key, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : value,
  );
}

export async function actionDescriptor(args: unknown): Promise<Record<string, string | number>> {
  const source = args && typeof args === 'object' ? (args as Record<string, unknown>) : {};
  const descriptor: Record<string, string | number> = {
    fingerprint: await fingerprint(canonicalJson(args) ?? 'null'),
  };
  if (typeof source.key === 'string' && (Object.hasOwn(keyCodes, source.key) ||
      (Array.isArray(source.modifiers) && /^[ABIUYZ]$/.test(source.key)))) descriptor.key = source.key;
  if (source.axis === 'x' || source.axis === 'y') descriptor.axis = source.axis;
  if (['back','forward','reload','return'].includes(String(source.direction))) descriptor.direction = String(source.direction);
  if (Array.isArray(source.modifiers) && source.modifiers.every(m => ['Meta','Alt','Shift','Control'].includes(m)))
    descriptor.modifiers = source.modifiers.join('+');
  for (const key of ['x', 'y', 'endX', 'endY', 'delta', 'deltaX', 'deltaY', 'offset', 'start', 'end', 'top', 'overlap']) {
    const coordinate = source[key];
    if (typeof coordinate === 'number' && Number.isFinite(coordinate)) descriptor[key] = coordinate;
  }
  return descriptor;
}
