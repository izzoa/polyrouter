/**
 * Reasoning-effort mapping (add-reasoning-effort-mapping, design Decisions 3-5).
 *
 * `retagReasoningEffort` is the ONE place an effort crosses vendors. It is pure, takes the
 * IR plus the target leg's wire family and resolved supported levels, and returns the IR to
 * serialize for that leg and a counter outcome. The serializers keep their one-argument
 * `requestOut(ir)` signature: they still emit only the control tagged for their own family,
 * so a re-tag here is what makes an effort reach a different vendor.
 *
 * - Same family: the IR is returned untouched and the value is never validated or clamped
 *   (the vocabulary changes with models; a stale table must not downgrade a valid value).
 * - Other family with unknown levels: the control the target cannot carry is removed.
 * - Other family with known levels: the value is mapped on {@link EFFORT_SCALE}, clamped to the
 *   highest supported level not above the request (else the lowest supported), and a `none`
 *   the model cannot express is dropped, never raised.
 *
 * Mapping always starts from the ORIGINAL request and the target leg's OWN levels, so the legs
 * of a chain are independent. `thinking` is never a source.
 */
import type { NormalizedRequest } from './ir';

/** The neutral scale, lowest to highest. A value off this scale is never guessed across vendors. */
export const EFFORT_SCALE = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type EffortLevel = (typeof EFFORT_SCALE)[number];

/** The wire family of the leg: OpenAI Chat and Responses share one vocabulary. */
export type EffortFamily = 'openai' | 'anthropic';

/** The five outcomes of the `polyrouter_reasoning_effort_total` counter. */
export type EffortOutcome =
  | 'passed'
  | 'mapped'
  | 'clamped'
  | 'dropped_unknown'
  | 'dropped_unmappable';

export interface EffortRetag {
  /** The IR to serialize for this leg (the input, by reference, when nothing changed). */
  readonly ir: NormalizedRequest;
  /** Absent when the request carried no effort: nothing is counted for it. */
  readonly outcome?: EffortOutcome;
}

const rank = (level: string): number => (EFFORT_SCALE as readonly string[]).indexOf(level);

const isUsableEffort = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

/** The effort in `outputConfig.value` (Anthropic `output_config.effort`), if it is a usable string. */
function anthropicEffort(ir: NormalizedRequest): string | undefined {
  const v = ir.outputConfig?.value;
  if (typeof v !== 'object' || v === null) return undefined;
  const effort = (v as Record<string, unknown>).effort;
  return isUsableEffort(effort) ? effort : undefined;
}

/** The source: the OpenAI-tagged effort, else the Anthropic `output_config` effort. */
function sourceOf(
  ir: NormalizedRequest,
): { readonly family: EffortFamily; readonly value: string } | undefined {
  if (ir.reasoning?.protocol === 'openai' && isUsableEffort(ir.reasoning.effort)) {
    return { family: 'openai', value: ir.reasoning.effort };
  }
  const a = anthropicEffort(ir);
  return a === undefined ? undefined : { family: 'anthropic', value: a };
}

/**
 * Clamp `value` onto the supported levels. Only levels on the scale take part (a model's own
 * off-scale words, such as `ultra`, cannot be ordered). `undefined` means nothing is expressible.
 */
function clamp(value: string, levels: readonly string[]): string | undefined {
  const want = rank(value);
  const supported = levels.filter((l) => rank(l) >= 0).sort((a, b) => rank(a) - rank(b));
  if (want < 0 || supported.length === 0) return undefined;
  // `none` is "do not think": raising it would turn that into "think", so it is dropped instead.
  if (value === 'none') return supported.includes('none') ? 'none' : undefined;
  const notAbove = supported.filter((l) => rank(l) <= want);
  return notAbove.length > 0 ? notAbove[notAbove.length - 1] : supported[0];
}

/** `ir` with the listed members removed (the input object is never mutated). */
function without(
  ir: NormalizedRequest,
  keys: ReadonlyArray<'reasoning' | 'outputConfig'>,
): NormalizedRequest {
  const copy: Record<string, unknown> = { ...ir };
  for (const k of keys) delete copy[k];
  return copy as unknown as NormalizedRequest;
}

/**
 * Prepare one leg's IR for `targetFamily`.
 *
 * @param levels the resolved supported levels of the leg's model, or `null` when unknown
 *   (an empty array means the model takes no effort, which is distinct from unknown).
 */
export function retagReasoningEffort(
  ir: NormalizedRequest,
  targetFamily: EffortFamily,
  levels: readonly string[] | null,
): EffortRetag {
  const source = sourceOf(ir);
  if (source === undefined) return { ir };
  if (source.family === targetFamily) return { ir, outcome: 'passed' };

  // The control the target cannot carry is removed whatever happens next, so a leg never
  // carries both vocabularies.
  const stale: ReadonlyArray<'reasoning' | 'outputConfig'> =
    source.family === 'openai' ? ['reasoning'] : ['outputConfig'];
  const base = without(ir, stale);

  // Unknown levels take precedence over an off-scale value (design Decision 3).
  if (levels === null) return { ir: base, outcome: 'dropped_unknown' };

  const level = clamp(source.value, levels);
  if (level === undefined) return { ir: base, outcome: 'dropped_unmappable' };
  const outcome: EffortOutcome = level === source.value ? 'mapped' : 'clamped';

  if (targetFamily === 'anthropic') {
    const existing = ir.outputConfig?.value;
    const merged =
      typeof existing === 'object' && existing !== null && !Array.isArray(existing)
        ? { ...(existing as Record<string, unknown>), effort: level }
        : { effort: level };
    return {
      ir: { ...base, outputConfig: { protocol: 'anthropic', value: merged } },
      outcome,
    };
  }
  return { ir: { ...base, reasoning: { protocol: 'openai', effort: level } }, outcome };
}
