// add-batch-bridge task 5.4, over HTTP on both protocols against the real batch surface (Postgres,
// Redis, a stub upstream) with the bridge wired exactly as production's ProxyModule wires it: new
// bridged work is admitted in a fixed order, each refusal immediate and typed, and each raised
// BEFORE any job row, reservation, upstream call, request_log row or in-flight entry. A request an
// open claim already answers is re-attached to, never gated. (The held-cap case needs a holding
// waiter and lives with the bounded wait; a non-routable twin is refused by the submission.)
import { randomUUID } from 'node:crypto';
import type { PersistencePort } from '@polyrouter/shared/server';
import request from 'supertest';
import type { App } from 'supertest/types';
import { BATCH_CONFIG, type BatchConfig } from '../../src/batch/batch.config';
import { bridgeKeys } from '../../src/bridge/fingerprint';
import { bridgeConfigSchema, resolveBridgeRuntime } from '../../src/bridge/bridge.config';
import { PricingService } from '../../src/pricing/pricing.service';
import { SUBMISSION_HOLD } from './support';
import {
  HMAC,
  createBatchHarness,
  seedTenant,
  type BatchHarness,
  type Tenant,
} from '../batch/harness';

type Protocol = 'openai' | 'anthropic';
const PROTOCOLS: readonly Protocol[] = ['openai', 'anthropic'];
const runtime = resolveBridgeRuntime(bridgeConfigSchema.parse({}));

/** The tier names this suite creates, per tenant. */
const OR_TIER = 'bridged-or';
const PLAIN_TIER = 'bridged-plain';

describe('bridge admission and re-attach over HTTP (add-batch-bridge task 5.4)', () => {
  let h: BatchHarness;
  let server: App;
  const userIds: string[] = [];

  beforeAll(async () => {
    h = await createBatchHarness({ withBridge: true });
    server = h.app.getHttpServer();
  }, 90_000);

  afterAll(async () => {
    await h.close(userIds);
  });

  /** A tenant with a bridge-opted, wholly reserved tier on a batch-capable provider
   * (`bridged-or`, the OpenRouter seam) and one whose provider has no seam (`bridged-plain`). */
  async function bridgeTenant(label: string, opts: { ready: boolean }): Promise<Tenant> {
    const t = await seedTenant(h.port, h.pool, label, h.stub.url, null);
    userIds.push(t.userId);
    const reserve = async (key: string, modelId: string): Promise<void> => {
      const tier = await h.port.tiers.insert(t.principal, { key });
      await h.port.routingEntries.replaceForTier(t.principal, tier.id, [
        { modelId, mode: 'batch' },
      ]);
      await h.port.tiers.update(t.principal, tier.id, { interactiveMode: 'bridge' });
    };
    await reserve(OR_TIER, t.models['gpt-4o']!);
    await reserve(PLAIN_TIER, t.models['gpt-plain']!);
    await setReady(t, opts.ready);
    return t;
  }
  const setReady = async (t: Tenant, ready: boolean): Promise<void> => {
    await h.pool.query(`UPDATE agent SET bridge_ready = $2 WHERE id = $1`, [t.agentId, ready]);
  };

  const wire = (protocol: Protocol, model: string, over: Record<string, unknown> = {}) =>
    protocol === 'openai'
      ? { model, messages: [{ role: 'user', content: 'hello there' }], max_tokens: 64, ...over }
      : { model, max_tokens: 64, messages: [{ role: 'user', content: 'hello there' }], ...over };
  // These cases are about admission and re-attach, not the wait (task 7.1): a one second
  // pre-header hold, unless a case declares its own.
  const call = (
    t: Tenant,
    protocol: Protocol,
    body: object,
    declared: Record<string, string> = {},
  ) => {
    const headers = { ...SUBMISSION_HOLD, ...declared };
    return protocol === 'openai'
      ? request(server)
          .post('/v1/chat/completions')
          .set('Authorization', `Bearer ${t.key}`)
          .set(headers)
          .send(body)
      : request(server).post('/v1/messages').set('x-api-key', t.key).set(headers).send(body);
  };

  /** What a refusal must leave exactly as it found it. */
  const footprint = async (t: Tenant) => ({
    jobs: (await h.port.batchJobs.list(t.principal, { limit: 100 })).rows.length,
    logs: (await h.port.requestLogs.list(t.principal)).length,
    inflight: (await h.inflight!.list(t.principal)).items.length,
    creates: h.stub.batches.size,
    requests: h.stub.requests.length,
  });

  /** The error is in the client's own envelope, with the fixed status and message. */
  function expectRefusal(
    res: request.Response,
    protocol: Protocol,
    expected: { status: number; code: string; message: RegExp | string },
  ): void {
    expect(res.status).toBe(expected.status);
    if (protocol === 'openai') {
      expect(res.body.error.code).toBe(expected.code);
    } else {
      // The Anthropic envelope carries no code: status and the fixed message tell kinds apart.
      expect(res.body.type).toBe('error');
    }
    expect(String(res.body.error.message)).toMatch(expected.message);
  }

  describe.each(PROTOCOLS)('%s protocol', (protocol) => {
    it('an unready agent gets an immediate 400, with or without a declared hold, and nothing is written', async () => {
      const t = await bridgeTenant(`unready-${protocol}`, { ready: false });
      const before = await footprint(t);
      for (const headers of [{}, { 'x-polyrouter-bridge-hold': '3000' }]) {
        const started = Date.now();
        const res = await call(t, protocol, wire(protocol, OR_TIER), headers);
        expectRefusal(res, protocol, {
          status: 400,
          code: 'bridge_client_unconfigured',
          message: /not marked bridge-ready/,
        });
        // Immediate: a held request would take the whole 50 s hold.
        expect(Date.now() - started).toBeLessThan(10_000);
        expect(res.headers['x-polyrouter-batch-id']).toBeUndefined();
      }
      expect(await footprint(t)).toEqual(before);
      expect(h.waiters!.held).toBe(0);
    });

    it('a streaming request is refused the same way, before any byte', async () => {
      const t = await bridgeTenant(`unready-stream-${protocol}`, { ready: false });
      const before = await footprint(t);
      const res = await call(t, protocol, wire(protocol, OR_TIER, { stream: true }));
      expectRefusal(res, protocol, {
        status: 400,
        code: 'bridge_client_unconfigured',
        message: /not marked bridge-ready/,
      });
      expect(String(res.headers['content-type'])).toMatch(/json/);
      expect(await footprint(t)).toEqual(before);
    });

    it('BATCH_ENABLED off refuses new bridged work with the batches-disabled message', async () => {
      const t = await bridgeTenant(`disabled-${protocol}`, { ready: true });
      const cfg = h.app.get<BatchConfig>(BATCH_CONFIG) as { enabled: boolean };
      const before = await footprint(t);
      cfg.enabled = false;
      try {
        const res = await call(t, protocol, wire(protocol, OR_TIER));
        expectRefusal(res, protocol, {
          status: 400,
          code: 'batch_not_supported',
          message: 'batches are disabled on this instance',
        });
      } finally {
        cfg.enabled = true;
      }
      expect(await footprint(t)).toEqual(before);
    });

    it('a tier whose first reserved entry has no batch seam is refused at once', async () => {
      const t = await bridgeTenant(`noseam-${protocol}`, { ready: true });
      const before = await footprint(t);
      const res = await call(t, protocol, wire(protocol, PLAIN_TIER));
      expectRefusal(res, protocol, {
        status: 400,
        code: 'batch_not_supported',
        message: /has no batch API/,
      });
      expect(await footprint(t)).toEqual(before);
      expect(h.waiters!.held).toBe(0);
    });

    it('an image sent to a text-only batch API (OpenRouter) is refused at once', async () => {
      const t = await bridgeTenant(`image-${protocol}`, { ready: true });
      const before = await footprint(t);
      const content =
        protocol === 'openai'
          ? [
              { type: 'text', text: 'what is this' },
              { type: 'image_url', image_url: { url: 'https://example.test/a.png' } },
            ]
          : [
              { type: 'text', text: 'what is this' },
              {
                type: 'image',
                source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' },
              },
            ];
      const res = await call(
        t,
        protocol,
        wire(protocol, OR_TIER, { messages: [{ role: 'user', content }] }),
      );
      expectRefusal(res, protocol, {
        status: 400,
        code: 'batch_item_invalid',
        message: /accepts text only/,
      });
      // The bridge's message names no item id and no custom_id.
      expect(JSON.stringify(res.body)).not.toMatch(/pr-|custom_id/);
      expect(await footprint(t)).toEqual(before);
    });

    it('a max_tokens above the model’s catalog output cap is refused at once', async () => {
      const t = await bridgeTenant(`cap-${protocol}`, { ready: true });
      const before = await footprint(t);
      // The stub providers derive no billing family, so no catalog row can carry a cap here:
      // the cap the pre-flight reads is stubbed, everything else about the path is real.
      const pricing = h.app.get(PricingService);
      const original = pricing.resolveBatchPricing.bind(pricing);
      const spy = jest
        .spyOn(pricing, 'resolveBatchPricing')
        .mockImplementation(async (...args: Parameters<typeof original>) => ({
          ...(await original(...args)),
          maxOutputTokens: 100,
        }));
      try {
        const over = await call(t, protocol, wire(protocol, OR_TIER, { max_tokens: 5_000 }));
        expectRefusal(over, protocol, {
          status: 400,
          code: 'batch_item_invalid',
          message: /output limit/,
        });
        expect(await footprint(t)).toEqual(before);
        // At the cap the same request passes pre-flight: it is not refused as over the cap.
        const within = await call(t, protocol, wire(protocol, OR_TIER, { max_tokens: 100 }));
        expect(JSON.stringify(within.body)).not.toMatch(/output limit/);
      } finally {
        spy.mockRestore();
      }
    });

    it('a request that passes every gate is submitted, and its hold ends in batch_pending naming its own job', async () => {
      const t = await bridgeTenant(`submitted-${protocol}`, { ready: true });
      const before = await footprint(t);
      const res = await call(t, protocol, wire(protocol, OR_TIER));
      // The submission landed (task 6.1): the claimer is bound to a committed row and, its job not
      // being finished at the end of the (one second) hold, answers `batch_pending` naming it.
      expectRefusal(res, protocol, {
        status: 429,
        code: 'batch_pending',
        message: /has not finished/,
      });
      const after = await footprint(t);
      expect(after.jobs).toBe(before.jobs + 1);
      expect(after.creates).toBe(before.creates + 1);
      // A job is a request in flight, never a recorded request: nothing in the log, no entry.
      expect(after.logs).toBe(before.logs);
      expect(after.inflight).toBe(before.inflight);
      const [job] = (await h.port.batchJobs.list(t.principal, { limit: 10 })).rows;
      expect(res.headers['x-polyrouter-batch-id']).toBe(job!.id);
      expect(h.waiters!.held).toBe(0);
    });

    it('a tier left at refuse, or the default tier, keeps today’s refusal and never reaches the bridge', async () => {
      const t = await bridgeTenant(`refuse-${protocol}`, { ready: false });
      const tier = (await h.port.tiers.list(t.principal)).find((x) => x.key === OR_TIER)!;
      await h.port.tiers.update(t.principal, tier.id, { interactiveMode: 'refuse' });
      const res = await call(t, protocol, wire(protocol, OR_TIER));
      // Not `bridge_client_unconfigured`: a refuse tier is never bridged, so the gate never ran.
      expectRefusal(res, protocol, {
        status: 400,
        code: 'batch_reserved_tier',
        message: /reserved for batch/,
      });
    });

    it('re-attaches to an open claim, naming the caller’s own job, and is never gated', async () => {
      const t = await bridgeTenant(`attach-${protocol}`, { ready: false });
      const body = wire(protocol, OR_TIER, { max_tokens: 77 });
      const job = await seedOpenClaim(h.port, t, OR_TIER, protocol, body);

      // Unready agent, BATCH_ENABLED off: still re-attaches, because only NEW claims are gated.
      const cfg = h.app.get<BatchConfig>(BATCH_CONFIG) as { enabled: boolean };
      cfg.enabled = false;
      try {
        const res = await call(t, protocol, body);
        expectRefusal(res, protocol, {
          status: 429,
          code: 'batch_pending',
          message: /has not finished/,
        });
        expect(res.headers['x-polyrouter-batch-id']).toBe(job);
        expect(res.headers['retry-after']).toBe(String(runtime.retryAfterS));
        expect(res.headers['x-should-retry']).toBe('true');
      } finally {
        cfg.enabled = true;
      }
      // A stream and a non-stream re-send share the fingerprint: it attaches to the same job.
      const streamed = await call(t, protocol, { ...body, stream: true });
      expect(streamed.status).toBe(429);
      expect(streamed.headers['x-polyrouter-batch-id']).toBe(job);
      expect(h.waiters!.held).toBe(0);
      expect(h.waiters!.hasLiveWaiter(job)).toBe(false);
    });

    it('re-attaches after the tier is switched to refuse, and a different request still meets today’s refusal', async () => {
      const t = await bridgeTenant(`drain-${protocol}`, { ready: true });
      const body = wire(protocol, OR_TIER, { max_tokens: 41 });
      const job = await seedOpenClaim(h.port, t, OR_TIER, protocol, body);
      const tier = (await h.port.tiers.list(t.principal)).find((x) => x.key === OR_TIER)!;
      await h.port.tiers.update(t.principal, tier.id, { interactiveMode: 'refuse' });

      const retry = await call(t, protocol, body);
      expect(retry.status).toBe(429);
      expect(retry.headers['x-polyrouter-batch-id']).toBe(job);

      // A request matching no open claim is never attached: today's refusal.
      const other = await call(
        t,
        protocol,
        wire(protocol, OR_TIER, {
          messages: [{ role: 'user', content: 'a different question entirely' }],
        }),
      );
      expectRefusal(other, protocol, {
        status: 400,
        code: 'batch_reserved_tier',
        message: /reserved for batch/,
      });
    });

    it('another agent, or another tenant, with the identical body never attaches to the job', async () => {
      const owner = await bridgeTenant(`own-${protocol}`, { ready: true });
      const body = wire(protocol, OR_TIER, { max_tokens: 33 });
      const ownerJob = await seedOpenClaim(h.port, owner, OR_TIER, protocol, body);
      const stranger = await bridgeTenant(`stranger-${protocol}`, { ready: true });
      const res = await call(stranger, protocol, body);
      // The stranger's identical body is NEW work for the stranger (task 6.1 submits it): it
      // never attaches to the owner's job, so the id it is answered with is its own.
      const [own] = (await h.port.batchJobs.list(stranger.principal, { limit: 10 })).rows;
      expect(res.headers['x-polyrouter-batch-id']).toBe(own!.id);
      expect(res.headers['x-polyrouter-batch-id']).not.toBe(ownerJob);
      expect(own!.agentId).toBe(stranger.agentId);
    });
  });

  /** An open bridged claim for this exact request, seeded through the real claim accessor
   * under the fingerprint the proxy will compute for it. Returns the job id. */
  async function seedOpenClaim(
    port: PersistencePort,
    t: Tenant,
    tierKey: string,
    protocol: Protocol,
    body: object,
  ): Promise<string> {
    const key = bridgeKeys({
      secret: HMAC,
      owner: t.userId,
      agent: t.agentId,
      tierKey,
      protocol,
      wireBody: body,
      headers: {},
      now: new Date(),
    })[0]!;
    const id = randomUUID();
    const claimed = await port.bridge.claim(
      t.principal,
      {
        job: {
          id,
          agentId: t.agentId,
          providerId: t.providers!.or,
          modelId: t.models['gpt-4o']!,
          tierAssigned: tierKey,
          endpoint: protocol === 'openai' ? '/v1/chat/completions' : '/v1/messages',
          protocol: 'openai_compatible',
          providerKind: 'local',
          itemCount: 1,
          estimatedInputTokens: 50,
          priceMode: 'batch',
          inputPriceSnapshot: 1.25,
          outputPriceSnapshot: 5,
          cacheReadPriceSnapshot: null,
          cacheWritePriceSnapshot: null,
          cacheWrite1hPriceSnapshot: null,
          cacheWrite1hBasis: null,
          cacheWrite1hBasisUrl: null,
          priceVersionId: null,
          priceSource: 'bundled',
          syncInputPriceSnapshot: null,
          syncOutputPriceSnapshot: null,
          syncCacheReadPriceSnapshot: null,
          syncCacheWritePriceSnapshot: null,
          syncCacheWrite1hPriceSnapshot: null,
          syncPriceSource: null,
          reservedCeilingMicros: null,
          completionWindowMs: 86_400_000,
        },
        bridgeKey: key,
        bridgeSlot: 0,
        requestedMaxTokens: (body as { max_tokens?: number }).max_tokens ?? null,
        limits: {
          maxOpenPerAgent: runtime.maxOpenPerAgent,
          maxResubmits: runtime.maxResubmits,
          resubmitWindowMs: runtime.resubmitWindowMs,
          identicalSlots: runtime.identicalSlots,
          retryAfterS: runtime.retryAfterS,
          drainHorizonMs: 90_000_000,
        },
        entryPosition: 0,
        deadlineAt: new Date(Date.now() + 3 * 3_600_000),
      },
      () => undefined,
    );
    if (!('row' in claimed))
      throw new Error(`the seed claim was not admitted: ${JSON.stringify(claimed)}`);
    return id;
  }
});
