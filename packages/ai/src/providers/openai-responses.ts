import type { ChatMessage, ChatRequest, ProviderConfig, StreamPart } from '../types.js';
import { errorFromWire, networkFailure, parseJson, secretsOf, unexpectedResponse } from './errors.js';
import { streamSse } from './http.js';
import { retryStream } from './retry.js';
import { parseToolArguments, schemaFor, tokenCount, toolsFor, type StopReason } from './wire.js';

export const REASONING_MODELS = /^(o\d|gpt-[56])/;

interface WireItem {
  type: string;
  id?: string;
  call_id?: string;
  name?: string;
  arguments?: string;
  encrypted_content?: string | null;
  content?: Array<{ type: string; refusal?: unknown }>;
}

interface EncryptedReasoning {
  type: 'reasoning';
  id: string;
  summary: [];
  encrypted_content: string;
}

type WireError = Parameters<typeof errorFromWire>[0];

interface WireEvent extends WireError {
  delta?: string;
  refusal?: string;
  output_index?: number;
  item_id?: string;
  item?: WireItem;
  error?: WireError;
  response?: {
    error?: WireError | null;
    output?: WireItem[];
    usage?: { input_tokens?: number; output_tokens?: number } | null;
    incomplete_details?: { reason?: string } | null;
  };
}

function isRecord(value: unknown): boolean {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readOutputItem(item: WireItem | undefined): WireItem {
  if (!item || !isRecord(item) || typeof item.type !== 'string') {
    throw unexpectedResponse('A streamed event contained an invalid output item');
  }
  if (
    item.type === 'function_call' &&
    ((item.id !== undefined && typeof item.id !== 'string') ||
      typeof item.name !== 'string' ||
      typeof item.call_id !== 'string' ||
      (item.arguments !== undefined && typeof item.arguments !== 'string'))
  ) {
    throw unexpectedResponse('A streamed event contained an invalid function call');
  }
  if (
    item.type === 'message' &&
    item.content !== undefined &&
    (!Array.isArray(item.content) ||
      item.content.some((part) => !isRecord(part) || typeof part.type !== 'string'))
  ) {
    throw unexpectedResponse('A streamed event contained invalid message content');
  }
  return item;
}

function outputIndex(index: number | undefined): number {
  if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) {
    throw unexpectedResponse('A streamed event contained an invalid output index');
  }
  return index;
}

function toInput(messages: readonly ChatMessage[]): Array<Record<string, unknown>> {
  const input: Array<Record<string, unknown>> = [];
  for (const message of messages) {
    switch (message.role) {
      case 'system':
        input.push({ role: 'developer', content: message.content });
        break;
      case 'user':
        input.push({
          role: 'user',
          content: message.attachments?.length
            ? [
                { type: 'input_text', text: message.content },
                ...message.attachments.map((file) => {
                  const data = `data:${file.mediaType};base64,${file.data}`;
                  return file.mediaType === 'application/pdf'
                    ? { type: 'input_file', filename: 'document.pdf', file_data: data }
                    : { type: 'input_image', detail: 'auto', image_url: data };
                }),
              ]
            : message.content,
        });
        break;
      case 'assistant':
        if (message.content) input.push({ role: 'assistant', content: message.content });
        for (const call of message.toolCalls ?? []) {
          const before = call.providerData?.openaiReasoningBefore;
          const after = call.providerData?.openaiReasoningAfter;
          if (Array.isArray(before)) input.push(...before);
          input.push({
            type: 'function_call',
            call_id: call.id,
            name: call.name,
            arguments: JSON.stringify(call.arguments ?? {}),
          });
          if (Array.isArray(after)) input.push(...after);
        }
        break;
      case 'tool':
        input.push({ type: 'function_call_output', call_id: message.toolCallId, output: message.content });
        break;
    }
  }
  return input;
}

function requestBody(request: ChatRequest): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: request.model,
    input: toInput(request.messages),
    stream: true,
    store: false,
  };
  if (REASONING_MODELS.test(request.model)) {
    // Both registered tiers support low effort.  Pro models require a higher setting.
    if (!request.model.endsWith('-chat-latest')) {
      body.reasoning = { effort: /-pro(?:-|$)/.test(request.model) ? 'high' : 'low' };
      body.include = ['reasoning.encrypted_content'];
    }
  } else if (request.temperature !== undefined) body.temperature = request.temperature;
  if (request.maxOutputTokens) body.max_output_tokens = request.maxOutputTokens;
  const tools = toolsFor(request);
  if (tools.length) {
    body.tools = tools.map((tool) => ({
      type: 'function',
      name: tool.name,
      description: tool.description,
      parameters: schemaFor(tool.parameters),
      // Retain optional fields and schemas that the caller validates locally.
      strict: false,
    }));
    body.tool_choice = request.toolChoice ? { type: 'function', name: request.toolChoice.name } : 'auto';
    if (request.toolChoice) body.parallel_tool_calls = false;
  }
  return body;
}

/** Keep reasoning items in output order when the caller sends the tool calls back. */
function* toolParts(
  items: readonly WireItem[],
  request: ChatRequest,
  secrets: readonly string[],
): Generator<StreamPart> {
  let reasoning: EncryptedReasoning[] = [];
  const calls: Array<{ item: WireItem; before: EncryptedReasoning[] }> = [];
  for (const item of items) {
    if (
      item.type === 'reasoning' &&
      typeof item.id === 'string' &&
      item.id &&
      typeof item.encrypted_content === 'string' &&
      item.encrypted_content
    ) {
      reasoning.push({
        type: 'reasoning',
        id: item.id,
        summary: [],
        encrypted_content: item.encrypted_content,
      });
    } else if (item.type === 'function_call') {
      calls.push({ item, before: reasoning });
      reasoning = [];
    }
  }
  for (const [index, { item, before }] of calls.entries()) {
    if (!item.name || !item.call_id) throw unexpectedResponse('A function call arrived without a name or ID');
    const raw = item.arguments ?? '';
    if (request.deferToolArguments) {
      yield { type: 'toolCallInput', name: item.name, input: raw, encoding: 'json' };
      continue;
    }
    const after = index === calls.length - 1 ? reasoning : [];
    yield {
      type: 'toolCall',
      call: {
        id: item.call_id,
        name: item.name,
        arguments: parseToolArguments(raw, secrets, item.name),
        ...(before.length || after.length
          ? { providerData: { openaiReasoningBefore: before, openaiReasoningAfter: after } }
          : {}),
      },
    };
  }
}

function streamError(failure: WireError, secrets: readonly string[]) {
  if (
    !isRecord(failure) ||
    (failure.type != null && typeof failure.type !== 'string') ||
    (failure.message != null && typeof failure.message !== 'string') ||
    (failure.code != null && typeof failure.code !== 'string' && typeof failure.code !== 'number')
  ) {
    return unexpectedResponse('A streamed event contained an invalid error');
  }
  const type = failure.type === 'error' ? undefined : failure.type;
  const code = typeof failure.code === 'string' ? failure.code : undefined;
  return errorFromWire(
    { ...failure, type: type ?? (code === 'invalid_prompt' ? 'invalid_request_error' : code) },
    secrets,
  );
}

export function streamResponses(url: string, config: ProviderConfig, request: ChatRequest) {
  return retryStream(() => responses(url, config, request), {
    signal: request.signal,
    retries: request.retries,
  });
}

async function* responses(
  url: string,
  config: ProviderConfig,
  request: ChatRequest,
): AsyncGenerator<StreamPart> {
  const secrets = secretsOf(config);
  const events = streamSse({
    url,
    headers: config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {},
    body: requestBody(request),
    config,
    signal: request.signal,
  });
  const bufferedCalls = new Map<number, WireItem>();
  const completedItems = new Map<number, WireItem>();
  let refused = false;
  let refusalStreamed = false;
  let refusalDone = '';
  for await (const event of events) {
    const data = event.data.trim();
    if (!data || data === '[DONE]') continue;
    const chunk = parseJson<WireEvent>(data, secrets, 'A streamed event');
    if (!isRecord(chunk)) throw unexpectedResponse('A streamed event was not a JSON object');
    const type = chunk.type ?? event.event;
    if (typeof type !== 'string' || !type) throw unexpectedResponse('A streamed event had no valid type');
    switch (type) {
      case 'response.output_text.delta':
        if (typeof chunk.delta !== 'string')
          throw unexpectedResponse('A streamed text delta was not a string');
        if (chunk.delta) yield { type: 'text', delta: chunk.delta };
        break;
      case 'response.refusal.delta':
        if (typeof chunk.delta !== 'string')
          throw unexpectedResponse('A streamed refusal delta was not a string');
        refused = true;
        // The refusal is the reply the person reads; dropping it leaves a blank answer.
        if (chunk.delta) {
          refusalStreamed = true;
          yield { type: 'text', delta: chunk.delta };
        }
        break;
      case 'response.refusal.done':
        if (chunk.refusal !== undefined && typeof chunk.refusal !== 'string')
          throw unexpectedResponse('A streamed refusal was not a string');
        refused = true;
        if (chunk.refusal) refusalDone = chunk.refusal;
        break;
      case 'response.output_item.added': {
        const index = outputIndex(chunk.output_index);
        const item = readOutputItem(chunk.item);
        if (item.type === 'function_call') bufferedCalls.set(index, item);
        break;
      }
      case 'response.output_item.done': {
        const index = outputIndex(chunk.output_index);
        const item = readOutputItem(chunk.item);
        const buffered = bufferedCalls.get(index);
        if (
          item.type === 'function_call' &&
          item.arguments === undefined &&
          buffered &&
          buffered.id === item.id &&
          buffered.call_id === item.call_id &&
          buffered.name === item.name
        ) {
          item.arguments = buffered.arguments;
        }
        completedItems.set(index, item);
        bufferedCalls.delete(index);
        break;
      }
      case 'response.function_call_arguments.delta': {
        const index = outputIndex(chunk.output_index);
        if (
          typeof chunk.delta !== 'string' ||
          (chunk.item_id !== undefined && typeof chunk.item_id !== 'string')
        ) {
          throw unexpectedResponse('A streamed event contained an invalid function call delta');
        }
        const item = bufferedCalls.get(index);
        if (item && (chunk.item_id === undefined || chunk.item_id === item.id)) {
          item.arguments = (item.arguments ?? '') + chunk.delta;
        }
        break;
      }
      case 'response.failed':
        throw streamError(chunk.response?.error ?? {}, secrets);
      case 'error':
        throw streamError(chunk.error ?? chunk, secrets);
      case 'response.incomplete':
      case 'response.completed': {
        const response = chunk.response;
        if (!response || !isRecord(response)) {
          throw unexpectedResponse('A terminal event contained an invalid response');
        }
        const reason = response.incomplete_details?.reason;
        const incomplete = type === 'response.incomplete';
        if (incomplete && reason !== 'max_output_tokens' && reason !== 'content_filter') {
          throw unexpectedResponse(
            'The provider reported an incomplete response without a recognized reason',
          );
        }
        if (response.output !== undefined && !Array.isArray(response.output)) {
          throw unexpectedResponse('A terminal event contained invalid output');
        }
        // Use item completions only when the terminal event omits its output.
        const items =
          response.output?.map(readOutputItem) ??
          [...completedItems.entries()].sort(([a], [b]) => a - b).map(([, item]) => item);
        let stop: StopReason = 'end';
        if (incomplete && reason === 'max_output_tokens') {
          stop = 'length';
          yield { type: 'outputLimit' };
        } else if (
          incomplete ||
          refused ||
          items.some(
            (item) => item.type === 'message' && item.content?.some((part) => part.type === 'refusal'),
          )
        ) {
          stop = 'filtered';
        } else if (items.some((item) => item.type === 'function_call')) {
          stop = 'toolCalls';
          yield* toolParts(items, request, secrets);
        }
        // A refusal that never streamed its deltas still carries its words in the final items
        // or the done event; show them rather than an empty reply.
        if (!refusalStreamed) {
          const fromItems = items.flatMap((item) =>
            item.type === 'message'
              ? (item.content ?? []).flatMap((part) =>
                  part.type === 'refusal' && typeof part.refusal === 'string' && part.refusal
                    ? [part.refusal]
                    : [],
                )
              : [],
          );
          const refusalText = fromItems.join('') || refusalDone;
          if (refusalText) yield { type: 'text', delta: refusalText };
        }
        const usage = response.usage;
        if (usage) {
          yield {
            type: 'usage',
            inputTokens: tokenCount(usage.input_tokens),
            outputTokens: tokenCount(usage.output_tokens),
          };
        }
        yield { type: 'done', stop };
        return;
      }
    }
  }
  // EOF cannot distinguish a complete answer from a disconnected stream or a partial tool call.
  throw networkFailure(new Error('The provider stream ended before a final response event'), secrets);
}
