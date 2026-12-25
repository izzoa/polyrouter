import 'reflect-metadata';
import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { MODEL_STACK_DEFAULT_LIMIT, MODEL_STACK_MAX_LIMIT } from '@polyrouter/shared';
import {
  userPrincipal,
  type AnalyticsRange,
  type PersistencePort,
} from '@polyrouter/shared/server';
import { AnalyticsService } from './analytics.service';
import { ModelStackQueryDto, RequestsQueryDto } from './analytics.dto';

/**
 * The by-model read's query contract (add-model-stack-chart task 1.6). The pipe is the global one
 * `configureApp` installs (`whitelist`, `forbidNonWhitelisted`, `transform`): a rejection here is
 * exactly what becomes a 400 at the HTTP boundary, before the service or any query runs. The
 * HTTP-level 400 and 422 matrix, with a spy proving no query runs, is in
 * `test/analytics/analytics.e2e-spec.ts`.
 */
const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
const META = { type: 'query', metatype: ModelStackQueryDto } as const;
const RANGE = { from: '2026-12-01T00:00:00.000Z', to: '2026-12-08T00:00:00.000Z' };

const parse = (query: Record<string, unknown>): Promise<unknown> =>
  pipe.transform({ ...query }, META);

describe('ModelStackQueryDto (add-model-stack-chart)', () => {
  it('accepts a bare range and every legal parameter', async () => {
    await expect(parse(RANGE)).resolves.toBeInstanceOf(ModelStackQueryDto);
    for (const metric of ['spend', 'tokens']) {
      for (const bucket of ['hour', 'day', 'week', 'month']) {
        await expect(parse({ ...RANGE, metric, bucket, limit: '1' })).resolves.toMatchObject({
          metric,
          bucket,
          limit: 1,
        });
      }
    }
    await expect(parse({ ...RANGE, limit: String(MODEL_STACK_MAX_LIMIT) })).resolves.toMatchObject({
      limit: MODEL_STACK_MAX_LIMIT,
    });
  });

  it.each([
    ['limit 0', { limit: '0' }],
    ['a limit over the colour slots', { limit: String(MODEL_STACK_MAX_LIMIT + 1) }],
    ['limit 4', { limit: '4' }],
    ['a non-numeric limit', { limit: 'x' }],
    ['a fractional limit', { limit: '2.5' }],
    ['a negative limit', { limit: '-1' }],
    ['bucket=year', { bucket: 'year' }],
    ['metric=requests', { metric: 'requests' }],
    ['an unknown metric', { metric: 'cost' }],
    ['a non-ISO from', { from: 'yesterday' }],
    ['a non-ISO to', { to: '12/08/2026' }],
    ['an unknown parameter', { dimension: 'model' }],
    ['the breakdown parameter groupBy', { groupBy: 'model' }],
  ])('rejects %s with a 400 before any read', async (_name, over) => {
    await expect(parse({ ...RANGE, ...over })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects a request with no range', async () => {
    await expect(parse({})).rejects.toBeInstanceOf(BadRequestException);
    await expect(parse({ from: RANGE.from })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('shares its limit ceiling with the shared constants, one per colour slot', () => {
    expect(MODEL_STACK_MAX_LIMIT).toBe(3);
    expect(MODEL_STACK_DEFAULT_LIMIT).toBe(3);
  });
});

describe('RequestsQueryDto clientTag and requestId (add-request-id-echo-and-tag)', () => {
  const requests = (query: Record<string, unknown>): Promise<unknown> =>
    pipe.transform({ ...RANGE, ...query }, { type: 'query', metatype: RequestsQueryDto });

  it('accepts a tag inside the grammar and any non-empty request id', async () => {
    await expect(requests({ clientTag: 'cron:a/b_1.2-3' })).resolves.toMatchObject({
      clientTag: 'cron:a/b_1.2-3',
    });
    await expect(requests({ requestId: 'not-a-uuid' })).resolves.toMatchObject({
      requestId: 'not-a-uuid',
    });
  });

  it.each([
    { clientTag: '' },
    { clientTag: 'has space' },
    { clientTag: '-a' },
    { clientTag: 'x'.repeat(65) },
    { clientTag: ['a', 'b'] },
    { requestId: '' },
    { requestId: ['a', 'b'] },
  ])('rejects %o', async (query) => {
    await expect(requests(query)).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('AnalyticsService.modelStack defaults (add-model-stack-chart)', () => {
  function serviceOver() {
    const calls: unknown[][] = [];
    const db = {
      analytics: {
        modelStack: (...args: unknown[]) => {
          calls.push(args);
          return Promise.resolve({ metric: 'spend', bucket: 'day', series: [], other: null });
        },
      },
    } as unknown as PersistencePort;
    const unused = {} as never;
    return { service: new AnalyticsService(db, unused, unused, unused, unused, unused), calls };
  }
  const principal = userPrincipal('owner-1');

  it('reads spend, in day buckets, for three models when only a range is named', async () => {
    const { service, calls } = serviceOver();
    const q = (await parse(RANGE)) as ModelStackQueryDto;
    await service.modelStack(principal, q);
    const [who, range, bucket, metric, limit] = calls[0]! as [
      typeof principal,
      AnalyticsRange,
      string,
      string,
      number,
    ];
    expect(who).toBe(principal);
    expect(range).toEqual({ from: new Date(RANGE.from), to: new Date(RANGE.to) });
    expect([bucket, metric, limit]).toEqual(['day', 'spend', 3]);
  });

  it('passes a named metric, bucket and limit straight through', async () => {
    const { service, calls } = serviceOver();
    const q = (await parse({
      ...RANGE,
      metric: 'tokens',
      bucket: 'hour',
      limit: '2',
    })) as ModelStackQueryDto;
    await service.modelStack(principal, q);
    expect(calls[0]!.slice(2)).toEqual(['hour', 'tokens', 2]);
  });

  it('answers 422 for from >= to and an over-long window, and reads nothing', async () => {
    const { service, calls } = serviceOver();
    const equal = (await parse({ from: RANGE.from, to: RANGE.from })) as ModelStackQueryDto;
    await expect(async () => service.modelStack(principal, equal)).rejects.toMatchObject({
      status: 422,
    });
    const long = (await parse({
      from: '2025-01-01T00:00:00.000Z',
      to: '2026-12-01T00:00:00.000Z',
    })) as ModelStackQueryDto;
    await expect(async () => service.modelStack(principal, long)).rejects.toMatchObject({
      status: 422,
    });
    expect(calls).toHaveLength(0);
  });
});
