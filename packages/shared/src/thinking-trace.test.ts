import { describe, expect, it } from 'vitest';
import { readThinkingControl, type ThinkingWire } from './thinking-trace';

describe('thinking control metadata', () => {
  it.each<[ThinkingWire, unknown, unknown]>([
    ['openai', { reasoning_effort: 'high', reasoning: { effort: 'low' } }, { effort: 'high' }],
    [
      'openai',
      { reasoning_effort: '', reasoning: { effort: 'low' } },
      { effort: 'low', unrecognized: true },
    ],
    ['openai', { reasoning_effort: true, reasoning: { effort: 'low' } }, { unrecognized: true }],
    [
      'openai',
      { reasoning: { enabled: false, max_tokens: 0, exclude: false } },
      { enabled: false, budgetTokens: 0, exclude: false },
    ],
    [
      'openai',
      { reasoning: { effort: 'arbitrary input', max_tokens: -1 } },
      { unrecognized: true },
    ],
    [
      'openai_responses',
      { reasoning: { effort: 'none', mode: 'pro' } },
      { effort: 'none', mode: 'pro' },
    ],
    [
      'anthropic',
      { thinking: { type: 'adaptive' }, output_config: { effort: 'high' } },
      { mode: 'adaptive', effort: 'high' },
    ],
    [
      'anthropic',
      { thinking: { type: 'enabled', budget_tokens: 4096 } },
      { mode: 'enabled', budgetTokens: 4096 },
    ],
    ['anthropic', { thinking: { type: 'disabled' } }, { mode: 'disabled' }],
    ['anthropic', { thinking: { unknown: 'arbitrary input' } }, { unrecognized: true }],
    ['anthropic', { output_config: { format: { type: 'json_schema' } } }, {}],
    ['openai', { reasoning: null }, { unrecognized: true }],
  ])('reads safe %s metadata from %j', (wire, request, expected) => {
    expect(readThinkingControl(wire, request)).toEqual(expected);
  });
});
