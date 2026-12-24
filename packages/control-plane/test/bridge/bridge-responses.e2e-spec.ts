// add-responses-endpoint (5.8): the batch bridge declines `/v1/responses`. The harness wires the
// bridge and the Responses controller beside the two bridged ones, as ProxyModule does.
import request from 'supertest';
import type { App } from 'supertest/types';
import { createBatchHarness, type BatchHarness } from '../batch/harness';
import { SUBMISSION_HOLD, addTier, bridgeTenant, jobsOf, post, wire } from './support';

describe('bridge and /v1/responses (add-responses-endpoint)', () => {
  let h: BatchHarness;
  let server: App;
  const userIds: string[] = [];

  beforeAll(async () => {
    h = await createBatchHarness({ withBridge: true });
    server = h.app.getHttpServer();
  }, 180_000);

  afterAll(async () => {
    await h.close(userIds);
  });

  it('refuses a bridged tier at once on Responses, while chat still bridges it', async () => {
    const t = await bridgeTenant(h, userIds, 'resp-decline');
    const tier = await addTier(h, t, { tier: 'night', shape: 'or', model: 'resp-decline-model' });

    for (const stream of [false, true]) {
      const res = await request(server)
        .post('/v1/responses')
        .set('Authorization', `Bearer ${t.key}`)
        .send({ model: tier.tier, input: 'hello there', stream });
      expect(res.status).toBe(400);
      expect(res.headers['content-type']).toContain('application/json');
      expect(res.body.error.code).toBe('batch_reserved_tier');
      expect(res.headers['x-polyrouter-batch-id']).toBeUndefined();
    }
    expect(await jobsOf(h, t)).toHaveLength(0);

    await post(server, t, 'openai', wire('openai', tier.tier), SUBMISSION_HOLD);
    expect(await jobsOf(h, t)).toHaveLength(1);
  }, 120_000);
});
