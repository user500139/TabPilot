import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createRequire } from 'node:module';
import { watch } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { HostError, string } from './validation.js';

interface ToolResult {
  isError?: boolean;
  content: Array<{ type: string; text?: string }>;
}
export interface ToolConnection {
  call(name: string, args: Record<string, unknown>, timeoutMs?: number): Promise<ToolResult>;
  close(): Promise<void>;
}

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

export async function connectMcp(onApproval: (url: string) => void): Promise<ToolConnection> {
  const cli = path.join(
    path.dirname(createRequire(import.meta.url).resolve('@playwright/mcp/package.json')),
    'cli.js',
  );
  const output = await mkdtemp(path.join(tmpdir(), 'tab-pilot-mcp-'));
  // Ask the invoking extension to open Microsoft's approval page in its own Chrome profile.
  // Starting another Chrome executable can pick an unrelated profile or hit a profile lock.
  const opener = path.join(output, 'open-approval');
  const approvalFile = opener + '.url';
  await writeFile(
    opener,
    '#!/bin/sh\nfor url do :; done\numask 077\nprintf "%s" "$url" > "$0.tmp" && /bin/mv -f "$0.tmp" "$0.url"\n',
    { mode: 0o700 },
  );
  const watcher = watch(output, (_event, name) => {
    if (name !== 'open-approval.url') return;
    watcher.close();
    void readFile(approvalFile, 'utf8')
      .then(async (url) => {
        await rm(approvalFile, { force: true });
        if (isBridgeApproval(url)) onApproval(url);
      })
      .catch(() => {});
  });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      cli,
      '--extension',
      '--snapshot-mode',
      'none',
      '--codegen',
      'none',
      '--no-webmcp',
      '--timeout-action',
      '3500',
      '--output-dir',
      output,
      '--no-tab-group',
      '--executable-path',
      opener,
    ],
    cwd: output,
    stderr: 'ignore',
  });
  const client = new Client({ name: 'Tab Pilot', version: '0.2.0' });
  const close = async () => {
    watcher.close();
    try {
      await client.close();
    } finally {
      await rm(output, { recursive: true, force: true });
    }
  };
  try {
    await client.connect(transport, { timeout: 10_000 });
    return {
      call: async (name, args, timeoutMs = 45_000) => {
        const result = await client.callTool({ name, arguments: args }, undefined, { timeout: timeoutMs });
        if (!Array.isArray(result.content)) throw new HostError('BRIDGE_PROTOCOL', '桥接响应缺少结果。');
        return { content: result.content, isError: result.isError === true };
      },
      close,
    };
  } catch {
    await close();
    throw new HostError('BRIDGE_UNAVAILABLE', '无法启动 Playwright MCP，请检查本机安装。');
  }
}

function token(value: unknown) {
  const result = string(value, 128, '页面引用');
  if (!/^[a-zA-Z0-9_-]+$/.test(result)) throw new HostError('INVALID_PARAMS', '无效的页面引用。');
  return result;
}

type Target = { marker: string; origin: string; tabId: number; requestId?: string };
type Binding = Target & {
  ready: boolean;
  stopped: boolean;
  client: Promise<ToolConnection>;
  probe?: Promise<boolean>;
};

function checkedText(result: ToolResult) {
  const text = result.content
    .filter((item) => item.type === 'text')
    .map((item) => item.text || '')
    .join('\n');
  if (result.isError || /^### Error\s*$/m.test(text)) {
    throw new HostError('BRIDGE_ACTION', 'Playwright 无法完成操作，请检查桥接扩展、标签授权和当前控件。');
  }
  return text;
}

function observationCode(marker: string, origin: string, selector: string) {
  // Only validated, JSON-escaped data enters this fixed read-only expression.
  return `() => {
    if (location.origin !== ${JSON.stringify(origin)} ||
        document.documentElement.getAttribute("data-tabpilot-document") !== ${JSON.stringify(marker)}) return "TABPILOT_WRONG_DOCUMENT";
    const matches = document.querySelectorAll(${JSON.stringify(selector)});
    if (matches.length !== 1) return "TABPILOT_MISSING";
    const el = matches[0];
    if (!el.getClientRects().length || getComputedStyle(el).visibility !== "visible") return "TABPILOT_HIDDEN";
    if (el.matches(":disabled") || el.closest("[aria-disabled=true],[inert]")) return "TABPILOT_DISABLED";
    return "TABPILOT_READY";
  }`;
}

export class Bridge {
  private binding?: Binding;
  private busy = false;
  constructor(private factory: (target: Target) => Promise<ToolConnection>) {}

  isCurrent(marker: string) {
    return this.binding?.marker === marker && !this.binding.stopped;
  }

  async release(marker?: unknown) {
    const active = this.binding;
    if (!active || (marker !== undefined && marker !== active.marker)) return { released: false };
    this.binding = undefined;
    active.stopped = true;
    await (await active.client).close();
    return { released: true };
  }

  private target(params: Record<string, unknown>): Target {
    const marker = token(params.marker);
    const origin = string(params.origin, 2048, 'origin');
    let url: URL;
    try {
      url = new URL(origin);
    } catch {
      throw new HostError('INVALID_PARAMS', '无效的目标来源。');
    }
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.origin !== origin ||
      !Number.isSafeInteger(params.tabId) ||
      Number(params.tabId) < 0
    ) {
      throw new HostError('INVALID_PARAMS', '无效的桥接目标。');
    }
    return { marker, origin, tabId: Number(params.tabId) };
  }

  private matches(target: Target) {
    const active = this.binding;
    if (active && !active.stopped && active.marker === target.marker &&
        active.tabId === target.tabId && active.origin === target.origin) return active;
  }

  private async checkDocument(active: Binding, timeoutMs: number) {
    const client = await active.client;
    const code = `() => location.origin === ${JSON.stringify(active.origin)} &&
      document.documentElement.getAttribute("data-tabpilot-document") === ${JSON.stringify(active.marker)}
      ? "TABPILOT_DOCUMENT" : "TABPILOT_WRONG_DOCUMENT"`;
    const result = checkedText(await client.call('browser_evaluate', { function: code }, timeoutMs));
    if (!/^### Result\s*\n"TABPILOT_DOCUMENT"\s*$/m.test(result) || this.binding !== active || active.stopped)
      throw new HostError('WRONG_DOCUMENT', '桥接所选页面与当前授权不匹配，请重新选择。');
  }

  async status(params: Record<string, unknown>) {
    const active = this.matches(this.target(params));
    if (!active?.ready) return { ready: false };
    if (this.busy) return { ready: true };
    // The sidebar and the task may check the same connection concurrently.
    active.probe ??= this.checkDocument(active, 700).then(
      () => true,
      () => {
        if (this.binding === active) void this.release(active.marker).catch(() => {});
        return false;
      },
    ).finally(() => { active.probe = undefined; });
    return { ready: await active.probe };
  }

  async connect(params: Record<string, unknown>, requestId?: string) {
    const target = this.target(params);
    if ((await this.status(params)).ready) return { ready: true };
    if (this.busy) throw new HostError('BRIDGE_BUSY', '上一个 Playwright 操作仍在执行。');
    this.busy = true;
    try {
      await this.release();
      const active: Binding = {
        ...target,
        ready: false,
        stopped: false,
        client: this.factory({ ...target, requestId }),
      };
      this.binding = active;
      await this.checkDocument(active, 45_000);
      active.ready = true;
      return { ready: true };
    } catch (error) {
      await this.release(target.marker).catch(() => {});
      if (error instanceof HostError) throw error;
      throw new HostError('BRIDGE_UNAVAILABLE', '连接 Playwright 失败，请检查桥接扩展并选择当前授权页。');
    } finally {
      this.busy = false;
    }
  }

  async action(params: Record<string, unknown>) {
    const { marker, origin, tabId } = this.target(params);
    const ref = token(params.ref);
    if (!['read', 'wait', 'click'].includes(String(params.op)))
      throw new HostError('INVALID_PARAMS', '无效的 Playwright 操作。');
    const active = this.matches({ marker, origin, tabId });
    if (!active?.ready || (active.probe && !(await active.probe)))
      throw new HostError('BRIDGE_UNAVAILABLE', '请先在侧栏连接当前授权页的 Playwright。');
    if (this.busy) throw new HostError('BRIDGE_BUSY', '上一个 Playwright 操作仍在执行。');
    this.busy = true;
    let dispatched = false;
    try {
      const client = await active.client;
      const selector = `html[data-tabpilot-document="${marker}"] [data-tabpilot-ref="${ref}"]`;
      const ensureActive = () => {
        if (active.stopped || this.binding !== active)
          throw new HostError('BRIDGE_STOPPED', '桥接已断开。');
      };
      const deadline = Date.now() + 15_000;
      while (true) {
        ensureActive();
        const response = checkedText(
          await client.call('browser_evaluate', { function: observationCode(marker, origin, selector) }, 1500),
        );
        ensureActive();
        const state = /^### Result\s*\n"(TABPILOT_[A-Z_]+)"\s*$/m.exec(response)?.[1];
        if (state === 'TABPILOT_WRONG_DOCUMENT')
          throw new HostError('WRONG_DOCUMENT', '桥接所选页面与当前授权不匹配，请重新选择。');
        if (
          !state ||
          !['TABPILOT_READY', 'TABPILOT_DISABLED', 'TABPILOT_MISSING', 'TABPILOT_HIDDEN'].includes(state)
        ) {
          throw new HostError('BRIDGE_PROTOCOL', '无法核对桥接的页面状态。');
        }
        const status = {
          visible: state === 'TABPILOT_READY' || state === 'TABPILOT_DISABLED',
          enabled: state === 'TABPILOT_READY',
        };
        if (params.op === 'read') return status;
        if (status.enabled) {
          if (params.op === 'wait') return status;
          dispatched = true;
          checkedText(await client.call('browser_click', { target: selector }));
          return { dispatched: true };
        }
        if (params.op !== 'wait' || Date.now() >= deadline)
          throw new HostError('TARGET_UNAVAILABLE', '控件已失效、不可见或仍未启用，请重新观察。');
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    } catch (error) {
      if (error instanceof HostError && error.code === 'TARGET_UNAVAILABLE') throw error;
      await this.release(marker).catch(() => {});
      if (dispatched) throw new HostError('OUTCOME_UNKNOWN', '点击已派发，结果待核对。');
      if (error instanceof HostError) throw error;
      throw new HostError(
        'BRIDGE_UNAVAILABLE',
        'Playwright 桥接未连接，请安装桥接扩展并选择已授权的标签页。',
      );
    } finally {
      this.busy = false;
    }
  }
}
