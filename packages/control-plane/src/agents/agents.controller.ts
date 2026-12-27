import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Inject,
  NotFoundException,
  Param,
  Patch,
  Post,
  Put,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  connectionSnippet,
  type AutoThinkingEffort,
  type HarnessType,
  type ModelListing,
} from '@polyrouter/shared';
import {
  PERSISTENCE_PORT,
  type AgentRow,
  type PersistencePort,
  type Principal,
} from '@polyrouter/shared/server';
import { loadAuthConfig, resolveAuthSecrets } from '../auth/auth.config';
import { CurrentPrincipal } from '../auth/principal.decorator';
import { mintAgentKey } from './agent-keys';
import type { AgentLimits } from '../agent-limits/agent-limits.types';
import {
  CreateAgentDto,
  PatchAgentDto,
  PutAgentDefaultTierDto,
  PutAgentAutoThinkingEffortDto,
  PutAgentLimitsDto,
  SilenceAlertDto,
} from './agents.dto';

interface SafeAgent {
  id: string;
  name: string;
  harness: string;
  prefix: string;
  lastUsedAt: Date | null;
  createdAt: Date;
  /** The owner's attestation that this agent's client is set up for the batch bridge's long
   * waits (add-batch-bridge). Describes the client's settings, not its credential. */
  bridgeReady: boolean;
  /** What `/v1/models` shows this key (add-model-listing-scope). */
  modelListing: ModelListing;
  /** The agent's `/v1` limits (add-agent-rate-and-concurrency-caps); null = none. */
  maxRequestsPerMinute: number | null;
  maxConcurrent: number | null;
  /** Minutes of silence before the owner is alerted (add-agent-health-alerts); null = off. */
  silentAfterMinutes: number | null;
  /** The tier key this agent is pinned to (add-agent-default-tier); null = routing defaults. */
  defaultTierKey: string | null;
  autoThinkingEffort: AutoThinkingEffort | null;
}

const limitsOf = (a: AgentRow): AgentLimits => ({
  maxRequestsPerMinute: a.maxRequestsPerMinute,
  maxConcurrent: a.maxConcurrent,
});

function toSafe(a: AgentRow): SafeAgent {
  return {
    id: a.id,
    name: a.name,
    harness: a.harnessType,
    prefix: a.apiKeyPrefix,
    lastUsedAt: a.lastUsedAt,
    createdAt: a.createdAt,
    bridgeReady: a.bridgeReady,
    modelListing: a.modelListing === 'tiers' ? 'tiers' : 'all',
    ...limitsOf(a),
    silentAfterMinutes: a.silentAfterMinutes,
    defaultTierKey: a.defaultTierKey,
    autoThinkingEffort: a.autoThinkingEffort,
  };
}

/** `/api/agents` — session-guarded (bound in the module), tenant-scoped via
 * the persistence port. Full keys appear once (create/rotate) with no-store. */
@Controller('api/agents')
export class AgentsController {
  private readonly baseUrl: string;
  private readonly hmacSecret: string;

  constructor(@Inject(PERSISTENCE_PORT) private readonly db: PersistencePort) {
    const { auth, base } = loadAuthConfig();
    this.baseUrl = `${auth.BETTER_AUTH_URL.replace(/\/$/, '')}/v1`;
    this.hmacSecret = resolveAuthSecrets(auth, base).apiKeyHmacSecret;
  }

  @Get()
  async list(@CurrentPrincipal() principal: Principal): Promise<SafeAgent[]> {
    const agents = await this.db.agents.list(principal);
    return agents.map(toSafe);
  }

  @Post()
  @Header('Cache-Control', 'no-store')
  async create(
    @CurrentPrincipal() principal: Principal,
    @Body() dto: CreateAgentDto,
  ): Promise<SafeAgent & { key: string; snippet: string }> {
    const minted = mintAgentKey(this.hmacSecret);
    const agent = await this.db.agents.insert(principal, {
      name: dto.name,
      harnessType: dto.harness,
      apiKeyHash: minted.hash,
      apiKeyPrefix: minted.prefix,
    });
    return {
      ...toSafe(agent),
      key: minted.key,
      snippet: connectionSnippet(dto.harness, this.baseUrl, minted.key),
    };
  }

  /** Change an agent's settings: bridge readiness and/or its model listing. Owner-scoped through
   * the port: another tenant's id is a 404 that changes nothing. Only the fields sent are
   * written, so it can never rotate or expose a key. */
  @Patch(':id')
  @Header('Cache-Control', 'no-store')
  async update(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body() dto: PatchAgentDto,
  ): Promise<SafeAgent> {
    const patch = {
      ...(dto.bridgeReady !== undefined ? { bridgeReady: dto.bridgeReady } : {}),
      ...(dto.modelListing !== undefined ? { modelListing: dto.modelListing } : {}),
    };
    if (Object.keys(patch).length === 0) {
      throw new BadRequestException('provide bridgeReady or modelListing');
    }
    const agent = await this.db.agents.update(principal, id, patch);
    if (!agent) throw new NotFoundException();
    return toSafe(agent);
  }

  @Get(':id/limits')
  @Header('Cache-Control', 'no-store')
  async limits(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
  ): Promise<AgentLimits> {
    const agent = await this.db.agents.findById(principal, id);
    if (!agent) throw new NotFoundException();
    return limitsOf(agent);
  }

  /** Replace both limits. Its own sub-resource, so `PATCH`'s allow-list is untouched. Takes
   * effect on the agent's next request: the guard reads the row every time. */
  @Put(':id/limits')
  @Header('Cache-Control', 'no-store')
  async setLimits(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body() dto: PutAgentLimitsDto,
  ): Promise<AgentLimits> {
    const agent = await this.db.agents.update(principal, id, {
      maxRequestsPerMinute: dto.maxRequestsPerMinute,
      maxConcurrent: dto.maxConcurrent,
    });
    if (!agent) throw new NotFoundException();
    return limitsOf(agent);
  }

  /** Set or clear the silence alert. Its own sub-resource, so `PATCH`'s allow-list is untouched. */
  @Put(':id/silence-alert')
  @Header('Cache-Control', 'no-store')
  async setSilenceAlert(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body() dto: SilenceAlertDto,
  ): Promise<SafeAgent> {
    const agent = await this.db.agents.update(principal, id, {
      silentAfterMinutes: dto.afterMinutes,
    });
    if (!agent) throw new NotFoundException();
    return toSafe(agent);
  }

  /** Pin the agent to one of the caller's tiers, or clear the pin. Its own sub-resource, so
   * `PATCH`'s allow-list is untouched. The agent is looked up first, so another tenant's id is
   * a 404 whatever the body names; an absent tier and another tenant's read the same. */
  @Put(':id/default-tier')
  @Header('Cache-Control', 'no-store')
  async setDefaultTier(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body() dto: PutAgentDefaultTierDto,
  ): Promise<SafeAgent> {
    if (!(await this.db.agents.findById(principal, id))) throw new NotFoundException();
    if (dto.tierKey !== null) {
      const tiers = await this.db.tiers.list(principal);
      if (!tiers.some((t) => t.key === dto.tierKey)) {
        throw new UnprocessableEntityException('tierKey names no tier');
      }
    }
    const agent = await this.db.agents.update(principal, id, { defaultTierKey: dto.tierKey });
    if (!agent) throw new NotFoundException();
    return toSafe(agent);
  }

  @Put(':id/auto-thinking-effort')
  @Header('Cache-Control', 'no-store')
  async setAutoThinkingEffort(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body() dto: PutAgentAutoThinkingEffortDto,
  ): Promise<SafeAgent> {
    const agent = await this.db.agents.update(principal, id, { autoThinkingEffort: dto.effort });
    if (!agent) throw new NotFoundException();
    return toSafe(agent);
  }

  @Post(':id/rotate-key')
  @Header('Cache-Control', 'no-store')
  async rotate(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
  ): Promise<SafeAgent & { key: string; snippet: string }> {
    const minted = mintAgentKey(this.hmacSecret);
    const agent = await this.db.agents.update(principal, id, {
      apiKeyHash: minted.hash,
      apiKeyPrefix: minted.prefix,
    });
    if (!agent) throw new NotFoundException();
    return {
      ...toSafe(agent),
      key: minted.key,
      snippet: connectionSnippet(agent.harnessType as HarnessType, this.baseUrl, minted.key),
    };
  }

  @Delete(':id')
  async remove(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
  ): Promise<{ deleted: boolean }> {
    const deleted = await this.db.agents.remove(principal, id);
    if (!deleted) throw new NotFoundException();
    return { deleted };
  }
}
