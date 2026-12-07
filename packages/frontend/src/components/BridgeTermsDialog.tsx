import { createEffect, For, on, Show } from 'solid-js';
import { BATCH_COMPLETION_WINDOW_TEXT } from '@polyrouter/shared';
import {
  breakEvenShare,
  bridgeRatesOf,
  formatHours,
  rateStatus,
  reservationFormula,
  reservedCancelLimitedProvider,
  servingEntry,
  textOnlyBatchProvider,
  walkOrder,
  worstCaseWait,
  type RateStatus,
} from '../data/bridgeTerms';
import { fmtUsd } from '../data/format';
import type { ModelDto, TierDto, TierEntryDto } from '../data/api';
import type { Provider } from '../types';
import { BridgeDeadlineField, createDeadlineEntry } from './BridgeDeadlineField';
import { ConsentConfirm } from './ConsentConfirm';

/** What each batch-rate status says, in the dialog's words. The consequence leads, because the
 * status is only useful for what it does to the reader's bill or their requests. */
const STATUS_TEXT: Record<RateStatus, string> = {
  complete: 'complete',
  no_cache_read: 'no cache-read rate. Cached reads record an unknown cost.',
  unknown:
    'unknown. A block budget passes this entry over, and refuses a request only when no entry can serve it.',
};

/**
 * The confirm dialog for turning a tier's batch bridge on (add-batch-bridge, design D20;
 * `dashboard-config` "Turning the bridge on discloses its terms before anything is saved").
 *
 * A consent dialog, never the destructive one: the bridge trades latency for batch pricing, which
 * is a choice and not a loss, so it commits with the Primary. Everything it states is decided in
 * `data/bridgeTerms.ts` from the tier's own resolved rates; this component only words it. Its
 * body is the dialog's accessible description, so the terms are read out before the commit can
 * be accepted. The card scrolls inside the window (`.confirm-card--long`): eight terms are
 * taller than a short screen.
 *
 * One field comes with the commit (add-bridge-fallback): the per-attempt deadline, below the
 * terms and outside the description. The walk term reads what the field holds, so what the
 * dialog says about waiting is what accepting it would store.
 */
export function BridgeTermsDialog(props: {
  tier: TierDto;
  entries: readonly TierEntryDto[];
  models: readonly ModelDto[];
  providers: readonly Provider[];
  busy: boolean;
  onCancel: () => void;
  /** Commit, with the per-attempt deadline the field holds. */
  onConfirm: (attemptDeadlineMs: number) => void;
  /** The server refused that deadline: the dialog stays open and the field says why. */
  deadlineRefusal: string | null;
  /** The field was edited, so a refusal of the old value no longer applies. */
  onDeadlineEdit: () => void;
  /** Where the recipes link goes: the Agents page, where the recipes live. */
  onOpenRecipes: () => void;
  restoreTo: () => HTMLElement | null;
}) {
  const modelOf = (e: TierEntryDto): ModelDto | undefined =>
    props.models.find((m) => m.id === e.modelId);
  const labelOf = (e: TierEntryDto): string =>
    e.model?.externalModelId ?? modelOf(e)?.externalModelId ?? e.modelId;
  const reserved = (): TierEntryDto[] => walkOrder(props.entries);
  const serving = (): TierEntryDto | null => servingEntry(props.entries);
  const servingLabel = (): string => {
    const s = serving();
    return s === null ? '' : labelOf(s);
  };
  const deadline = createDeadlineEntry(() => props.tier.bridgeAttemptDeadlineMs);
  const total = (): string => formatHours(props.tier.bridgeTurnTotalMs);
  const wait = () =>
    worstCaseWait(
      reserved().length,
      deadline.ms() ?? props.tier.bridgeAttemptDeadlineMs,
      props.tier.bridgeTurnTotalMs,
    );
  let field: HTMLInputElement | undefined;
  // A refused value takes focus, so its message is read with the field it concerns.
  createEffect(
    on(
      () => props.deadlineRefusal,
      (refusal) => {
        if (refusal !== null) field?.focus();
      },
      { defer: true },
    ),
  );
  const accept = (): void => {
    if (props.busy) return;
    const ms = deadline.ms();
    if (ms === null) {
      deadline.check();
      field?.focus();
      return;
    }
    props.onConfirm(ms);
  };
  const rates = () => {
    const s = serving();
    return bridgeRatesOf(s === null ? undefined : modelOf(s));
  };
  /** The serving entry's provider, when its batch API takes text only. */
  const textOnly = () => {
    const s = serving();
    const providerId = s === null ? undefined : modelOf(s)?.providerId;
    return textOnlyBatchProvider(props.providers.find((p) => p.id === providerId)?.baseUrl);
  };
  /** Any reserved entry's provider, when an organization there can have cancellation turned off. */
  const cancelLimited = () =>
    reservedCancelLimitedProvider(props.entries, props.models, props.providers);
  const breakEven = () => breakEvenShare(rates());
  const formula = () => reservationFormula(rates());

  return (
    <ConsentConfirm
      title={`Turn on the bridge for ${props.tier.key}?`}
      cardClass="confirm-card--long"
      commitLabel="Turn on bridge"
      busyLabel="Turning on…"
      busy={props.busy}
      restoreTo={props.restoreTo}
      onCancel={props.onCancel}
      onConfirm={accept}
      fields={
        <div data-testid="bridge-deadline">
          <BridgeDeadlineField
            id="bridge-dialog-deadline"
            entry={deadline}
            turnTotalMs={props.tier.bridgeTurnTotalMs}
            {...(reserved().length > 1 ? {} : { note: 'Applies once a second entry is reserved.' })}
            refusal={
              props.deadlineRefusal === null
                ? null
                : `Couldn’t turn the bridge on. ${props.deadlineRefusal}`
            }
            onEdit={props.onDeadlineEdit}
            readOnly={props.busy}
            onEnter={accept}
            ref={(el) => {
              field = el;
            }}
          />
        </div>
      }
      body={
        <div class="bridge-terms prose">
          <p data-term="lead">
            Requests that name this tier in the <span class="mono">model</span> field are sent as
            batch jobs, and the agent waits for the result.
          </p>
          <ul class="bridge-terms-list">
            <li data-testid="bridge-term" data-term="wait">
              Each turn takes minutes to hours, at most {total()} across all its attempts. Each job
              also has to finish within its provider’s completion window of{' '}
              {BATCH_COMPLETION_WINDOW_TEXT}. A task of N turns can wait N times that.
            </li>
            <li data-testid="bridge-term" data-term="retries">
              A retry, re-send or reconnect attaches to the same paid job instead of buying another.
              Only agents marked bridge-ready can start a bridged request. Any other agent is
              refused at once.{' '}
              {/* Last in the item, not inside a sentence: below `narrow` a `.link-accent` takes the
                  44px comfort height as its own flex row, which would split a sentence. */}
              <button type="button" class="link-accent" onClick={() => props.onOpenRecipes()}>
                See the client recipes on the Agents page
              </button>
            </li>
            <li data-testid="bridge-term" data-term="walk">
              <Show
                when={reserved().length > 1}
                fallback={
                  <>
                    <span class="mono">{servingLabel()}</span> serves. It is the only reserved
                    entry, so there is nothing to fall through to: if it fails, the agent gets the
                    error. Its one attempt runs until the turn’s total of {total()}.
                  </>
                }
              >
                <span class="mono">{servingLabel()}</span> serves first. If an attempt fails or gets
                stuck, polyrouter falls through to the next reserved entry in position order, one
                job at a time:{' '}
                <For each={reserved().slice(1)}>
                  {(e, i) => (
                    <>
                      <Show when={i() > 0}>, then </Show>
                      <span class="mono">{labelOf(e)}</span>
                    </>
                  )}
                </For>
                . Each hop is a full-price new job at that entry’s batch rate, with a cold cache. An
                attempt is cancelled after{' '}
                {deadline.ms() === null ? 'the time you set below' : formatHours(deadline.ms()!)},
                and the whole request after {total()}.{' '}
                <span data-testid="bridge-worst-case">
                  Worst case: up to {total()} in all,{' '}
                  <Show
                    when={wait().finalMs > 0}
                    fallback={<>and the earlier entries can use all of it.</>}
                  >
                    up to {formatHours(wait().nonFinalMs)} across the earlier entries and the rest
                    on the last.
                  </Show>
                </span>
              </Show>
            </li>
            <Show when={textOnly()}>
              {(p) => (
                <li data-testid="bridge-term" data-term="text-only">
                  {p().imageText} {p().toolCallsText}
                </li>
              )}
            </Show>
            <Show when={cancelLimited()}>
              {(p) => (
                <li data-testid="bridge-term" data-term="cancel-limit">
                  {p().cancelText}
                </li>
              )}
            </Show>
            <li data-testid="bridge-term" data-term="rates">
              Batch rates, for each reserved entry:
              <ul class="bridge-terms-list bridge-terms-rates">
                <For each={reserved()}>
                  {(e) => (
                    <li data-testid="bridge-rate" data-model-id={e.modelId}>
                      <span class="mono">{labelOf(e)}</span>:{' '}
                      {STATUS_TEXT[rateStatus(bridgeRatesOf(modelOf(e)))]}
                    </li>
                  )}
                </For>
              </ul>
            </li>
            <li data-testid="bridge-term" data-term="break-even">
              {(() => {
                const b = breakEven();
                if (rates().syncIncluded) {
                  // A plan zero is not a rate (stop-pricing-subscriptions D14): there is nothing
                  // to compare a batch turn against, so no percentage and no "never".
                  return (
                    <>
                      Break-even cache-read share: does not apply. A live call on this entry is
                      included with its plan and has no per-token price, so a batch turn has nothing
                      to break even against.
                    </>
                  );
                }
                if (b.kind === 'share') {
                  return (
                    <>
                      Break-even cache-read share: {String(b.percent)}%. At that share of a turn’s
                      input read from cache, a batch turn costs the same as reading the same input
                      wholly from cache on a live call. Cache writes cost more than input, which
                      raises it.
                    </>
                  );
                }
                if (b.kind === 'never') {
                  return (
                    <>
                      Break-even cache-read share: never. This entry’s batch cache-read rate isn’t
                      below its live cache-read rate, so a batch turn never matches a fully cached
                      live one.
                    </>
                  );
                }
                return <>Break-even cache-read share: unknown. A rate it needs isn’t known.</>;
              })()}
            </li>
            <li data-testid="bridge-term" data-term="reservation">
              {(() => {
                const f = formula();
                if (f.kind === 'unknown') {
                  return (
                    <>
                      Each turn reserves its characters ÷ 4 at the batch input rate plus its max
                      tokens at the batch output rate. This entry’s rates are unknown, so a block
                      budget passes it over, and refuses a request only when no entry can serve it.
                    </>
                  );
                }
                return (
                  <>
                    Each turn reserves its characters ÷ 4 at {fmtUsd(f.inputRate)} per 1M tokens (
                    {f.inputBasis === 'input'
                      ? 'the batch input rate'
                      : 'the batch cache-write rate, which is above the input rate'}
                    ) plus its max tokens at {fmtUsd(f.outputRate)} per 1M tokens (the batch output
                    rate). Max tokens is the request’s own, or the model’s output cap. A block
                    budget holds that amount until the job ends. A request to an Anthropic entry
                    with a 1-hour cache marker reserves its input at the 1-hour write rate instead:
                    twice the batch input rate, unless the model’s price states another figure.
                  </>
                );
              })()}
            </li>
            <li data-testid="bridge-term" data-term="capture">
              Bridged requests are never body-captured, whatever the capture mode.
            </li>
          </ul>
        </div>
      }
    />
  );
}
