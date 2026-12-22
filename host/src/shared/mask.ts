// Shared vocabulary only. DOM adjacency, URL extraction and JSON field
// boundaries are evaluated by their respective callers.
export const hidden = '[已隐藏]';
// Match credential labels as units. An arbitrary business noun ending in
// “密钥” or a word containing “secret” does not identify a credential.
export const field = /(?:(?<![a-z0-9])(?:(?:sso|client|app|api|access|refresh|id|auth|session|bearer|oauth)[ _-]?)?(?:secret(?:[ _-]?key)?|password|passcode|(?:api|private|access)[ _-]?key|token|authorization|cookie)(?![a-z0-9])|(?:api|access|secret|访问|认证|签名|加密|解密|安全|应用|客户端)[ _-]?[密秘]钥|(?<![\u3400-\u9fffa-z0-9])[密秘]钥|私钥|密码|口令|令牌|验证码)/i;
export const placeholder = /^(?:[-—*•●]+|\[已隐藏\]|\[已省略\]|未(?:设置|配置|启用|开启)|已?(?:禁用|启用|开启|关闭|配置)|无|enabled|disabled|true|false|null|none)$/i;
export const standalone = /\b(?:Bearer\s+[A-Za-z0-9._~+/-]{8,}=*|sk-[A-Za-z0-9_-]{10,}|gh[pousr]_[a-zA-Z0-9]{16,}|eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/g;

export const privateQueryKey = /^(?:code|sig|signature|token|auth|key|ticket|session(?:id)?)$/i;
// Opaque fragments and parameterized routes can carry login responses.
export function publicRoute(hash: string) {
  return /^#(?:\/[a-z][a-z_-]{0,39}){1,8}\/?$/.test(hash) &&
    !hash.slice(2).split('/').some(name => privateQueryKey.test(name)) && !field.test(hash) &&
    hash.search(standalone) < 0;
}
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
