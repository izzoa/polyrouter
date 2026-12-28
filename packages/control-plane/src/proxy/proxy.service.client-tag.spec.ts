// add-request-id-echo-and-tag task 3.1: every recording-context builder carries `Prepared.clientTag`
// when it is set and omits it when it is not. The two inline builders (the streamed walk and the
// streamed escalation) spread `servedContext` / `servedFrom`, which are driven here. A builder added
// without the tag belongs in this table.
import { userPrincipal } from '@polyrouter/shared/server';
import { ProxyService } from './proxy.service';
import { ThinkingTraceCollector } from './thinking-trace';

const meta = {
  providerId: 'p1',
  providerName: 'stub',
  modelId: 'm1',
  tierKey: 'default',
  providerBaseUrl: 'http://stub',
  providerKind: 'local',
  providerBillingMode: 'per_token',
  providerProtocol: 'openai_compatible',
  model: { externalModelId: 'gpt-x' },
};

const prepared = (clientTag: string | undefined): unknown => ({
  principal: userPrincipal('u1'),
  requestId: 'req-1',
  agentId: 'a1',
  protocol: 'openai',
  thinking: new ThinkingTraceCollector({}),
  meta: [meta],
  decision: {
    tierKey: 'default',
    decisionLayer: 'default',
    routingReason: 'default tier',
    matchedHeader: null,
  },
  learningEvidence: null,
  startedAt: Date.now(),
  requestChars: 1,
  ...(clientTag !== undefined ? { clientTag } : {}),
});

const walk = { failures: [], servedIndex: 0 };
const failed = { failures: [], ended: 'exhausted', error: new Error('x') };

type Build = (...args: unknown[]) => { clientTag?: string };

const BUILDERS: ReadonlyArray<readonly [string, (p: unknown) => unknown[]]> = [
  ['servedContext', (p) => [p, walk, 1]],
  ['failedContext', (p) => [p, failed, 1]],
  ['contextFor', (p) => [p, 0, walk, 1, null]],
  ['metaContext', (p) => [p, meta, 'cascade: cheap attempt']],
  ['servedFrom', (p) => [p, [meta], 0, 'cascade: cheap served', 1, [], [], null, []]],
];

describe.each(BUILDERS)('%s and the client tag', (name, args) => {
  const svc = Object.create(ProxyService.prototype) as ProxyService;
  const build = (svc as unknown as Record<string, Build>)[name]!.bind(svc);

  it('carries it when set and omits it when not', () => {
    expect(build(...args(prepared('cron-a'))).clientTag).toBe('cron-a');
    expect('clientTag' in build(...args(prepared(undefined)))).toBe(false);
  });
});
