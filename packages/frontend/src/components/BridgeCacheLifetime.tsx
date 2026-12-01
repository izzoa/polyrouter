/**
 * The tier's bridged prompt-cache lifetime (add-bridge-cache-policy, design D5): the select on
 * the card of a tier stored as `bridge`, and the confirmation that choosing 1 hour opens before
 * anything is sent. Keeping the agent's own lifetimes retains and spends nothing new, so that
 * choice is sent at once.
 *
 * The select follows the dashboard's field pattern (`Field.tsx`): help under it, replaced by the
 * server's refusal, with `aria-invalid` and `aria-describedby` naming whichever shows. It shows
 * the STORED value, never one that was only chosen, so a cancelled or refused choice leaves
 * nothing to undo.
 */
import type { JSX } from 'solid-js';
import { TIER_BRIDGE_CACHE_TTLS, type TierBridgeCacheTtl } from '@polyrouter/shared';
import { ConsentConfirm } from './ConsentConfirm';
import { errorId, FieldNote, helpId } from './Field';

export const CACHE_LIFETIME_LABEL = 'Cache lifetime';
const HELP = 'How long cached prompts last on bridged requests. Applies to Anthropic entries.';

export function BridgeCacheLifetimeField(props: {
  /** The select's DOM id, unique on the page. */
  id: string;
  /** The select's accessible name. It begins with the visible label. */
  accessibleName: string;
  /** The stored value. */
  value: TierBridgeCacheTtl;
  /** A write of this tier is in flight: a choice made now is not taken. `aria-disabled`, never
   * `disabled`, so a keyboard user keeps their place while it runs. */
  locked: boolean;
  /** The write in flight is this select's own. */
  saving: boolean;
  /** The server's refusal of the last save, until the next choice. */
  refusal: string | null;
  onChoose: (ttl: TierBridgeCacheTtl) => void;
}): JSX.Element {
  return (
    <>
      <label class="field-label" for={props.id} style="display:block">
        {CACHE_LIFETIME_LABEL}
      </label>
      <select
        id={props.id}
        class="select bridge-cache-select"
        aria-label={props.accessibleName}
        aria-disabled={props.locked ? 'true' : undefined}
        aria-busy={props.saving ? true : undefined}
        aria-invalid={props.refusal !== null ? 'true' : undefined}
        aria-describedby={props.refusal !== null ? errorId(props.id) : helpId(props.id)}
        value={props.value}
        onChange={(e) => {
          const chosen = TIER_BRIDGE_CACHE_TTLS.find((v) => v === e.currentTarget.value);
          e.currentTarget.value = props.value;
          if (chosen !== undefined && chosen !== props.value && !props.locked) {
            props.onChoose(chosen);
          }
        }}
      >
        {/* Written out, not mapped: the options have to exist when `value` is first set. */}
        <option value="keep">Keep the agent’s own</option>
        <option value="1h">1 hour</option>
      </select>
      <FieldNote
        for={props.id}
        error={props.refusal}
        help={props.saving ? 'Saving…' : HELP}
        alert
      />
    </>
  );
}

/**
 * What one hour means, stated before it is saved (`dashboard-config` "Choosing one hour states
 * what it means before it saves"). A consent dialog like the bridge terms, never the destructive
 * one, and it fetches no figure: the rates are stated as the rule that gives them.
 */
export function BridgeCacheLifetimeConfirm(props: {
  tierKey: string;
  busy: boolean;
  restoreTo: () => HTMLElement | null;
  onCancel: () => void;
  onConfirm: () => void;
}): JSX.Element {
  return (
    <ConsentConfirm
      title={`Use a 1-hour cache for ${props.tierKey}?`}
      cardClass="confirm-card--long"
      commitLabel="Use 1 hour"
      busyLabel="Saving…"
      busy={props.busy}
      restoreTo={props.restoreTo}
      onCancel={props.onCancel}
      onConfirm={props.onConfirm}
      body={
        <div class="bridge-terms prose">
          <p data-term="lead">
            Cache markers the agent sends without a lifetime will ask for 1 hour on this tier’s
            bridged requests to Anthropic entries.
          </p>
          <ul class="bridge-terms-list">
            <li data-term="retention">
              The provider keeps cached prompt state for an hour instead of five minutes.
            </li>
            <li data-term="write">
              A 1-hour cache write costs more than a 5-minute one: twice the batch input rate, from
              Anthropic’s documented rule, unless the model’s price entry states another figure.
            </li>
            <li data-term="reservation">
              A request carrying a 1-hour marker reserves its input at up to twice the batch input
              rate. A block budget holds that until the job ends.
            </li>
            <li data-term="markers">
              polyrouter changes only markers the agent already sent, and never adds one. A request
              that asks for 5 minutes anywhere is sent unchanged.
            </li>
          </ul>
        </div>
      }
    />
  );
}
