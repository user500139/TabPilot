// Shared vocabulary only. DOM adjacency, URL extraction and JSON field
// boundaries are evaluated by their respective callers.
export const hidden = '[已隐藏]';
export const field = /(?:(?:(?:sso|client|app|api|access|refresh|id|auth|session)[ _-]?)?(?:secret(?:[ _-]?key)?|password|passcode|(?:api|private)[ _-]?key|token|authorization|cookie)|密钥|秘钥|私钥|密码|口令|令牌|验证码)/i;
export const placeholder = /^(?:[-—*•●]+|\[已隐藏\]|\[已省略\]|未(?:设置|配置|启用|开启)|已?(?:禁用|启用|开启|关闭|配置)|无|enabled|disabled|true|false|null|none)$/i;
export const standalone = /\b(?:Bearer\s+[A-Za-z0-9._~+/-]{8,}=*|sk-[A-Za-z0-9_-]{10,}|gh[pousr]_[a-zA-Z0-9]{16,}|eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/g;

export const privateQueryKey = /^(?:code|sig|signature|token|auth|key|ticket|session(?:id)?)$/i;
export const hide = (value: string) => '\0'.repeat(value.length);
export const displayMasked = (text: string) => text.replace(/\0+/g, hidden);

// Match the original text, including overlapping occurrences. Replacing one
// value at a time can expose a longer secret's suffix or prefix. The browser
// clips by UTF-16 offset, so combine with any existing mask before rendering.
export function maskMirrors(raw: string, values: ReadonlySet<string>, masked = raw): string {
  let covered: Uint8Array | undefined;
  for (const value of values) {
    if (!value) continue;
    for (let i = raw.indexOf(value); i >= 0; i = raw.indexOf(value, i + value.length)) {
      // All matches starting inside this one overlap. Cover through the
      // rightmost of them, then skip a whole value even for repeated text.
      const last = raw.lastIndexOf(value, i + value.length - 1);
      covered ??= new Uint8Array(raw.length);
      covered.fill(1, i, last + value.length);
    }
  }
  if (!covered) return masked;
  let result = '';
  let cursor = 0;
  for (let start = covered.indexOf(1); start >= 0; start = covered.indexOf(1, cursor)) {
    const next = covered.indexOf(0, start);
    const end = next < 0 ? raw.length : next;
    result += masked.slice(cursor, start) + '\0'.repeat(end - start);
    cursor = end;
  }
  return result + masked.slice(cursor);
}
