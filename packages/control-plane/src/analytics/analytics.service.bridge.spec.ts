// add-bridge-dashboard task 3.4: the request listing attaches the bridged job's facts through
// one batched read, and issues none for a page that names no job. Over a fake port.
import type { BridgeRowFacts } from '@polyrouter/shared';
import { userPrincipal, type PersistencePort } from '@polyrouter/shared/server';
import { AnalyticsService } from './analytics.service';

const PRINCIPAL = userPrincipal('owner-1');
const QUERY = { from: '2026-12-01T00:00:00.000Z', to: '2026-12-02T00:00:00.000Z' };

const FACTS: BridgeRowFacts = {
  submittedAt: '2026-12-01T14:02:00.000Z',
  terminalAt: '2026-12-01T14:41:00.000Z',
  deliveredAt: '2026-12-01T14:42:00.000Z',
  claimOpen: false,
  attempt: 1,
};

function serviceOver(batchIds: (string | null)[]) {
  const factsForJobs = jest.fn(() => Promise.resolve(new Map([['bridged', FACTS]])));
  const db = {
    analytics: {
      listRequests: () =>
        Promise.resolve({
          rows: batchIds.map((batchId, i) => ({ id: `r${i}`, batchId })),
          nextCursor: null,
        }),
    },
    bodyCapture: { existsForRequests: () => Promise.resolve(new Set<string>()) },
    bridgeInsights: { factsForJobs },
  } as unknown as PersistencePort;
  const unused = {} as never;
  const service = new AnalyticsService(db, unused, unused, unused, unused, unused);
  return { service, factsForJobs };
}

describe('the request listing’s bridge marker (add-bridge-dashboard)', () => {
  it('asks once, for each job of the page once, and marks only the rows of a bridged job', async () => {
    const { service, factsForJobs } = serviceOver(['bridged', null, 'api', 'bridged']);

    const page = await service.listRequests(PRINCIPAL, QUERY);

    expect(factsForJobs.mock.calls).toEqual([[PRINCIPAL, ['bridged', 'api']]]);
    expect(page.rows.map((r) => r.bridge)).toEqual([FACTS, null, null, FACTS]);
  });

  it('asks nothing for a page with no batch row, and nothing for an empty page', async () => {
    for (const batchIds of [[null, null], []]) {
      const { service, factsForJobs } = serviceOver(batchIds);
      const page = await service.listRequests(PRINCIPAL, QUERY);
      expect(factsForJobs).not.toHaveBeenCalled();
      expect(page.rows.map((r) => r.bridge)).toEqual(batchIds.map(() => null));
    }
  });
});
