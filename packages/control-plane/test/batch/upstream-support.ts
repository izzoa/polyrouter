// Helpers shared by the OpenAI upstream-hygiene and refusal-series e2e suites
// (add-batch-admission-limits tasks 3.6 and 3.7): the retention runtime a suite adjusts per case,
// the stub's OpenAI faults put back after each one, the records a job's upload and create left in
// the stub, and a reader for one `/metrics` sample.
import request from 'supertest';
import type { App } from 'supertest/types';
import { BATCH_UPSTREAM_RUNTIME, type BatchUpstreamRuntime } from '../../src/batch/upstream.config';
import { addTier, type ProviderShape } from '../bridge/support';
import type { StubBatchCreate, StubOpenAiUpload } from '../proxy/stub-upstream';
import { doc, item, type BatchHarness, type Tenant } from './harness';

export type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/** The harness's live upstream runtime, which the service and the poller both read by reference,
 * so a case can change one knob and `restoreUpstream` puts them all back. Needs `withUpstream`. */
export const upstreamRt = (h: BatchHarness): Mutable<BatchUpstreamRuntime> =>
  h.app.get<BatchUpstreamRuntime>(BATCH_UPSTREAM_RUNTIME) as Mutable<BatchUpstreamRuntime>;

/** A copy of the runtime as it booted, to compare with and to restore. */
export const snapshotUpstream = (h: BatchHarness): BatchUpstreamRuntime => ({ ...upstreamRt(h) });

export const restoreUpstream = (h: BatchHarness, saved: BatchUpstreamRuntime): void => {
  Object.assign(upstreamRt(h), saved);
};

/** Puts every OpenAI fault of the stub back, and answers anything it parked, so one case's fault
 * can never outlive it (a parked delete would otherwise hold a poller's shutdown to its bound). */
export function resetOpenAiStub(h: BatchHarness): void {
  h.stub.fileDelete = 'ok';
  h.stub.uploadFail = false;
  h.stub.statusFault = null;
  h.stub.resultsFault = null;
  h.stub.cancelFault = null;
  h.stub.listFault = null;
  h.stub.hostileInputFileId = null;
  h.stub.heldDeletes.release();
  h.stub.heldCreates.release();
}

/** The upload a job made: its file is named for the job. */
export const uploadOf = (h: BatchHarness, jobId: string): StubOpenAiUpload | undefined =>
  h.stub.uploads.find((u) => u.filename === `polyrouter-${jobId}.jsonl`);

/** The OpenAI create that carried a job: the job's id rides its metadata. */
export const openAiCreateOf = (h: BatchHarness, jobId: string): StubBatchCreate | undefined =>
  h.stub.creates.find(
    (c) =>
      c.shape === 'openai' &&
      (c.body['metadata'] as { polyrouter_job_id?: string } | undefined)?.polyrouter_job_id ===
        jobId,
  );

/** The deletes of one file the stub received. */
export const deletesOf = (h: BatchHarness, fileId: string) =>
  h.stub.fileDeletes.filter((d) => d.id === fileId);

/** Every file DELETE request the stub has received from `from` on (a `requests.length` taken
 * before the step), by method, so a read is never mistaken for one. */
export const deleteRequestsSince = (h: BatchHarness, from: number) =>
  h.stub.requests.slice(from).filter((r) => r.method === 'DELETE');

/** One `/v1/batches` submission of `model` with the agent's key. */
export const submitV1 = (
  server: App,
  t: Tenant,
  model: string,
  items: unknown[] = [item('a')],
): request.Test =>
  request(server)
    .post('/v1/batches')
    .set('Authorization', `Bearer ${t.key}`)
    .set('Content-Type', 'application/json')
    .send(doc(model, items));

/** A `/v1/batches` job on a fresh model of the shape's provider. Returns the job's id. */
export async function v1Job(
  h: BatchHarness,
  server: App,
  t: Tenant,
  shape: ProviderShape,
  model: string,
): Promise<string> {
  await addTier(h, t, { tier: `t-${model}`, shape, model });
  const res = await submitV1(server, t, model);
  expect(res.status).toBeLessThan(300);
  return res.body.id as string;
}

export const scrape = async (server: App): Promise<string> =>
  (await request(server).get('/metrics')).text;

/** One sample's value, by metric name and the labels it must carry (in any order), or 0 when it
 * has none yet. A sample carrying a label not named here still matches. */
export function sampleOf(text: string, name: string, labels: Record<string, string>): number {
  for (const line of text.split('\n')) {
    if (!line.startsWith(`${name}{`)) continue;
    const found: Record<string, string> = {};
    const body = line.slice(name.length + 1, line.lastIndexOf('}'));
    for (const m of body.matchAll(/([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\]|\\.)*)"/g)) {
      found[m[1]!] = m[2]!;
    }
    if (Object.entries(labels).every(([k, v]) => found[k] === v)) {
      return Number(line.slice(line.lastIndexOf('}') + 2));
    }
  }
  return 0;
}

export const CLEANUP = 'polyrouter_batch_upstream_cleanup_total';
export const REFUSALS = 'polyrouter_batch_provider_refusals_total';
export const CLEANUP_OUTCOMES = ['deleted', 'already_gone', 'failed', 'skipped'] as const;
export const SEAM_OPS = ['submit', 'status', 'results', 'cancel', 'list'] as const;

/** How many of each cleanup outcome a provider's series holds in this scrape. */
export const cleanupCounts = (text: string, provider: string): Record<string, number> =>
  Object.fromEntries(
    CLEANUP_OUTCOMES.map((outcome) => [outcome, sampleOf(text, CLEANUP, { provider, outcome })]),
  );

/** How many of each seam op a provider refused in this scrape. */
export const refusalCounts = (text: string, provider: string): Record<string, number> =>
  Object.fromEntries(SEAM_OPS.map((op) => [op, sampleOf(text, REFUSALS, { provider, op })]));
