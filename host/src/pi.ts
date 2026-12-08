import { createModels, type Context, type Model } from '@earendil-works/pi-ai';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { getKey, localModel, localToken, modelSettings, platformSource } from './config.js';
import { localPiModel, localProvider } from './local-llm.js';
import { restoreImageDetail } from './model-wire.js';
import { HostError } from './validation.js';

const models = createModels();
const openai = openaiProvider();
models.setProvider(openai);
models.setProvider(localProvider);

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
    // Leave reasoning effort to the API, as in the original stateless requests.
    thinkingLevelMap: { ...catalogModel?.thinkingLevelMap, off: null },
    compat: { ...catalogModel?.compat, supportsStrictMode: true, supportsAdditionalTools: false },
  };
}

export async function resolveModel(override?: unknown) {
  const settings = await modelSettings(override);
  if (settings.model === localModel) {
    const key = await localToken();
    if (!key) throw new HostError('LOCAL_LLM_TOKEN', '请先启动 LocalLLM，生成本机令牌。');
    return { kind: 'local' as const, model: localPiModel, key };
  }
  const key = await getKey(settings);
  const platform = settings.keySource === platformSource;
  if (!key && platform)
    throw new HostError('PLATFORM_KEY_UNAVAILABLE', '请先在 LocalLLM 中配置 OpenAI Platform Key。');
  if (!key) throw new HostError('KEY_REQUIRED', '请先配置 LLM API Key。');
  return { kind: 'openai' as const, model: responsesModel(settings.model), key, platform };
}

type Operation =
  | { kind: 'turn'; requireTool: boolean; input: unknown[] }
  | { kind: 'summary'; schema: object };

// Provider error bodies can include credentials or page content. Only HTTP status reaches the UI.
function requestError(status?: number) {
  if (status === 401 || status === 403)
    return new HostError('MODEL_AUTH', '模型服务拒绝授权，请检查 API Key、模型权限和账户状态。');
  if (status === 429) return new HostError('MODEL_LIMIT', '模型服务返回 429，请检查额度或调用频率。');
  if (status === 404) return new HostError('MODEL_NOT_FOUND', '找不到模型，请检查模型名称和访问权限。');
  return new HostError(
    'MODEL_REQUEST',
    status && status >= 400 ? '模型请求失败（HTTP ' + status + '）。' : '模型请求失败，请检查网络。',
  );
}

export async function complete(
  route: Awaited<ReturnType<typeof resolveModel>>,
  context: Context,
  operation: Operation,
  signal?: AbortSignal,
) {
  const requireTool = operation.kind === 'turn' && operation.requireTool;
  if (route.kind === 'local') {
    if (operation.kind === 'summary') {
      context = {
        ...context,
        systemPrompt:
          context.systemPrompt +
          '\n只返回符合此 JSON Schema 的 JSON 对象：' +
          JSON.stringify(operation.schema),
      };
    }
    const result = await models.complete(route.model, context, {
      apiKey: route.key,
      signal,
      localMode: operation.kind,
      requireTool,
    });
    if (result.stopReason !== 'stop' && result.stopReason !== 'toolUse') {
      // Only the loopback adapter sets these codes and their public, sanitized messages.
      if (result.rawStopReason && result.errorMessage)
        throw new HostError(result.rawStopReason, result.errorMessage);
      throw new HostError('LOCAL_LLM_REQUEST', 'LocalLLM 请求中断，请检查本机服务。');
    }
    return result;
  }

  let status: number | undefined;
  let responseModel: string | undefined;
  const timeout = AbortSignal.timeout(45_000);
  const result = await models.complete(route.model, context, {
    apiKey: route.key,
    headers: route.platform ? { 'OpenAI-Organization': null, 'OpenAI-Project': null } : undefined,
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    timeoutMs: 45_000,
    maxRetries: 0,
    maxTokens: operation.kind === 'turn' ? 4096 : 2500,
    toolChoice: requireTool ? 'required' : undefined,
    samplingParams:
      operation.kind === 'turn'
        ? { parallel_tool_calls: false, include: ['reasoning.encrypted_content'] }
        : {
            text: {
              format: {
                type: 'json_schema',
                name: 'conversation_summary',
                strict: true,
                schema: operation.schema,
              },
            },
          },
    onPayload(payload) {
      if (operation.kind === 'turn') restoreImageDetail(payload, operation.input);
    },
    onResponse(response) {
      status = response.status;
    },
    onProviderStreamEvent(event) {
      // Pi identifies the requested alias. The terminal event also names the serving snapshot.
      const item = event as { type: string; response?: { model?: string } };
      if (item.type === 'response.completed') responseModel = item.response?.model;
    },
  });
  if (result.stopReason === 'length' || result.rawStopReason?.startsWith('incomplete'))
    throw new HostError('MODEL_INCOMPLETE', '模型未生成完整结果，请缩小本轮输入后重试。');
  if (result.rawStopReason === 'failed')
    throw new HostError('MODEL_INCOMPLETE', '模型服务未能完成本次生成，请重试。');
  if (result.stopReason !== 'stop' && result.stopReason !== 'toolUse') throw requestError(status);
  if (responseModel) result.responseModel = responseModel;
  return result;
}
