import { onCleanup, onMount } from 'solid-js';
import { BATCH_POLL_MS } from '../data/batchBand';
import { BRIDGE_SUMMARY_POLL_MS } from '../data/bridgeInsights';
import { createPoller } from '../data/poller';
import type { AppStore } from './appState';

/**
 * The Batches page's watch on the bridge (add-bridge-dashboard D13, D16). Call it in the page's
 * component body, so the mount flag and the two polls end with the page: nothing reads the
 * bridge from anywhere else.
 *
 * It reads both slices at mount, then polls the held read every 15 s and the summary every 30 s
 * while `live` and the document is visible, catching up when the document is shown again. The
 * polls go through the same budgets as the `batch.updated` nudges, so the two together never
 * read faster than a poll alone.
 */
export function createBridgeWatch(app: AppStore, live: () => boolean): void {
  app.setBridgeSurfacesActive(true);
  onCleanup(() => app.setBridgeSurfacesActive(false));
  onMount(() => {
    void app.loadBridgeHeld();
    void app.loadBridgeSummary(app.state.bridgeSummary.range);
  });
  createPoller({
    fn: (reason) => app.refreshBridgeHeld(reason === 'resume'),
    intervalMs: () => BATCH_POLL_MS,
    enabled: live,
    runImmediately: false, // read at mount above
  });
  createPoller({
    fn: (reason) => app.refreshBridgeSummary(reason === 'resume'),
    intervalMs: () => BRIDGE_SUMMARY_POLL_MS,
    enabled: live,
    runImmediately: false,
  });
}
