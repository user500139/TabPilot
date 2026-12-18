import type { ClickReceipt, EditStatus } from '../page';

export type RefEntry = { node: HTMLElement; signature: string; ref: string; editorHtml?: string };
export type PageState = {
  marker: string;
  refs: Map<string, RefEntry>;
  areas: Map<string, HTMLElement>;
  areaIds: WeakMap<HTMLElement, string>;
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
  edit?: { close(): void; finishDispatch(): void; check(): EditStatus };
  observer: MutationObserver;
};

export const stateHolder = globalThis as typeof globalThis & { __tabPilotBrowser?: PageState };
export const docAttr = 'data-tabpilot-document';
export const refAttr = 'data-tabpilot-ref';

export const nodeLimit = 6000;

export function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), { code });
}

export function newHandle(kind: 's' | 'r') {
  const id = [...crypto.getRandomValues(new Uint32Array(3))].map(n => n.toString(16).padStart(8, '0')).join('');
  return kind + '-' + id;
}

export function bindDocument(root: HTMLElement, marker: string) {
  stateHolder.__tabPilotBrowser?.dispose();
  const shifted = (event: Event) => {
    if (event.target !== document && event.target !== window) {
      state.epoch++;
      state.screenEpoch++;
    }
  };
  const state: PageState = {
    marker,
    dispose() {
      state.observer.disconnect();
      state.gate?.close();
      state.clickProbe?.close();
      state.edit?.close();
      window.removeEventListener('scroll', shifted, true);
    },
    refs: new Map(),
    areas: new Map(),
    areaIds: new WeakMap(),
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
  root.setAttribute(docAttr, marker);
  state.observer.observe(root, {
    subtree: true,
    attributes: true,
    attributeOldValue: true,
    childList: true,
    characterData: true,
  });
  return { origin: location.origin };
}

export function renewHandles(state: PageState) {
  // A Playwright connection can outlive a prompt. Rotate the handles even
  // when the DOM nodes are unchanged and Pi still has the previous IDs.
  state.refs.clear();
  state.areas.clear();
  state.byNode = new WeakMap();
  state.areaIds = new WeakMap();
  state.prepared = undefined;
  state.clickIdentities.clear();
  return true;
}
