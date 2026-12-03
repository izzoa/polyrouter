import { GAUGE_TOTAL_FIELD } from './admission.rules';

// The Redis scripts of the batch admission gate (add-batch-admission-limits, Phase B, design D4,
// D5). One script per operation, and every script's KEYS share ONE hash tag (the owner and the
// provider row, `batch:adm:{<owner>:<provider>}:...`), so a script is Cluster-safe. Each script is
// atomic, which is what makes the counters correct across proxy instances (invariant 10): the
// caps are checked and the holds written in one step, with no interleaving.
//
// Time is ALWAYS the Redis server's own `TIME`, never an instance's clock, so two instances whose
// clocks disagree still agree on what is inside a window.
//
// Nothing in a key or a value is prompt-shaped (invariant 8): the keys carry ids and a dimension
// name, a window's members are job ids, a gauge's fields are job ids and `<amount>:<atMs>`
// integers.

/** How many ARGV fields one key takes in the reserve script. */
export const RESERVE_FIELDS_PER_KEY = 6;

/**
 * Reserve: check EVERY dimension, then write ALL of them, so a partial reservation is impossible.
 *
 * `KEYS[i]` is one capped dimension's key, in profile order. `ARGV[1]` is the job id, then six
 * fields per key, in key order: `kind` (`w` window, `g` gauge), `cap`, `amount`, `windowMs`
 * (windows), `ttlMs`, and `oversize` (`1` when the caller's rule says the amount could never fit
 * an empty gauge).
 *
 * A WINDOW is a sorted set: members are event ids (the job id for a create), scores are the server
 * time in milliseconds. An event is inside the window while its score is above `now - windowMs`.
 * It refuses when `inside + 1 > cap`, and reports how long until enough events leave to free a
 * slot; otherwise it drops the members that have left, adds this job's event and sets the key's
 * life to the window plus a grace.
 *
 * A GAUGE is a hash `{ <jobId> -> "<amount>:<atMs>", __t -> total }`. A job id already in it is
 * admitted and changes nothing, so a retried reserve never double-counts. Otherwise it refuses when
 * `total + amount > cap`, unless the caller flagged the amount as one that could never fit, which
 * is admitted and held like any other. A new hold stores the amount with the server time and adds
 * it to the total.
 *
 * Returns `{1}` (admitted) or `{0, dimensionIndex, retryAfterMs}`: the first refusing dimension in
 * key order, 0-based, and a window's wait in milliseconds (0 for a gauge). The wait is rounded up
 * to whole seconds, and clamped, by the caller.
 */
export const RESERVE_LUA = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local jobId = ARGV[1]
local n = #KEYS
local held = {}
for i = 1, n do
  local b = 1 + (i - 1) * ${RESERVE_FIELDS_PER_KEY}
  local kind = ARGV[b + 1]
  local cap = tonumber(ARGV[b + 2])
  local amount = tonumber(ARGV[b + 3])
  local windowMs = tonumber(ARGV[b + 4])
  local oversize = ARGV[b + 6] == '1'
  if kind == 'w' then
    local cut = string.format('%.0f', now - windowMs)
    local s = redis.call('ZSCORE', KEYS[i], jobId)
    if s and tonumber(s) > tonumber(cut) then
      held[i] = true
    else
      local inside = redis.call('ZCOUNT', KEYS[i], '(' .. cut, '+inf')
      if inside + 1 > cap then
        local row = redis.call('ZRANGEBYSCORE', KEYS[i], '(' .. cut, '+inf', 'WITHSCORES', 'LIMIT', inside - cap, 1)
        local wait = 1000
        if row[2] then wait = tonumber(row[2]) + windowMs - now end
        if wait < 1 then wait = 1 end
        return {0, i - 1, math.floor(wait)}
      end
    end
  else
    if redis.call('HEXISTS', KEYS[i], jobId) == 1 then
      held[i] = true
    else
      local total = tonumber(redis.call('HGET', KEYS[i], '${GAUGE_TOTAL_FIELD}') or '0')
      if (not oversize) and total + amount > cap then
        return {0, i - 1, 0}
      end
    end
  end
end
for i = 1, n do
  if not held[i] then
    local b = 1 + (i - 1) * ${RESERVE_FIELDS_PER_KEY}
    if ARGV[b + 1] == 'w' then
      redis.call('ZREMRANGEBYSCORE', KEYS[i], '-inf', string.format('%.0f', now - tonumber(ARGV[b + 4])))
      redis.call('ZADD', KEYS[i], string.format('%.0f', now), jobId)
    else
      redis.call('HSET', KEYS[i], jobId, ARGV[b + 3] .. ':' .. string.format('%.0f', now))
      redis.call('HINCRBY', KEYS[i], '${GAUGE_TOTAL_FIELD}', ARGV[b + 3])
    end
    redis.call('PEXPIRE', KEYS[i], ARGV[b + 5])
  end
end
return {1}
`;

/** One capped dimension of a reserve: its key, its shape, its cap and what this job adds. */
export interface ReserveEntry {
  readonly key: string;
  readonly kind: 'window' | 'gauge';
  readonly cap: number;
  readonly amount: number;
  /** The window's length in milliseconds; 0 for a gauge. */
  readonly windowMs: number;
  /** The key's lifetime after this write, in milliseconds. */
  readonly ttlMs: number;
  /** True when the amount alone exceeds a gauge's whole cap (`couldNeverFit`); always false for a
   * window. */
  readonly oversize: boolean;
}

/** The `eval` arguments after the script: the key count, the keys, then `ARGV`. Every value is a
 * decimal integer or an id, so nothing is parsed as a float (an exponent would be an error inside
 * Redis). */
export interface ScriptInvocation {
  readonly numKeys: number;
  readonly keys: readonly string[];
  readonly argv: readonly string[];
}

const int = (n: number): string => String(Math.max(0, Math.trunc(n)));

/** The arguments of `RESERVE_LUA` for a job and the dimensions it reserves against. */
export function reserveInvocation(
  jobId: string,
  entries: readonly ReserveEntry[],
): ScriptInvocation {
  const argv: string[] = [jobId];
  for (const e of entries) {
    argv.push(
      e.kind === 'window' ? 'w' : 'g',
      int(e.cap),
      int(e.amount),
      int(e.windowMs),
      int(e.ttlMs),
      e.oversize ? '1' : '0',
    );
  }
  return { numKeys: entries.length, keys: entries.map((e) => e.key), argv };
}

/** What `RESERVE_LUA` answered. */
export type ReserveReply =
  | { readonly admitted: true }
  | { readonly admitted: false; readonly index: number; readonly retryAfterMs: number };

/** Reads the script's reply. Anything else than the two documented shapes is an error, so the
 * caller treats it as the counter being unavailable and admits (design D6). */
export function parseReserveReply(reply: unknown): ReserveReply {
  if (Array.isArray(reply)) {
    if (reply.length === 1 && Number(reply[0]) === 1) return { admitted: true };
    if (reply.length === 3 && Number(reply[0]) === 0) {
      const index = Number(reply[1]);
      const retryAfterMs = Number(reply[2]);
      if (Number.isInteger(index) && index >= 0 && Number.isFinite(retryAfterMs)) {
        return { admitted: false, index, retryAfterMs };
      }
    }
  }
  throw new TypeError('admission reserve script returned an unexpected reply');
}

/**
 * Release: remove ONE job from the keys it may hold, idempotently.
 *
 * `ARGV[1]` is the job id and `ARGV[2]` the number of GAUGE keys; `KEYS[1..g]` are gauge keys and
 * the rest are window keys (`unused` only, which refunds the job's events).
 *
 * A gauge: if the job has a hold, remove it and subtract exactly its stored amount from the total;
 * a gauge left with no hold at all is deleted, so a release that undoes the only hold leaves the
 * state it started from. A job with no hold changes nothing, so a second release can never drive a
 * total negative or take another job's share (stronger than the spend counter's floor at zero).
 * A window: remove the job's event (`ZREM`; an emptied set disappears by itself).
 *
 * It needs only the job's owner, provider and model ids, so neither the provider row nor its
 * family nor an adapter is involved: a key the family never used simply holds no such job. Returns
 * how many holds and events it removed.
 */
export const RELEASE_LUA = `
local jobId = ARGV[1]
local gauges = tonumber(ARGV[2])
local removed = 0
for i = 1, #KEYS do
  if i <= gauges then
    local v = redis.call('HGET', KEYS[i], jobId)
    if v then
      local amount = tonumber(string.match(v, '^(%d+):')) or 0
      redis.call('HDEL', KEYS[i], jobId)
      local left = redis.call('HLEN', KEYS[i])
      if left == 1 and redis.call('HEXISTS', KEYS[i], '${GAUGE_TOTAL_FIELD}') == 1 then
        redis.call('DEL', KEYS[i])
      elseif left > 0 then
        redis.call('HINCRBY', KEYS[i], '${GAUGE_TOTAL_FIELD}', -amount)
      end
      removed = removed + 1
    end
  else
    removed = removed + redis.call('ZREM', KEYS[i], jobId)
  end
end
return removed
`;

/** The arguments of `RELEASE_LUA`: the gauge keys first, then the window keys to refund. */
export function releaseInvocation(
  jobId: string,
  gaugeKeys: readonly string[],
  windowKeys: readonly string[],
): ScriptInvocation {
  return {
    numKeys: gaugeKeys.length + windowKeys.length,
    keys: [...gaugeKeys, ...windowKeys],
    argv: [jobId, String(gaugeKeys.length)],
  };
}

/**
 * Heal: merge ONE gauge hash toward what the job rows say it should hold (design D5), atomically.
 *
 * `KEYS[1]` is one gauge key. `ARGV[1]` is the grace in milliseconds, `ARGV[2]` the key's lifetime
 * in milliseconds, then `jobId, amount` pairs: the holds a non-terminal row backs (the EXPECTED
 * holds of this key; none for a key no row mentions).
 *
 * - A hold the hash has and a row backs is kept as it is (its stored amount is the one that was
 *   admitted against). A backed hold whose value cannot be read (`<amount>:<atMs>`) is rewritten
 *   from the row.
 * - A hold the hash has and NO row backs is removed only once it is older than the grace, by the
 *   `atMs` stored in it against the server's `TIME`: a hold reserved a moment before the rows were
 *   read has no row yet and must survive. A hold that cannot be read has no age and is removed.
 * - A hold a row has and the hash lacks (a Redis flush, a job that predates the gate) is added with
 *   the row's own amount, stamped now.
 * - The total is recomputed from the holds that remain, so any drift is repaired. A hash left with
 *   no hold at all is deleted (the key drains and disappears), otherwise its lifetime is refreshed.
 *
 * It is a MERGE and never a `SET` to the database value: a hold reserved a millisecond before the
 * read is kept, where a `SET` would erase it and under-count until the next heal.
 *
 * Returns `{total, added, removed}`: the total after the merge as a decimal string (a double's
 * exponent form would not parse), and how many holds it added and removed.
 */
export const HEAL_LUA = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local grace = tonumber(ARGV[1])
local expected = {}
local order = {}
for i = 3, #ARGV, 2 do
  expected[ARGV[i]] = ARGV[i + 1]
  order[#order + 1] = ARGV[i]
end
local flat = redis.call('HGETALL', KEYS[1])
local kept = {}
local total = 0
local holds = 0
local added = 0
local removed = 0
for i = 1, #flat, 2 do
  local field = flat[i]
  if field ~= '${GAUGE_TOTAL_FIELD}' then
    local amount, at = string.match(flat[i + 1], '^(%d+):(%d+)$')
    local want = expected[field]
    if want ~= nil then
      if amount then
        total = total + tonumber(amount)
      else
        redis.call('HSET', KEYS[1], field, want .. ':' .. string.format('%.0f', now))
        total = total + tonumber(want)
      end
      holds = holds + 1
      kept[field] = true
    elseif amount and (now - tonumber(at)) < grace then
      total = total + tonumber(amount)
      holds = holds + 1
    else
      redis.call('HDEL', KEYS[1], field)
      removed = removed + 1
    end
  end
end
for _, job in ipairs(order) do
  if not kept[job] then
    redis.call('HSET', KEYS[1], job, expected[job] .. ':' .. string.format('%.0f', now))
    total = total + tonumber(expected[job])
    holds = holds + 1
    added = added + 1
    kept[job] = true
  end
end
if holds == 0 then
  redis.call('DEL', KEYS[1])
  return {'0', added, removed}
end
redis.call('HSET', KEYS[1], '${GAUGE_TOTAL_FIELD}', string.format('%.0f', total))
redis.call('PEXPIRE', KEYS[1], ARGV[2])
return {string.format('%.0f', total), added, removed}
`;

/** One hold a non-terminal row backs: the job and the amount it adds to the gauge. */
export interface ExpectedHold {
  readonly jobId: string;
  readonly amount: number;
}

/** The arguments of `HEAL_LUA` for one gauge key and the holds the rows expect on it. */
export function healInvocation(
  key: string,
  holds: readonly ExpectedHold[],
  graceMs: number,
  ttlMs: number,
): ScriptInvocation {
  return {
    numKeys: 1,
    keys: [key],
    argv: [int(graceMs), int(ttlMs), ...holds.flatMap((h) => [h.jobId, int(h.amount)])],
  };
}

/** What `HEAL_LUA` did to one gauge key. */
export interface HealReply {
  /** The gauge's total after the merge (0 for a key that drained and was deleted). */
  readonly total: number;
  readonly added: number;
  readonly removed: number;
}

/** Reads the heal script's reply; anything else is an error, so a heal on a script that changed
 * under it stops and logs instead of publishing a made-up total. */
export function parseHealReply(reply: unknown): HealReply {
  if (Array.isArray(reply) && reply.length === 3) {
    const total = Number(reply[0]);
    const added = Number(reply[1]);
    const removed = Number(reply[2]);
    if (Number.isFinite(total) && Number.isFinite(added) && Number.isFinite(removed)) {
      return { total, added, removed };
    }
  }
  throw new TypeError('admission heal script returned an unexpected reply');
}

/**
 * Note: add ONE event to a window, never judging it (design D10). `KEYS[1]` is the window key;
 * `ARGV` is the event id (a random nonce, so no two calls collide and none is mistaken for a job),
 * the window in milliseconds and the key's lifetime in milliseconds. The event is scored with the
 * Redis server's `TIME`, like every other window event, and the events that have left the window
 * are dropped. It checks no cap on purpose: a call the provider already counted is recorded, so
 * the next create sees the real use, but a poll is never refused for it.
 */
export const NOTE_LUA = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', string.format('%.0f', now - tonumber(ARGV[2])))
redis.call('ZADD', KEYS[1], string.format('%.0f', now), ARGV[1])
redis.call('PEXPIRE', KEYS[1], ARGV[3])
return 1
`;

/** The arguments of `NOTE_LUA`. */
export function noteInvocation(
  key: string,
  nonce: string,
  windowMs: number,
  ttlMs: number,
): ScriptInvocation {
  return { numKeys: 1, keys: [key], argv: [nonce, int(windowMs), int(ttlMs)] };
}
