import { ThinkingTraceCollector } from './thinking-trace';

const member = {
  providerId: 'provider',
  externalModelId: 'model',
  buildAdapter: jest.fn(),
};

describe('synchronous thinking trace settlement', () => {
  it('qualifies each dispatched member across legs and reads late usage at settlement', () => {
    const collector = new ThinkingTraceCollector({ effort: 'high' });
    const [cheap] = collector.wrap('cheap', [member]);
    const [skipped, stopped, served] = collector.wrap('escalation', [member, member, member]);
    cheap?.onThinkingSent?.({ effort: 'high' }, 'mapped');
    cheap?.onThinkingUsage?.(4);
    stopped?.onThinkingSent?.({}, 'dropped_unknown');
    skipped?.onThinkingSent?.({ effort: 'high' }, 'passed');
    skipped?.onThinkingNotSent?.();
    skipped?.onThinkingUsage?.(99);
    served?.onThinkingSent?.({ effort: 'medium' }, 'clamped');
    const beforeUsage = collector.snapshot();
    served?.onThinkingUsage?.(0);

    expect(collector.snapshot()).toEqual({
      requested: { effort: 'high' },
      attempts: [
        { leg: 'cheap', index: 0, sent: { effort: 'high' }, mapping: 'mapped', reasoningTokens: 4 },
        { leg: 'escalation', index: 1, sent: {}, mapping: 'dropped_unknown' },
        {
          leg: 'escalation',
          index: 2,
          sent: { effort: 'medium' },
          mapping: 'clamped',
          reasoningTokens: 0,
        },
      ],
    });
    expect(beforeUsage.attempts.at(-1)).not.toHaveProperty('reasoningTokens');
  });

  it('keeps a refused raised send when the retry never dispatches', () => {
    const collector = new ThinkingTraceCollector({}, 64);
    const [attempt] = collector.wrap('primary', [member]);
    attempt?.onThinkingSent?.({}, undefined, undefined, 256);
    attempt?.onThinkingSent?.({}, undefined, undefined, 64);
    expect(collector.snapshot()).toMatchObject({
      requestedOutputLimit: 64,
      attempts: [{ outputLimitsSent: [256, 64] }],
    });
    attempt?.onThinkingNotSent?.(true);
    expect(collector.snapshot().attempts[0]?.outputLimitsSent).toEqual([256]);
  });
});
