import { randomUUID } from 'node:crypto';
import { userPrincipal, type PersistencePort } from '@polyrouter/shared/server';
import type { PricingService } from '../pricing/pricing.service';
import { LogWriter } from '../recording/log-writer';
import { RequestRecorder, type RecordingContext } from '../recording/request-recorder';
import {
  BATCH_ADMISSION_OUTCOMES,
  BATCH_CLEANUP_OUTCOMES,
  BATCH_SEAM_OPS,
  BRIDGE_CACHE_POLICY_OUTCOMES,
  BRIDGE_CACHE_TOKEN_KINDS,
  ProxyMetrics,
  REASONING_EFFORT_OUTCOMES,
} from './proxy-metrics';

describe('ProxyMetrics (#21)', () => {
  it('meters agent limit refusals by kind and faults, naming no agent', async () => {
    const m = new ProxyMetrics();
    m.recordAgentLimitRefusal('rate');
    m.recordAgentLimitRefusal('concurrency');
    m.recordAgentLimitFault();
    const text = await m.metricsText();
    expect(text).toContain('polyrouter_agent_limit_refusals_total{kind="rate"} 1');
    expect(text).toContain('polyrouter_agent_limit_refusals_total{kind="concurrency"} 1');
    expect(text).toContain('polyrouter_agent_limit_faults_total 1');
    const series = text.split('\n').filter((l) => l.startsWith('polyrouter_agent_limit'));
    expect(series.join('\n')).not.toMatch(/agent_id|agentId|owner|prefix|limit="/);
  });

  it('emits the request/token/cost/upstream/breaker/drop series with bounded labels', async () => {
    const m = new ProxyMetrics();
    m.recordRequest('openai', 'structural', 'success', 0.25);
    m.recordRequest('openai', 'workload', 'success', 0.2); // add-workload-routing: a claimed request
    m.recordTokens('openai-prod', 'gpt-4o', 100, 40);
    m.recordCost('openai-prod', 'gpt-4o', 0.0125); // USD → 12500 µ$
    m.recordUpstream('openai-prod', 'gpt-4o', 'success', 0.2);
    m.recordUpstream('backup', 'gpt-4o-mini', 'error', 0.1);
    m.upstreamSetupFailed('broken');
    m.breakerStateObserved('openai-prod', 'open');
    m.breakerOpened('openai-prod');
    m.logRowsDroppedBy(3);

    const text = await m.metricsText();
    expect(text).toContain(
      'polyrouter_requests_total{protocol="openai",decision_layer="structural",status="success"} 1',
    );
    expect(text).toContain(
      'polyrouter_requests_total{protocol="openai",decision_layer="workload",status="success"} 1',
    );
    expect(text).toContain(
      'polyrouter_tokens_total{provider="openai-prod",model="gpt-4o",direction="input"} 100',
    );
    expect(text).toContain(
      'polyrouter_tokens_total{provider="openai-prod",model="gpt-4o",direction="output"} 40',
    );
    expect(text).toContain(
      'polyrouter_cost_microusd_total{provider="openai-prod",model="gpt-4o"} 12500',
    );
    expect(text).toContain(
      'polyrouter_upstream_requests_total{provider="backup",model="gpt-4o-mini",outcome="error"} 1',
    );
    expect(text).toContain('polyrouter_upstream_setup_failures_total{provider="broken"} 1');
    expect(text).toContain('polyrouter_breaker_state{provider="openai-prod"} 2');
    expect(text).toContain('polyrouter_breaker_opens_total{provider="openai-prod"} 1');
    expect(text).toContain('polyrouter_log_rows_dropped_total 3');
    expect(text).toContain('polyrouter_request_duration_seconds_bucket'); // histograms present
    expect(text).toContain('polyrouter_upstream_duration_seconds_bucket');
    expect(text).toContain('process_cpu_user_seconds_total'); // default process metrics
  });

  it('skips unpriced/zero/invalid cost and never emits a negative counter', async () => {
    const m = new ProxyMetrics();
    m.recordCost('p', 'm', null);
    m.recordCost('p', 'm', 0); // a free model's 0 → no movement
    m.recordCost('p', 'm', Number.NaN);
    m.recordCost('p', 'm', -1);
    expect(await m.metricsText()).not.toContain('polyrouter_cost_microusd_total{provider="p"');
  });

  it('emit methods never throw into the caller on bad input', () => {
    const m = new ProxyMetrics();
    // A negative duration is invalid for a histogram — must be swallowed.
    expect(() => m.recordRequest('openai', 'default', 'success', -5)).not.toThrow();
    expect(() => m.recordUpstream('p', 'm', 'success', Number.NaN)).not.toThrow();
    expect(() => m.logRowsDroppedBy(-2)).not.toThrow();
  });

  it('uses LLM-scale duration buckets so a >10s observation lands in a finite bucket (E15.1)', async () => {
    const m = new ProxyMetrics();
    m.recordRequest('openai', 'default', 'success', 90); // a 90s streamed completion
    m.recordUpstream('openai-prod', 'gpt-4o', 'success', 90);
    const text = await m.metricsText();
    // The explicit ladder is present (prom-client defaults stop at le="10", so a 90s
    // observation would otherwise land ONLY in +Inf). prom-client emits `le` first.
    expect(text).toContain(
      'polyrouter_request_duration_seconds_bucket{le="60",protocol="openai",decision_layer="default",status="success"} 0',
    );
    expect(text).toContain(
      'polyrouter_request_duration_seconds_bucket{le="120",protocol="openai",decision_layer="default",status="success"} 1',
    );
    expect(text).toContain(
      'polyrouter_request_duration_seconds_bucket{le="300",protocol="openai",decision_layer="default",status="success"} 1',
    );
    // Upstream histogram gets the same ladder — a 90s stream is finite, not only +Inf.
    // It also carries the `outcome` label (A-37) so aborts don't pollute success latency.
    expect(text).toContain(
      'polyrouter_upstream_duration_seconds_bucket{le="60",provider="openai-prod",model="gpt-4o",outcome="success"} 0',
    );
    expect(text).toContain(
      'polyrouter_upstream_duration_seconds_bucket{le="120",provider="openai-prod",model="gpt-4o",outcome="success"} 1',
    );
  });

  it('splits upstream duration by outcome so a client abort does not pollute success latency (A-37)', async () => {
    const m = new ProxyMetrics();
    m.recordUpstream('openai-prod', 'gpt-4o', 'success', 3);
    m.recordUpstream('openai-prod', 'gpt-4o', 'canceled', 0.2); // client left early
    const text = await m.metricsText();
    // Distinct series per outcome — the canceled 0.2s never lands in the success histogram.
    expect(text).toContain(
      'polyrouter_upstream_duration_seconds_count{provider="openai-prod",model="gpt-4o",outcome="success"} 1',
    );
    expect(text).toContain(
      'polyrouter_upstream_duration_seconds_count{provider="openai-prod",model="gpt-4o",outcome="canceled"} 1',
    );
  });

  // record-commit-time design D8 / observability "A commit-time histogram shows how long
  // streamed requests waited for their model".
  it('exposes the commit-time histogram on request-level labels and LLM-scale buckets', async () => {
    const m = new ProxyMetrics();
    m.recordStreamCommit('openai', 'cascade', 30.52); // an escalated stream's commit
    m.recordStreamCommit('openai', 'explicit', 0.412);
    const text = await m.metricsText();
    expect(text).toContain(
      'polyrouter_stream_commit_seconds_bucket{le="30",protocol="openai",decision_layer="cascade"} 0',
    );
    expect(text).toContain(
      'polyrouter_stream_commit_seconds_bucket{le="60",protocol="openai",decision_layer="cascade"} 1',
    );
    expect(text).toContain(
      'polyrouter_stream_commit_seconds_count{protocol="openai",decision_layer="explicit"} 1',
    );
    expect(text).toContain(
      'polyrouter_stream_commit_seconds_sum{protocol="openai",decision_layer="explicit"} 0.412',
    );
    // Only the two request-level labels: no provider, model, tenant or request id.
    const series = text.split('\n').filter((l) => l.startsWith('polyrouter_stream_commit_seconds'));
    expect(series.length).toBeGreaterThan(0);
    for (const line of series) expect(line).not.toMatch(/provider=|model=|agent|request_id|owner/);
  });

  it('a commit-time observation that throws is swallowed', () => {
    const m = new ProxyMetrics();
    expect(() => m.recordStreamCommit('openai', 'explicit', -1)).not.toThrow();
    expect(() => m.recordStreamCommit('openai', 'explicit', Number.NaN)).not.toThrow();
  });

  it('two instances own independent registries (no cross-app collision)', async () => {
    const a = new ProxyMetrics();
    const b = new ProxyMetrics();
    a.breakerOpened('only-a');
    expect(await a.metricsText()).toContain('provider="only-a"');
    expect(await b.metricsText()).not.toContain('provider="only-a"');
  });

  // add-bridge-fallback design D15: the walk's series, each on a fixed vocabulary.
  describe("the walk's series (add-bridge-fallback, design D15)", () => {
    const TRIGGERS = [
      'rejected',
      'failed',
      'expired',
      'item_error',
      'deadline',
      'missing',
      'lost',
    ] as const;
    const OUTCOMES = [
      'delivered',
      'exhausted',
      'deadline',
      'terminal',
      'budget',
      'gated',
      'unattended',
      'cancelled',
    ] as const;
    const linesOf = (text: string, name: string): string[] =>
      text.split('\n').filter((l) => l.startsWith(`${name}{`));

    it('counts hops by trigger and turns by outcome, each under its one label', async () => {
      const m = new ProxyMetrics();
      for (const trigger of TRIGGERS) m.recordBridgeHop(trigger);
      for (const outcome of OUTCOMES) m.recordBridgeTurn(outcome);
      const text = await m.metricsText();
      expect(linesOf(text, 'polyrouter_bridge_hops_total')).toEqual(
        TRIGGERS.map((t) => `polyrouter_bridge_hops_total{trigger="${t}"} 1`),
      );
      expect(linesOf(text, 'polyrouter_bridge_turns_total')).toEqual(
        OUTCOMES.map((o) => `polyrouter_bridge_turns_total{outcome="${o}"} 1`),
      );
    });

    it('counts a deadline cancel under the provider name alone', async () => {
      const m = new ProxyMetrics();
      m.recordBridgeAttemptDeadline('openai-prod');
      expect(linesOf(await m.metricsText(), 'polyrouter_bridge_attempt_deadlines_total')).toEqual([
        'polyrouter_bridge_attempt_deadlines_total{provider="openai-prod"} 1',
      ]);
    });

    it('measures the hop wait from one second to forty-eight hours, so 4 s and 6 h are finite', async () => {
      const m = new ProxyMetrics();
      m.observeBridgeHopWait(4);
      m.observeBridgeHopWait(21_600);
      const text = await m.metricsText();
      const buckets = new Map(
        [...text.matchAll(/polyrouter_bridge_hop_wait_seconds_bucket\{le="([^"]+)"\} (\d+)/g)].map(
          (x) => [x[1]!, Number(x[2])],
        ),
      );
      expect([...buckets.keys()]).toEqual([
        '1',
        '2',
        '5',
        '10',
        '30',
        '60',
        '120',
        '300',
        '900',
        '1800',
        '3600',
        '7200',
        '14400',
        '28800',
        '43200',
        '86400',
        '172800',
        '+Inf',
      ]);
      expect([buckets.get('5'), buckets.get('14400'), buckets.get('28800')]).toEqual([1, 1, 2]);
      expect(text).toContain('polyrouter_bridge_hop_wait_seconds_sum 21604');
    });

    it('swallows a metric that throws instead of throwing into a hop', () => {
      const m = new ProxyMetrics();
      expect(() => m.observeBridgeHopWait(Number.NaN)).not.toThrow();
      expect(() => m.recordBridgeHop(undefined as never)).not.toThrow();
      for (const field of ['bridgeHops', 'bridgeTurns', 'bridgeAttemptDeadlines'] as const) {
        jest.spyOn(m[field], 'inc').mockImplementation(() => {
          throw new Error('registry broken');
        });
      }
      expect(() => m.recordBridgeHop('failed')).not.toThrow();
      expect(() => m.recordBridgeTurn('gated')).not.toThrow();
      expect(() => m.recordBridgeAttemptDeadline('p')).not.toThrow();
    });
  });

  // add-batch-bridge design D19: the bridge series, on a closed label set and batch-scale buckets.
  describe('the bridge series (add-batch-bridge, design D19)', () => {
    const OUTCOMES = [
      'submitted',
      'attached',
      'delivered',
      'redelivered',
      'pending',
      'released',
      'aborted',
      'refused',
      'capacity',
    ] as const;

    it('counts each outcome under its one label, and nothing else', async () => {
      const m = new ProxyMetrics();
      for (const outcome of OUTCOMES) m.recordBridge(outcome);
      m.recordBridge('pending');
      const text = await m.metricsText();
      for (const outcome of OUTCOMES) {
        const n = outcome === 'pending' ? 2 : 1;
        expect(text).toContain(
          `polyrouter_bridge_requests_total{outcome="${outcome}"} ${String(n)}`,
        );
      }
      // The one label is the outcome: no provider, model, tier, agent, job or digest.
      const series = text
        .split('\n')
        .filter((l) => l.startsWith('polyrouter_bridge_requests_total{'));
      expect(series).toHaveLength(OUTCOMES.length);
      for (const line of series) {
        expect(line).toMatch(/^polyrouter_bridge_requests_total\{outcome="[a-z]+"\} \d+$/);
      }
    });

    it('reads the open bridged jobs as a gauge, never below zero', async () => {
      const m = new ProxyMetrics();
      m.setBridgeOpenJobs(2);
      expect(await m.metricsText()).toContain('polyrouter_bridge_open_jobs 2');
      m.setBridgeOpenJobs(-4);
      expect(await m.metricsText()).toContain('polyrouter_bridge_open_jobs 0');
    });

    it('keeps `batch_active` and `bridge_open_jobs` as two series, so no job counts twice', async () => {
      const m = new ProxyMetrics();
      m.observeBatchSweep(1, []);
      m.setBridgeOpenJobs(2);
      const text = await m.metricsText();
      expect(text).toContain('polyrouter_batch_active 1');
      expect(text).toContain('polyrouter_bridge_open_jobs 2');
    });

    it('buckets a turnaround on a batch scale: a 90-minute job lands in a finite bucket, not +Inf', async () => {
      const m = new ProxyMetrics();
      m.observeBridgeTurnaround('openai-prod', 90 * 60);
      const text = await m.metricsText();
      const bucket = (le: string): string =>
        `polyrouter_bridge_turnaround_seconds_bucket{le="${le}",provider="openai-prod"}`;
      expect(text).toContain(`${bucket('60')} 0`);
      expect(text).toContain(`${bucket('3600')} 0`);
      expect(text).toContain(`${bucket('7200')} 1`);
      expect(text).toContain(`${bucket('172800')} 1`);
      expect(text).toContain(
        'polyrouter_bridge_turnaround_seconds_count{provider="openai-prod"} 1',
      );
      // The ladder spans one minute to forty-eight hours, and carries only the provider.
      const les = [
        ...text.matchAll(/polyrouter_bridge_turnaround_seconds_bucket\{le="([^"]+)"/g),
      ].map((x) => x[1]!);
      expect(les).toEqual([
        '60',
        '300',
        '900',
        '1800',
        '3600',
        '7200',
        '14400',
        '28800',
        '43200',
        '86400',
        '172800',
        '+Inf',
      ]);
    });

    it('counts undelivered paid work per provider', async () => {
      const m = new ProxyMetrics();
      m.recordBridgeUndelivered('openai-prod');
      m.recordBridgeUndelivered('openai-prod');
      expect(await m.metricsText()).toContain(
        'polyrouter_bridge_undelivered_total{provider="openai-prod"} 2',
      );
    });

    it('swallows a bad observation instead of throwing into a request', () => {
      const m = new ProxyMetrics();
      expect(() => m.observeBridgeTurnaround('p', Number.NaN)).not.toThrow();
      expect(() => m.recordBridge('bogus' as never)).not.toThrow();
    });
  });

  // add-bridge-cache-policy design D15: two series, each under one label from a closed list.
  describe('the cache-policy series (add-bridge-cache-policy, design D15)', () => {
    const seriesOf = async (m: ProxyMetrics, name: string): Promise<string[]> =>
      (await m.metricsText()).split('\n').filter((l) => l.startsWith(`${name}{`));
    const POLICY = 'polyrouter_bridge_cache_policy_total';
    const TOKENS = 'polyrouter_bridge_cache_tokens_total';

    it("closes both label sets to the spec's lists", () => {
      expect([...BRIDGE_CACHE_POLICY_OUTCOMES]).toEqual([
        'applied',
        'unchanged',
        'no_markers',
        'degraded_no_rate',
        'below_minimum',
        'refused_layout',
        'policy_invalid_fallback',
        'not_offered',
        'kept_by_request',
      ]);
      expect([...BRIDGE_CACHE_TOKEN_KINDS]).toEqual(['read', 'write_5m', 'write_1h', 'fresh']);
    });

    it('counts each outcome under its own label value, and no other', async () => {
      for (const outcome of BRIDGE_CACHE_POLICY_OUTCOMES) {
        const m = new ProxyMetrics();
        m.recordBridgeCachePolicy(outcome);
        expect(await seriesOf(m, POLICY)).toEqual([`${POLICY}{outcome="${outcome}"} 1`]);
        expect(await seriesOf(m, TOKENS)).toEqual([]);
      }
    });

    // add-batch-admission-limits design D17 (H-F1): a request that kept its own lifetimes by
    // header is its own label, and the series' only label name stays `outcome`.
    it('counts a request kept by header once under its own label, with no new label name', async () => {
      expect(BRIDGE_CACHE_POLICY_OUTCOMES).toContain('kept_by_request');
      const m = new ProxyMetrics();
      m.recordBridgeCachePolicy('kept_by_request');
      const lines = await seriesOf(m, POLICY);
      expect(lines).toEqual([`${POLICY}{outcome="kept_by_request"} 1`]);
      expect(lines[0]).toMatch(/^[a-z_]+\{outcome="[a-z_]+"\} 1$/);
      const help = (await m.metricsText())
        .split('\n')
        .find((l) => l.startsWith(`# HELP ${POLICY} `));
      expect(help).toContain('kept_by_request');
      expect(help).toContain('x-polyrouter-cache-ttl: keep');
    });

    it('adds the tokens of each kind under its own label value, and no other', async () => {
      for (const kind of BRIDGE_CACHE_TOKEN_KINDS) {
        const m = new ProxyMetrics();
        m.recordBridgeCacheTokens(kind, 8_000);
        m.recordBridgeCacheTokens(kind, 500);
        expect(await seriesOf(m, TOKENS)).toEqual([`${TOKENS}{kind="${kind}"} 8500`]);
        expect(await seriesOf(m, POLICY)).toEqual([]);
      }
    });

    it('carries `outcome` and `kind` as the only label names in a scrape', async () => {
      const m = new ProxyMetrics();
      for (const outcome of BRIDGE_CACHE_POLICY_OUTCOMES) m.recordBridgeCachePolicy(outcome);
      for (const kind of BRIDGE_CACHE_TOKEN_KINDS) m.recordBridgeCacheTokens(kind, 1);
      const policy = await seriesOf(m, POLICY);
      const tokens = await seriesOf(m, TOKENS);
      expect(policy).toHaveLength(BRIDGE_CACHE_POLICY_OUTCOMES.length);
      expect(tokens).toHaveLength(BRIDGE_CACHE_TOKEN_KINDS.length);
      for (const line of policy) expect(line).toMatch(/^[a-z_]+\{outcome="[a-z_]+"\} 1$/);
      for (const line of tokens) expect(line).toMatch(/^[a-z_]+\{kind="[a-z0-9_]+"\} 1$/);
    });

    it('moves nothing for an amount that is not a positive number', async () => {
      const m = new ProxyMetrics();
      m.recordBridgeCacheTokens('read', 100);
      for (const bad of [-1, 0, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        expect(() => m.recordBridgeCacheTokens('read', bad)).not.toThrow();
        expect(() => m.recordBridgeCacheTokens('fresh', bad)).not.toThrow();
      }
      expect(await seriesOf(m, TOKENS)).toEqual([`${TOKENS}{kind="read"} 100`]);
    });

    it('cannot express a value outside the closed sets (a compile-time fact)', () => {
      const never = (m: ProxyMetrics): void => {
        // @ts-expect-error an unknown outcome does not type-check
        m.recordBridgeCachePolicy('bogus');
        // @ts-expect-error nor does an unknown token kind
        m.recordBridgeCacheTokens('write', 1);
      };
      expect(never).toBeInstanceOf(Function);
    });
  });
  // add-batch-admission-limits design D15: the refusal evidence signal and the cleanup counter.
  describe('the refusal and cleanup series (add-batch-admission-limits, design D15)', () => {
    const REFUSALS = 'polyrouter_batch_provider_refusals_total';
    const CLEANUP = 'polyrouter_batch_upstream_cleanup_total';
    const seriesOf = async (m: ProxyMetrics, name: string): Promise<string[]> =>
      (await m.metricsText()).split('\n').filter((l) => l.startsWith(`${name}{`));
    const helpOf = async (m: ProxyMetrics, name: string): Promise<string> =>
      (await m.metricsText()).split('\n').find((l) => l.startsWith(`# HELP ${name} `)) ?? '';

    it("closes both label sets to the spec's lists", () => {
      expect([...BATCH_SEAM_OPS]).toEqual(['submit', 'status', 'results', 'cancel', 'list']);
      expect([...BATCH_CLEANUP_OUTCOMES]).toEqual(['deleted', 'already_gone', 'failed', 'skipped']);
    });

    it('counts a refusal under the provider and its op, each op on its own series', async () => {
      const m = new ProxyMetrics();
      for (const op of BATCH_SEAM_OPS) m.recordBatchProviderRefusal('openai-main', op);
      m.recordBatchProviderRefusal('openai-main', 'submit');
      m.recordBatchProviderRefusal('anthropic-main', 'status');
      const lines = await seriesOf(m, REFUSALS);
      expect(lines).toHaveLength(BATCH_SEAM_OPS.length + 1);
      expect(lines).toContain(`${REFUSALS}{provider="openai-main",op="submit"} 2`);
      expect(lines).toContain(`${REFUSALS}{provider="openai-main",op="status"} 1`);
      expect(lines).toContain(`${REFUSALS}{provider="anthropic-main",op="status"} 1`);
      for (const line of lines) {
        expect(line).toMatch(/^[a-z_]+\{provider="[a-z-]+",op="[a-z]+"\} \d+$/);
      }
    });

    it('counts a cleanup under the provider and its outcome', async () => {
      const m = new ProxyMetrics();
      for (const outcome of BATCH_CLEANUP_OUTCOMES)
        m.recordBatchUpstreamCleanup('openai-main', outcome);
      m.recordBatchUpstreamCleanup('(removed)', 'skipped');
      const lines = await seriesOf(m, CLEANUP);
      expect(lines).toHaveLength(BATCH_CLEANUP_OUTCOMES.length + 1);
      for (const outcome of BATCH_CLEANUP_OUTCOMES) {
        expect(lines).toContain(`${CLEANUP}{provider="openai-main",outcome="${outcome}"} 1`);
      }
      expect(lines).toContain(`${CLEANUP}{provider="(removed)",outcome="skipped"} 1`);
    });

    it('carries `provider` and `op` / `outcome` as the only label names, so no id can ride them', async () => {
      const m = new ProxyMetrics();
      m.recordBatchProviderRefusal('p', 'list');
      m.recordBatchUpstreamCleanup('p', 'deleted');
      const text = await m.metricsText();
      const labelNames = (name: string): string[] =>
        (text.split('\n').find((l) => l.startsWith(`${name}{`)) ?? '')
          .replace(/^[^{]*\{|\}.*$/g, '')
          .split(',')
          .map((pair) => pair.split('=')[0]!);
      expect(labelNames(REFUSALS)).toEqual(['provider', 'op']);
      expect(labelNames(CLEANUP)).toEqual(['provider', 'outcome']);
    });

    it('states that a refusal of ANY cause is counted, and where the causes are told apart', async () => {
      const help = await helpOf(new ProxyMetrics(), REFUSALS);
      expect(help).toMatch(/ANY cause/);
      expect(help).toContain('spend cap');
      expect(help).toContain('billing quota');
      expect(help).toContain('request_log');
      expect(help).toContain('submit, status, results, cancel, list');
      const cleanup = await helpOf(new ProxyMetrics(), CLEANUP);
      expect(cleanup).toContain('deleted, already_gone, failed, skipped');
    });

    it('feeds neither the request counter nor the upstream series', async () => {
      const m = new ProxyMetrics();
      m.recordBatchProviderRefusal('p', 'submit');
      m.recordBatchUpstreamCleanup('p', 'failed');
      const text = await m.metricsText();
      expect(text).not.toMatch(/^polyrouter_requests_total\{/m);
      expect(text).not.toMatch(/^polyrouter_request_duration_seconds_(bucket|count)\{/m);
      expect(text).not.toMatch(/^polyrouter_upstream_requests_total\{/m);
      expect(text).not.toMatch(/^polyrouter_upstream_duration_seconds_(bucket|count)\{/m);
      expect(text).not.toMatch(/^polyrouter_batches_total\{/m);
      expect(text).not.toMatch(/^polyrouter_batch_items_total\{/m);
    });

    it('swallows a metric that throws instead of throwing into a poll or a settlement', () => {
      const m = new ProxyMetrics();
      // An op outside the closed set is a compile-time error, so it is forced past the types: the
      // counter rejects an unknown label name's value only by throwing, which `safe` contains.
      const registry = (m as unknown as { batchProviderRefusals: { inc: () => void } })
        .batchProviderRefusals;
      registry.inc = () => {
        throw new Error('exploded');
      };
      expect(() => m.recordBatchProviderRefusal('p', 'submit')).not.toThrow();
      const cleanup = (m as unknown as { batchUpstreamCleanup: { inc: () => void } })
        .batchUpstreamCleanup;
      cleanup.inc = () => {
        throw new Error('exploded');
      };
      expect(() => m.recordBatchUpstreamCleanup('p', 'deleted')).not.toThrow();
    });

    it('cannot express a value outside the closed sets (a compile-time fact)', () => {
      const never = (m: ProxyMetrics): void => {
        // @ts-expect-error an unknown op does not type-check
        m.recordBatchProviderRefusal('p', 'delete_input');
        // @ts-expect-error nor does an unknown outcome
        m.recordBatchUpstreamCleanup('p', 'retried');
      };
      expect(never).toBeInstanceOf(Function);
    });
  });

  // add-batch-admission-limits design D15: the decisions (`unavailable` pulled forward by task 8.4,
  // the rest by task 9.3), the refusals by dimension (task 9.3) and the heal's `used` gauge
  // (task 8.5).
  describe('the admission series (add-batch-admission-limits, design D15)', () => {
    const DECISIONS = 'polyrouter_batch_admission_total';
    const REFUSALS = 'polyrouter_batch_admission_refusals_total';
    const USED = 'polyrouter_batch_admission_used';
    const seriesOf = async (m: ProxyMetrics, name: string): Promise<string[]> =>
      (await m.metricsText()).split('\n').filter((l) => l.startsWith(`${name}{`));

    it("closes the outcome label to the spec's list", () => {
      expect([...BATCH_ADMISSION_OUTCOMES]).toEqual(['admitted', 'refused', 'unavailable']);
    });

    it('counts a decision under the provider and its outcome, each outcome on its own series', async () => {
      const m = new ProxyMetrics();
      for (const outcome of BATCH_ADMISSION_OUTCOMES)
        m.recordBatchAdmission('openai-main', outcome);
      m.recordBatchAdmission('openai-main', 'unavailable');
      m.recordBatchAdmission('anthropic-main', 'admitted');
      const lines = await seriesOf(m, DECISIONS);
      expect(lines).toHaveLength(BATCH_ADMISSION_OUTCOMES.length + 1);
      expect(lines).toContain(`${DECISIONS}{provider="openai-main",outcome="unavailable"} 2`);
      expect(lines).toContain(`${DECISIONS}{provider="openai-main",outcome="admitted"} 1`);
      expect(lines).toContain(`${DECISIONS}{provider="openai-main",outcome="refused"} 1`);
      expect(lines).toContain(`${DECISIONS}{provider="anthropic-main",outcome="admitted"} 1`);
    });

    it('counts a refusal under the provider and the dimension that could not admit, one series each', async () => {
      const m = new ProxyMetrics();
      m.recordBatchAdmissionRefusal('openai-main', 'creates');
      m.recordBatchAdmissionRefusal('openai-main', 'creates');
      m.recordBatchAdmissionRefusal('openai-main', 'queued_tokens');
      m.recordBatchAdmissionRefusal('anthropic-main', 'queued_requests');
      const lines = await seriesOf(m, REFUSALS);
      expect(lines).toHaveLength(3);
      expect(lines).toContain(`${REFUSALS}{provider="openai-main",dimension="creates"} 2`);
      expect(lines).toContain(`${REFUSALS}{provider="openai-main",dimension="queued_tokens"} 1`);
      expect(lines).toContain(
        `${REFUSALS}{provider="anthropic-main",dimension="queued_requests"} 1`,
      );
      // It is its own series: a refusal by dimension does not move the decision counter.
      expect(await seriesOf(m, DECISIONS)).toEqual([]);
    });

    it('names the five dimensions as the only values of the refusals series', async () => {
      const m = new ProxyMetrics();
      const ids = ['creates', 'requests', 'concurrent_jobs', 'queued_requests', 'queued_tokens'];
      for (const id of ids) {
        m.recordBatchAdmissionRefusal('p', id as 'creates');
      }
      const lines = await seriesOf(m, REFUSALS);
      expect(lines.map((l) => /dimension="([^"]+)"/.exec(l)?.[1]).sort()).toEqual([...ids].sort());
    });

    it('sets the held amount per provider and dimension, and a later set replaces it', async () => {
      const m = new ProxyMetrics();
      m.setBatchAdmissionUsed('openai-main', 'concurrent_jobs', 7);
      m.setBatchAdmissionUsed('openai-main', 'queued_tokens', 1_250_000);
      m.setBatchAdmissionUsed('openai-main', 'concurrent_jobs', 3);
      const lines = await seriesOf(m, USED);
      expect(lines).toHaveLength(2);
      expect(lines).toContain(`${USED}{provider="openai-main",dimension="concurrent_jobs"} 3`);
      expect(lines).toContain(`${USED}{provider="openai-main",dimension="queued_tokens"} 1250000`);
    });

    it('never publishes a negative amount', async () => {
      const m = new ProxyMetrics();
      m.setBatchAdmissionUsed('p', 'queued_requests', -5);
      expect(await seriesOf(m, USED)).toEqual([
        `${USED}{provider="p",dimension="queued_requests"} 0`,
      ]);
    });

    it('carries `provider` and `outcome` / `dimension` as the only label names, so no id can ride them', async () => {
      const m = new ProxyMetrics();
      m.recordBatchAdmission('p', 'refused');
      m.recordBatchAdmissionRefusal('p', 'creates');
      m.setBatchAdmissionUsed('p', 'queued_requests', 1);
      const text = await m.metricsText();
      const labelNames = (name: string): string[] =>
        (text.split('\n').find((l) => l.startsWith(`${name}{`)) ?? '')
          .replace(/^[^{]*\{|\}.*$/g, '')
          .split(',')
          .map((pair) => pair.split('=')[0]!);
      expect(labelNames(DECISIONS)).toEqual(['provider', 'outcome']);
      expect(labelNames(REFUSALS)).toEqual(['provider', 'dimension']);
      expect(labelNames(USED)).toEqual(['provider', 'dimension']);
    });

    it('feeds neither the request counter nor the refusal series', async () => {
      const m = new ProxyMetrics();
      m.recordBatchAdmission('p', 'unavailable');
      m.recordBatchAdmissionRefusal('p', 'creates');
      m.setBatchAdmissionUsed('p', 'queued_requests', 1);
      const text = await m.metricsText();
      expect(text).not.toMatch(/^polyrouter_requests_total\{/m);
      // And no bridge series: a refusal is a bridge `capacity` event only through the bridge itself.
      expect(text).not.toMatch(/^polyrouter_bridge_requests_total\{/m);
      expect(text).not.toMatch(/^polyrouter_batch_provider_refusals_total\{/m);
    });

    it('swallows a metric that throws instead of throwing into an admission or a heal', () => {
      const m = new ProxyMetrics();
      const counter = (m as unknown as { batchAdmission: { inc: () => void } }).batchAdmission;
      counter.inc = () => {
        throw new Error('exploded');
      };
      expect(() => m.recordBatchAdmission('p', 'admitted')).not.toThrow();
      const refusals = (m as unknown as { batchAdmissionRefusals: { inc: () => void } })
        .batchAdmissionRefusals;
      refusals.inc = () => {
        throw new Error('exploded');
      };
      expect(() => m.recordBatchAdmissionRefusal('p', 'creates')).not.toThrow();
      const gauge = (m as unknown as { batchAdmissionUsed: { set: () => void } })
        .batchAdmissionUsed;
      gauge.set = () => {
        throw new Error('exploded');
      };
      expect(() => m.setBatchAdmissionUsed('p', 'queued_requests', 1)).not.toThrow();
    });

    it('cannot express an outcome or a dimension outside the closed sets (a compile-time fact)', () => {
      const never = (m: ProxyMetrics): void => {
        // @ts-expect-error an unknown outcome does not type-check
        m.recordBatchAdmission('p', 'queued');
        // @ts-expect-error nor does an unknown dimension
        m.setBatchAdmissionUsed('p', 'tokens', 1);
        // @ts-expect-error nor does a refusal by one
        m.recordBatchAdmissionRefusal('p', 'tokens');
      };
      expect(never).toBeInstanceOf(Function);
    });
  });

  // add-reasoning-effort-mapping: one series, one label from a closed list.
  describe('the reasoning-effort series (add-reasoning-effort-mapping)', () => {
    const NAME = 'polyrouter_reasoning_effort_total';
    const seriesOf = async (m: ProxyMetrics): Promise<string[]> =>
      (await m.metricsText()).split('\n').filter((l) => l.startsWith(`${NAME}{`));

    it("closes the label set to the spec's five outcomes", () => {
      expect([...REASONING_EFFORT_OUTCOMES]).toEqual([
        'passed',
        'mapped',
        'clamped',
        'dropped_unknown',
        'dropped_unmappable',
      ]);
    });

    it('counts each outcome under its own label value and carries no other label', async () => {
      for (const outcome of REASONING_EFFORT_OUTCOMES) {
        const m = new ProxyMetrics();
        m.recordReasoningEffort(outcome);
        const lines = await seriesOf(m);
        expect(lines).toEqual([`${NAME}{outcome="${outcome}"} 1`]);
        expect(lines[0]).toMatch(/^[a-z_]+\{outcome="[a-z_]+"\} 1$/);
      }
    });

    it('adds up across attempts, and a registry that saw no effort exposes no sample', async () => {
      const m = new ProxyMetrics();
      expect(await seriesOf(m)).toEqual([]);
      m.recordReasoningEffort('passed');
      m.recordReasoningEffort('passed');
      m.recordReasoningEffort('dropped_unknown');
      expect(await seriesOf(m)).toEqual([
        `${NAME}{outcome="passed"} 2`,
        `${NAME}{outcome="dropped_unknown"} 1`,
      ]);
    });

    it('cannot express an outcome outside the closed set (a compile-time fact)', () => {
      const never = (m: ProxyMetrics): void => {
        // @ts-expect-error an unknown outcome does not type-check
        m.recordReasoningEffort('bogus');
      };
      expect(never).toBeInstanceOf(Function);
    });
  });
});

describe('the client tag and the request id are never metric labels (add-request-id-echo-and-tag)', () => {
  it('many distinct tags and ids add no metric name, label name or series', async () => {
    const metrics = new ProxyMetrics();
    // The real writer, sharing the registry: it emits series of its own (cost) from a draft
    // that carries the tag.
    const inserted: { id?: string; clientTag?: string | null }[] = [];
    const writer = new LogWriter(
      {
        requestLogs: {
          insertMany: (_: unknown, rows: typeof inserted) =>
            Promise.resolve(void inserted.push(...rows)),
        },
      } as unknown as PersistencePort,
      {
        resolveForModel: () =>
          Promise.resolve({
            priceVersionId: 'v1',
            modelKey: 'stub:gpt-x',
            inputPricePer1m: 1,
            outputPricePer1m: 2,
            cacheReadPricePer1m: null,
            cacheWritePricePer1m: null,
            cacheWrite1hPricePer1m: null,
            cacheWrite1hBasis: null,
            isFree: false,
            source: 'bundled',
            validFrom: new Date(),
            mode: 'sync',
          }),
      } as unknown as PricingService,
      {
        intervalMs: 1_000_000,
        batchSize: 1_000_000,
        maxQueue: 100,
        maxRetries: 0,
        backoffMs: 1,
        opTimeoutMs: 1_000,
      },
      metrics,
      {
        selfhosted: true,
        maxBytes: 262_144,
        queueBudgetBytes: 1_048_576,
        batchBudgetBytes: 1_048_576,
        credentialKey: 'c'.repeat(64),
      },
    );
    const recorder = new RequestRecorder(writer, metrics);
    const context = (requestId: string, clientTag?: string): RecordingContext =>
      ({
        principal: userPrincipal('u1'),
        requestId,
        ...(clientTag !== undefined ? { clientTag } : {}),
        agentId: 'a1',
        protocol: 'openai',
        providerId: 'p1',
        providerName: 'stub',
        modelId: 'm1',
        tierAssigned: 'default',
        decisionLayer: 'default',
        routingReason: 'default tier',
        provider: {
          baseUrl: 'http://stub',
          kind: 'local',
          billingMode: 'per_token',
          protocol: 'openai_compatible',
        },
        model: { externalModelId: 'gpt-x' },
        startedAt: Date.now(),
        requestChars: 4,
      }) as unknown as RecordingContext;
    const serve = (requestId: string, tag?: string): void => {
      recorder.record(context(requestId, tag), {
        status: 'success',
        providerUsage: { inputTokens: 1, outputTokens: 1 },
        outputChars: 1,
      });
    };
    // Series identities (name plus label set), without their values; the Node process
    // collectors are left out, since they grow with the runtime and not with traffic.
    const series = async (): Promise<string[]> => {
      await writer.flush();
      return (await metrics.metricsText())
        .split('\n')
        .filter((l) => l.startsWith('polyrouter_'))
        .map((l) => l.slice(0, l.lastIndexOf(' ')))
        .sort();
    };

    serve(randomUUID());
    const before = await series();
    const values: string[] = [];
    for (let i = 0; i < 50; i += 1) {
      const id = randomUUID();
      const tag = `cron:job-${String(i)}`;
      values.push(id, tag);
      serve(id, tag);
    }
    expect(before.some((l) => l.includes('cost'))).toBe(true);
    expect(await series()).toEqual(before);
    expect(inserted.filter((r) => r.clientTag != null)).toHaveLength(50);
    const text = await metrics.metricsText();
    for (const value of values) expect(text).not.toContain(`"${value}"`);
  });
});
