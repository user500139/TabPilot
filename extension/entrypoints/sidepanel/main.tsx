import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { Conversation, Run } from '../../history/types';
import { PanelClient } from './client';
import { configStatus, configUpdate, selectedSource, type ModelConfig, type ModelSource } from './model-settings';
import { ReviewSettings, ScreenshotMode } from './review-settings';
import { transcriptRows, type Transcript } from './transcript';
import './style.css';

const client = new PanelClient();
const extensionVersion = chrome.runtime.getManifest().version;
type Approval = { callId: string; preview: string };
const statusLabels: Record<Run['status'], string> = {
  running: '执行中',
  awaiting_confirmation: '等待确认',
  paused: '已暂停',
  uncertain: '结果待核对',
  completed: '已完成',
  failed: '未完成',
  stopped: '已停止',
};
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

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
      onClick={() => void connect().catch((e) => onError(errText(e)))}>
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
  const [confirming, setConfirming] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [active, setActive] = useState('');
  const runRef = useRef('');
  const [progress, setProgress] = useState('');
  const [approval, setApproval] = useState<Approval>();
  const [error, setError] = useState('');
  const [ready, setReady] = useState(false);
  const [settings, setSettings] = useState(false);
  const [source, setSource] = useState<ModelSource | ''>('');
  const [model, setModel] = useState('');
  const [key, setKey] = useState('');
  const [configMessage, setConfigMessage] = useState('');
  const [saving, setSaving] = useState(false);
  const [savingReview, setSavingReview] = useState(false);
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
    void reload().catch((e) => setError(errText(e)));
  }
  const targetRequest = useRef(0);
  async function refreshTarget() {
    const request = ++targetRequest.current;
    const id = selection.current;
    if (!id) return;
    const bound = await client.call<typeof target>('target', { conversationId: id });
    if (selection.current === id && targetRequest.current === request) setTarget(bound);
  }
  useEffect(() => {
    client.onEvent = (event) => {
      if (event.type === 'progress') setProgress('第 ' + event.round + ' 步 · ' + event.detail);
      if (event.type === 'confirmation' && runRef.current) {
        setApproval({ callId: event.callId, preview: event.preview });
        setProgress('等待你确认操作');
      }
      if (event.type === 'target' || event.type === 'tabChanged')
        void refreshTarget().catch((e) => setError(errText(e)));
      if (event.type === 'refresh') refreshTranscript();
      if (event.type === 'disconnect' && runRef.current) {
        setError(event.detail);
        clearRun(runRef.current);
        refreshTranscript();
      }
    };
    void (async () => {
      client.windowId = (await chrome.windows.getCurrent()).id;
      const list = await client.call<Conversation[]>('conversations');
      select((list[0] ?? await client.call<Conversation>('create')).id);
      await Promise.all([reload(), refreshTarget()]);
      setReady(true);
    })().catch((e) => setError(errText(e)));
    const refresh = () => void refreshTarget().catch((e) => setError(errText(e)));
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
  useEffect(() => {
    // The driver is idle during approval. Closing the target can still end
    // the run in the background, invalidating the card without another step.
    if (!approval || confirming) return;
    const run = transcript.runs.find((item) => item.id === active);
    if (run && run.status !== 'running' && run.status !== 'awaiting_confirmation') {
      clearRun(run.id);
      void refreshTarget().catch((e) => setError(errText(e)));
    }
  }, [transcript.runs, active, approval, confirming]);
  async function selectConversation(id: string) {
    setReady(false);
    try {
      if (draft) drafts.current.set(selection.current, draft);
      else drafts.current.delete(selection.current);
      select(id || (await client.call<Conversation>('create')).id);
      setError('');
      await Promise.all([reload(), refreshTarget()]);
    } catch (e) {
      setError(errText(e));
    } finally {
      setReady(true);
    }
  }
  async function openSettings() {
    setSettings(true);
    setKey('');
    setSource('');
    setSaving(true);
    setConfigMessage('正在连接本机组件…');
    try {
      const config = await client.call<ModelConfig>('config.status');
      setSource(selectedSource(config));
      setModel(config.model);
      setConfigMessage(configStatus(config));
    } catch (e) {
      setConfigMessage(errText(e));
    } finally {
      setSaving(false);
    }
  }
  function selectSource(next: ModelSource) {
    setSource(next);
    if (next === 'local-llm') setModel('codex-local');
    else if (model === 'codex-local' || !model.trim()) setModel('gpt-5.4-mini');
    setKey('');
    setConfigMessage('');
  }
  async function saveConfig(event: React.FormEvent) {
    event.preventDefault();
    if (!source || !model.trim()) return;
    setSaving(true);
    try {
      const result = await client.call<ModelConfig>('config.save', configUpdate(source, model, key));
      setKey('');
      setSource(selectedSource(result));
      setModel(result.model);
      setConfigMessage('设置已保存。' + configStatus(result));
    } catch (e) {
      setConfigMessage(errText(e));
    } finally {
      setSaving(false);
    }
  }
  function clearRun(id: string) {
    if (runRef.current !== id) return;
    runRef.current = '';
    setActive('');
    setProgress('');
    setApproval(undefined);
  }
  async function drive(id: string) {
    try {
      while (runRef.current === id) {
        const state = await client.call('step', { runId: id });
        if (runRef.current !== id) return;
        if (state.done) {
          clearRun(id);
          refreshTranscript();
          return;
        }
        if (state.awaiting) return;
      }
    } catch (e) {
      if (runRef.current !== id) return;
      clearRun(id);
      setError(errText(e));
      refreshTranscript();
    }
  }
  const locked = !ready || posting || !!approval || confirming || stopping;
  async function send(event: React.FormEvent) {
    event.preventDefault();
    const input = draft.trim();
    if (!input || locked || active !== runRef.current) return;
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
        runRef.current = runId;
        setActive(runId);
        setProgress('正在处理消息');
        void drive(runId);
      }
      drafts.current.delete(selection.current);
      setDraft('');
      refreshTranscript();
    } catch (e) {
      setError(errText(e));
    } finally {
      setPosting(false);
    }
  }
  async function confirm(approved: boolean) {
    if (!approval || confirming || stopping) return;
    const { callId } = approval;
    const id = runRef.current;
    if (!id) return;
    setConfirming(true);
    setError('');
    setProgress(approved ? '正在执行已确认的操作' : '正在取消操作');
    try {
      const state = await client.call('confirm', { runId: id, callId, approved });
      if (runRef.current !== id) return;
      setApproval(undefined);
      if (state.done) {
        clearRun(id);
        refreshTranscript();
      } else void drive(id);
    } catch (e) {
      if (runRef.current === id) {
        setError(errText(e));
        setProgress('请核对当前操作');
      }
    } finally {
      setConfirming(false);
    }
  }
  async function stop() {
    const id = runRef.current;
    if (!id || stopping) return;
    setStopping(true);
    try {
      await client.call('stop', { runId: id });
      clearRun(id);
      refreshTranscript();
    } catch (e) {
      if (runRef.current === id) setError(errText(e));
    } finally {
      setStopping(false);
    }
  }
  return (
    <div className="shell">
      <header>
        <h1>Tab Pilot <small>v{extensionVersion}</small></h1>
        <button className="quiet" disabled={saving || !!active || posting} onClick={() => void openSettings()}>
          模型设置
        </button>
      </header>
      {settings ? (
        <main className="settings">
          <h2>模型设置</h2>
          <form onSubmit={saveConfig}>
            <label>
              调用来源
              <select value={source} disabled={saving} onChange={(e) => selectSource(e.target.value as ModelSource)}>
                {!source && <option value="" disabled>选择调用来源</option>}
                <option value="local-llm-platform">LocalLLM 的 OpenAI API Key</option>
                <option value="local-llm">本机 LocalLLM（codex-local）</option>
                <option value="keychain">单独配置 OpenAI API Key</option>
              </select>
            </label>
            <label>
              模型
              <input
                value={model}
                readOnly={source === 'local-llm'}
                disabled={!source || saving}
                placeholder="gpt-5.4-mini"
                onChange={(e) => {
                  const value = e.target.value;
                  if (value.trim() === 'codex-local') selectSource('local-llm');
                  else setModel(value);
                  setConfigMessage('');
                }}
              />
            </label>
            {source === 'local-llm' && <p className="subtle">通过本机 LocalLLM 调用 codex-local。</p>}
            {source === 'keychain' && (
              <>
                <label>
                  OpenAI API Key
                  <input
                    type="password"
                    autoComplete="off"
                    disabled={saving}
                    value={key}
                    placeholder="输入或替换 Key"
                    onChange={(e) => setKey(e.target.value)}
                  />
                </label>
                <p className="subtle">Key 由本机组件存入 macOS 钥匙串。所选模型需支持图片输入和工具调用。</p>
              </>
            )}
            <p role="status">{configMessage}</p>
            <div className="actions">
              <button
                type="button"
                disabled={savingReview}
                onClick={() => {
                  setKey('');
                  setSettings(false);
                }}
              >
                返回对话
              </button>
              <button className="primary" disabled={saving || !source || !model.trim()}>
                保存设置
              </button>
            </div>
          </form>
          <ReviewSettings writing={savingReview} setWriting={setSavingReview} />
        </main>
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
                {row.input && <p>{row.input}</p>}
                {row.detail && <p>{row.detail}</p>}
              </div>
            ))}
            {active && (
              <div className="live" role="status">
                {progress}
              </div>
            )}
            {approval && (
              <section className="approval">
                <h2>确认操作</h2>
                <pre>{approval.preview}</pre>
                <div className="actions">
                  <button disabled={confirming || stopping} onClick={() => void confirm(false)}>拒绝</button>
                  <button className="primary" disabled={confirming || stopping} onClick={() => void confirm(true)}>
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
                <button type="button" aria-label="停止任务" disabled={stopping} onClick={() => void stop()}>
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
