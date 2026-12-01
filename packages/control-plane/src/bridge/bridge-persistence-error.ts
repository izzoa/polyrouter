// The one error a bridge accessor that carries the fingerprint digest may throw
// (add-batch-bridge, design D5 *Errors carry no digest* and D17).
//
// Why it exists: drizzle-orm wraps every failed query in a `DrizzleQueryError` whose message is
// `Failed query: <sql>\nparams: <every bound parameter>`, with the pg error as its `cause`. A
// query that binds the digest (`bridge_key`) therefore puts the digest in an Error message on
// ANY failure: a `lock_timeout`, a dropped connection, a CHECK violation. The codebase already
// flattens error messages into log lines, so a raw error from those paths would write the
// digest to the log. Every accessor that takes or moves `bridge_key` catches whatever its queries
// throw and rethrows this instead: `lookupOpen`, `claim` and `hop` (add-bridge-fallback, whose
// transaction reads the digest from the previous attempt's row and writes it to the next).
//
// It carries ONLY the SQLSTATE: no query text, parameters, driver message, `cause` or stack of
// the original. Nothing about the original error survives except that five-character code.

/** The SQLSTATE reported when the failure has none: a connection that died mid-statement can
 * surface without one. `XX000` is `internal_error`, which the driver never reports for a
 * failure it can classify, so it cannot be mistaken for a real code. */
export const UNKNOWN_SQLSTATE = 'XX000';

const SQLSTATE = /^[0-9A-Z]{5}$/;

/** How many `cause` links to follow looking for the code. drizzle puts the pg error one level
 * down; a pool or driver wrapper may add one or two more. Bounded so a cyclic chain ends. */
const MAX_CAUSE_DEPTH = 5;

/** The SQLSTATE of a failure, searching the error and its `cause` chain, else `XX000`. Reads
 * only the `code` property and accepts only a value shaped like a SQLSTATE, so no free text of
 * the original can pass through it. */
export function sqlstateOf(error: unknown): string {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (current === null || typeof current !== 'object') break;
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && SQLSTATE.test(code)) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return UNKNOWN_SQLSTATE;
}

export class BridgePersistenceError extends Error {
  /** The SQLSTATE of the failure that was swallowed (`55P03` lock timeout, `57P01` a killed
   * backend, ...). The only thing this error knows about it. */
  readonly code: string;

  constructor(code: string) {
    // A value that is not shaped like a SQLSTATE (free text could be anything, a parameter
    // included) is replaced before it can reach the message.
    const safe = SQLSTATE.test(code) ? code : UNKNOWN_SQLSTATE;
    // A fixed message built from the code alone: nothing about the original error, and no
    // parameter, can reach it.
    super(`bridge persistence failed (SQLSTATE ${safe})`);
    // Not enumerable: the error's own enumerable properties are just `code`, so a serializer or
    // a structured logger that spreads it writes the SQLSTATE and nothing else.
    Object.defineProperty(this, 'name', { value: 'BridgePersistenceError', enumerable: false });
    this.code = safe;
  }

  /** The sanitized form of any failure of a query that carried the digest. */
  static from(error: unknown): BridgePersistenceError {
    if (error instanceof BridgePersistenceError) return error;
    return new BridgePersistenceError(sqlstateOf(error));
  }
}

/**
 * Runs `body`, turning ANY failure into a `BridgePersistenceError`. The wrapper every accessor
 * that takes `bridge_key` goes through, so a failure of one of its queries (or of the
 * transaction around them) can never carry the digest to a caller or a log line.
 */
export async function sanitized<T>(body: () => Promise<T>): Promise<T> {
  try {
    return await body();
  } catch (error) {
    throw BridgePersistenceError.from(error);
  }
}

/**
 * A bridge accessor was called with a value its column cannot hold (a slot past `smallint`, a
 * digest that is not 64 hex characters, a negative count): a DEFECT in the caller, never an
 * operating mode (design D5). It is raised BEFORE any statement runs, because a CHECK or NOT
 * NULL violation would print the failing row, digest included, to the database's server log.
 *
 * It names the offending FIELD only, never a value: the value may be the digest.
 */
export class BridgeInputError extends Error {
  readonly field: string;

  constructor(field: string) {
    super(`invalid bridge input: ${field}`);
    this.name = 'BridgeInputError';
    this.field = field;
  }
}
