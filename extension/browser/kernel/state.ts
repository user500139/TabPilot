import type { ClickReceipt, EditStatus } from '../page';

type ObservedOption = { node: HTMLOptionElement; label: string; value: string; selected: boolean; disabled: boolean };
export type RefEntry = { node: HTMLElement; signature: string; ref: string; editorHtml?: string;
  observedValue?: string;
  observedOption?: ObservedOption | null;
  options?: Map<number, ObservedOption>;
};
export type PageState = {
  marker: string;
  matches?: Map<string, { node: HTMLElement; signature: string; text?: Text; raw?: string; range?: Range }>;
  pagerMatch?: string;
  preferred?: HTMLElement;
  refs: Map<string, RefEntry>;
  staleDrafts: Set<string>;
  areas: Map<string, HTMLElement>;
  areaIds: WeakMap<HTMLElement, string>;
  tableRevisions: WeakMap<Element, string>;
  byNode: WeakMap<HTMLElement, RefEntry>;
  listenerNodes: WeakSet<Element>;
  clickIdentities: Map<string, string>;
  // The most recent submission prepared on this document. Routing details for
  // revalidation (including hidden fields) never leave the isolated world.
  prepared?: { target: HTMLElement; submitter: HTMLElement; form: HTMLFormElement | null; snapshot: string };
  epoch: number;
  screenEpoch: number;
  observedUrl: string;
  pageVisit: number;
  dispose(): void;
  gate?: { close(): void; reason: string | null };
  clickProbe?: { close(): void; receipt: ClickReceipt };
  edit?: {
    close(): void; finishDispatch(): void; check(): EditStatus;
    verified?(): void;
    progress?(): { count: number; status: EditStatus };
  };
  observer: MutationObserver;
  watch(root: Document | ShadowRoot): void;
};

export const stateHolder = globalThis as typeof globalThis & { __tabPilotBrowser?: PageState };
export const docAttr = 'data-tabpilot-document';
export const refAttr = 'data-tabpilot-ref';

export const nodeLimit = 6000;

export function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), { code });
}

export function newHandle(kind: 's' | 'r' | 'm' | 't') {
  const id = [...crypto.getRandomValues(new Uint32Array(3))].map(n => n.toString(16).padStart(8, '0')).join('');
  return kind + '-' + id;
}

export function bindDocument(root: HTMLElement, marker: string) {
  stateHolder.__tabPilotBrowser?.dispose();
  const watched = new WeakSet<Node>();
  const events = new AbortController();
  const options = {
    subtree: true, attributes: true, attributeOldValue: true, childList: true, characterData: true,
  };
  const shifted = (event: Event) => {
    if (event.target !== document && event.target !== window) {
      state.epoch++;
      state.screenEpoch++;
    }
  };
  const state: PageState = {
    marker,
    dispose() {
      events.abort();
      state.observer.disconnect();
      state.gate?.close();
      state.clickProbe?.close();
      state.edit?.close();
      window.removeEventListener('scroll', shifted, true);
    },
    watch(scope) {
      if (watched.has(scope)) return;
      watched.add(scope);
      state.observer.observe(scope, options);
      scope.addEventListener('scroll', shifted, { capture: true, signal: events.signal });
      scope.addEventListener('load', shifted, { capture: true, signal: events.signal });
      state.epoch++;
      state.screenEpoch++;
    },
    refs: new Map(),
    staleDrafts: new Set(),
    areas: new Map(),
    areaIds: new WeakMap(),
    tableRevisions: new WeakMap(),
    byNode: new WeakMap(),
    listenerNodes: new WeakSet(),
    clickIdentities: new Map(),
    epoch: 0,
    screenEpoch: 0,
    observedUrl: location.href,
    pageVisit: 0,
    observer: new MutationObserver((mutations) => {
      const changes = mutations.filter(m => m.attributeName !== docAttr && m.attributeName !== refAttr);
      if (!changes.length) return;
      state.epoch++; // Always wake post-action observation, even for a redundant attribute write.
      // Scrolling alone preserves a native table's physical row indices.
      // Recycled rows and in-place edits invalidate that evidence.
      for (const { target } of changes) {
        const node = target.nodeType === Node.ELEMENT_NODE ? target as Element : target.parentElement;
        const table = node?.closest('table');
        if (table) state.tableRevisions.delete(table);
      }
      // Ignore only comments and attributes written back unchanged. Comparing every
      // record also catches A -> B -> A in one batch, including transient privacy changes.
      if (changes.some(m => {
        if (m.type === 'attributes')
          return m.oldValue !== (m.target as Element).getAttributeNS(m.attributeNamespace, m.attributeName!);
        if (m.type === 'childList')
          return [...m.addedNodes, ...m.removedNodes].some(node => node.nodeType !== Node.COMMENT_NODE);
        return m.target.nodeType !== Node.COMMENT_NODE;
      })) state.screenEpoch++;
    }),
  };
  stateHolder.__tabPilotBrowser = state;
  window.addEventListener('scroll', shifted, true);
  window.addEventListener('load', shifted, { capture: true, signal: events.signal });
  root.setAttribute(docAttr, marker);
  state.observer.observe(root, options);
  return { origin: location.origin };
}

export function renewHandles(state: PageState) {
  // A Playwright connection can outlive a prompt. Rotate the handles even
  // when the DOM nodes are unchanged and Pi still has the previous IDs.
  state.refs.clear();
  state.staleDrafts.clear();
  state.matches = state.preferred = undefined;
  state.areas.clear();
  state.byNode = new WeakMap();
  state.areaIds = new WeakMap();
  state.prepared = undefined;
  state.clickIdentities.clear();
  return true;
}
