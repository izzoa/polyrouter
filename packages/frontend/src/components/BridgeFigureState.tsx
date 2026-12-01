/**
 * The two states a bridge surface shares with its siblings (add-bridge-dashboard D16, D17): a
 * first read that failed, and retained figures that have aged or failed to refresh. Each surface
 * keeps its own Retry call, so the busy-action table names the request behind each button.
 */
import { createEffect, on, onCleanup } from 'solid-js';
import { staleText } from '../data/bridgeInsights';
import { createFocusReturn } from './busy';
import { Notice } from './Notice';
import { StackedLabel } from './StackedLabel';

/** A first read that failed: its figures are removed and the neutral notice stands in their
 * place. A failed read is unknown, never an empty reading. */
export function BridgeReadFailed(props: { text: string; onRetry: () => void }) {
  return (
    <Notice
      tone="info"
      title="Couldn’t load"
      action={{ label: 'Retry', onClick: () => props.onRetry() }}
    >
      {props.text}
    </Notice>
  );
}

/** Retained figures that have aged or failed to refresh: one caption for both causes, with the
 * time of the last read that succeeded. The figures above it stay. */
export function BridgeStale(props: {
  loadedAt: number;
  loading: boolean;
  onRetry: () => void;
  /** Where focus goes when a Retry that worked removes this line. */
  surface: () => HTMLElement | undefined;
}) {
  const focus = createFocusReturn();
  let retried = false;
  // A Retry that failed leaves the line here, and focus goes back to its button.
  createEffect(
    on(
      () => props.loading,
      (loading, was) => {
        if (was !== true || loading) return;
        retried = false;
        focus.restore();
      },
    ),
  );
  onCleanup(() => {
    if (!retried) return;
    const surface = props.surface();
    queueMicrotask(() => {
      const now = document.activeElement;
      if (now === null || now === document.body) surface?.focus({ preventScroll: true });
    });
  });
  return (
    <div class="rs-bridge-stale">
      <span class="t-caption" style="color:var(--amber-text)">
        {staleText(props.loadedAt)}
      </span>
      <button
        type="button"
        class="btn-ghost"
        disabled={props.loading}
        aria-busy={props.loading ? true : undefined}
        onClick={() => {
          focus.capture();
          retried = true;
          props.onRetry();
        }}
      >
        <StackedLabel alt={props.loading} rest="Retry" altLabel="Retrying…" />
      </button>
    </div>
  );
}
