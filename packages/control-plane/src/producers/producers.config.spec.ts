import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from '@polyrouter/shared';
import { resolveProducersConfig, type ProducersRawConfig } from './producers.config';

const load = (env: Record<string, string>): ProducersRawConfig =>
  loadConfig<ProducersRawConfig>(env);

describe('per-agent alert config (add-agent-health-alerts)', () => {
  it('is off by default: no failure threshold, a 1 h window, a 5 minute sweep', () => {
    const cfg = load({});
    expect(cfg.NOTIFY_AGENT_FAILURE_THRESHOLD).toBeUndefined();
    expect(cfg.NOTIFY_AGENT_FAILURE_WINDOW_MS).toBe(3_600_000);
    expect(cfg.NOTIFY_AGENT_SILENT_SWEEP_MS).toBe(300_000);
    expect(resolveProducersConfig()).toMatchObject({
      agentFailureThreshold: null,
      agentFailureWindowMs: 3_600_000,
      agentSilentSweepMs: 300_000,
    });
  });

  it('takes the bounds, and 0 to disable the sweep', () => {
    const cfg = load({
      NOTIFY_AGENT_FAILURE_THRESHOLD: '1',
      NOTIFY_AGENT_FAILURE_WINDOW_MS: '1000',
      NOTIFY_AGENT_SILENT_SWEEP_MS: '0',
    });
    expect(cfg.NOTIFY_AGENT_FAILURE_THRESHOLD).toBe(1);
    expect(cfg.NOTIFY_AGENT_FAILURE_WINDOW_MS).toBe(1000);
    expect(cfg.NOTIFY_AGENT_SILENT_SWEEP_MS).toBe(0);
    expect(load({ NOTIFY_AGENT_SILENT_SWEEP_MS: '60000' }).NOTIFY_AGENT_SILENT_SWEEP_MS).toBe(
      60_000,
    );
  });

  it.each([
    ['NOTIFY_AGENT_FAILURE_THRESHOLD', '0'],
    ['NOTIFY_AGENT_FAILURE_THRESHOLD', '1.5'],
    ['NOTIFY_AGENT_FAILURE_THRESHOLD', 'sekrit'],
    ['NOTIFY_AGENT_FAILURE_WINDOW_MS', '999'],
    ['NOTIFY_AGENT_SILENT_SWEEP_MS', '59999'],
    ['NOTIFY_AGENT_SILENT_SWEEP_MS', '-1'],
    ['NOTIFY_AGENT_SILENT_SWEEP_MS', ''],
  ])('refuses %s=%s, naming the variable without echoing it', (name, value) => {
    let message = '';
    try {
      load({ [name]: value });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain(name);
    if (value.length > 2) expect(message).not.toContain(`'${value}'`);
    expect(message).not.toContain('sekrit');
  });

  it('docker-compose forwards the three keys', () => {
    const compose = readFileSync(join(__dirname, '../../../../docker-compose.yml'), 'utf8');
    for (const key of [
      'NOTIFY_AGENT_FAILURE_THRESHOLD',
      'NOTIFY_AGENT_FAILURE_WINDOW_MS',
      'NOTIFY_AGENT_SILENT_SWEEP_MS',
    ]) {
      expect(compose).toMatch(new RegExp(`^ {6}${key}:$`, 'm'));
    }
  });
});
