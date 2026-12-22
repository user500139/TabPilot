import { displayMasked as display, field, hide, maskMirrors, placeholder, privateQueryKey, publicRoute, standalone } from '../../../host/src/shared/mask';
import { composedClosest, isElement, type pageTree } from './tree';
import { rowSelector, tableSelector, tableLayouts } from './table-layout';

const credentialLabel = new RegExp(field.source + String.raw`\s*[:：*]?\s*$`, 'i');
const otherCredentials =
  /(?:安全码|(?:new|current|old|confirm)password|one[\s-]?time(?:[\s-]?(?:code|password))?|credit[\s_-]?card|card[\s_-]?(number|no)|cc[\s_-]?(num|csc)|\b(?:cvv|otp|cvc))$/i;
const credential = (name: string) => credentialLabel.test(name) || otherCredentials.test(name);
export const privateSelector =
  '[data-private],[data-sensitive],[data-1p-ignore],[autocomplete^="cc-"],[autocomplete="one-time-code"],input[type="password"],input[type="file"]';

const labelOnly = new RegExp('(?:^|[^a-z0-9-])' + field.source + String.raw`["']?\s*[:：=]?\s*$`, 'i');
const inlineField = new RegExp('(' + field.source +
  String.raw`["']?[ \t]*(?:[:：=]\s*|\r?\n\s*)(?:(?:Basic|Bearer)\s+)?)(?:"([^"]+)"|'([^']+)'|([^\s"'&,，;；<>]+))`, 'gi');

export function isPrivate(el: HTMLElement, fieldLabel: (el: HTMLElement) => string) {
  return (
    Boolean(composedClosest(el, privateSelector)) ||
    (el.matches('input,textarea,select,[contenteditable],[role="textbox"]') &&
      [el.id, el.getAttribute('name'), el.getAttribute('autocomplete'), fieldLabel(el)]
        .some(name => name && credential(name)))
  );
}

// Compute the complete set of protected values before rendering anything. Never
// retain it across page operations, even if the DOM mutation count is unchanged.
export function scanPrivacy(
  els: HTMLElement[], isPrivate: (el: HTMLElement) => boolean, grid: ReturnType<typeof tableLayouts>,
  { roots, queryAll }: ReturnType<typeof pageTree>,
) {
  const privateNodes = [
    ...new Set([...queryAll<HTMLElement>(privateSelector), ...els.filter(isPrivate)]),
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
    if (isElement(cell, Element)) {
      rememberValue(cell.getAttribute('aria-label') ?? '');
      const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) rememberValue(walker.currentNode.textContent || '');
      for (const input of cell.querySelectorAll<HTMLInputElement>('input,textarea,select'))
        rememberValue(input.value);
    } else rememberValue(cell.textContent || '');
  }
  // Header text may be split among spans or supplied only by ARIA. Logical
  // indices account for both preceding colspans and inherited rowspans.
  const protectedHeaders = new Set<HTMLElement>();
  for (const header of queryAll<HTMLElement>('th,[role="columnheader"]')) {
    if (!credential(header.getAttribute('aria-label') ?? '') && !credential(header.textContent ?? '')) continue;
    const row = header.closest<HTMLElement>(rowSelector);
    const table = row?.closest<HTMLElement>(tableSelector);
    if (!table || !row) continue;
    const { rows } = grid(table);
    const head = rows.get(row);
    if (!head?.header) continue;
    protectedHeaders.add(header);
    const columns = [...head.cells].filter(([, cell]) => cell.node === header);
    const protectedCells = new Set<HTMLElement>();
    for (const entry of rows.values()) {
      if (entry.header) continue;
      for (const [column] of columns) {
        const field = entry.cells.get(column);
        if (field) protectedCells.add(field.node);
      }
    }
    for (const cell of protectedCells) rememberCell(cell);
  }
  function rememberAfter(label: Node) {
    const header = label.parentElement?.closest<HTMLElement>('th,[role="columnheader"]');
    if (header && protectedHeaders.has(header)) return;
    // Walk past wrappers and separators, but never cross a row boundary.
    const boundary = label.parentElement?.closest('tr,[role=row],li,section,form,body');
    for (let node: Node | null = label; node && node !== boundary; node = node.parentElement) {
      for (let next = node.nextSibling; next; next = next.nextSibling) {
        if (next.nodeType === Node.COMMENT_NODE) continue;
        if (isElement(next, Element) && next.matches('section,form,main,article,nav,table,script,style')) return;
        // A detached form label with no field must not hide the next paragraph.
        if (isElement(node, HTMLLabelElement) && isElement(next, HTMLParagraphElement) &&
            !/[:：=]\s*$/.test(node.textContent || '')) return;
        if (isElement(next, HTMLInputElement) || isElement(next, HTMLTextAreaElement) ||
            isElement(next, HTMLSelectElement)) {
          rememberValue(next.value);
          return;
        }
        if (!next.textContent?.replace(/[:：=\s]/g, '')) continue;
        rememberCell(next);
        return;
      }
    }
  }
  for (const root of roots) {
    const host = 'host' in root ? root.host : root.defaultView?.frameElement;
    const protectedScope = host && composedClosest(host, privateSelector);
    const credentials = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    while (credentials.nextNode()) {
      const node = credentials.currentNode;
      const raw = node.textContent || '';
      if (node.parentElement?.closest('script,style,noscript,template')) continue;
      if (protectedScope) rememberValue(raw);
      if (!field.test(raw)) continue;
      if (labelOnly.test(raw)) rememberAfter(node);
      for (const match of raw.matchAll(inlineField)) rememberValue(match[2] || match[3] || match[4]!);
    }
  }

  return { privateNodes, ...redactValues(values) };
}

export function redactValues(values: ReadonlySet<string>) {
  // Keep original DOM offsets until after clipping the visible part of a line.
  const privateParam = (key: string) => credential(key) || privateQueryKey.test(key);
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
      // Keep simple SPA route names distinct. Fragments can also contain
      // authorization responses, encoded payloads or opaque identifiers.
      const hash = url.hash;
      if (!publicRoute(hash) || hash.slice(2).split('/').some(privateParam) || safe(hash) !== hash)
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
