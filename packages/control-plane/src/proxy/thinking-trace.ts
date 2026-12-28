import {
  MAX_THINKING_ATTEMPTS,
  type RouteLegName,
  type ThinkingAttemptSnapshot,
  type ThinkingControlSnapshot,
  type ThinkingTrace,
} from '@polyrouter/shared';
import type { ChainAttempt } from '@polyrouter/data-plane';

/** Kept by the prepared synchronous request until the parent log settles. */
export class ThinkingTraceCollector {
  private readonly attempts: (ThinkingAttemptSnapshot | undefined)[] = [];

  constructor(
    private readonly requested: ThinkingControlSnapshot,
    private readonly requestedOutputLimit?: number,
  ) {}

  wrap(leg: RouteLegName, attempts: readonly ChainAttempt[]): ChainAttempt[] {
    return attempts.map((attempt, index) => {
      let slot: number | undefined;
      return {
        ...attempt,
        onThinkingSent: (sent, mapping, policy, outputLimit) => {
          if (slot !== undefined) {
            const previous = this.attempts[slot];
            const limits = previous?.outputLimitsSent;
            if (previous && limits?.length === 1 && outputLimit !== undefined) {
              this.attempts[slot] = { ...previous, outputLimitsSent: [...limits, outputLimit] };
            }
            return;
          }
          if (this.attempts.length >= MAX_THINKING_ATTEMPTS) return;
          slot = this.attempts.length;
          this.attempts.push({
            leg,
            index,
            sent,
            ...(policy !== undefined ? { policy } : {}),
            ...(mapping !== undefined ? { mapping } : {}),
            ...(outputLimit !== undefined ? { outputLimitsSent: [outputLimit] } : {}),
          });
        },
        onThinkingUsage: (reasoningTokens) => {
          if (slot === undefined) return;
          const observation = this.attempts[slot];
          if (observation !== undefined) this.attempts[slot] = { ...observation, reasoningTokens };
        },
        onThinkingNotSent: (keepFirst) => {
          if (slot === undefined) return;
          const first = this.attempts[slot];
          if (keepFirst && first) {
            if (first.outputLimitsSent?.length === 2) {
              this.attempts[slot] = {
                ...first,
                outputLimitsSent: first.outputLimitsSent.slice(0, 1),
              };
            }
            return;
          }
          this.attempts[slot] = undefined;
          slot = undefined;
        },
      };
    });
  }

  snapshot = (): ThinkingTrace => ({
    requested: this.requested,
    attempts: this.attempts.filter((attempt) => attempt !== undefined),
    ...(this.requestedOutputLimit !== undefined
      ? { requestedOutputLimit: this.requestedOutputLimit }
      : {}),
  });
}
