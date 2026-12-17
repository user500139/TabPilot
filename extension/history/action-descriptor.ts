export function canonicalJson(input: unknown) {
  return JSON.stringify(input, (_key, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : value,
  );
}

export async function actionDescriptor(args: unknown): Promise<Record<string, string | number>> {
  const source = args && typeof args === 'object' ? (args as Record<string, unknown>) : {};
  const canonical = canonicalJson(args);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical ?? 'null'));
  const fingerprint = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  const descriptor: Record<string, string | number> = { fingerprint };
  if (
    typeof source.key === 'string' &&
    /^(Arrow(Up|Down|Left|Right)|Home|End|Enter|Escape|Backspace|Space)$/.test(source.key)
  )
    descriptor.key = source.key;
  for (const key of ['x', 'y', 'endX', 'endY', 'delta']) {
    const coordinate = source[key];
    if (typeof coordinate === 'number' && Number.isFinite(coordinate)) descriptor[key] = coordinate;
  }
  return descriptor;
}
