import type { ProviderAdapter } from '../types.js';
import { baseUrlFor } from './http.js';
import { chatCompletionsProvider } from './openai-compatible.js';
import { REASONING_MODELS, streamResponses } from './openai-responses.js';
import { registerProvider } from './registry.js';

/** The endpoint Rio talks to unless the organization points it somewhere else. */
export const OPENAI_BASE_URL = 'https://api.openai.com/v1';

const compatible = chatCompletionsProvider({
  id: 'openai',
  name: 'OpenAI',
  baseUrl: OPENAI_BASE_URL,
  // The renamed cap is what this API accepts; the older name is refused on current models.
  maxTokensField: 'max_completion_tokens',
  // Usage only arrives in a final, otherwise empty chunk when the call asks for it.
  requestStreamUsage: true,
  // Reasoning models take only their default temperature.
  defaultTemperatureOnly: REASONING_MODELS,
  // Current GPT models refuse function tools on this API while reasoning, and say to turn it off.
  toolsReasoning: { models: /^gpt-(5|6)/, effort: 'none' },
  footprintProvider: 'openai',
});

export const openaiProvider: ProviderAdapter = {
  ...compatible,
  stream(config, request) {
    return baseUrlFor(config, OPENAI_BASE_URL) === OPENAI_BASE_URL
      ? streamResponses(`${OPENAI_BASE_URL}/responses`, config, request)
      : compatible.stream(config, request);
  },
};
registerProvider(openaiProvider);
