import { displayMasked, field, hidden, hide, maskMirrors, placeholder, privateQueryKey, standalone } from './shared/mask.js';

// Decode tool output before matching fields so a JSON-escaped newline is a separator.
const key = new RegExp('^(?:' + field.source + ')$', 'i');
const labelled = new RegExp(
  '((?:' + field.source + String.raw`)["']?[ \t]*(?:[:：=]\s*|\r?\n[ \t]*))([^\r\n]+)`, 'gi',
);

export function isSensitiveUrl(url: URL): boolean {
  if (url.username || url.password) return true;
  for (const name of url.searchParams.keys()) {
    if (key.test(name) || privateQueryKey.test(name)) return true;
  }
  try {
    const decoded = decodeURIComponent(url.href);
    return decoded.includes(hidden) || decoded.search(standalone) >= 0 || decoded.search(labelled) >= 0;
  } catch {
    return true;
  }
}

// Only apply to tool data, never to the user's instructions or Pi's IDs.
export function cleanEvidence<T>(data: T): T {
  return sanitize(data, 'evidence') as T;
}

// Diagnostics cannot carry executable handles or screenshots. Collect the
// mirrors of sensitive fields before dropping them from this projection.
export function cleanActionResult(data: unknown) {
  return sanitize(data, 'diagnostic');
}

function sanitize(data: unknown, mode: 'evidence' | 'diagnostic'): unknown {
  if (data == null) return data;
  const mirrors = new Set<string>();
  const sensitive = (value: string) => value.trim().length > 0 && !placeholder.test(value.trim());
  function remember(value: string) {
    const trimmed = value.trim();
    if (trimmed.length >= 6 && !trimmed.includes(hidden) && sensitive(trimmed)) mirrors.add(trimmed);
  }
  // First collect values from the original fields. An earlier title or row
  // hint may repeat a value labelled further down, even across mask boundaries.
  const output = JSON.stringify(data, (name, value) => {
    if (key.test(name)) {
      if (typeof value === 'string') remember(value);
      return mode === 'diagnostic' ? undefined : value;
    }
    if (mode === 'diagnostic') {
      if (/^(ref|targetRef|snapshot|imageBase64|screenshot)$/i.test(name)) return undefined;
      if (typeof value === 'string' && value.startsWith('data:image/')) return undefined;
    }
    if (typeof value === 'string') {
      for (const match of value.matchAll(labelled)) remember(match[2]);
    }
    return value;
  });
  if (!output) return undefined;
  return JSON.parse(output, (name, value) => {
    if (typeof value !== 'string') return value;
    if (key.test(name) && sensitive(value)) return hidden;
    const local = value
      .replace(/https?:\/\/[^\s<>"'，。]+/gi, (raw) => {
        const url = URL.parse(raw);
        return url && isSensitiveUrl(url) ? hide(raw) : raw;
      })
      .replace(standalone, hide)
      .replace(labelled, (_, label: string, secret: string) => label + (sensitive(secret) ? hide(secret) : secret));
    const masked = maskMirrors(value, mirrors, local);
    return masked === value ? value : displayMasked(masked);
  });
}

export function cleanToolText(raw: string): string {
  if (/^\s*[\[{]/.test(raw)) {
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      return cleanEvidence(raw);
    }
    return JSON.stringify(cleanEvidence(data));
  }
  return cleanEvidence(raw);
}
