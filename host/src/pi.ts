import { type Model } from '@earendil-works/pi-ai';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { getKey, localModel, localToken, modelSettings, platformSource } from './config.js';
import { localPiModel } from './local-llm.js';
import { HostError } from './validation.js';

const openai = openaiProvider();

function responsesModel(id: string): Model<'openai-responses'> {
  // Settings also accept API aliases and snapshots outside Pi's bundled catalog.
  const catalogModel = openai.getModels().find((model) => model.id === id);
  return {
    ...(catalogModel ?? {
      api: 'openai-responses',
      provider: openai.id,
      baseUrl: 'https://api.openai.com/v1',
      input: ['text', 'image'],
      reasoning: false,
      contextWindow: 0,
      maxTokens: 4096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    }),
    id,
    name: catalogModel?.name ?? id,
    // Let the API choose reasoning effort when the user has not set one.
    thinkingLevelMap: { ...catalogModel?.thinkingLevelMap, off: null },
    compat: { ...catalogModel?.compat, supportsStrictMode: true, supportsAdditionalTools: false },
  };
}

export async function resolveModel() {
  const settings = await modelSettings();
  if (settings.model === localModel) {
    const key = await localToken();
    if (!key) throw new HostError('LOCAL_LLM_TOKEN', '请先启动 LocalLLM，生成本机令牌。');
    return { model: localPiModel, key };
  }
  const key = await getKey(settings);
  const platform = settings.keySource === platformSource;
  if (!key && platform)
    throw new HostError('PLATFORM_KEY_UNAVAILABLE', '请先在 LocalLLM 中配置 OpenAI Platform Key。');
  if (!key) throw new HostError('KEY_REQUIRED', '请先配置 LLM API Key。');
  // Keep local sessions on their own provider. OpenAI summaries reuse the selected account.
  return { model: responsesModel(settings.model), compactionModel: responsesModel('gpt-6.1-sol'), key, platform };
}
