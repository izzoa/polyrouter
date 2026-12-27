import {
  imageLoadOf,
  planOutputCaps,
  participatingAsk,
  raisedOutputTarget,
  type CapPlanInput,
  type OutputRaiseInput,
} from './output-caps';
import type { ContentBlock } from './translate';

// Pairing fence: the "member" carries its OWN meta so a reorder that split
// parallel arrays would be visible as a label/meta mismatch.
interface Paired {
  readonly id: string;
  readonly meta: { readonly forId: string };
}
const m = (id: string, cap: number | null | undefined): CapPlanInput<Paired> => ({
  member: { id, meta: { forId: id } },
  cap,
  label: id,
});
const order = <T extends Paired>(plan: { members: readonly { member: T }[] }): string[] =>
  plan.members.map((p) => p.member.id);

describe('planOutputCaps — two-stage deferral (add-output-cap-guardrails)', () => {
  it('defers a known-insufficient member behind the capable one; clamp on the tail only', () => {
    const plan = planOutputCaps([m('A', 16_384), m('B', 200_000)], 100_000);
    expect(plan.planned).toBe(true);
    expect(order(plan)).toEqual(['B', 'A']);
    expect(plan.members[0]!.clampTo).toBeUndefined();
    expect(plan.members[1]!.clampTo).toBe(16_384);
    expect(plan.deferred).toEqual([{ index: 1, label: 'A', cap: 16_384 }]);
  });

  it('an empty head walks the tail in CONFIGURED order, each clamped to its OWN cap, no deferrals', () => {
    const plan = planOutputCaps([m('A', 4_096), m('B', 16_384)], 100_000);
    expect(order(plan)).toEqual(['A', 'B']); // configured order, NOT cap-descending
    expect(plan.members.map((p) => p.clampTo)).toEqual([4_096, 16_384]);
    expect(plan.deferred).toEqual([]); // nothing was deferred behind anything
  });

  it('cap == ask is head-eligible (strict <); unknown never defers', () => {
    const plan = planOutputCaps([m('EQ', 100_000), m('U', null), m('LOW', 99_999)], 100_000);
    expect(order(plan)).toEqual(['EQ', 'U', 'LOW']);
    expect(plan.members[2]!.clampTo).toBe(99_999);
    expect(plan.deferred).toEqual([{ index: 2, label: 'LOW', cap: 99_999 }]);
  });

  it('preserves configured relative order WITHIN each stage', () => {
    const plan = planOutputCaps(
      [m('t1', 8_192), m('h1', null), m('t2', 4_096), m('h2', 200_000)],
      100_000,
    );
    expect(order(plan)).toEqual(['h1', 'h2', 't1', 't2']);
  });

  it.each([0, -1, 1.5, Number.NaN, Infinity, -Infinity, '100000', undefined, null, {}])(
    'non-participating ask %p → identity plan, no reasons',
    (ask) => {
      const plan = planOutputCaps([m('A', 16), m('B', null)], ask);
      expect(plan.planned).toBe(false);
      expect(order(plan)).toEqual(['A', 'B']);
      expect(plan.members.every((p) => p.clampTo === undefined)).toBe(true);
      expect(plan.deferred).toEqual([]);
    },
  );

  it('an invalid CAP (fractional/non-positive) is treated as unknown, never clamped', () => {
    const plan = planOutputCaps([m('frac', 1.5), m('zero', 0), m('neg', -5)], 100);
    expect(order(plan)).toEqual(['frac', 'zero', 'neg']);
    expect(plan.members.every((p) => p.clampTo === undefined)).toBe(true);
  });

  it('single-member chains: capable stays verbatim; insufficient becomes a one-member clamped tail', () => {
    expect(planOutputCaps([m('big', 200_000)], 100_000).members[0]!.clampTo).toBeUndefined();
    const clamped = planOutputCaps([m('small', 8_192)], 100_000);
    expect(clamped.members[0]!.clampTo).toBe(8_192);
    expect(clamped.deferred).toEqual([]); // empty head — a clamp, not a deferral
  });

  it('meta stays paired with its attempt after a reorder (atomicity fence)', () => {
    const plan = planOutputCaps([m('A', 8), m('B', null), m('C', 4)], 100);
    for (const p of plan.members) expect(p.member.meta.forId).toBe(p.member.id);
    expect(order(plan)).toEqual(['B', 'A', 'C']);
  });

  it('participatingAsk pins the domain', () => {
    expect(participatingAsk(1)).toBe(1);
    expect(participatingAsk(100_000)).toBe(100_000);
    for (const bad of [0, -1, 0.5, Number.NaN, Infinity, -Infinity, '5', null, undefined]) {
      expect(participatingAsk(bad)).toBeNull();
    }
  });
});

describe('raisedOutputTarget (raise-output-limit-for-high-effort)', () => {
  const input = (over: Partial<OutputRaiseInput> = {}): OutputRaiseInput => ({
    ask: 1024,
    cap: 943_718,
    catalogWindow: 1_310_720,
    listedWindow: 1_048_576,
    requestChars: 200,
    imageLoad: { images: 0, base64Chars: 0 },
    ...over,
  });

  it('raises a small prompt to the cap', () => {
    expect(raisedOutputTarget(input())).toBe(943_718);
  });

  it('bounds the raise by the prompt and the smallest known window', () => {
    expect(
      raisedOutputTarget(
        input({
          cap: 100_000,
          catalogWindow: 200_000,
          listedWindow: 100_000,
          requestChars: 40_000,
        }),
      ),
    ).toBe(83_976);
    expect(
      raisedOutputTarget(
        input({ cap: 100_000, catalogWindow: 100_000, listedWindow: null, requestChars: 40_000 }),
      ),
    ).toBe(83_976);
    expect(
      raisedOutputTarget(
        input({
          cap: 100_000,
          catalogWindow: undefined,
          listedWindow: 100_000,
          requestChars: 40_000,
        }),
      ),
    ).toBe(83_976);
  });

  it('does not raise on an unknown cap or window', () => {
    expect(raisedOutputTarget(input({ cap: undefined }))).toBeNull();
    expect(raisedOutputTarget(input({ catalogWindow: null, listedWindow: null }))).toBeNull();
  });

  it('never lowers, and ignores a non-participating ask', () => {
    expect(raisedOutputTarget(input({ cap: 1024 }))).toBeNull();
    // A clamped member's cap is below the ask.
    expect(raisedOutputTarget(input({ cap: 512 }))).toBeNull();
    expect(raisedOutputTarget(input({ catalogWindow: 2_000 }))).toBeNull();
    for (const ask of [undefined, 0, -1, 1.5, Number.NaN]) {
      expect(raisedOutputTarget(input({ ask }))).toBeNull();
    }
  });

  it('counts a base64 image as an image, not as text', () => {
    const data = 'A'.repeat(2_000_000);
    const load = imageLoadOf({
      messages: [{ content: [{ type: 'image', data, mediaType: 'image/png' }] }],
    });
    expect(load).toEqual({ images: 1, base64Chars: 2_000_000 });
    expect(
      raisedOutputTarget(
        input({
          cap: 16_384,
          catalogWindow: 128_000,
          listedWindow: null,
          requestChars: 2_000_200,
          imageLoad: load,
        }),
      ),
    ).toBe(16_384);
  });

  it('counts images in the system prompt and inside tool results', () => {
    const image: ContentBlock = { type: 'image', url: 'https://x.test/a.png' };
    expect(
      imageLoadOf({
        system: [image],
        messages: [
          {
            content: [
              {
                type: 'tool_result',
                toolUseId: 't',
                content: [{ type: 'image', data: 'abcd', mediaType: 'image/png' }],
              },
            ],
          },
        ],
      }),
    ).toEqual({ images: 2, base64Chars: 4 });
  });
});
