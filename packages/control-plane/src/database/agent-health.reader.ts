import { and, asc, eq, isNotNull, sql } from 'drizzle-orm';
import { agents, users } from '@polyrouter/shared/server';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

/** DI token for the agent-health reader (add-agent-health-alerts, design decision 4). */
export const AGENT_HEALTH_READER = 'polyrouter:agent-health-reader';

/** One agent past its silence threshold. */
export interface SilentAgent {
  readonly ownerUserId: string;
  readonly agentId: string;
  readonly name: string;
  readonly afterMinutes: number;
  /** Its last use, or its creation if never used: the silence episode's identity. */
  readonly referenceAtMs: number;
}

/** Where a keyset walk of the silent agents stopped. */
export interface SilentAgentCursor {
  readonly referenceAtMs: number;
  readonly agentId: string;
}

/** The one read the failure alert needs: an agent's display name, owner-predicated. */
export interface AgentLabelReader {
  labelOf(ownerUserId: string, agentId: string): Promise<string | null>;
}

export interface AgentHealthReader extends AgentLabelReader {
  /**
   * System-level, **cross-owner by construction**: agents of enabled owners whose silence
   * threshold has passed, by the database clock, oldest first, resumed after `after`. The
   * scheduler emits each row only to its own owner. Never call it from a request path.
   */
  listSilentAgents(after: SilentAgentCursor | null, limit: number): Promise<SilentAgent[]>;
}

/** Built inside DatabaseModule (which alone holds the private drizzle handle);
 * only the `AGENT_HEALTH_READER` token is exported, never the raw handle. */
export function buildAgentHealthReader(db: NodePgDatabase): AgentHealthReader {
  const lastSeen = sql`coalesce(${agents.lastUsedAt}, ${agents.createdAt})`;
  // Millisecond precision for the ordering key, so the cursor (epoch ms) resumes exactly
  // after its row rather than returning it again for its lost microseconds.
  const reference = sql`date_trunc('milliseconds', ${lastSeen})`;
  return {
    async listSilentAgents(after, limit) {
      const rows = await db
        .select({
          ownerUserId: agents.ownerUserId,
          agentId: agents.id,
          name: agents.name,
          afterMinutes: agents.silentAfterMinutes,
          referenceAtMs: sql<string>`(extract(epoch from ${reference}) * 1000)::bigint`,
        })
        .from(agents)
        .innerJoin(users, eq(users.id, agents.ownerUserId))
        .where(
          and(
            isNotNull(agents.silentAfterMinutes),
            eq(users.disabled, false),
            sql`${lastSeen} < now() - make_interval(mins => ${agents.silentAfterMinutes})`,
            after === null
              ? undefined
              : sql`(${reference}, ${agents.id}) > (${new Date(after.referenceAtMs).toISOString()}::timestamptz, ${after.agentId})`,
          ),
        )
        .orderBy(asc(reference), asc(agents.id))
        .limit(limit);
      return rows.map((r) => ({
        ownerUserId: r.ownerUserId,
        agentId: r.agentId,
        name: r.name,
        afterMinutes: Number(r.afterMinutes),
        referenceAtMs: Number(r.referenceAtMs),
      }));
    },
    async labelOf(ownerUserId, agentId) {
      const rows = await db
        .select({ name: agents.name })
        .from(agents)
        .where(and(eq(agents.id, agentId), eq(agents.ownerUserId, ownerUserId)))
        .limit(1);
      return rows[0]?.name ?? null;
    },
  };
}
