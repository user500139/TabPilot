import type {
  Api,
  AssistantMessage,
  Context,
  ImageContent,
  JsonObject,
  Model,
  TextContent,
  TextSignatureV1,
  Tool,
  ToolCall,
  Usage,
} from '@earendil-works/pi-ai';
import { randomUUID } from 'node:crypto';
import { HostError, record, string } from './validation.js';

const emptyUsage: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

type WireOutput =
  | ({ type: 'reasoning' } & Record<string, unknown>)
  | {
      type: 'function_call';
      call_id: string;
      id?: string;
      name: string;
      arguments: string;
      status: 'completed';
    }
  | {
      type: 'message';
      role: 'assistant';
      status: 'completed';
      id: string;
      phase?: TextSignatureV1['phase'];
      content: { type: 'output_text'; text: string; annotations: never[] }[];
    };

function contentParts(content: unknown): (TextContent | ImageContent)[] {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  if (!Array.isArray(content)) throw new HostError('INVALID_PARAMS', '消息缺少内容。');
  return content.map((value) => {
    const part = record(value);
    if ((part.type === 'input_text' || part.type === 'output_text') && typeof part.text === 'string')
      return { type: 'text', text: part.text };
    if (part.type === 'refusal' && typeof part.refusal === 'string')
      return { type: 'text', text: part.refusal };
    if (part.type === 'input_image' && typeof part.image_url === 'string') {
      const match = /^data:(image\/[\w.+-]+);base64,([\s\S]+)$/.exec(part.image_url);
      if (match) return { type: 'image', mimeType: match[1], data: match[2] };
    }
    throw new HostError('INVALID_PARAMS', '消息包含不支持的内容。');
  });
}

function toolDeclaration(value: unknown): Tool {
  const tool = record(value);
  if (tool.type !== 'function') throw new HostError('INVALID_PARAMS', '仅接受已注册的函数工具。');
  return {
    name: string(tool.name, 128, 'tool name'),
    description: typeof tool.description === 'string' ? tool.description : '',
    parameters: record(tool.parameters),
    constrainedSampling: tool.strict === true ? { type: 'json_schema', strict: 'require' } : false,
  };
}

function toolArguments(value: unknown): JsonObject {
  try {
    if (typeof value === 'string') return record(JSON.parse(value)) as JsonObject;
  } catch {
    /* Only the input format error may cross the native messaging boundary. */
  }
  throw new HostError('INVALID_PARAMS', '工具调用参数必须是 JSON 对象。');
}

// The extension replays Responses items. In pi, reasoning, text and calls from one
// reply belong to a single assistant message, and a result refers to the full pi call ID.
export function turnContext(
  model: Model<Api>,
  instructions: string,
  input: unknown[],
  tools: unknown[],
): Context {
  const messages: Context['messages'] = [];
  const calls = new Map<string, ToolCall>();
  const timestamp = Date.now();
  function assistant(): AssistantMessage {
    const last = messages.at(-1);
    if (last?.role === 'assistant') return last;
    const message: AssistantMessage = {
      role: 'assistant',
      api: model.api,
      provider: model.provider,
      model: model.id,
      content: [],
      timestamp,
      stopReason: 'stop',
      usage: emptyUsage,
    };
    messages.push(message);
    return message;
  }

  for (const item of input) {
    const entry = record(item);
    if (entry.type === 'reasoning') {
      assistant().content.push({
        type: 'thinking',
        thinking: '',
        thinkingSignature: JSON.stringify(entry),
      });
    } else if (entry.type === 'function_call') {
      const callId = string(entry.call_id, 1024, 'call_id');
      const call: ToolCall = {
        type: 'toolCall',
        id: entry.id ? callId + '|' + string(entry.id, 1024, 'id') : callId,
        name: string(entry.name, 128, 'tool name'),
        arguments: toolArguments(entry.arguments),
      };
      calls.set(callId, call);
      const message = assistant();
      message.content.push(call);
      message.stopReason = 'toolUse';
    } else if (entry.type === 'function_call_output') {
      const call = calls.get(string(entry.call_id, 1024, 'call_id'));
      if (!call) throw new HostError('INVALID_PARAMS', '工具结果找不到对应的调用。');
      messages.push({
        role: 'toolResult',
        toolCallId: call.id,
        toolName: call.name,
        content: contentParts(entry.output),
        isError: false,
        timestamp,
      });
    } else if (entry.role === 'user') {
      const content = typeof entry.content === 'string' ? entry.content : contentParts(entry.content);
      messages.push({ role: 'user', content, timestamp });
    } else {
      const parts = contentParts(entry.content);
      if (parts.some((part) => part.type === 'image'))
        throw new HostError('INVALID_PARAMS', '仅用户消息或工具结果支持图片。');
      const text = parts
        .filter((part) => part.type === 'text')
        .map((part) => part.text)
        .join('');
      if (entry.role === 'assistant') {
        const textSignature =
          typeof entry.id === 'string'
            ? JSON.stringify({ v: 1, id: entry.id, phase: entry.phase })
            : undefined;
        assistant().content.push({ type: 'text', text, textSignature });
      } else if (entry.role === 'system' || entry.role === 'developer') {
        messages.push({ role: 'system', content: text, timestamp });
      } else {
        throw new HostError('INVALID_PARAMS', '不支持此消息角色。');
      }
    }
  }
  return { systemPrompt: instructions, messages, tools: tools.map(toolDeclaration) };
}

function textIdentity(signature?: string): Pick<TextSignatureV1, 'id' | 'phase'> {
  if (!signature) return { id: 'msg_' + randomUUID() };
  if (!signature.startsWith('{')) return { id: signature };
  const { id, phase } = JSON.parse(signature) as TextSignatureV1;
  return { id, ...(phase ? { phase } : {}) };
}

export function turnResult(message: AssistantMessage) {
  const output: WireOutput[] = [];
  let hasCall = false;
  for (const block of message.content) {
    if (block.type === 'toolCall') {
      if (hasCall || block.argumentsError || !block.id || !block.name)
        throw new HostError('MODEL_DECISION', '模型必须每轮只返回一个有效的工具调用。');
      hasCall = true;
      const [call_id, id] = block.id.split('|');
      output.push({
        type: 'function_call',
        call_id,
        ...(id ? { id } : {}),
        name: block.name,
        arguments: JSON.stringify(block.arguments),
        status: 'completed',
      });
    } else if (block.type === 'text') {
      output.push({
        type: 'message',
        role: 'assistant',
        status: 'completed',
        ...textIdentity(block.textSignature),
        content: [{ type: 'output_text', text: block.text, annotations: [] }],
      });
    } else if (block.thinkingSignature) {
      const reasoning = record(JSON.parse(block.thinkingSignature));
      if (reasoning.type === 'reasoning') output.push({ ...reasoning, type: 'reasoning' });
    }
  }
  if (
    !hasCall &&
    !output.some((item) => item.type === 'message' && item.content.some((part) => part.text.trim()))
  )
    throw new HostError('MODEL_INCOMPLETE', '模型未返回工具调用或可显示的回复。');
  const { input, output: outputTokens, cacheRead, cacheWrite, totalTokens } = message.usage;
  return {
    output,
    model: message.responseModel || message.model,
    responseId: message.responseId,
    // pi subtracts cache hits and writes from input. Responses counts them in input_tokens.
    ...(totalTokens || input || outputTokens || cacheRead || cacheWrite
      ? { usage: { input_tokens: input + cacheRead + cacheWrite, output_tokens: outputTokens } }
      : {}),
  };
}

// pi's ImageContent carries the pixels and MIME type; Responses also accepts
// a per-image detail setting. Put it back after pi has rendered the input.
export function restoreImageDetail(payload: unknown, input: unknown[]): void {
  function* images(items: unknown[]) {
    for (const item of items) {
      const entry = record(item);
      const parts = entry.type === 'function_call_output' ? entry.output : entry.content;
      if (!Array.isArray(parts)) continue;
      for (const value of parts) {
        const part = record(value);
        if (part.type === 'input_image') yield part;
      }
    }
  }
  const target = record(payload).input;
  if (!Array.isArray(target)) return;
  const originals = images(input);
  for (const image of images(target)) {
    const original = originals.next().value;
    if (original && original.image_url === image.image_url && original.detail !== undefined)
      image.detail = original.detail;
  }
}
