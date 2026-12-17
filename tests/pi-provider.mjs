import {
  createProvider,
  createAssistantMessageEventStream,
  envApiKeyAuth,
  getCurrentTools,
} from '@earendil-works/pi-ai';

// Deterministic transport only. Pi drives the actual session and tool loop.
export function fixtureRoute(sample, contextWindow = 128000) {
  const model = {
    provider: 'tabpilot-fixture',
    api: 'tabpilot-fixture-chat',
    id: 'fixture',
    name: 'fixture',
    baseUrl: 'http://127.0.0.1',
    input: ['text', 'image'],
    reasoning: false,
    contextWindow,
    maxTokens: 4096,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  function stream(_model, context, options) {
    const result = createAssistantMessageEventStream();
    const message = {
      role: 'assistant',
      api: model.api,
      provider: model.provider,
      model: model.id,
      timestamp: Date.now(),
      content: [],
      stopReason: 'stop',
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { ...model.cost, total: 0 },
      },
    };
    void (async () => {
      try {
        const data = await sample({
          messages: context.messages,
          tools: getCurrentTools(context.messages),
          signal: options.signal,
        });
        result.push({ type: 'start', partial: message });
        if (data.name) {
          const part = {
            type: 'toolCall',
            id: data.id ?? crypto.randomUUID(),
            name: data.name,
            arguments: data.args ?? {},
          };
          message.content = [part];
          message.stopReason = 'toolUse';
          result.push({ type: 'toolcall_end', contentIndex: 0, toolCall: part, partial: message });
        } else {
          message.content = [{ type: 'text', text: data.text }];
          result.push({ type: 'text_end', contentIndex: 0, content: data.text, partial: message });
        }
        message.usage.input = message.usage.totalTokens = data.tokens ?? 250;
        result.push({ type: 'done', reason: message.stopReason, message });
      } catch (error) {
        message.errorMessage = error.message;
        message.stopReason = options.signal?.aborted ? 'aborted' : 'error';
        result.push({ type: 'error', reason: message.stopReason, error: message });
      } finally {
        result.end();
      }
    })();
    return result;
  }
  const provider = createProvider({
    id: model.provider,
    name: 'fixture',
    baseUrl: model.baseUrl,
    auth: { apiKey: envApiKeyAuth('fixture', []) },
    models: [model],
    api: { stream, streamSimple: stream },
  });
  return async () => ({ model, provider, key: 'test-private-key' });
}

// Keep the text of Pi messages for assertions in scripted tests.
export function asFixtureInput({ messages, tools }) {
  const input = messages
    .filter((m) => m.role !== 'system')
    .map((m) => {
      const content =
        typeof m.content === 'string'
          ? m.content
          : (m.content
              ?.filter((p) => p.type !== 'image')
              .map((p) => p.text ?? JSON.stringify(p))
              .join('\n') ?? '');
      return { role: m.role, content };
    });
  return { input, tools: tools.map((t) => ({ name: t.name })) };
}
