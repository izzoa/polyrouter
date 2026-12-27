import {
  EFFORT_SCALE,
  effortQualifiesForRaise,
  retagReasoningEffort,
  type EffortFamily,
} from './effort';
import { getAdapter } from './index';
import type { NormalizedRequest } from './ir';

const base: NormalizedRequest = {
  model: 'm',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  params: {},
};

const openai = (effort: unknown): NormalizedRequest => ({
  ...base,
  reasoning: { protocol: 'openai', effort },
});
const anthropic = (value: unknown): NormalizedRequest => ({
  ...base,
  outputConfig: { protocol: 'anthropic', value },
});

const ALL = ['low', 'medium', 'high', 'xhigh', 'max'];

describe('retagReasoningEffort', () => {
  it('has the documented scale', () => {
    expect([...EFFORT_SCALE]).toEqual(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
  });

  describe('same family: passed, never validated or clamped', () => {
    it.each<[string, NormalizedRequest, EffortFamily, readonly string[] | null]>([
      ['openai effort, openai target, unknown levels', openai('high'), 'openai', null],
      ['openai effort, openai target, known levels', openai('high'), 'openai', ['low']],
      ['openai effort not in the known levels', openai('extreme'), 'openai', ['low', 'high']],
      ['an off-scale openai value', openai('ultra'), 'openai', ['low', 'medium', 'high']],
      ['anthropic effort, anthropic target', anthropic({ effort: 'max' }), 'anthropic', null],
      ['anthropic effort with an empty level set', anthropic({ effort: 'max' }), 'anthropic', []],
    ])('%s', (_n, ir, family, levels) => {
      const r = retagReasoningEffort(ir, family, levels);
      expect(r.outcome).toBe('passed');
      expect(r.ir).toBe(ir);
    });
  });

  describe('no effort: untouched, nothing counted', () => {
    it.each<[string, NormalizedRequest]>([
      ['no control at all', base],
      ['a thinking control only', { ...base, reasoning: { protocol: 'anthropic', thinking: {} } }],
      ['output_config without an effort', anthropic({ format: { type: 'json_schema' } })],
      ['a null openai effort', openai(null)],
      ['an empty openai effort', openai('')],
      ['an object openai effort', openai({ a: 1 })],
    ])('%s', (_n, ir) => {
      for (const family of ['openai', 'anthropic'] as const) {
        for (const levels of [null, ALL]) {
          const r = retagReasoningEffort(ir, family, levels);
          expect(r.outcome).toBeUndefined();
          expect(r.ir).toBe(ir);
        }
      }
    });
  });

  describe('openai effort to an anthropic target', () => {
    it('maps an exact level and removes the stale openai control', () => {
      const r = retagReasoningEffort(openai('high'), 'anthropic', ALL);
      expect(r.outcome).toBe('mapped');
      expect(r.ir.outputConfig).toEqual({ protocol: 'anthropic', value: { effort: 'high' } });
      expect(r.ir.reasoning).toBeUndefined();
    });

    it('clamps down to the highest supported level not above the request', () => {
      const r = retagReasoningEffort(openai('high'), 'anthropic', ['low', 'medium']);
      expect(r.outcome).toBe('clamped');
      expect(r.ir.outputConfig?.value).toEqual({ effort: 'medium' });
    });

    it('clamps max down to high when max is unsupported', () => {
      const r = retagReasoningEffort(openai('max'), 'anthropic', ['low', 'medium', 'high']);
      expect(r.outcome).toBe('clamped');
      expect(r.ir.outputConfig?.value).toEqual({ effort: 'high' });
    });

    it('clamps up to the lowest supported level when nothing is lower', () => {
      const r = retagReasoningEffort(openai('minimal'), 'anthropic', ALL);
      expect(r.outcome).toBe('clamped');
      expect(r.ir.outputConfig?.value).toEqual({ effort: 'low' });
    });

    it('is order-independent over the supplied levels', () => {
      const r = retagReasoningEffort(openai('high'), 'anthropic', ['medium', 'low']);
      expect(r.ir.outputConfig?.value).toEqual({ effort: 'medium' });
    });

    it('merges into an existing output_config value', () => {
      const ir: NormalizedRequest = {
        ...openai('low'),
        outputConfig: { protocol: 'anthropic', value: { format: { type: 'json_schema' } } },
      };
      const r = retagReasoningEffort(ir, 'anthropic', ALL);
      expect(r.ir.outputConfig?.value).toEqual({ format: { type: 'json_schema' }, effort: 'low' });
    });

    it('does not mutate the input IR', () => {
      const ir = openai('high');
      const snapshot = JSON.stringify(ir);
      retagReasoningEffort(ir, 'anthropic', ALL);
      expect(JSON.stringify(ir)).toBe(snapshot);
    });

    it('ignores levels the scale cannot order (ChatGPT-style ultra)', () => {
      const r = retagReasoningEffort(openai('max'), 'anthropic', ['low', 'ultra', 'persistent']);
      expect(r.outcome).toBe('clamped');
      expect(r.ir.outputConfig?.value).toEqual({ effort: 'low' });
    });
  });

  describe('anthropic effort to an openai target', () => {
    it('maps and re-tags as the OpenAI effort, removing the stale output_config', () => {
      const r = retagReasoningEffort(anthropic({ effort: 'high' }), 'openai', ['low', 'high']);
      expect(r.outcome).toBe('mapped');
      expect(r.ir.reasoning).toEqual({ protocol: 'openai', effort: 'high' });
      expect(r.ir.outputConfig).toBeUndefined();
    });

    it('clamps max to high for a low/medium/high model', () => {
      const r = retagReasoningEffort(anthropic({ effort: 'max' }), 'openai', [
        'low',
        'medium',
        'high',
      ]);
      expect(r.outcome).toBe('clamped');
      expect(r.ir.reasoning).toEqual({ protocol: 'openai', effort: 'high' });
    });
  });

  describe('unknown levels drop the control across vendors only', () => {
    it('openai to anthropic', () => {
      const r = retagReasoningEffort(openai('high'), 'anthropic', null);
      expect(r.outcome).toBe('dropped_unknown');
      expect(r.ir.reasoning).toBeUndefined();
      expect(r.ir.outputConfig).toBeUndefined();
    });

    it('anthropic to openai', () => {
      const r = retagReasoningEffort(anthropic({ effort: 'high' }), 'openai', null);
      expect(r.outcome).toBe('dropped_unknown');
      expect(r.ir.reasoning).toBeUndefined();
      expect(r.ir.outputConfig).toBeUndefined();
    });
  });

  describe('dropped_unmappable', () => {
    it('drops a none the model cannot express, never raising it', () => {
      const r = retagReasoningEffort(openai('none'), 'anthropic', ALL);
      expect(r.outcome).toBe('dropped_unmappable');
      expect(r.ir.outputConfig).toBeUndefined();
      expect(r.ir.reasoning).toBeUndefined();
    });

    it('keeps a none the model can express', () => {
      const r = retagReasoningEffort(openai('none'), 'anthropic', ['none', 'low']);
      expect(r.outcome).toBe('mapped');
      expect(r.ir.outputConfig?.value).toEqual({ effort: 'none' });
    });

    it('drops when the model takes no effort at all (empty levels)', () => {
      const r = retagReasoningEffort(openai('high'), 'anthropic', []);
      expect(r.outcome).toBe('dropped_unmappable');
      expect(r.ir.outputConfig).toBeUndefined();
    });

    it('drops when the model lists only off-scale words', () => {
      const r = retagReasoningEffort(openai('high'), 'anthropic', ['ultra']);
      expect(r.outcome).toBe('dropped_unmappable');
    });

    it.each(['ultra', 'HIGH', 'x-high', 'High', ' high', 'persistent'])(
      'drops the off-scale value %j openai to anthropic',
      (value) => {
        const r = retagReasoningEffort(openai(value), 'anthropic', ALL);
        expect(r.outcome).toBe('dropped_unmappable');
        expect(r.ir.reasoning).toBeUndefined();
        expect(r.ir.outputConfig).toBeUndefined();
      },
    );

    it('drops an off-scale anthropic output_config effort to an openai target', () => {
      const r = retagReasoningEffort(anthropic({ effort: 'ultra' }), 'openai', ALL);
      expect(r.outcome).toBe('dropped_unmappable');
      expect(r.ir.reasoning).toBeUndefined();
      expect(r.ir.outputConfig).toBeUndefined();
    });
  });

  it('unknown levels take precedence over an off-scale value', () => {
    expect(retagReasoningEffort(openai('ultra'), 'anthropic', null).outcome).toBe(
      'dropped_unknown',
    );
    expect(retagReasoningEffort(anthropic({ effort: 'ultra' }), 'openai', null).outcome).toBe(
      'dropped_unknown',
    );
  });

  it('never maps a thinking control to or from an effort', () => {
    const ir: NormalizedRequest = {
      ...base,
      reasoning: { protocol: 'anthropic', thinking: { type: 'enabled', budget_tokens: 4096 } },
    };
    for (const levels of [null, ALL]) {
      const r = retagReasoningEffort(ir, 'openai', levels);
      expect(r.outcome).toBeUndefined();
      expect(r.ir).toBe(ir);
    }
  });

  describe('each leg of a chain is mapped from the original request on its own levels', () => {
    const original = openai('max');
    const snapshot = JSON.stringify(original);

    it('passes on a same-family leg, clamps on a short Anthropic leg, maps on a full one', () => {
      const first = retagReasoningEffort(original, 'openai', ['low', 'medium', 'high']);
      expect(first.outcome).toBe('passed');
      expect(first.ir.reasoning).toEqual({ protocol: 'openai', effort: 'max' });

      const second = retagReasoningEffort(original, 'anthropic', ['low', 'medium', 'high']);
      expect(second.outcome).toBe('clamped');
      expect(second.ir.outputConfig?.value).toEqual({ effort: 'high' });

      const third = retagReasoningEffort(original, 'anthropic', [...ALL]);
      expect(third.outcome).toBe('mapped');
      expect(third.ir.outputConfig?.value).toEqual({ effort: 'max' });

      expect(JSON.stringify(original)).toBe(snapshot);
    });

    it('passes an off-scale value as sent to every same-family leg', () => {
      const ultra = openai('ultra');
      for (const levels of [['low', 'medium', 'high'], ['low', 'medium', 'high', 'max'], null]) {
        const r = retagReasoningEffort(ultra, 'openai', levels);
        expect(r.outcome).toBe('passed');
        expect(r.ir.reasoning).toEqual({ protocol: 'openai', effort: 'ultra' });
      }
    });
  });
});

// ChatGPT rejects some values with a 400 (probe 2026-12-21): a same-family effort is fitted.
describe('retagReasoningEffort — a same-family effort fitted to the backend', () => {
  const levels = ['low', 'medium', 'high', 'xhigh', 'max'];
  const req = (effort: string): NormalizedRequest => ({
    model: 'm',
    messages: [],
    params: {},
    reasoning: { protocol: 'openai', effort },
  });
  const run = (effort: string, known: readonly string[] | null) =>
    retagReasoningEffort(req(effort), 'openai', known, { fitSameFamily: true });

  it.each([
    ['none', 'low', 'clamped'],
    ['minimal', 'low', 'clamped'],
    ['medium', 'medium', 'passed'],
    ['ultra', 'max', 'clamped'],
    ['persistent', 'max', 'clamped'],
  ] as const)('%s becomes %s (%s)', (sent, got, outcome) => {
    const r = run(sent, levels);
    expect(r.ir.reasoning).toEqual({ protocol: 'openai', effort: got });
    expect(r.outcome).toBe(outcome);
  });

  it('clamps down to the highest accepted level not above the request', () => {
    expect(run('xhigh', ['low', 'high']).ir.reasoning).toEqual({
      protocol: 'openai',
      effort: 'high',
    });
  });

  it.each([
    ['none', 'low', 'clamped'],
    ['minimal', 'low', 'clamped'],
    ['high', 'high', 'passed'],
    ['ultra', 'max', 'clamped'],
  ] as const)('assumes low to max when the levels are unknown: %s → %s', (sent, got, outcome) => {
    const r = run(sent, null);
    expect(r.ir.reasoning).toEqual({ protocol: 'openai', effort: got });
    expect(r.outcome).toBe(outcome);
  });

  it.each([
    ['bogus', levels],
    ['HIGH', levels],
    ['high', []],
    ['ultra', []],
  ] as const)('drops %s when nothing is close (%j)', (sent, known) => {
    const original = req(sent);
    const r = retagReasoningEffort(original, 'openai', known, { fitSameFamily: true });
    expect(r.ir.reasoning).toBeUndefined();
    expect(r.outcome).toBe('dropped_unmappable');
    expect(original.reasoning).toEqual({ protocol: 'openai', effort: sent });
  });

  it('never applies to a leg without the option', () => {
    const original = req('none');
    const r = retagReasoningEffort(original, 'openai', levels);
    expect(r.ir).toBe(original);
    expect(r.outcome).toBe('passed');
  });
});

describe('effortQualifiesForRaise (raise-output-limit-for-high-effort)', () => {
  const chat = { model: 'm', messages: [{ role: 'user', content: 'hi' }] };
  const messages = { ...chat, max_tokens: 1024 };

  it.each(['high', 'xhigh', 'max', 'ultra', 'persistent'])('%s qualifies', (effort) => {
    expect(effortQualifiesForRaise(openai(effort))).toBe(true);
  });

  it.each(['none', 'minimal', 'low', 'medium', 'HIGH', ''])('%s does not', (effort) => {
    expect(effortQualifiesForRaise(openai(effort))).toBe(false);
  });

  it('reads each client surface', () => {
    const q = (protocol: 'openai' | 'anthropic' | 'openai_responses', body: object): boolean =>
      effortQualifiesForRaise(getAdapter(protocol).requestIn(body));
    expect(q('openai', { ...chat, reasoning_effort: 'max' })).toBe(true);
    expect(q('openai', { ...chat, reasoning: { effort: 'high' } })).toBe(true);
    expect(q('openai_responses', { model: 'm', input: 'hi', reasoning: { effort: 'xhigh' } })).toBe(
      true,
    );
    expect(q('anthropic', { ...messages, output_config: { effort: 'high' } })).toBe(true);
    expect(
      q('anthropic', { ...messages, thinking: { type: 'enabled', budget_tokens: 32_000 } }),
    ).toBe(false);
    expect(q('anthropic', { ...messages, thinking: { type: 'adaptive' } })).toBe(false);
  });
});
