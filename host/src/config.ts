import { AsyncEntry } from '@napi-rs/keyring';
import { mkdir, open, readFile, rename, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import { HostError, string } from './validation.js';

const directory =
  process.env.TAB_PILOT_CONFIG_DIR || path.join(homedir(), 'Library', 'Application Support', 'Tab Pilot');
const configPath = path.join(directory, 'settings.json');
const defaultModel = 'gpt-5.4-mini';
export const localModel = 'codex-local';
const localDir = path.join(homedir(), 'Library', 'Application Support', 'LocalLLM');
const localTokenFile = path.join(localDir, 'api-token');
export const platformSource = 'local-llm-platform';
type Settings = { model: string; keySource?: typeof platformSource };

export async function localToken(): Promise<string | null> {
  try {
    return (await readFile(localTokenFile, 'utf8')).trim() || null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new HostError('LOCAL_LLM_TOKEN', '无法读取 LocalLLM 的本机令牌。');
  }
}

export async function modelSettings(override?: unknown): Promise<Settings> {
  let settings: Settings;
  try {
    const data = JSON.parse(await readFile(configPath, 'utf8'));
    if (data.keySource !== undefined && data.keySource !== platformSource)
      throw new Error('Invalid credential source');
    settings = { model: string(data.model, 150, 'model').trim(), keySource: data.keySource };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      throw new HostError('CONFIG_READ', '无法读取本机模型配置。');
    settings = { model: process.env.TAB_PILOT_MODEL?.trim() || defaultModel };
  }
  if (override !== undefined) settings.model = string(override, 150, 'model').trim();
  if (settings.keySource === platformSource && settings.model === localModel)
    throw new HostError('INVALID_PARAMS', 'Platform API Key 需要使用 OpenAI API 模型。');
  return settings;
}

async function platformKey(): Promise<string | null> {
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  let file;
  try {
    file = await open(path.join(localDir, 'openai-api-key'), flags);
    const info = await file.stat();
    if (
      !info.isFile() ||
      info.uid !== process.getuid?.() ||
      info.nlink !== 1 ||
      (info.mode & 0o777) !== 0o600 ||
      info.size > 2050
    )
      throw new Error('Invalid credential file');
    const key = (await file.readFile('utf8')).replace(/\r?\n$/, '');
    if (!/^[!-~]{1,2048}$/.test(key)) throw new Error('Invalid credential');
    return key;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new HostError(
      'PLATFORM_KEY_UNAVAILABLE',
      '无法读取 LocalLLM 保存的 OpenAI Platform Key，请检查密钥文件和权限。',
    );
  } finally {
    await file?.close();
  }
}

async function credentials(settings: Settings) {
  if (settings.keySource === platformSource) return { key: await platformKey(), source: platformSource };
  const fallback = process.env.OPENAI_API_KEY?.trim();
  try {
    const key = await new AsyncEntry('com.tabpilot.host', 'openai').getPassword();
    if (key) return { key, source: 'keychain' };
  } catch {
    if (!fallback) throw new HostError('KEYCHAIN_UNAVAILABLE', '无法读取系统钥匙串，请检查访问权限。');
  }
  return { key: fallback || null, source: fallback ? 'environment' : null };
}

export async function getKey(settings: Settings): Promise<string | null> {
  return (await credentials(settings)).key;
}

export async function status() {
  const settings = await modelSettings();
  const { model } = settings;
  if (model === localModel) {
    return { configured: Boolean(await localToken()), model, keySource: 'local-llm' };
  }
  const credential = await credentials(settings);
  return { configured: Boolean(credential.key), model, keySource: credential.source };
}

export async function saveConfig(input: Record<string, unknown>) {
  const current = await modelSettings();
  const model = input.model === undefined ? current.model : string(input.model, 150, 'model').trim();
  const source = input.keySource;
  if (source !== undefined && source !== platformSource && source !== 'keychain' && source !== 'local-llm')
    throw new HostError('INVALID_PARAMS', '未知的模型凭据来源。');
  if (
    (source === 'local-llm' && model !== localModel) ||
    (source && source !== 'local-llm' && model === localModel)
  )
    throw new HostError('INVALID_PARAMS', '模型与所选的凭据来源不匹配。');
  const usePlatform =
    source === platformSource ||
    (source === undefined &&
      model !== localModel &&
      input.apiKey === undefined &&
      current.keySource === platformSource);
  if (input.apiKey !== undefined) {
    if (model === localModel || usePlatform)
      throw new HostError('INVALID_PARAMS', '所选路线读取 LocalLLM 已保存的凭据，API Key 输入框应留空。');
    const apiKey = string(input.apiKey, 1024, 'API Key').trim();
    if (/[\s\x00-\x1f]/.test(apiKey)) throw new HostError('INVALID_PARAMS', 'API Key 格式不正确。');
    try {
      await new AsyncEntry('com.tabpilot.host', 'openai').setPassword(apiKey);
    } catch {
      throw new HostError('KEYCHAIN_UNAVAILABLE', '无法保存 API Key，请检查系统钥匙串。');
    }
  }
  if (
    input.model !== undefined ||
    source !== undefined ||
    (current.keySource === platformSource && !usePlatform)
  ) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const tmp = configPath + '.' + randomUUID();
    await writeFile(
      tmp,
      JSON.stringify({ model, keySource: usePlatform ? platformSource : undefined }) + '\n',
      { mode: 0o600 },
    );
    await rename(tmp, configPath);
  }
  return status();
}
