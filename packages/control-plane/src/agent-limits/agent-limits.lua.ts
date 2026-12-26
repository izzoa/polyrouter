/** The fixed rate window. */
export const RATE_WINDOW_MS = 60_000;

/**
 * Atomic admission (add-agent-rate-and-concurrency-caps, design D3). Purge expired leases,
 * refuse on concurrency first and then on rate, and only when every set limit passes take a
 * rate slot and a lease: a refusal consumes neither. All times are the Redis server's.
 * KEYS[1]=rate counter; KEYS[2]=lease set (one hash tag, so one slot).
 * ARGV: rate max (0 = unset), concurrency max (0 = unset), lease id, lease ms, window ms.
 * Returns {0, 0} admitted; {1, window PTTL} refused for rate; {2, 0} refused for concurrency.
 */
export const ADMIT_LUA = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local rateMax = tonumber(ARGV[1])
local concMax = tonumber(ARGV[2])
local leaseMs = tonumber(ARGV[4])
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now)
if concMax > 0 and redis.call('ZCARD', KEYS[2]) >= concMax then return {2, 0} end
if rateMax > 0 then
  if tonumber(redis.call('GET', KEYS[1]) or '0') >= rateMax then
    return {1, redis.call('PTTL', KEYS[1])}
  end
  if redis.call('INCR', KEYS[1]) == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[5]) end
end
if concMax > 0 then
  redis.call('ZADD', KEYS[2], now + leaseMs, ARGV[3])
  if redis.call('PTTL', KEYS[2]) < leaseMs then redis.call('PEXPIRE', KEYS[2], leaseMs) end
end
return {0, 0}
`;

/**
 * Extends a lease ONLY if it is still there (`XX`), so a renewal can never recreate a released
 * one, and keeps the set alive as long as it. KEYS[1]=lease set; ARGV: lease id, lease ms.
 */
export const RENEW_LUA = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local leaseMs = tonumber(ARGV[2])
redis.call('ZADD', KEYS[1], 'XX', now + leaseMs, ARGV[1])
if redis.call('PTTL', KEYS[1]) < leaseMs then redis.call('PEXPIRE', KEYS[1], leaseMs) end
return 1
`;
