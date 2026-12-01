/**
 * The tier's per-attempt deadline, "Cancel an attempt after (hours)" (add-bridge-fallback,
 * design D13): one field, used by the bridge confirm dialog and by the card of a tier already
 * stored as `bridge`, so the two can never word it, bound it or parse it differently.
 *
 * It follows the dashboard's field pattern (`Field.tsx`): help under it, replaced by the message
 * while it is invalid, `aria-invalid` and `aria-describedby` naming whichever shows. The only
 * check made here is that the text is a number of hours at all. The BOUNDS are the server's to
 * judge, and its refusal is shown in the same place.
 */
import { createSignal, type JSX } from 'solid-js';
import {
  TIER_BRIDGE_ATTEMPT_DEADLINE_MAX_MS,
  TIER_BRIDGE_ATTEMPT_DEADLINE_MIN_MS,
} from '@polyrouter/shared';
import { formatHours, hoursText, parseDeadlineHours } from '../data/bridgeTerms';
import { errorId, FieldNote, helpId } from './Field';

export const DEADLINE_LABEL = 'Cancel an attempt after (hours)';
export const DEADLINE_PARSE_PROBLEM = 'Enter a number of hours, such as 3 or 1.5.';

/** The field's state: its text (the stored value until edited), what that text means in
 * milliseconds, and this side's own message about it. */
export function createDeadlineEntry(storedMs: () => number) {
  const [edited, setEdited] = createSignal<string | null>(null);
  const [problem, setProblem] = createSignal<string | null>(null);
  const text = (): string => edited() ?? hoursText(storedMs());
  const ms = (): number | null => parseDeadlineHours(text(), storedMs());
  return {
    text,
    ms,
    problem,
    /** An edit only clears a message the new text passes; it never sets one. */
    input: (value: string): void => {
      setEdited(value);
      if (parseDeadlineHours(value, storedMs()) !== null) setProblem(null);
    },
    /** On blur and on commit: say so where the text is not a number of hours. */
    check: (): void => {
      if (ms() === null) setProblem(DEADLINE_PARSE_PROBLEM);
    },
    /** Back to showing the stored value, after it has been saved. */
    reset: (): void => {
      setEdited(null);
      setProblem(null);
    },
  };
}

export type DeadlineEntry = ReturnType<typeof createDeadlineEntry>;

export function BridgeDeadlineField(props: {
  /** The input's DOM id, unique on the page. */
  id: string;
  entry: DeadlineEntry;
  turnTotalMs: number;
  /** The input's accessible name where the page holds more than one such field. It begins with
   * the visible label. */
  accessibleName?: string;
  /** Said after the bounds, in the help. */
  note?: string;
  /** The server's refusal of the value, shown in place of the help until the next edit. */
  refusal?: string | null;
  onEdit?: () => void;
  readOnly?: boolean;
  /** Enter in the field. */
  onEnter?: () => void;
  ref?: (el: HTMLInputElement) => void;
  /** A control on the field's own line, such as its Save. */
  action?: JSX.Element;
}): JSX.Element {
  const error = (): string | null => props.entry.problem() ?? props.refusal ?? null;
  const bounds = (): string =>
    `From ${formatHours(TIER_BRIDGE_ATTEMPT_DEADLINE_MIN_MS)} to ${formatHours(
      Math.min(TIER_BRIDGE_ATTEMPT_DEADLINE_MAX_MS, props.turnTotalMs),
    )}.`;
  return (
    <>
      <label class="field-label" for={props.id} style="display:block">
        {DEADLINE_LABEL}
      </label>
      <div class="bridge-deadline-row">
        <input
          id={props.id}
          ref={(el) => props.ref?.(el)}
          class="input input--figure bridge-deadline-input"
          type="text"
          inputmode="decimal"
          autocomplete="off"
          aria-label={props.accessibleName}
          value={props.entry.text()}
          readOnly={props.readOnly}
          aria-invalid={error() !== null ? 'true' : undefined}
          aria-describedby={error() !== null ? errorId(props.id) : helpId(props.id)}
          onInput={(e) => {
            props.entry.input(e.currentTarget.value);
            props.onEdit?.();
          }}
          onBlur={() => props.entry.check()}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && props.onEnter !== undefined) {
              e.preventDefault();
              props.onEnter();
            }
          }}
        />
        {props.action}
      </div>
      <FieldNote
        for={props.id}
        error={error()}
        help={props.note === undefined ? bounds() : `${bounds()} ${props.note}`}
      />
    </>
  );
}
