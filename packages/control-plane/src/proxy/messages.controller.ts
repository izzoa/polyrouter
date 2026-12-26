import { Body, Controller, Inject, Optional, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';
import type { Principal } from '@polyrouter/shared/server';
import { AgentApiKeyGuard } from '../auth/agent-key.guard';
import { CurrentPrincipal } from '../auth/principal.decorator';
import { AgentLimiter } from '../agent-limits/agent-limiter';
import { BridgeService } from '../bridge/bridge.service';
import { handleInference } from './proxy-http';
import { PROXY_RUNTIME, type ProxyRuntime } from './proxy.config';
import { ProxyService } from './proxy.service';
import { StreamDrainRegistry } from './stream-drain.registry';

/** Anthropic-compatible messages (`POST /v1/messages`). */
@Controller('v1')
@UseGuards(AgentApiKeyGuard)
export class MessagesController {
  constructor(
    private readonly svc: ProxyService,
    private readonly registry: StreamDrainRegistry,
    @Inject(PROXY_RUNTIME) private readonly rt: ProxyRuntime,
    // OPTIONAL (add-batch-bridge): absent in a proxy assembled without the bridge (the
    // hand-wired harnesses), which then behaves exactly as it always did.
    @Optional() private readonly bridge?: BridgeService,
    @Optional() private readonly limiter?: AgentLimiter,
  ) {}

  @Post('messages')
  messages(
    @CurrentPrincipal() principal: Principal,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    return handleInference(
      {
        svc: this.svc,
        registry: this.registry,
        keepalive: this.rt.streamKeepalive,
        ...(this.bridge !== undefined ? { bridge: this.bridge } : {}),
        ...(this.limiter !== undefined ? { limiter: this.limiter } : {}),
      },
      'anthropic',
      principal,
      body,
      req,
      res,
    );
  }
}
