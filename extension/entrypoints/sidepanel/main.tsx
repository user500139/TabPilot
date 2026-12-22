import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { Conversation, Run } from '../../history';
import { PanelClient, errorText } from './client';
import { ActiveTurn, type TurnView } from './active-turn';
import { Settings } from './settings';
import { ScreenshotMode } from './review-settings';
import { transcriptRows, type Transcript } from './transcript';
import './style.css';

const client = new PanelClient();
const extensionVersion = chrome.runtime.getManifest().version;
const statusLabels: Record<Run['status'], string> = {
  running: '执行中',
  awaiting_confirmation: '等待确认',
  paused: '已暂停',
  uncertain: '结果待核对',
  completed: '已完成',
  failed: '未完成',
  stopped: '已停止',
};

function PlaywrightConnection({ conversationId, tabId, origin, active, onError }: {
  conversationId: string;
  tabId?: number;
  origin: string;
  active: boolean;
  onError: (text: string) => void;
}) {
  const [connecting, setConnecting] = useState(false);
  const [connected, setConnected] = useState(false);
  useEffect(() => {
    let current = true;
    if (!origin || active || connecting) {
      setConnected(false);
      return;
    }
    void client.call<boolean>('pw.status', { conversationId }).then(
      (value) => { if (current) setConnected(value); },
      () => { if (current) setConnected(false); },
    );
    return () => { current = false; };
  }, [conversationId, tabId, origin, active, connecting]);
  async function connect() {
    if (connecting) {
      await client.call('pw.cancel');
      return;
    }
    setConnecting(true);
    onError('');
    try {
      await client.call('pw.connect', { conversationId });
    } finally {
      setConnecting(false);
    }
  }
  if (!origin && !connecting) return null;
  return (
    <button className="quiet" disabled={active || connected}
      onClick={() => void connect().catch((e) => onError(errorText(e)))}>
      {connecting ? '取消连接 Playwright' : connected ? 'Playwright 已连接' : '连接 Playwright'}
    </button>
  );
}

function App() {
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [selected, setSelected] = useState('');
  const selection = useRef('');
  const [transcript, setTranscript] = useState<Transcript>({ messages: [], runs: [] });
  const rows = useMemo(() => transcriptRows(transcript), [transcript]);
  const reloadRequest = useRef(0);
  const [target, setTarget] = useState<{ origin: string; tabId?: number }>({ origin: '' });
  const { origin } = target;
  const [draft, setDraft] = useState('');
  const drafts = useRef(new Map<string, string>());
  const [posting, setPosting] = useState(false);
  const [view, setView] = useState<TurnView>();
  const upload = useRef<HTMLInputElement>(null);
  const { id: active, approval, confirming, stopping, progress } = view ?? {};
  const [error, setError] = useState('');
  const [ready, setReady] = useState(false);
  const [settings, setSettings] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  const select = (id: string) => {
    setTarget({ origin: '' });
    setTranscript({ messages: [], runs: [] });
    selection.current = id;
    setSelected(id);
    setDraft(drafts.current.get(id) || '');
  };
  async function reload(id = selection.current) {
    const request = ++reloadRequest.current;
    const list = await client.call<Conversation[]>('conversations');
    if (selection.current !== id || reloadRequest.current !== request) return;
    setConversations(list);
    if (!id) return;
    const data = await client.call<Transcript>('transcript', { id });
    if (selection.current === id && reloadRequest.current === request) setTranscript(data);
  }
  function refreshTranscript() {
    void reload().catch((e) => setError(errorText(e)));
  }
  const targetRequest = useRef(0);
  async function refreshTarget() {
    const request = ++targetRequest.current;
    const id = selection.current;
    if (!id) return;
    const bound = await client.call<typeof target>('target', { conversationId: id });
    if (selection.current === id && targetRequest.current === request) setTarget(bound);
  }
  const [turn] = useState(() => new ActiveTurn(client, setView, setError, () => {
    refreshTranscript();
    void refreshTarget().catch(e => setError(errorText(e)));
  }));
  useEffect(() => {
    client.onEvent = event => {
      if (event.type === 'target') void refreshTarget().catch(e => setError(errorText(e)));
      else if (event.type === 'refresh') refreshTranscript();
      else turn.receive(event);
    };
    void (async () => {
      client.windowId = (await chrome.windows.getCurrent()).id;
      const list = await client.call<Conversation[]>('conversations');
      select((list[0] ?? await client.call<Conversation>('create')).id);
      await Promise.all([reload(), refreshTarget()]);
      setReady(true);
    })().catch((e) => setError(errorText(e)));
    const refresh = () => void refreshTarget().catch((e) => setError(errorText(e)));
    const activated = (tab: chrome.tabs.OnActivatedInfo) => {
      if (tab.windowId === client.windowId) refresh();
    };
    const updated = (_id: number, change: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => {
      if (change.status === 'complete' && tab.active && tab.windowId === client.windowId) refresh();
    };
    chrome.tabs.onActivated.addListener(activated);
    chrome.tabs.onUpdated.addListener(updated);
    return () => {
      chrome.tabs.onActivated.removeListener(activated);
      chrome.tabs.onUpdated.removeListener(updated);
    };
  }, []);
  useEffect(() => {
    end.current?.scrollIntoView({ block: 'end' });
  }, [rows.length, approval, active, error, settings, selected]);
  async function selectConversation(id: string) {
    setReady(false);
    try {
      if (draft) drafts.current.set(selection.current, draft);
      else drafts.current.delete(selection.current);
      select(id || (await client.call<Conversation>('create')).id);
      setError('');
      await Promise.all([reload(), refreshTarget()]);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setReady(true);
    }
  }
  const locked = !ready || posting || !!approval || confirming || stopping;
  async function send(event: React.FormEvent) {
    event.preventDefault();
    const input = draft.trim();
    if (!input || locked || active !== turn.id) return;
    setPosting(true);
    setError('');
    try {
      if (active) {
        // The current driver continues. A late rejection must leave the draft
        // intact, without implicitly starting a different run.
        const accepted = await client.call<boolean>('steer', { runId: active, input });
        if (!accepted) throw new Error('未能追加说明，输入内容已保留。');
      } else {
        const { runId, conversationId } = await client.call('start', {
          input,
          conversationId: selection.current,
        });
        if (selection.current !== conversationId) select(conversationId);
        turn.start(runId);
      }
      drafts.current.delete(selection.current);
      setDraft('');
      refreshTranscript();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setPosting(false);
    }
  }
  return (
    <div className="shell">
      <header>
        <h1>Tab Pilot <small>v{extensionVersion}</small></h1>
        <button className="quiet" disabled={settings || !!active || posting} onClick={() => setSettings(true)}>
          模型设置
        </button>
      </header>
      {settings ? (
        <Settings client={client} close={() => setSettings(false)} />
      ) : (
        <>
          <nav>
            <select
              aria-label="历史对话"
              disabled={!!active || locked}
              value={selected}
              onChange={(e) => void selectConversation(e.target.value)}
            >
              {!selected && <option value="">新对话</option>}
              {conversations.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.title}
                </option>
              ))}
            </select>
            <button disabled={!!active || locked} onClick={() => void selectConversation('')}>
              新对话
            </button>
          </nav>
          <div className="target" title="仅在需要网页工具时读取目标页面">
            <span className={'dot ' + (origin ? 'bound' : '')} />
            <span>{origin || '当前没有可操作的网页'}</span>
            {origin && <ScreenshotMode active={!!active} />}
          </div>
          <PlaywrightConnection conversationId={selected} tabId={target.tabId} origin={origin} active={!!active} onError={setError} />
          <main className="thread" aria-label="对话记录">
            {!rows.length && !active && (
              <section className="empty">
                <h2>有什么可以帮你？</h2>
                <p>可以直接聊天，也可以让我操作网页。需要时我才会读取页面。</p>
              </section>
            )}
            {rows.map((row) => row.kind === 'message' ? (
              <article key={row.message.id} className={'message ' + row.message.role}>
                <div className="speaker">{row.message.role === 'user' ? '你' : 'Tab Pilot'}</div>
                <div>{row.message.text}</div>
              </article>
            ) : (
              <div className="notice" key={row.run.id}>
                <strong>{statusLabels[row.run.status]}</strong>
                {row.detail && <p>{row.detail}</p>}
              </div>
            ))}
            {active && (
              <div className="live" role="status">
                {progress}
                {view?.budget && <div>{view.budget}</div>}
              </div>
            )}
            {approval && (
              <section className="approval">
                <h2>确认操作</h2>
                <pre>{approval.preview}</pre>
                {approval.upload && (
                  <label>选择上传文件（合计最多 16 MiB）
                    <input type="file" key={approval.callId} ref={upload} multiple disabled={confirming || stopping} />
                  </label>
                )}
                <div className="actions">
                  <button disabled={confirming || stopping} onClick={() => void turn.confirm(false)}>拒绝</button>
                  <button className="primary" disabled={confirming || stopping} onClick={() => void turn.confirm(true, upload.current?.files)}>
                    确认执行
                  </button>
                </div>
              </section>
            )}
            {error && (
              <div className="notice" role="alert">
                {error}
              </div>
            )}
            <div ref={end} />
          </main>
          <form className="composer" onSubmit={send}>
            <textarea
              aria-label="任务目标"
              placeholder={approval
                ? '请先确认或拒绝上方操作…'
                : active ? '补充要求，下一步会参考你的说明…' : '提问、聊聊，或让我帮你操作网页…'}
              rows={3}
              value={draft}
              disabled={!ready || !!approval || confirming || stopping}
              readOnly={posting}
              maxLength={16000}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (!e.nativeEvent.isComposing && e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  e.currentTarget.form?.requestSubmit();
                }
              }}
            />
            <div className="actions">
              {active && (
                <button type="button" aria-label="停止任务" disabled={stopping} onClick={() => void turn.stop()}>
                  {stopping ? '正在停止…' : '停止执行'}
                </button>
              )}
              <button className="primary" disabled={!draft.trim() || locked}>
                {posting ? '正在发送…' : active ? '追加说明' : '发送'}
              </button>
            </div>
          </form>
        </>
      )}
    </div>
  );
}
createRoot(document.getElementById('root')!).render(<App />);
