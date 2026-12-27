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

  constructor(private readonly requested: ThinkingControlSnapshot) {}

  wrap(leg: RouteLegName, attempts: readonly ChainAttempt[]): ChainAttempt[] {
    return attempts.map((attempt, index) => {
      let slot: number | undefined;
      return {
        ...attempt,
        onThinkingSent: (sent, mapping, policy) => {
          if (slot !== undefined || this.attempts.length >= MAX_THINKING_ATTEMPTS) return;
          slot = this.attempts.length;
          this.attempts.push({
            leg,
            index,
            sent,
            ...(policy !== undefined ? { policy } : {}),
            ...(mapping !== undefined ? { mapping } : {}),
          });
        },
        onThinkingUsage: (reasoningTokens) => {
          if (slot === undefined) return;
          const observation = this.attempts[slot];
          if (observation !== undefined) this.attempts[slot] = { ...observation, reasoningTokens };
        },
        onThinkingNotSent: () => {
          if (slot !== undefined) this.attempts[slot] = undefined;
          slot = undefined;
        },
      };
    });
  }

  snapshot = (): ThinkingTrace => ({
    requested: this.requested,
    attempts: this.attempts.filter((attempt) => attempt !== undefined),
  });
}
