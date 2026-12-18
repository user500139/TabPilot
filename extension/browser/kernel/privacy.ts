import { displayMasked as display, field, hide, maskMirrors, placeholder, privateQueryKey, standalone } from '../../../host/src/shared/mask';

const obviousSecrets =
  /密码|验证码|密钥|秘钥|私钥|令牌|口令|证件号|银行卡|身份证|安全码|(?:api|private)[\s_-]?key|(?:access|refresh|auth)[\s_-]?token|authorization|secret|pass(word|code)?\b|one[\s-]?time|credit[\s_-]?card|card[\s_-]?(number|no)|cc[\s_-]?(num|csc)|cvv|otp|cvc/i;
export const privateSelector =
  '[data-private],[data-sensitive],[data-1p-ignore],[autocomplete^="cc-"],[autocomplete="one-time-code"],input[type="password"],input[type="file"]';

const labelOnly = new RegExp('(?:^|[^a-z0-9-])' + field.source + String.raw`["']?\s*[:：=]?\s*$`, 'i');
const inlineField = new RegExp('(' + field.source +
  String.raw`["']?[ \t]*(?:[:：=]\s*|\r?\n\s*)(?:(?:Basic|Bearer)\s+)?)(?:"([^"]+)"|'([^']+)'|([^\s"'&,，;；<>]+))`, 'gi');

export function isPrivate(el: HTMLElement, fieldLabel: (el: HTMLElement) => string) {
  return (
    Boolean(el.closest(privateSelector)) ||
    (el.matches('input,textarea,select,[contenteditable],[role="textbox"]') &&
      obviousSecrets.test(
        [el.id, el.getAttribute('name'), el.getAttribute('autocomplete'), fieldLabel(el)].join(' '),
      ))
  );
}

// Compute the complete set of protected values before rendering anything. Never
// retain it across page operations, even if the DOM mutation count is unchanged.
export function scanPrivacy(els: HTMLElement[], isPrivate: (el: HTMLElement) => boolean) {
  const privateNodes = [
    ...new Set([...document.querySelectorAll<HTMLElement>(privateSelector), ...els.filter(isPrivate)]),
  ];
  const values = new Set(privateNodes.flatMap((el) => {
    const value = (el as HTMLInputElement).value;
    return [typeof value === 'string' ? value : '', el.textContent || ''].filter(Boolean);
  }));
  // Read-only settings often render a label and a plain text value in separate
  // cells. Find values before viewport clipping so off-screen labels still
  // protect visible values and their mirrors in control labels and row hints.
  function rememberValue(raw: string) {
    const value = raw.trim().replace(/^[:：=]\s*/, '');
    if (value && !placeholder.test(value)) values.add(value);
  }
  function rememberCell(cell: Node) {
    if (cell instanceof Element) {
      const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) rememberValue(walker.currentNode.textContent || '');
    } else rememberValue(cell.textContent || '');
  }
  function rememberAfter(label: Node) {
    const header = label.parentElement?.closest('th');
    const row = header?.closest('tr');
    if (header && row && !row.querySelector('td')) {
      for (const entry of header.closest('table')?.rows ?? []) {
        const cell = entry.cells[header.cellIndex];
        if (cell?.tagName === 'TD') rememberCell(cell);
      }
      return;
    }
    // Walk past wrappers and separators, but never cross a row boundary.
    const boundary = label.parentElement?.closest('tr,[role=row],li,section,form,body');
    for (let node: Node | null = label; node && node !== boundary; node = node.parentElement) {
      for (let next = node.nextSibling; next; next = next.nextSibling) {
        if (next.nodeType === Node.COMMENT_NODE) continue;
        if (next instanceof Element && next.matches('section,form,main,article,nav,table,script,style')) return;
        // A detached form label with no field must not hide the next paragraph.
        if (node instanceof HTMLLabelElement && next instanceof HTMLParagraphElement &&
            !/[:：=]\s*$/.test(node.textContent || '')) return;
        if (next instanceof HTMLInputElement || next instanceof HTMLTextAreaElement ||
            next instanceof HTMLSelectElement) {
          rememberValue(next.value);
          return;
        }
        if (!next.textContent?.replace(/[:：=\s]/g, '')) continue;
        rememberCell(next);
        return;
      }
    }
  }
  const credentials = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
  while (credentials.nextNode()) {
    const node = credentials.currentNode;
    const raw = node.textContent || '';
    if (!field.test(raw) || node.parentElement?.closest('script,style,noscript,template')) continue;
    if (labelOnly.test(raw)) rememberAfter(node);
    for (const match of raw.matchAll(inlineField)) rememberValue(match[2] || match[3] || match[4]!);
  }

  return { privateNodes, ...redactValues(values) };
}

export function redactValues(values: ReadonlySet<string>) {
  // Keep original DOM offsets until after clipping the visible part of a line.
  const privateParam = (key: string) => obviousSecrets.test(key) || field.test(key) ||
    privateQueryKey.test(key);
  function masked(text: string) {
    let value = text.replace(inlineField, (full, prefix, quoted, single, bare) =>
      placeholder.test(quoted || single || bare) ? full : prefix + hide(full.slice(prefix.length)));
    value = value.replace(/[?&#]([^?&#=\s]+)=([^&#\s]+)/g, (full, key, raw) =>
      privateParam(key) ? full.slice(0, -raw.length) + hide(raw) : full);
    value = value.replace(standalone, hide);
    return maskMirrors(text, values, value);
  }
  const safe = (text: string) => display(masked(text));
  function publicUrl(raw: string) {
    try {
      const url = new URL(raw, location.href);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return '';
      url.hash = '';
      // Do not turn a credential-bearing link into a different navigable URL.
      for (const [key, value] of url.searchParams)
        if (privateParam(key) || safe(value) !== value) return '';
      const path = decodeURIComponent(url.pathname);
      return safe(path) === path && safe(url.href) === url.href ? url.href : '';
    } catch {
      return '';
    }
  }
  return { safe, masked, display, publicUrl };
}
