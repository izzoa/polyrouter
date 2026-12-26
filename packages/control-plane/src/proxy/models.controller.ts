import { Controller, Get, Param, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import type { ModelListing } from '@polyrouter/shared';
import { assertNever } from '@polyrouter/data-plane';
import type { Principal } from '@polyrouter/shared/server';
import { AgentApiKeyGuard } from '../auth/agent-key.guard';
import { CurrentPrincipal } from '../auth/principal.decorator';
import {
  renderAnthropicEntry,
  renderAnthropicList,
  renderOpenAiEntry,
  renderOpenAiList,
} from './models-catalog';
import { stampClientProtocol, type ClientProtocol } from './proxy-errors';
import { ProxyService } from './proxy.service';
import { tierPinOf } from './tier-path.middleware';

/** The listing has two wire shapes; no other client protocol is served here. */
type ModelsProtocol = Extract<ClientProtocol, 'openai' | 'anthropic'>;

/**
 * The listing's effective scope (add-model-listing-scope): `tiers` when the agent is set to it or
 * the request says exactly `scope=tiers`. Narrow-only, so no value widens. Read off `req.query`,
 * never a DTO: the global pipe would turn every other parameter a client sends into a 400.
 */
function listingScopeOf(req: Request): ModelListing {
  const agent = (req as Request & { modelListing?: ModelListing }).modelListing;
  return agent === 'tiers' || req.query['scope'] === 'tiers' ? 'tiers' : 'all';
}

/** The calling agent's default tier, attached by the guard (add-agent-default-tier). */
function agentDefaultTierOf(req: Request): string | null {
  return (req as Request & { agentDefaultTier?: string | null }).agentDefaultTier ?? null;
}

/**
 * `GET /v1/models` and `GET /v1/models/{id}` — the caller's routable model ids,
 * tier keys, and `auto`.
 *
 * This is the one `/v1` path that serves BOTH wires under the same URL, so it
 * cannot take its protocol from its route the way `/v1/chat/completions` and
 * `/v1/messages` do. The `anthropic-version` header decides: the Anthropic SDK
 * always sends it, and its absence keeps the OpenAI shape every existing client
 * already receives. It is NOT read from the credential header — the guard
 * deliberately accepts `Authorization: Bearer` or `x-api-key` for either SDK, so
 * overloading that header would put the drop-in guarantee and the protocol choice
 * in contradiction. The choice is stamped on the request so a failure renders in
 * the same envelope the success would have.
 */
@Controller('v1')
@UseGuards(AgentApiKeyGuard)
export class ModelsController {
  constructor(private readonly svc: ProxyService) {}

  private protocolFor(req: Request): ModelsProtocol {
    const protocol: ModelsProtocol =
      req.headers['anthropic-version'] !== undefined ? 'anthropic' : 'openai';
    stampClientProtocol(req, protocol);
    return protocol;
  }

  @Get('models')
  async list(@CurrentPrincipal() principal: Principal, @Req() req: Request): Promise<unknown> {
    const protocol = this.protocolFor(req);
    const entries = await this.svc.listModels(
      principal,
      tierPinOf(req),
      listingScopeOf(req),
      agentDefaultTierOf(req),
    );
    switch (protocol) {
      case 'openai':
        return renderOpenAiList(entries);
      case 'anthropic':
        return renderAnthropicList(entries);
      default:
        return assertNever(protocol);
    }
  }

  /**
   * Advertised ids span multiple path segments (`openai:openai/gpt-6-astra`), so
   * a single-segment param cannot match them — path-to-regexp v8 hands a wildcard
   * back as a segment ARRAY, rejoined here. Express decodes percent-encoding
   * before routing, so `%2F` and `/` land on the same id.
   */
  @Get('models/*path')
  async retrieve(
    @CurrentPrincipal() principal: Principal,
    @Req() req: Request,
    @Param('path') path: string | string[],
  ): Promise<unknown> {
    const protocol = this.protocolFor(req);
    const id = Array.isArray(path) ? path.join('/') : path;
    const entry = await this.svc.retrieveModel(
      principal,
      id,
      tierPinOf(req),
      agentDefaultTierOf(req),
    );
    switch (protocol) {
      case 'openai':
        return renderOpenAiEntry(entry);
      case 'anthropic':
        return renderAnthropicEntry(entry);
      default:
        return assertNever(protocol);
    }
  }
}
