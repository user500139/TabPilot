import { useEffect, useState } from 'react';
import { readPreferences, type Preferences } from '../../preferences';

// A running turn keeps its screenshot mode until the next user message.
export function ScreenshotMode({ active }: { active: boolean }) {
  const [raw, setRaw] = useState<boolean>();
  useEffect(() => {
    if (active) return;
    let current = true;
    const refresh = () => {
      void readPreferences().then(
        value => { if (current) setRaw(value.rawScreenshots); },
        () => { if (current) setRaw(undefined); },
      );
    };
    refresh();
    chrome.storage.local.onChanged.addListener(refresh);
    return () => {
      current = false;
      chrome.storage.local.onChanged.removeListener(refresh);
    };
  }, [active]);
  if (raw === undefined) return null;
  return (
    <span title={raw
      ? '截图会将网页可见内容直接发送给模型，包括可能出现的敏感信息。可在模型设置里关闭。'
      : '截图会遮挡可识别的敏感区域。可在模型设置里更改。'}>
      {raw ? '截图不遮挡' : '截图遮罩已开'}
    </span>
  );
}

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
        const value = await readPreferences();
        if (mounted) setPreferences(value);
      } catch {
        if (mounted) setError('无法读取本机偏好，请重新打开设置。');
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
      setError('未保存本机偏好，请重试。');
    } finally {
      setWriting(false);
    }
  }

  return (
    <fieldset className="review-settings" disabled={!preferences || writing}>
      <legend>操作、复核与截图</legend>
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
      <label>
        <input type="checkbox" checked={!!preferences?.rawScreenshots}
          aria-describedby="raw-screenshot-warning"
          onChange={(e) => void change('rawScreenshots', e.target.checked)} />
        发送原始网页截图
      </label>
      <p className="subtle" id="raw-screenshot-warning">
        默认开启。网页上的验证码、密钥等可能随原图发送给模型。关闭后，新截图会遮挡可识别的敏感区域。
      </p>
      <p className="subtle">Pi 在本机明文保存对话、工具参数和结果，包括截图和表单内容。同一对话的后续请求可能再次发送这些内容。</p>
      {error ? <p role="alert">{error}</p> : (
        <p className="subtle" role="status">
          {writing ? '正在保存…' : '以上选项自动保存在本机，下次执行时生效。'}
        </p>
      )}
    </fieldset>
  );
}
