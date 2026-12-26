/** The bounds of an agent's two admission limits (add-agent-rate-and-concurrency-caps):
 * requests per minute and concurrent requests, each a whole number in this range, or null for
 * no limit. One source for the database checks, the API's validation and the dashboard. */
export const AGENT_LIMIT_MIN = 1;
export const AGENT_LIMIT_MAX = 100_000;

/** The bounds of an agent's silence threshold in minutes (add-agent-health-alerts): 5 minutes to
 * 30 days, or null for no alert. */
export const AGENT_SILENT_AFTER_MIN = 5;
export const AGENT_SILENT_AFTER_MAX = 43_200;
