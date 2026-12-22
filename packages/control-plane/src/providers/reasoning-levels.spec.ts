import {
  ANTHROPIC_EFFORT_TARGET_VERIFIED,
  effortFamilyOf,
  effortFitsSameFamily,
  effortLevelsFor,
  resolveModelReasoningLevels,
} from './reasoning-levels';

describe('resolveModelReasoningLevels', () => {
  it('reads the owner setting first, then the bundled table by exact key, else unknown', () => {
    const chatgpt = { baseUrl: 'https://chatgpt.com/backend-api/codex' };
    expect(
      resolveModelReasoningLevels(
        { externalModelId: 'gpt-6-luna', ownerReasoningEfforts: ['low'] },
        chatgpt,
      ),
    ).toEqual({ levels: ['low'], source: 'owner' });
    expect(
      resolveModelReasoningLevels(
        { externalModelId: 'gpt-6-luna', ownerReasoningEfforts: null },
        chatgpt,
      )?.source,
    ).toBe('bundled');
    expect(
      resolveModelReasoningLevels(
        { externalModelId: 'nope', ownerReasoningEfforts: null },
        chatgpt,
      ),
    ).toBeNull();
  });

  it('keys an api.openai.com model through the pricing catalog key', () => {
    const r = resolveModelReasoningLevels(
      { externalModelId: 'gpt-5.5', ownerReasoningEfforts: null },
      { baseUrl: 'https://api.openai.com/v1' },
    );
    expect(r?.levels).toEqual(['none', 'low', 'medium', 'high', 'xhigh']);
  });

  it('applies the owner setting even with no provider base URL, and is unknown otherwise', () => {
    expect(
      resolveModelReasoningLevels({ externalModelId: 'm', ownerReasoningEfforts: [] }, null),
    ).toEqual({ levels: [], source: 'owner' });
    expect(
      resolveModelReasoningLevels(
        { externalModelId: 'm', ownerReasoningEfforts: null },
        { baseUrl: null },
      ),
    ).toBeNull();
  });
});

describe('effortFamilyOf', () => {
  it('follows the provider protocol: both OpenAI wires are one family', () => {
    expect(effortFamilyOf('openai_compatible')).toBe('openai');
    expect(effortFamilyOf('openai_responses')).toBe('openai');
    expect(effortFamilyOf('anthropic_compatible')).toBe('anthropic');
  });
});

describe('effortLevelsFor', () => {
  const resolved = { levels: ['low', 'high'], source: 'owner' as const };

  it('is the resolved set for an OpenAI-family target', () => {
    expect(effortLevelsFor('openai', resolved)).toEqual(['low', 'high']);
    expect(effortLevelsFor('openai', null)).toBeNull();
  });

  it('withholds the levels of an Anthropic target until R6 is recorded', () => {
    expect(ANTHROPIC_EFFORT_TARGET_VERIFIED).toBe(false);
    expect(effortLevelsFor('anthropic', resolved)).toBeNull();
  });
});

describe('effortFitsSameFamily', () => {
  it('is only the ChatGPT Responses backend', () => {
    expect(effortFitsSameFamily('openai_responses')).toBe(true);
    expect(effortFitsSameFamily('openai_compatible')).toBe(false);
    expect(effortFitsSameFamily('anthropic_compatible')).toBe(false);
  });
});
