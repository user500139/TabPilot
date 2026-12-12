import React, { useEffect, useState } from 'react';

type Preferences = { reviewActions: boolean; reviewAnswers: boolean };

export function ReviewSettings({ writing, setWriting }: {
  writing: boolean;
  setWriting: (writing: boolean) => void;
}) {
  const [preferences, setPreferences] = useState<Preferences>();
  const [error, setError] = useState('');

  useEffect(() => {
    let mounted = true;
    const load = async () => {
      try {
        const value = await chrome.storage.local.get(['reviewActions', 'reviewAnswers']);
        if (mounted) setPreferences({
          reviewActions: value.reviewActions === true,
          reviewAnswers: value.reviewAnswers === true,
        });
      } catch {
        if (mounted) setError('无法读取本机复核设置，请重新打开设置。');
      }
    };
    void load();
    return () => { mounted = false; };
  }, []);

  async function change(key: keyof Preferences, value: boolean) {
    if (!preferences || writing) return;
    setError('');
    setWriting(true);
    setPreferences({ ...preferences, [key]: value });
    try {
      await chrome.storage.local.set({ [key]: value });
    } catch {
      setPreferences(preferences);
      setError('未保存复核设置，请重试。');
    } finally {
      setWriting(false);
    }
  }

  return (
    <fieldset className="review-settings" disabled={!preferences || writing}>
      <legend>操作与复核</legend>
      <label>
        <input type="checkbox" checked={!!preferences?.reviewActions}
          onChange={(e) => void change('reviewActions', e.target.checked)} />
        提交前始终确认
      </label>
      <p className="subtle">识别到提交操作时，先展示内容供你确认。</p>
      <label>
        <input type="checkbox" checked={!!preferences?.reviewAnswers}
          onChange={(e) => void change('reviewAnswers', e.target.checked)} />
        网页操作后用模型复核答复
      </label>
      <p className="subtle">每次执行最多增加一次模型请求，可能产生额外费用。</p>
      {error ? <p role="alert">{error}</p> : (
        <p className="subtle" role="status">
          {writing ? '正在保存…' : '以上选项自动保存在本机，下次执行时生效。'}
        </p>
      )}
    </fieldset>
  );
}
