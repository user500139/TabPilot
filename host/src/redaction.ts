// The extension sends two JSON strings: the live result and a smaller archive.
// Decode each one before matching fields so a JSON-escaped newline is a separator.
const hidden = '[已隐藏]';
const field = /(?:(?:sso|client|app|api|access|refresh|id|auth|session)[ _-]?)?(?:secret(?:[ _-]?key)?|password|passcode|(?:api|private)[ _-]?key|token|authorization|cookie)|密钥|秘钥|私钥|密码|口令|令牌|验证码/i;
const key = new RegExp('^(?:' + field.source + ')$', 'i');
const labelled = new RegExp(
  '((?:' + field.source + String.raw`)["']?[ \t]*(?:[:：=]\s*|\r?\n[ \t]*))([^\r\n]+)`, 'gi',
);
const placeholder = /^(?:[-—*•●]+|\[已隐藏\]|\[已省略\]|未(?:设置|配置|启用|开启)|已?(?:禁用|启用|开启|关闭|配置)|无|enabled|disabled|true|false|null|none)$/i;
const standalone = /\b(?:Bearer\s+[A-Za-z0-9._~+/-]{8,}=*|sk-[A-Za-z0-9_-]{10,}|gh[pousr]_[a-zA-Z0-9]{16,}|eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/g;

export function isSensitiveUrl(url: URL): boolean {
  if (url.username || url.password) return true;
  for (const name of url.searchParams.keys()) {
    if (key.test(name) || /^(?:code|sig|signature|auth|key|ticket|session(?:id)?)$/i.test(name)) return true;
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
  if (data == null) return data;
  const mirrors = new Set<string>();
  function redact(value: string) {
    const trimmed = value.trim();
    if (!trimmed || placeholder.test(trimmed)) return value;
    // A page can repeat a labelled secret verbatim in a title, link or row hint.
    if (trimmed.length >= 6 && !trimmed.includes(hidden)) mirrors.add(trimmed);
    return hidden;
  }
  const output = JSON.stringify(data, (name, value) => {
    if (typeof value !== 'string') return value;
    if (key.test(name)) return redact(value);
    return value
      .replace(/https?:\/\/[^\s<>"'，。]+/gi, (raw) => {
        const url = URL.parse(raw);
        return url && isSensitiveUrl(url) ? hidden : raw;
      })
      .replace(standalone, hidden)
      .replace(labelled, (_, label: string, secret: string) => label + redact(secret));
  });
  if (!mirrors.size) return JSON.parse(output);
  return JSON.parse(output, (_name, value) => {
    if (typeof value !== 'string') return value;
    for (const mirror of mirrors) value = value.replaceAll(mirror, hidden);
    return value;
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
