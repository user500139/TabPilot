import React, { useEffect, useState } from 'react';
import { errorText, type PanelClient } from './client';
import { configStatus, configUpdate, selectedSource, type ModelConfig, type ModelSource } from './model-settings';
import { ReviewSettings } from './review-settings';

export function Settings({ client, close }: { client: PanelClient; close: () => void }) {
  const [source, setSource] = useState<ModelSource | ''>('');
  const [model, setModel] = useState('');
  const [key, setKey] = useState('');
  const [configMessage, setConfigMessage] = useState('正在连接本机组件…');
  const [saving, setSaving] = useState(true);
  const [savingReview, setSavingReview] = useState(false);

  useEffect(() => {
    void client.call<ModelConfig>('config.status').then(config => {
      setSource(selectedSource(config));
      setModel(config.model);
      setConfigMessage(configStatus(config));
    }, error => setConfigMessage(errorText(error))).finally(() => setSaving(false));
  }, [client]);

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
      setConfigMessage(errorText(e));
    } finally {
      setSaving(false);
    }
  }
  return (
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
            onClick={close}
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
  );
}
