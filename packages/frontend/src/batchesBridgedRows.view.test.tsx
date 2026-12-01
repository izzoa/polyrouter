/**
 * A bridged job's row on the Batches page (add-bridge-dashboard tasks 9.5 and 9.7;
 * dashboard-core "A bridged job's cost and failure line state what was charged" and
 * "Undelivered bridged spend is stated apart from the comparison").
 *
 * What a bridged job was charged is what its view says: the ledger's amount where it settled no
 * item, an estimate marked as one, or unknown. The fixed `submission lost — nothing charged` is
 * true of a `/v1/batches` job and of no other. And a job that finished and reached no agent can
 * be found in the table, unless a later attempt of its turn replaced it.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BatchJobDto } from './data/api';
import { FakeApiClient } from './test/fakeClient';
import {
  ago,
  bridged,
  byTestId,
  cellOf,
  ended,
  flush,
  job,
  MINUTE,
  mountBatches,
  rowFor,
  rowsOf,
  text,
  type BatchesView,
} from './test/batchesHarness';

let view: BatchesView | undefined;

async function mount(batchJobs: BatchJobDto[]): Promise<BatchesView> {
  view = await mountBatches(new FakeApiClient({ batchJobs }));
  return view;
}

afterEach(() => {
  view?.dispose();
  view = undefined;
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

/** A job whose submission failed and which settled no item. */
const lost = (id: string, over: Partial<BatchJobDto> = {}): BatchJobDto =>
  ended(id, {
    status: 'failed',
    counts: { total: 1, completed: 0, failed: 0 },
    errorKind: 'submit_lost',
    settledCostMicros: 0,
    claimOpen: false,
    deliveredAt: ago(MINUTE),
    ...over,
  });

const progressText = (host: HTMLElement, id: string): string =>
  text(cellOf(rowFor(host, id), 'Progress'));
const costText = (host: HTMLElement, id: string): string => text(cellOf(rowFor(host, id), 'Cost'));
const statusCell = (host: HTMLElement, id: string): HTMLElement =>
  rowFor(host, id).querySelector<HTMLElement>('.rs-col-status')!;

describe('what a failed submission says it cost (9.5)', () => {
  it('keeps the fixed line for a `/v1/batches` job, byte for byte', async () => {
    const { host } = await mount([
      job('api-lost', {
        status: 'failed',
        terminal: true,
        errorKind: 'submit_lost',
        counts: { total: 20, completed: 0, failed: 0 },
        reservedCeilingMicros: null,
        settledCostMicros: 0,
      }),
      job('api-unresolved', {
        status: 'failed',
        terminal: true,
        errorKind: 'submit_unresolved',
        counts: { total: 8, completed: 0, failed: 0 },
        reservedCeilingMicros: null,
        settledCostMicros: 0,
      }),
    ]);
    expect(progressText(host, 'api-lost')).toBe('0 / 20submission lost — nothing charged');
    expect(progressText(host, 'api-unresolved')).toBe('0 / 8submission lost — nothing charged');
    expect(costText(host, 'api-lost')).toBe('$0.0000');
  });

  it('reads a bridged job the provider provably never received as nothing charged, at $0.0000', async () => {
    const { host } = await mount([lost('lost')]);
    expect(progressText(host, 'lost')).toContain('Submission lost. Nothing charged.');
    expect(progressText(host, 'lost')).not.toContain('submission lost — nothing charged');
    expect(costText(host, 'lost')).toBe('$0.0000');
  });

  it('says in both places that a bridged job billed at an estimate was billed at one', async () => {
    const { host } = await mount([
      lost('lost-est', { settledCostMicros: 3_100, costEstimated: true }),
      lost('unresolved-est', {
        errorKind: 'submit_unresolved',
        settledCostMicros: 3_100,
        costEstimated: true,
      }),
    ]);
    for (const id of ['lost-est', 'unresolved-est']) {
      const line = progressText(host, id);
      expect(line, id).toContain('Submission could not be confirmed.');
      expect(line, id).toContain('The provider may have run it, so an estimate is charged.');
      expect(line, id).not.toMatch(/Nothing charged|nothing charged/);
      // The amount is unmarked, with the fixed caption beneath it, and is never `$0.0000`.
      const cell = cellOf(rowFor(host, id), 'Cost');
      expect(text(cell), id).toBe('$0.0031charged at an estimate');
      const [amount, caption] = [...cell.children] as HTMLElement[];
      expect(text(amount!)).toBe('$0.0031');
      expect(amount!.querySelector('[style*="text3"]')).toBeNull();
      expect(text(caption!)).toBe('charged at an estimate');
      expect(caption!.style.color).toBe('var(--text3)');
      expect(text(cell)).not.toContain('$0.0000');
    }
  });

  it('reads an unknown charge as `unpriced`, and says nothing about what was charged', async () => {
    const { host } = await mount([
      lost('unknown', { settledCostMicros: null }),
      lost('unknown-unresolved', { errorKind: 'submit_unresolved', settledCostMicros: null }),
    ]);
    for (const id of ['unknown', 'unknown-unresolved']) {
      const cell = text(cellOf(rowFor(host, id), 'Cost'));
      expect(cell, id).toBe('unpriced');
      expect(cell, id).not.toMatch(/\$0\.0000|—|recording/);
      const line = progressText(host, id);
      expect(line, id).toMatch(/Submission (lost|could not be confirmed)\./);
      expect(line, id).not.toMatch(/charge|nothing/i);
      expect(line, id).not.toMatch(/—/);
    }
  });

  it('leaves a running job, a reconciling job and a completed job as they were', async () => {
    const { host } = await mount([
      bridged('running', { reservedCeilingMicros: 3_004_000 }),
      bridged('reconciling', { status: 'submission_unknown' }),
      ended('done', { settledCostMicros: 12_345 }),
      job('api-done', {
        status: 'completed',
        terminal: true,
        reservedCeilingMicros: null,
        settledCostMicros: 12_345,
      }),
    ]);
    expect(costText(host, 'running')).toBe('≤ $3.01reserved, not spent');
    expect(progressText(host, 'reconciling')).toContain('reconciling with provider');
    expect(costText(host, 'done')).toBe('$0.0123');
    expect(costText(host, 'api-done')).toBe('$0.0123');
    // Nothing of a failed submission is said of a job that did not fail one.
    for (const id of ['running', 'reconciling', 'done', 'api-done']) {
      expect(progressText(host, id), id).not.toMatch(/ubmission (lost|could not)/);
    }
  });

  it('puts no caption under a charge that is not an estimate', async () => {
    const { host } = await mount([ended('done', { settledCostMicros: 12_345 })]);
    expect(text(cellOf(rowFor(host, 'done'), 'Cost'))).not.toContain('estimate');
  });
});

describe('a job that finished and reached no agent is findable (9.5)', () => {
  const FOUR = (): BatchJobDto[] => [
    // Ended, its claim closed, nothing delivered: the one.
    ended('never', { claimOpen: false, deliveredAt: null }),
    // Ended and delivered.
    ended('delivered'),
    // Ended and still held: waiting to be collected, not lost.
    ended('waiting', { claimOpen: true, deliveredAt: null }),
    // Still running.
    bridged('running'),
  ];

  it('marks only the first, in text beside `Bridged`', async () => {
    const { host } = await mount(FOUR());
    for (const [id, marked] of [
      ['never', true],
      ['delivered', false],
      ['waiting', false],
      ['running', false],
    ] as const) {
      const marker = statusCell(host, id).querySelector('[data-testid="batch-marker"]');
      expect(marker !== null, id).toBe(marked);
      expect(statusCell(host, id).querySelector('[data-testid="batch-bridged"]')).not.toBeNull();
    }
    const cell = statusCell(host, 'never');
    expect(text(byTestId(cell, 'batch-marker')!)).toBe('Never delivered');
    expect(text(byTestId(cell, 'batch-bridged')!)).toBe('Bridged');
    // The Status cell stays ONE grid item: its label is followed by a single wrapper.
    expect(cell.querySelector('.rs-cell-label')?.nextElementSibling).toBe(cell.lastElementChild);
    // An API job carries neither.
    expect(cell.textContent).not.toMatch(/mistake|claim/i);
  });

  it('marks a cancelled job that settled no item and was never delivered, too', async () => {
    const { host } = await mount([
      lost('cancelled', {
        status: 'cancelled',
        errorKind: null,
        deliveredAt: null,
        claimOpen: false,
      }),
    ]);
    expect(text(byTestId(statusCell(host, 'cancelled'), 'batch-marker')!)).toBe('Never delivered');
  });

  it('lists it under the Bridged filter with the others', async () => {
    const { host, store } = await mount([...FOUR(), job('api-1')]);
    expect(rowsOf(host)).toHaveLength(5);
    store.setBatchesOrigin('bridge');
    await flush();
    await flush();
    // The server filters the list: the API job leaves it and the four bridged jobs stay.
    expect(rowsOf(host).map((r) => r.dataset['batchJob'])).toEqual([
      'never',
      'delivered',
      'waiting',
      'running',
    ]);
    expect(byTestId(rowFor(host, 'never'), 'batch-marker')).not.toBeNull();
  });

  it('says a superseded attempt was replaced, and never that it reached no agent', async () => {
    const { host } = await mount([
      // The turn's second attempt was delivered; its first ended and its claim closed.
      ended('turn-a2', { turnId: 'turn-a1', attempt: 2, submittedAt: ago(10 * MINUTE) }),
      ended('turn-a1', {
        turnId: 'turn-a1',
        attempt: 1,
        status: 'failed',
        errorKind: 'bridge_deadline',
        deliveredAt: null,
        claimOpen: false,
        submittedAt: ago(40 * MINUTE),
        terminalAt: ago(20 * MINUTE),
      }),
      // A turn whose last attempt ended and reached no agent still reads so.
      ended('last-a2', {
        turnId: 'last-a1',
        attempt: 2,
        deliveredAt: null,
        claimOpen: false,
        submittedAt: ago(15 * MINUTE),
      }),
      ended('last-a1', {
        turnId: 'last-a1',
        attempt: 1,
        status: 'failed',
        deliveredAt: null,
        claimOpen: false,
        submittedAt: ago(50 * MINUTE),
        terminalAt: ago(30 * MINUTE),
      }),
    ]);
    const marker = (id: string): string | null => {
      const el = byTestId(statusCell(host, id), 'batch-marker');
      return el === null ? null : text(el);
    };
    expect(marker('turn-a1')).toBe('Superseded by the next entry');
    expect(marker('turn-a2')).toBeNull();
    expect(marker('last-a1')).toBe('Superseded by the next entry');
    expect(marker('last-a2')).toBe('Never delivered');
    for (const id of ['turn-a1', 'last-a1']) {
      expect(statusCell(host, id).textContent, id).not.toContain('Never delivered');
      expect(text(byTestId(statusCell(host, id), 'batch-bridged')!)).toBe('Bridged');
    }
  });

  it('adds no column to the table', async () => {
    const { host } = await mount(FOUR());
    expect([...host.querySelectorAll('.rs-table-batches .table-head > *')].map(text)).toEqual([
      'Status',
      'Model',
      'Provider',
      'Tier',
      'Submitted',
      'Progress',
      'Wall time',
      'Cost',
      'Results until',
      '',
    ]);
    for (const r of rowsOf(host)) expect(r.querySelectorAll('.rs-cell')).toHaveLength(10);
  });
});
