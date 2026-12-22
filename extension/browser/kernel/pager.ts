import { isPageParameter, pageNumber, pageQueries } from '../page-number';
import { explicitNext, next, pageLabel, previous, supportsPage } from '../pagination';
import { commitsAt, intent } from './intent';
import { composedClosest, composedParent, isElement } from './tree';
import { visible } from './viewport';

export const pagerSelector = 'a[href],button,input[type=button],[role=button],[role=link]';
const selected = '[aria-current=page],[aria-current=true],[aria-selected=true],[aria-pressed=true],[data-state=active]';
const wizard = '[aria-current=step],[role=tablist],[role=progressbar]';

function title(el: HTMLElement) {
  return (el.getAttribute('aria-label') || el.title || '').trim();
}

function marked(el: Element, marker: RegExp) {
  return Array.from(el.classList).some(token => marker.test(token));
}

function inactive(el: HTMLElement) {
  return el.matches(':disabled,[disabled],[aria-disabled=true]') || marked(el, /(?:^|[-_])disabled$/i);
}

// One logical item may put the click handler, label and state on separate
// elements. Never inherit a state from a group containing another item.
function onItem(el: HTMLElement, test: (node: HTMLElement) => boolean) {
  for (let depth = 0; depth < 5; depth++) {
    if (test(el)) return true;
    if (el.parentElement?.childElementCount !== 1) break;
    el = el.parentElement;
  }
  return false;
}

function current(el: HTMLElement) {
  return el.matches(selected) || marked(el, /(?:^|[-_])(?:active|current|selected)$/i);
}

// A disabled item can lose its pointer cursor or click listener entirely.
// Observe the end marker without promoting arbitrary text to a clickable node.
export function inactiveNext(el: HTMLElement) {
  if (!inactive(el) || el.querySelector(pagerSelector)) return false;
  const text = title(el) || el.textContent?.trim() || '';
  return next.test(text) || explicitNext.test(text);
}

export function wrapperLabel(el: HTMLElement) {
  if (!el.matches(pagerSelector)) return;
  let label: string | undefined;
  onItem(el, node => {
    if (node === el) return false;
    const text = title(node);
    if (!text) return false;
    if (next.test(text) || explicitNext.test(text) || previous.test(text)) label = text;
    return true;
  });
  return label;
}

// Walk backward from Next. Descend through layout wrappers before reading
// text, so several inline page numbers never become one concatenated number.
function* preceding(item: HTMLElement) {
  let count = 0;
  function* visit(el: HTMLElement, depth: number): Generator<HTMLElement | undefined> {
    if (++count > 160 || depth > 6) {
      yield undefined;
      return;
    }
    if (!visible(el) && getComputedStyle(el).display !== 'contents') return;
    if (el.matches('form,table,input,textarea,select,nav,[role=navigation]')) {
      yield undefined;
      return;
    }
    const label = title(el);
    if (!el.childElementCount || el.matches(pagerSelector) || previous.test(label) || (label && !el.innerText.trim()) ||
        Array.from(el.childNodes).some(node => node.nodeType === Node.TEXT_NODE && node.textContent?.trim())) {
      yield el;
      return;
    }
    for (let child = el.lastElementChild; child; child = child.previousElementSibling)
      if (isElement(child, HTMLElement)) yield* visit(child, depth + 1);
  }
  for (let node = item.previousElementSibling; node; node = node.previousElementSibling)
    if (isElement(node, HTMLElement)) yield* visit(node, 0);
}

function numberOn(el: HTMLElement) {
  return pageLabel(el.innerText.trim() || title(el));
}

function separator(el: HTMLElement) {
  const text = el.innerText.trim();
  if (/^(?:…|[.·•]{3})$/.test(text)) return true;
  if (text || intent(title(el), true) === 'commit') return false;
  const label = title(el);
  if (label) return /^(?:ellipsis|(?:jump|skip|next|prev(?:ious)?)\b.*\bpages?|向[前后]\s*\d+\s*页)$/i.test(label);
  return !el.matches(pagerSelector) || !!el.querySelector('svg,i,[aria-hidden=true]');
}

// Keep the evidence local. The previous control bounds one numbered strip,
// even when the buttons are siblings of the wrapper containing the digits.
function neighborhood(el: HTMLElement, disabled: boolean) {
  const numbers: number[] = [];
  let page: number | undefined;
  let back: HTMLElement | undefined;
  let item = el;
  for (let depth = 0; depth < 6; depth++) {
    const parent = item.parentElement;
    if (!parent || parent.matches('html,form,table') || depth && parent.matches('body')) break;
    if (parent.querySelector(wizard)) return;
    const nav = parent.matches('nav,[role=navigation]');
    let boundary = false;
    for (const sibling of preceding(item)) {
      if (!sibling) { boundary = true; break; }
      const text = sibling.innerText.trim();
      if (previous.test(title(sibling) || text)) {
        back = sibling;
        break;
      }
      if (separator(sibling)) continue;
      const n = numberOn(sibling);
      if (!n) {
        if (sibling.matches(pagerSelector) || intent(text, true) === 'commit') return;
        boundary = true;
        break;
      }
      if (n >= (numbers.at(-1) ?? Infinity)) return;
      numbers.push(n);
      if (onItem(sibling, current) || sibling.querySelector(selected)) {
        if (page) return;
        page = n;
      }
    }
    if (nav) {
      const markers = Array.from(parent.querySelectorAll<HTMLElement>('[aria-current=page]')).filter(visible);
      if (markers.length > 1) return;
      const markedPage = markers[0] && numberOn(markers[0]);
      if (page && markedPage && page !== markedPage) return;
      if (markedPage) return { numbered: true, page: markedPage };
    }
    if (back || boundary || nav) break;
    item = parent;
  }
  numbers.reverse();
  page ??= pageNumber(el.ownerDocument.URL);
  const numbered = !!back && supportsPage(numbers, page);
  if (numbered && back && onItem(back, inactive) && numbers[0] === 1) {
    if (disabled || page && page !== 1) return;
    page = 1;
  }
  if (numbered && disabled && page && page !== numbers.at(-1)) return;
  return { numbered, page };
}

function actionText(el: HTMLElement) {
  return (isElement(el, HTMLInputElement) ? el.value : el.innerText).trim();
}

function safeTarget(el: HTMLElement, label: string, text: string) {
  const signals = [label, text, el.title, el.getAttribute('data-action')];
  if (signals.some(signal => signal && intent(signal, true) === 'commit')) return false;
  const parent = composedParent(el);
  if (parent && composedClosest(parent, 'form,[role=form],label,[contenteditable=true],' + wizard + ',' + pagerSelector))
    return false;
  if (el.matches('form,[role=form],[role=tab],[aria-current=step],[formaction]') ||
      el.querySelector(pagerSelector + ',input,select,textarea')) return false;
  if (isElement(el, HTMLAnchorElement) && el.hasAttribute('href')) {
    const target = el.target || el.ownerDocument.querySelector('base[target]')?.getAttribute('target');
    return /^https?:$/.test(el.protocol) && el.origin === location.origin && !el.username && !el.password &&
      !el.hasAttribute('download') && (!target || target.toLowerCase() === '_self') && !commitsAt(new URL(el.href));
  }
  if (isElement(el, HTMLButtonElement)) return !el.form && (!el.hasAttribute('type') || el.type === 'button');
  if (isElement(el, HTMLInputElement)) return el.type === 'button' && !el.form;
  return true;
}

// Only advertise an observed number in a verified strip. For links, require
// the same route and filters, including hash-based navigation.
export function firstPageTarget(el: HTMLElement) {
  if (!isElement(el, HTMLElement)) return false;
  const text = actionText(el);
  if (text && pageLabel(text) !== 1) return false;
  if (!safeTarget(el, title(el), text) || onItem(el, node => inactive(node) || current(node))) return false;
  if (!isElement(el, HTMLAnchorElement) || !el.hasAttribute('href')) return true;
  function route(url: URL) {
    const queries = pageQueries(url).map(params => [...params].filter(([key]) => !isPageParameter(key)));
    return JSON.stringify([url.pathname, url.hash.split('?')[0], queries]);
  }
  return pageNumber(el.href) === 1 && route(new URL(el.href)) === route(new URL(location.href));
}

// An eligible target still needs pagination evidence before use. Invalid
// controls cannot be made eligible by a matching projected text sequence.
export function pagerCandidate(el: HTMLElement, label: string) {
  if (!isElement(el, HTMLElement)) return;
  const relation = isElement(el, HTMLAnchorElement) && el.hasAttribute('href') && el.relList.contains('next');
  const explicit = explicitNext.test(label);
  if (!(relation || explicit || next.test(label))) return;
  const text = actionText(el);
  if (!safeTarget(el, label, text)) return;
  const icon = /^(?:chevron_right|navigate_next|keyboard_arrow_right|arrow_forward(?:_ios)?)$/i.test(text);
  if (!relation && !icon && /[\p{L}\d]/u.test(text) && !next.test(text) && !explicitNext.test(text)) return;
  const disabled = onItem(el, inactive);
  const context = neighborhood(el, disabled);
  if (!context) return;
  const verified = relation || el.matches(pagerSelector) && explicit || context.numbered;
  return { page: context.page, disabled, verified };
}
