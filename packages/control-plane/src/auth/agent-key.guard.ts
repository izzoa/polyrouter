import {
  Inject,
  Injectable,
  UnauthorizedException,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import type { AutoThinkingEffort, ModelListing } from '@polyrouter/shared';
import { IDENTITY_PORT, userPrincipal, type IdentityPort } from '@polyrouter/shared/server';
import { trace } from '@opentelemetry/api';
import type { Request } from 'express';
import { loadAuthConfig } from './auth.config';
import { resolveAuthSecrets } from './auth.config';
import { prefixOf, verifyAgentKey } from '../agents/agent-keys';
import { TRACER_NAME } from '../observability/tracing';
import type { AuthedRequest } from './principal.decorator';
import type { AgentLimits } from '../agent-limits/agent-limits.types';

const TOUCH_INTERVAL_MS = 60_000;

/** Bearer agent-key verification for the `/v1` plane (invariant 7): prefix
 * lookup → constant-time HMAC compare, uniform 401s, and a coalesced,
 * fire-and-forget `last_used_at` stamp that never blocks or crashes. */
/** What the agent-key guard attaches beside `agentId` for the structural
 * router (add-per-agent-calibration). A plain value object, not a credential:
 * thresholds are routing inputs, so this widens no secret surface. */
export interface AgentCalibrationAttachment {
  calibratedHigh: number | null;
  calibratedLow: number | null;
  calibratedAnchorHigh: number | null;
  calibratedAnchorLow: number | null;
  calibrationEpoch: number;
}

@Injectable()
export class AgentApiKeyGuard implements CanActivate {
  private readonly hmacSecret: string;
  private readonly lastTouch = new Map<string, number>();

  constructor(@Inject(IDENTITY_PORT) private readonly identity: IdentityPort) {
    const { auth, base } = loadAuthConfig();
    this.hmacSecret = resolveAuthSecrets(auth, base).apiKeyHmacSecret;
  }

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    // #21 `auth` span — child of the /v1 root via the ALS context; a no-op when
    // tracing is off. Attributes carry ONLY the outcome, never key material.
    const span = trace.getTracer(TRACER_NAME).startSpan('auth');
    try {
      const ok = await this.verify(ctx);
      span.setAttribute('polyrouter.outcome', 'ok');
      return ok;
    } catch (err) {
      span.setAttribute('polyrouter.outcome', 'unauthorized');
      throw err;
    } finally {
      span.end();
    }
  }

  private async verify(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const key = this.extractKey(req);
    if (!key) throw new UnauthorizedException();

    const prefix = prefixOf(key);
    if (!prefix) throw new UnauthorizedException();

    const record = await this.identity.agentAuth.findByPrefix(prefix);
    if (!record || !verifyAgentKey(key, record.apiKeyHash, this.hmacSecret)) {
      throw new UnauthorizedException();
    }
    // A disabled owner's keys stop serving /v1 (user-administration, invariant
    // 7 — the two credential planes stay consistent). Same lookup, no extra query.
    if (record.ownerDisabled) {
      throw new UnauthorizedException();
    }

    req.principal = userPrincipal(record.ownerUserId);
    const authed = req as AuthedRequest & {
      agentId?: string;
      agentCalibration?: AgentCalibrationAttachment;
      bridgeReady?: boolean;
      modelListing?: ModelListing;
      agentLimits?: AgentLimits;
      agentDefaultTier?: string | null;
      autoThinkingEffort?: AutoThinkingEffort | null;
    };
    authed.agentId = record.id;
    // add-batch-bridge: the owner's "this client is set up for long waits" flag rides the
    // record the guard already read, beside the calibration pair, so the hot path gains no
    // query (invariant 9). The bridge reads it only for a NEW claim: re-attaching to a job
    // the agent already holds is never gated on it.
    authed.bridgeReady = record.bridgeReady === true;
    // add-model-listing-scope: same record, no query. Anything but `tiers` reads `all`.
    authed.modelListing = record.modelListing === 'tiers' ? 'tiers' : 'all';
    // add-agent-rate-and-concurrency-caps: the owner's limits, again from the same record.
    authed.agentLimits = {
      maxRequestsPerMinute: record.maxRequestsPerMinute,
      maxConcurrent: record.maxConcurrent,
    };
    // add-agent-default-tier: the owner's pin, from the same record.
    authed.agentDefaultTier = record.defaultTierKey ?? null;
    authed.autoThinkingEffort = record.autoThinkingEffort ?? null;
    // add-per-agent-calibration: the pair rides the record the guard already
    // read. Attaching it here is what lets the structural router resolve the
    // three-level chain without a second query — the same argument the tenant
    // pair made for riding the settings read.
    authed.agentCalibration = {
      calibratedHigh: record.calibratedHigh,
      calibratedLow: record.calibratedLow,
      calibratedAnchorHigh: record.calibratedAnchorHigh,
      calibratedAnchorLow: record.calibratedAnchorLow,
      calibrationEpoch: record.calibrationEpoch,
    };
    this.coalescedTouch(record.id);
    return true;
  }

  /** Accept the key from `Authorization: Bearer` (OpenAI SDK) or `x-api-key`
   * (Anthropic SDK) so both are drop-in. Two credential headers that disagree
   * are treated as no valid key (401) — a request must present one identity. */
  private extractKey(req: Request): string | null {
    const bearer = this.bearerToken(req);
    const raw = req.headers['x-api-key'];
    const xApiKey = typeof raw === 'string' && raw.length > 0 ? raw : null;
    if (bearer !== null && xApiKey !== null) {
      return bearer === xApiKey ? bearer : null;
    }
    return bearer ?? xApiKey;
  }

  private bearerToken(req: Request): string | null {
    const header = req.headers.authorization;
    if (!header) return null;
    const [scheme, token] = header.split(' ');
    if (scheme !== 'Bearer' || !token) return null;
    return token;
  }

  /** At most one stamp per agent per interval; never awaited, never throws. */
  private coalescedTouch(agentId: string): void {
    const now = Date.now();
    const last = this.lastTouch.get(agentId) ?? 0;
    if (now - last < TOUCH_INTERVAL_MS) return;
    this.lastTouch.set(agentId, now);
    void this.identity.agentAuth.touchLastUsed(agentId).catch(() => {
      // advisory UI data — a failed stamp must never affect the request
    });
  }
}
