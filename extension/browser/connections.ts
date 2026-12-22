import { BrowserActionError, page, type Binding } from './document';

export type HostRpc = (method: string, args: Record<string, unknown>) => Promise<unknown>;

// The document marker survives a reconnect. Compare the actual connection after
// each asynchronous check so an earlier probe or click cannot act on its successor.
interface Connection {
  binding: Binding;
  ready: boolean;
  probe?: Promise<boolean>;
}
const connections = new Map<number, Connection>();

export function bridgeFor(tabId: number) {
  return connections.get(tabId)?.binding;
}

function connectionFor(binding: Binding) {
  const connection = connections.get(binding.tabId);
  if (connection?.binding.marker === binding.marker) return connection;
}

export function hasPlaywright(binding: Binding) {
  return !!connectionFor(binding);
}

export function requirePlaywright(binding: Binding) {
  const connection = connectionFor(binding);
  if (!connection?.ready)
    throw new BrowserActionError('unavailable', 'Playwright 尚未连接当前授权页');
  return () => {
    if (connectionFor(binding) !== connection)
      throw new BrowserActionError('cancelled', '操作已取消');
  };
}

function ready(status: unknown) {
  return (status as { ready?: boolean } | null)?.ready === true;
}

export async function playwrightReady(binding: Binding, hostRpc: HostRpc) {
  const connection = connectionFor(binding);
  if (!connection?.ready) return false;
  connection.probe ??= hostRpc('pw.status', { ...binding }).then(ready, () => false);
  const result = await connection.probe;
  if (connectionFor(binding) !== connection) return false;
  connection.probe = undefined;
  if (!result) connections.delete(binding.tabId);
  return result;
}

export async function connectPlaywright(binding: Binding, hostRpc: HostRpc) {
  const existing = connections.get(binding.tabId);
  if (existing && !existing.ready) throw new Error('Playwright 正在连接');
  const connection: Connection = { binding, ready: false };
  connections.set(binding.tabId, connection);
  try {
    await page(binding, 'revision');
    await detachDebugger(binding);
    if (connectionFor(binding) !== connection) throw new Error('Playwright 连接已取消');
    const status = await hostRpc('pw.connect', { ...binding });
    if (!ready(status) || connectionFor(binding) !== connection) throw new Error('Playwright 连接已取消');
    // The native host has a single live Playwright client. A successful
    // handoff supersedes old bindings, including any unfinished status probes.
    for (const [tabId, old] of connections) {
      if (old.ready) connections.delete(tabId);
    }
    connection.ready = true;
  } catch (error) {
    if (connectionFor(binding) === connection) connections.delete(binding.tabId);
    throw error;
  }
}

export async function releasePlaywright(binding: Binding, hostRpc: HostRpc) {
  if (!connectionFor(binding)) return;
  connections.delete(binding.tabId);
  await hostRpc('pw.release', { marker: binding.marker });
}

const debuggerOwners = new Map<number, string>();
let monitoringDetach = false;

export async function detachDebugger(binding: Binding) {
  if (debuggerOwners.get(binding.tabId) !== binding.marker) return;
  debuggerOwners.delete(binding.tabId);
  await chrome.debugger.detach({ tabId: binding.tabId }).catch(() => {});
}

export function debuggerInUse(binding: Binding) {
  const owner = debuggerOwners.get(binding.tabId);
  return owner !== undefined && owner !== binding.marker;
}

export const command = <T>(tabId: number, method: string, params?: object) =>
  chrome.debugger.sendCommand({ tabId }, method, params) as Promise<T>;

export async function withDebugger<T>(
  binding: Binding,
  hostRpc: HostRpc,
  retain: boolean,
  fn: () => Promise<T>,
  preserveBridge = false,
): Promise<T> {
  if (!preserveBridge) await releasePlaywright(binding, hostRpc);
  if (!monitoringDetach) {
    chrome.debugger.onDetach.addListener((target) => {
      if (target.tabId !== undefined) debuggerOwners.delete(target.tabId);
    });
    monitoringDetach = true;
  }
  if (debuggerOwners.get(binding.tabId) !== binding.marker) {
    if (debuggerOwners.has(binding.tabId))
      throw new BrowserActionError('unavailable', '标签页已有另一个任务连接');
    try {
      await chrome.debugger.attach({ tabId: binding.tabId }, '1.3');
    } catch {
      if (preserveBridge && hasPlaywright(binding))
        throw new BrowserActionError('needs_observation', '此浏览器无法同时接入截图调试器，已保留 Playwright 连接，请用 DOM 或 Playwright 继续');
      throw new BrowserActionError(
        'unavailable',
        'CDP 无法连接当前标签页，请检查调试窗口或其他执行器是否占用',
      );
    }
    debuggerOwners.set(binding.tabId, binding.marker);
  }
  let keep = false;
  try {
    const result = await fn();
    // Keep the debugger attached while the model examines its image. The debugger infobar can resize a headed window.
    keep = retain;
    return result;
  } finally {
    if (!keep) await detachDebugger(binding);
  }
}
