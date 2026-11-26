import { ProxyMetrics } from './proxy-metrics';

describe('ProxyMetrics (#21)', () => {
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
});
