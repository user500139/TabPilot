export type ModelSource = 'local-llm-platform' | 'local-llm' | 'keychain';
export interface ModelConfig {
  model: string;
  configured: boolean;
  keySource: ModelSource | 'environment' | null;
}

export function selectedSource(config: ModelConfig): ModelSource {
  if (config.keySource === 'local-llm-platform' || config.keySource === 'local-llm') return config.keySource;
  return 'keychain';
}

export function configStatus(config: ModelConfig) {
  if (config.keySource === 'local-llm-platform')
    return config.configured ? '已读取 LocalLLM 的 OpenAI API Key' : '请在 LocalLLM 中配置 OpenAI API Key。';
  if (config.keySource === 'local-llm')
    return config.configured ? '已配置 LocalLLM 本机令牌' : '请启动 LocalLLM，生成本机令牌。';
  if (config.keySource === 'environment') return '使用本机 OPENAI_API_KEY 环境变量';
  return config.configured ? '已配置 OpenAI API Key' : '请配置自己的 OpenAI API Key';
}

export function configUpdate(keySource: ModelSource, model: string, key: string) {
  return {
    model: keySource === 'local-llm' ? 'codex-local' : model.trim(),
    keySource,
    ...(keySource === 'keychain' && key.trim() ? { apiKey: key.trim() } : {}),
  };
}
