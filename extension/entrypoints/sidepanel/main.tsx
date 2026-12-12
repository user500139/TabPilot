import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { Conversation, HistoryMessage, Task } from '../../history/types';
import { PanelClient } from './client';
import { configStatus, configUpdate, selectedSource, type ModelConfig, type ModelSource } from './model-settings';
import './style.css';

const client = new PanelClient();
const extensionVersion = chrome.runtime.getManifest().version;
type Transcript = { messages: HistoryMessage[]; tasks: Task[] };
type Approval = { callId: string; preview: string };
const statusLabels: Record<Task['status'], string> = {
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
  const [transcript, setTranscript] = useState<Transcript>({ messages: [], tasks: [] });
  const [target, setTarget] = useState<{ origin: string; tabId?: number }>({ origin: '' });
  const { origin } = target;
  const [goal, setGoal] = useState('');
  const [active, setActive] = useState('');
  const taskRef = useRef('');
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
  const end = useRef<HTMLDivElement>(null);
  const select = (id: string) => {
    setTarget({ origin: '' });
    selection.current = id;
    setSelected(id);
  };
  async function reload(id = selection.current) {
    const list = await client.call<Conversation[]>('conversations');
    setConversations(list);
    if (!id) {
      setTranscript({ messages: [], tasks: [] });
      return;
    }
    const data = await client.call<Transcript>('transcript', { id });
    if (selection.current === id) setTranscript(data);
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
      if (event.type === 'progress') setProgress('第 ' + event.round + ' 轮 · ' + event.detail);
      if (event.type === 'confirmation') setApproval({ callId: event.callId, preview: event.preview });
      if (event.type === 'target' || event.type === 'tabChanged')
        void refreshTarget().catch((e) => setError(errText(e)));
      if (event.type === 'refresh') void reload().catch((e) => setError(errText(e)));
      if (event.type === 'disconnect' && taskRef.current) {
        setError(event.detail);
        setActive('');
        taskRef.current = '';
        setApproval(undefined);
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
  }, [transcript.messages.length, approval, active]);
  async function selectConversation(id: string) {
    setReady(false);
    try {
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
    if (taskRef.current !== id) return;
    taskRef.current = '';
    setActive('');
    setProgress('');
    setApproval(undefined);
  }
  async function drive(id: string) {
    try {
      while (taskRef.current === id) {
        const state = await client.call('step', { taskId: id });
        if (state.done) {
          clearRun(id);
          await reload();
          return;
        }
        if (state.awaiting) return;
      }
    } catch (e) {
      clearRun(id);
      setError(errText(e));
      await reload();
    }
  }
  async function start(event: React.FormEvent) {
    event.preventDefault();
    if (!goal.trim() || taskRef.current) return;
    const text = goal.trim();
    taskRef.current = 'starting';
    setActive('starting');
    setError('');
    setProgress('正在创建任务');
    try {
      const { taskId, conversationId } = await client.call('start', {
        goal: text,
        conversationId: selection.current,
      });
      if (selection.current !== conversationId) select(conversationId);
      taskRef.current = taskId;
      setActive(taskId);
      setGoal('');
      await reload(conversationId);
      await drive(taskId);
    } catch (e) {
      clearRun(taskRef.current);
      setError(errText(e));
    }
  }
  async function confirm(approved: boolean) {
    if (!approval) return;
    const { callId } = approval;
    const id = taskRef.current;
    setApproval(undefined);
    try {
      const state = await client.call('confirm', { taskId: id, callId, approved });
      if (state.done) {
        clearRun(id);
        await reload();
      } else await drive(id);
    } catch (e) {
      setError(errText(e));
    }
  }
  async function stop() {
    const id = taskRef.current;
    try {
      await client.call('stop', { taskId: id });
      clearRun(id);
      await reload();
    } catch (e) {
      setError(errText(e));
    }
  }
  return (
    <div className="shell">
      <header>
        <h1>Tab Pilot <small>v{extensionVersion}</small></h1>
        <button className="quiet" disabled={saving} onClick={() => void openSettings()}>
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
        </main>
      ) : (
        <>
          <nav>
            <select
              aria-label="历史对话"
              disabled={!!active || !ready}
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
            <button disabled={!!active || !ready} onClick={() => void selectConversation('')}>
              新对话
            </button>
          </nav>
          <div className="target">
            <span className={'dot ' + (origin ? 'bound' : '')} />
            <span>{origin || '当前没有可操作的网页'}</span>
          </div>
          <PlaywrightConnection conversationId={selected} tabId={target.tabId} origin={origin} active={!!active} onError={setError} />
          <main className="thread" aria-label="对话记录">
            {!transcript.messages.length && (
              <section className="empty">
                <h2>你想在这个网页上做什么？</h2>
                <p>发送目标后，Tab Pilot 会自动接入当前网页。</p>
              </section>
            )}
            {transcript.messages
              .filter((m) => m.role !== 'tool')
              .map((m) => (
                <article key={m.id} className={'message ' + m.role}>
                  <div className="speaker">{m.role === 'user' ? '你' : 'Tab Pilot'}</div>
                  <div>{m.text}</div>
                </article>
              ))}
            {transcript.tasks
              .filter((t) => !['running', 'awaiting_confirmation', 'completed'].includes(t.status))
              .slice(0, 3)
              .reverse()
              .map((t) => (
                <div className="notice" key={t.id}>
                  <strong>{statusLabels[t.status]}</strong>
                  <p>{t.goal}</p>
                  <p>{t.detail}</p>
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
                  <button onClick={() => void confirm(false)}>拒绝</button>
                  <button className="primary" onClick={() => void confirm(true)}>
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
          <form className="composer" onSubmit={start}>
            <textarea
              aria-label="任务目标"
              placeholder="描述目标，或接着上次的对话提问…"
              rows={3}
              value={goal}
              maxLength={16000}
              onChange={(e) => setGoal(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) e.currentTarget.form?.requestSubmit();
              }}
            />
            <div className="actions">
              {active ? (
                <button type="button" disabled={active === 'starting'} onClick={() => void stop()}>
                  停止任务
                </button>
              ) : (
                <button className="primary" disabled={!goal.trim() || !ready}>
                  发送
                </button>
              )}
            </div>
          </form>
        </>
      )}
    </div>
  );
}
createRoot(document.getElementById('root')!).render(<App />);
