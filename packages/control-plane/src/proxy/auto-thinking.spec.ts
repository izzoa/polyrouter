import { getAdapter } from '@polyrouter/data-plane';
import { readThinkingControl, sanitizeThinkingTrace } from '@polyrouter/shared';
import { autoThinkingFor, hasClientThinkingControl } from './auto-thinking';

const target = {
  baseUrl: 'https://api.openai.com/v1',
  protocol: 'openai_compatible',
  kind: 'api_key',
  model: 'gpt-6-luna',
  maxTokensSpelling: 'max_completion_tokens',
  levels: ['low', 'medium', 'high'],
};
const chat = getAdapter('openai');
const wire = { model: 'auto', messages: [{ role: 'user', content: 'Review the summary' }] };

describe('native Chat Completions auto effort', () => {
  it.each(['low', 'medium', 'high'] as const)('adds only the verified %s wire field', (effort) => {
    const ir = chat.requestIn(wire);
    const selected = autoThinkingFor({ effort, clientControls: false }, target)(ir);
    expect(chat.requestOut(selected.ir)).toEqual({
      ...(chat.requestOut(ir) as object),
      reasoning_effort: effort,
    });
    expect(selected.policy).toEqual({ source: 'agent', effort, disposition: 'applied' });
  });

  it.each([
    { reasoning_effort: 'none' },
    { reasoning: { enabled: false } },
    { reasoning: { max_tokens: 64 } },
    { reasoning_effort: 'unknown future value' },
    { reasoning: { mode: 'adaptive' } },
  ])('reserves client controls even when normalization drops them: %j', (fields) => {
    const body = { ...wire, ...fields };
    const ir = chat.requestIn(body);
    const clientControls = hasClientThinkingControl(readThinkingControl('openai', body));
    const selected = autoThinkingFor({ effort: 'medium', clientControls }, target)(ir);
    expect(selected.ir).toBe(ir);
    expect(selected.policy.disposition).toBe('client_precedence');
  });

  it.each([
    { temperature: 0.5 },
    { top_p: 0.5 },
    { max_completion_tokens: 512 },
    { response_format: { type: 'json_object' } },
    { tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }] },
  ])('keeps the provider default for unverified request options: %j', (fields) => {
    const ir = chat.requestIn({ ...wire, ...fields });
    const selected = autoThinkingFor({ effort: 'medium', clientControls: false }, target)(ir);
    expect(selected.ir).toBe(ir);
    expect(selected.policy.disposition).toBe('incompatible_request');
  });

  it('lets valid presentation options and a native generous output budget through', () => {
    const body = { ...wire, reasoning: { exclude: true }, max_completion_tokens: 25_000 };
    const ir = chat.requestIn(body);
    const selected = autoThinkingFor(
      {
        effort: 'low',
        clientControls: hasClientThinkingControl(readThinkingControl('openai', body)),
      },
      target,
    )(ir);
    expect(chat.requestOut(selected.ir)).toMatchObject({
      reasoning_effort: 'low',
      max_completion_tokens: 25_000,
    });
  });

  it('checks each fallback target independently and persists the closed disposition', () => {
    const request = chat.requestIn(wire);
    const chosen = { effort: 'medium', clientControls: false } as const;
    const failedProfile = autoThinkingFor(chosen, {
      ...target,
      baseUrl: 'https://openrouter.ai/api/v1',
    })(request);
    expect(failedProfile.ir).toBe(request);
    expect(failedProfile.policy.disposition).toBe('unsupported_target');
    const next = autoThinkingFor(chosen, target)(request);
    const stored = sanitizeThinkingTrace({
      requested: {},
      attempts: [
        {
          leg: 'primary',
          index: 1,
          sent: { effort: 'medium' },
          policy: { ...next.policy, agentId: 'drop' },
        },
      ],
    });
    expect(stored?.attempts[0]?.policy).toEqual(next.policy);
  });
});
