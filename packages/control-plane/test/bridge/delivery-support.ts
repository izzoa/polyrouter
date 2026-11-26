// Helpers shared by the delivery and shutdown e2e suites (add-batch-bridge tasks 9.1, 9.2, 10.1):
// a bridged job driven to a chosen state, a read of the upstream's results held open by hand, and
// the readers for what a bridged response carried.
import { isBatchJobTerminal, type BatchJobStatus } from '@polyrouter/shared';
import type { BatchJobRow } from '@polyrouter/shared/server';
import type { App } from 'supertest/types';
import { BatchService } from '../../src/batch/batch.service';
import type { BatchHarness, Tenant } from '../batch/harness';
import type { StubBatch } from '../proxy/stub-upstream';
import {
  SUBMISSION_HOLD,
  addTier,
  eventually,
  jobOf,
  jobsOf,
  post,
  stubOf,
  sweepAll,
  wire,
  gate,
  type BridgedTier,
  type Gate,
  type Protocol,
  type ProviderShape,
  type RawResponse,
} from './support';

/** The id header of a response, if it carries one. */
export const idOf = (
  res: { headers: Record<string, unknown> } | RawResponse,
): string | undefined => {
  const v = res.headers['x-polyrouter-batch-id'];
  return typeof v === 'string' ? v : undefined;
};

export interface LiveJob {
  readonly tier: BridgedTier;
  readonly body: Record<string, unknown>;
  readonly job: BatchJobRow;
  readonly upstream: StubBatch;
}

/**
 * A bridged tier on `shape` and one request to it, whose job has been created upstream (the
 * request is answered `batch_pending` after a one-second hold, and its claim, reservation and
 * create have landed). `content` makes the body, and so the fingerprint, distinct per job.
 */
export async function liveJob(
  h: BatchHarness,
  server: App,
  t: Tenant,
  label: string,
  opts: { shape?: ProviderShape; model?: string; content?: string; protocol?: Protocol } = {},
): Promise<LiveJob> {
  const protocol = opts.protocol ?? 'openai';
  const tier = await addTier(h, t, {
    tier: `t-${label}`,
    shape: opts.shape ?? 'or',
    model: opts.model ?? `${label}-model`,
  });
  const body = wire(protocol, tier.tier, {
    messages: [{ role: 'user', content: opts.content ?? label }],
  });
  const known = new Set((await jobsOf(h, t)).map((j) => j.id));
  await post(server, t, protocol, body, SUBMISSION_HOLD);
  const job = await eventually(async () => {
    const made = (await jobsOf(h, t)).find((j) => !known.has(j.id));
    return made !== undefined && made.upstreamBatchId !== null ? made : null;
  }, 'the create to land');
  return { tier, body, job, upstream: await stubOf(h, t, job.id) };
}

/** Sweeps both lanes until the row is terminal. */
export async function untilTerminal(
  h: BatchHarness,
  t: Tenant,
  id: string,
  sweeps = 8,
): Promise<BatchJobRow> {
  for (let i = 0; i < sweeps; i += 1) {
    await sweepAll(h);
    const row = await jobOf(h, t, id);
    if (isBatchJobTerminal(row.status as BatchJobStatus)) return row;
  }
  throw new Error(`job ${id} did not reach a terminal state`);
}

/**
 * Holds the upstream results read of every delivery after this call until `release()`: the
 * waiter has left the registry and the response is in the middle of being built. Settlement and
 * the poller go through the same `BatchService.batchFor`, so install this AFTER the job settled.
 * `reads()` says how many reads are parked. Restored by `jest.restoreAllMocks()`.
 */
export function holdResultReads(h: BatchHarness): Gate & { readonly reads: () => number } {
  const g = gate();
  let parked = 0;
  const batch = h.app.get(BatchService);
  const real = batch.batchFor.bind(batch);
  jest.spyOn(batch, 'batchFor').mockImplementation(async (...args: Parameters<typeof real>) => {
    const adapter = await real(...args);
    return {
      ...adapter,
      results: (id, ctx) =>
        (async function* () {
          parked += 1;
          await g.promise;
          parked -= 1;
          yield* adapter.results(id, ctx);
        })(),
    };
  });
  return { ...g, reads: () => parked };
}

/** Every error a stream carried in-stream, parsed, in the client's protocol. */
export function streamErrors(
  res: RawResponse,
  protocol: Protocol,
): Array<{ message: string; code?: string }> {
  const found: Array<{ message: string; code?: string }> = [];
  for (const block of res.text.split('\n\n')) {
    const data = block
      .split('\n')
      .find((l) => l.startsWith('data: '))
      ?.slice('data: '.length);
    if (data === undefined || data === '[DONE]') continue;
    const parsed = JSON.parse(data) as {
      type?: string;
      error?: { message: string; code?: string };
    };
    if (protocol === 'anthropic' ? parsed.type === 'error' : parsed.error !== undefined) {
      found.push({
        message: parsed.error?.message ?? '',
        ...(parsed.error?.code !== undefined ? { code: parsed.error.code } : {}),
      });
    }
  }
  return found;
}

/** What a buffered error body carries in the client's protocol: the code (OpenAI only) and
 * message. */
export function errorBody(
  res: RawResponse,
  protocol: Protocol,
): { code: string | undefined; message: string } {
  const parsed = JSON.parse(res.text) as {
    type?: string;
    error: { code?: string; message: string };
  };
  if (protocol === 'anthropic') expect(parsed.type).toBe('error');
  return { code: parsed.error.code, message: parsed.error.message };
}

/** The comment keepalives a long-held stream sent before its first non-comment byte. */
export const afterPreamble = (text: string): string => text.replace(/^(: keep-alive\n\n)+/, '');
