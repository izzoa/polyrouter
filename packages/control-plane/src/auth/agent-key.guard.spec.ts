// The agent-key guard (invariant 7) and what it attaches for the proxy. add-batch-bridge adds
// the agent's `bridge_ready` flag to the attachment: it must ride the record the guard
// already resolved, so a verification still costs exactly ONE identity read (D2, invariant 9).
import { UnauthorizedException, type ExecutionContext } from '@nestjs/common';
import type { AgentAuthRecord, IdentityPort } from '@polyrouter/shared/server';
import { mintAgentKey } from '../agents/agent-keys';
import { AgentApiKeyGuard } from './agent-key.guard';
import './auth.config';

const SECRET = 'd'.repeat(64);

interface Attached {
  agentId?: string;
  bridgeReady?: boolean;
  modelListing?: string;
  agentLimits?: unknown;
  agentDefaultTier?: string | null;
  headers: Record<string, string>;
}

function record(over: Partial<AgentAuthRecord> = {}, key = mintAgentKey(SECRET)) {
  const rec: AgentAuthRecord = {
    id: 'agent-1',
    ownerUserId: 'owner-1',
    apiKeyHash: key.hash,
    apiKeyPrefix: key.prefix,
    ownerDisabled: false,
    calibratedHigh: null,
    calibratedLow: null,
    calibratedAnchorHigh: null,
    calibratedAnchorLow: null,
    calibrationEpoch: 0,
    bridgeReady: false,
    modelListing: 'all',
    maxRequestsPerMinute: null,
    maxConcurrent: null,
    defaultTierKey: null,
    autoThinkingEffort: null,
    ...over,
  };
  return { rec, key };
}

function harness(rec: AgentAuthRecord | null) {
  const findByPrefix = jest.fn(() => Promise.resolve(rec));
  const touchLastUsed = jest.fn(() => Promise.resolve());
  const identity = { agentAuth: { findByPrefix, touchLastUsed } } as unknown as IdentityPort;
  const guard = new AgentApiKeyGuard(identity);
  const run = (req: Attached): Promise<boolean> =>
    guard.canActivate({
      switchToHttp: () => ({ getRequest: () => req }),
    } as unknown as ExecutionContext);
  return { run, findByPrefix, touchLastUsed };
}

describe('AgentApiKeyGuard bridge readiness (add-batch-bridge D2)', () => {
  const saved = { secret: process.env['API_KEY_HMAC_SECRET'], mode: process.env['MODE'] };
  beforeAll(() => {
    process.env['API_KEY_HMAC_SECRET'] = SECRET;
    process.env['MODE'] = 'selfhosted';
  });
  afterAll(() => {
    if (saved.secret === undefined) delete process.env['API_KEY_HMAC_SECRET'];
    else process.env['API_KEY_HMAC_SECRET'] = saved.secret;
    if (saved.mode === undefined) delete process.env['MODE'];
    else process.env['MODE'] = saved.mode;
  });

  it('attaches bridgeReady from the record it already resolved, with ONE port read', async () => {
    const { rec, key } = record({ bridgeReady: true });
    const { run, findByPrefix } = harness(rec);
    const req: Attached = { headers: { authorization: `Bearer ${key.key}` } };
    await expect(run(req)).resolves.toBe(true);
    expect(req.bridgeReady).toBe(true);
    expect(req.agentId).toBe('agent-1');
    // By spy, not by timing: one verification is one identity read.
    expect(findByPrefix).toHaveBeenCalledTimes(1);
  });

  it('attaches false for an agent that is not marked ready, and never anything else', async () => {
    const { rec, key } = record({ bridgeReady: false });
    const { run, findByPrefix } = harness(rec);
    const req: Attached = { headers: { 'x-api-key': key.key } };
    await expect(run(req)).resolves.toBe(true);
    expect(req.bridgeReady).toBe(false);
    expect(findByPrefix).toHaveBeenCalledTimes(1);
  });

  it('a record that lacks the flag (an older projection) reads as not ready', async () => {
    const { rec, key } = record();
    const legacy = { ...rec } as Partial<AgentAuthRecord>;
    delete legacy.bridgeReady;
    const { run } = harness(legacy as AgentAuthRecord);
    const req: Attached = { headers: { authorization: `Bearer ${key.key}` } };
    await run(req);
    expect(req.bridgeReady).toBe(false);
  });

  it.each([
    ['tiers', 'tiers'],
    ['all', 'all'],
    ['models', 'all'],
  ])('attaches a stored model listing of %s as %s, with ONE port read', async (stored, seen) => {
    const { rec, key } = record({ modelListing: stored });
    const { run, findByPrefix } = harness(rec);
    const req: Attached = { headers: { authorization: `Bearer ${key.key}` } };
    await run(req);
    expect(req.modelListing).toBe(seen);
    expect(findByPrefix).toHaveBeenCalledTimes(1);
  });

  it('attaches auto thinking effort from the same lookup', async () => {
    const { rec, key } = record({ autoThinkingEffort: 'medium' });
    const { run, findByPrefix } = harness(rec);
    const req: Attached = { headers: { authorization: `Bearer ${key.key}` } };
    await run(req);
    expect(req).toHaveProperty('autoThinkingEffort', 'medium');
    expect(findByPrefix).toHaveBeenCalledTimes(1);
  });

  it('attaches both limits from the same record, with ONE port read', async () => {
    const { rec, key } = record({ maxRequestsPerMinute: 30, maxConcurrent: 2 });
    const { run, findByPrefix } = harness(rec);
    const req: Attached = { headers: { authorization: `Bearer ${key.key}` } };
    await run(req);
    expect(req.agentLimits).toEqual({ maxRequestsPerMinute: 30, maxConcurrent: 2 });
    expect(findByPrefix).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['heavy', 'heavy'],
    [null, null],
  ])('attaches a stored default tier of %s as %s, with ONE port read', async (stored, seen) => {
    const { rec, key } = record({ defaultTierKey: stored });
    const { run, findByPrefix } = harness(rec);
    const req: Attached = { headers: { authorization: `Bearer ${key.key}` } };
    await run(req);
    expect(req.agentDefaultTier).toBe(seen);
    expect(findByPrefix).toHaveBeenCalledTimes(1);
  });

  it('attaches nothing for a key that fails verification', async () => {
    const { rec } = record({ bridgeReady: true });
    const { run, findByPrefix } = harness(rec);
    // A well-formed key sharing the stored prefix but not its hash.
    const forged = `${rec.apiKeyPrefix}${'x'.repeat(24)}`;
    const req: Attached = { headers: { authorization: `Bearer ${forged}` } };
    await expect(run(req)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(req.bridgeReady).toBeUndefined();
    expect(req.agentId).toBeUndefined();
    expect(findByPrefix).toHaveBeenCalledTimes(1);
  });
});
