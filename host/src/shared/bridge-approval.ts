// Both ends validate the official approval page and loopback relay. No
// credentials or token-based bypass is accepted on this interactive path.
export function isBridgeApproval(raw: string): boolean {
  try {
    const url = new URL(raw);
    const relay = new URL(url.searchParams.get('mcpRelayUrl') || '');
    return (
      url.protocol === 'chrome-extension:' &&
      url.host === 'mmlmfjhmonkocbjadbfplnigmagldckm' &&
      !url.username &&
      !url.password &&
      url.pathname === '/connect.html' &&
      !url.searchParams.has('token') &&
      relay.protocol === 'ws:' &&
      ['127.0.0.1', '[::1]'].includes(relay.hostname) &&
      !relay.username &&
      !relay.password &&
      Boolean(relay.port) &&
      relay.pathname.startsWith('/extension/')
    );
  } catch {
    return false;
  }
}
