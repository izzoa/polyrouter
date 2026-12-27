import type { NormalizedRequest, ChainAttempt } from '@polyrouter/data-plane';
import type { AutoThinkingEffort, ThinkingControlSnapshot } from '@polyrouter/shared';

type AttemptPolicy = NonNullable<ChainAttempt['autoThinking']>;
export interface AgentThinkingPolicy {
  readonly effort: AutoThinkingEffort;
  readonly clientControls: boolean;
}

export function hasClientThinkingControl(control: ThinkingControlSnapshot): boolean {
  return (
    control.effort !== undefined ||
    control.enabled !== undefined ||
    control.mode !== undefined ||
    control.budgetTokens !== undefined ||
    control.unrecognized === true
  );
}

interface Target {
  readonly baseUrl: string | null;
  readonly protocol: string;
  readonly kind: string;
  readonly maxTokensSpelling: string;
  readonly model: string;
  readonly levels: readonly string[] | undefined;
}

// https://developers.openai.com/api/docs/models/gpt-6-luna
// https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create
// Native Chat Completions documents low, medium and high on this exact model; function calling
// requires none on this endpoint. This profile verifies plain text and native completion limits.
export function autoThinkingFor(policy: AgentThinkingPolicy, target: Target): AttemptPolicy {
  const supported =
    target.kind === 'api_key' &&
    target.protocol === 'openai_compatible' &&
    (target.baseUrl === 'https://api.openai.com/v1' ||
      target.baseUrl === 'https://api.openai.com/v1/') &&
    target.model === 'gpt-6-luna' &&
    target.levels?.includes(policy.effort) === true;
  return (request) => {
    const compatible =
      !policy.clientControls && supported && compatibleLunaChat(request, target.maxTokensSpelling);
    const disposition = policy.clientControls
      ? 'client_precedence'
      : compatible
        ? 'applied'
        : supported
          ? 'incompatible_request'
          : 'unsupported_target';
    return {
      ir:
        disposition === 'applied'
          ? { ...request, reasoning: { protocol: 'openai', effort: policy.effort } }
          : request,
      policy: { source: 'agent', effort: policy.effort, disposition },
    };
  };
}

function compatibleLunaChat(request: NormalizedRequest, maxTokensSpelling: string): boolean {
  const { temperature, topP, maxOutputTokens, stopSequences } = request.params;
  return (
    !request.tools?.length &&
    request.toolChoice === undefined &&
    request.responseFormat === undefined &&
    request.outputConfig === undefined &&
    request.reasoning === undefined &&
    temperature === undefined &&
    topP === undefined &&
    !stopSequences?.length &&
    (maxOutputTokens === undefined ||
      (maxTokensSpelling !== 'max_tokens' &&
        Number.isSafeInteger(maxOutputTokens) &&
        maxOutputTokens >= 25_000 &&
        maxOutputTokens <= 128_000)) &&
    (request.system?.every((block) => block.type === 'text') ?? true) &&
    request.messages.every((message) => message.content.every((block) => block.type === 'text'))
  );
}
