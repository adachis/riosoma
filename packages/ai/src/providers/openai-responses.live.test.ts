import { expect, it } from 'vitest';
import { providerFor, REGISTRY } from '../index.js';
import { collect, stopOf, TOOL } from './harness.test-helpers.js';

const apiKey = process.env.RIOSOMA_TEST_AI_OPENAI_KEY?.trim();
const model =
  process.env.RIOSOMA_TEST_AI_OPENAI_MODEL?.trim() ||
  REGISTRY.find((entry) => entry.providerId === 'openai' && entry.tiers.includes('power') && entry.tools)!
    .model;

it.skipIf(!apiKey)(
  'streams one confirmed tool input from the Responses API',
  async () => {
    const parts = await collect(
      providerFor('openai').stream(
        { apiKey, timeoutMs: 60_000 },
        {
          model,
          messages: [{ role: 'user', content: 'Call find_records for table tblOrders.' }],
          tools: [TOOL],
          toolChoice: { name: TOOL.name },
          deferToolArguments: true,
          maxOutputTokens: 1024,
        },
      ),
    );
    const inputs = parts.filter((part) => part.type === 'toolCallInput');
    expect(inputs).toEqual([
      { type: 'toolCallInput', name: TOOL.name, input: expect.any(String), encoding: 'json' },
    ]);
    expect(JSON.parse(String(inputs[0]!.input))).toMatchObject({ tableId: 'tblOrders' });
    expect(stopOf(parts)).toBe('toolCalls');
  },
  120_000,
);
