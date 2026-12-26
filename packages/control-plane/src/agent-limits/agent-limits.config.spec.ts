import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { agentLimitsConfigSchema, resolveAgentLimitsConfig } from './agent-limits.config';

describe('agent limit config (add-agent-rate-and-concurrency-caps)', () => {
  it('defaults to a 50 ms command bound and a 60 s lease', () => {
    expect(agentLimitsConfigSchema.parse({})).toEqual({
      AGENT_LIMITS_REDIS_TIMEOUT_MS: 50,
      AGENT_LIMITS_LEASE_MS: 60_000,
    });
  });

  it.each([
    ['AGENT_LIMITS_REDIS_TIMEOUT_MS', '0'],
    ['AGENT_LIMITS_REDIS_TIMEOUT_MS', 'soon'],
    ['AGENT_LIMITS_LEASE_MS', '999'],
    ['AGENT_LIMITS_LEASE_MS', '3600001'],
  ])('refuses %s=%s, naming the variable', (name, value) => {
    const parsed = agentLimitsConfigSchema.safeParse({ [name]: value });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues[0]?.path).toEqual([name]);
  });

  it.each([
    [17, 17],
    [0, 1],
  ])('turns a throttle delay of %i s into a concurrency Retry-After of %i s', (throttle, after) => {
    expect(resolveAgentLimitsConfig(throttle).concurrencyRetryAfterS).toBe(after);
  });

  it('docker-compose forwards both keys', () => {
    const compose = readFileSync(join(__dirname, '../../../../docker-compose.yml'), 'utf8');
    expect(compose).toMatch(/^ {6}AGENT_LIMITS_REDIS_TIMEOUT_MS:$/m);
    expect(compose).toMatch(/^ {6}AGENT_LIMITS_LEASE_MS:$/m);
  });
});
