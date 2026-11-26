// add-batch-bridge task 4.5: the hold is chosen by a fixed rule per client (design D11), first
// match wins, and the rule never refuses a request.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { INTERMEDIARY_REAP_FLOOR_MS } from '../intermediary';
import { chooseHold, type HoldDecision, type HoldInput, type HoldKnobs } from './hold-rule';
import type { RequestHeaders } from './client-signals';

const ARRIVED = new Date('2026-12-01T12:00:00.000Z');
/** The stock knobs: the bridge's 50 s hold and the proxy's 20 s early commit, 15 s heartbeat. */
const KNOBS: HoldKnobs = { nonstreamHoldMs: 50_000, earlyCommitMs: 20_000, heartbeatMs: 15_000 };

const CLAUDE_CODE_SESSION: RequestHeaders = { 'x-claude-code-session-id': 'sess-1' };
const CLAUDE_CODE_UA: RequestHeaders = { 'user-agent': 'claude-cli/2.1.311 (external, cli)' };

const hold = (over: Partial<HoldInput> = {}): HoldDecision =>
  chooseHold({
    stream: false,
    headers: {},
    knobs: KNOBS,
    earlyCommitFired: false,
    arrivedAt: ARRIVED,
    ...over,
  });

const stream = (over: Partial<HoldInput> = {}): HoldDecision => hold({ stream: true, ...over });

/** The expected decision: `boundMs` from arrival, and the instant it names. */
const decision = (
  kind: HoldDecision['kind'],
  boundMs: number | null,
  cancelEarlyCommit: boolean,
): HoldDecision => ({
  kind,
  boundMs,
  boundAt: boundMs === null ? null : new Date(ARRIVED.getTime() + boundMs),
  cancelEarlyCommit,
});

describe('a non-streaming request is a buffered pre-header hold (row 1)', () => {
  it('holds for BRIDGE_NONSTREAM_HOLD_MS from arrival, with no early commit to cancel', () => {
    expect(hold()).toEqual(decision('buffered', 50_000, false));
    expect(hold({ knobs: { ...KNOBS, nonstreamHoldMs: 30_000 } })).toEqual(
      decision('buffered', 30_000, false),
    );
  });

  it('is the least of the knob, each Stainless deadline less 10 s, and a declared hold', () => {
    const cases: Array<[string, RequestHeaders, number]> = [
      ['a roomy x-stainless-timeout does not shorten it', { 'x-stainless-timeout': '600' }, 50_000],
      ['x-stainless-timeout 30 leaves 20 s', { 'x-stainless-timeout': '30' }, 20_000],
      ['x-stainless-read-timeout 40 leaves 30 s', { 'x-stainless-read-timeout': '40' }, 30_000],
      [
        'both present: the least of them',
        { 'x-stainless-timeout': '30', 'x-stainless-read-timeout': '25' },
        15_000,
      ],
      [
        'a fractional deadline is kept to the millisecond',
        { 'x-stainless-timeout': '12.5' },
        2_500,
      ],
      ['a declared hold below the knob shortens it', { 'x-polyrouter-bridge-hold': '20' }, 20_000],
      [
        'a declared hold above the knob never lengthens it',
        { 'x-polyrouter-bridge-hold': '120' },
        50_000,
      ],
      [
        'the least of all three',
        {
          'x-stainless-timeout': '600',
          'x-stainless-read-timeout': '45',
          'x-polyrouter-bridge-hold': '40',
        },
        35_000,
      ],
    ];
    for (const [label, headers, boundMs] of cases) {
      expect({ label, d: hold({ headers }) }).toEqual({
        label,
        d: decision('buffered', boundMs, false),
      });
    }
  });

  it('a bound of 0 is poll: a declared 0, or a Stainless deadline of 10 s or less', () => {
    expect(hold({ headers: { 'x-polyrouter-bridge-hold': '0' } })).toEqual(
      decision('poll', 0, false),
    );
    expect(hold({ headers: { 'x-stainless-timeout': '10' } })).toEqual(decision('poll', 0, false));
    // A deadline shorter than the margin leaves no negative bound.
    expect(hold({ headers: { 'x-stainless-read-timeout': '3' } })).toEqual(
      decision('poll', 0, false),
    );
  });

  it('is the same for Claude Code, whose detection only matters to a stream', () => {
    expect(hold({ headers: CLAUDE_CODE_SESSION })).toEqual(decision('buffered', 50_000, false));
    expect(hold({ headers: CLAUDE_CODE_UA })).toEqual(decision('buffered', 50_000, false));
  });

  it('ignores a keepalive knob at 0, because nothing is streamed', () => {
    expect(hold({ knobs: { ...KNOBS, earlyCommitMs: 0, heartbeatMs: 0 } })).toEqual(
      decision('buffered', 50_000, false),
    );
  });
});

describe('a stream with either keepalive knob at 0 is a pre-header hold (row 2)', () => {
  it.each([
    ['PROXY_STREAM_EARLY_COMMIT_MS', { earlyCommitMs: 0 }],
    ['PROXY_STREAM_HEARTBEAT_MS', { heartbeatMs: 0 }],
    ['both', { earlyCommitMs: 0, heartbeatMs: 0 }],
  ])('%s at 0: pre-header, the early commit cancelled, bounded at the knob', (_label, knobs) => {
    expect(stream({ knobs: { ...KNOBS, ...knobs } })).toEqual(
      decision('stream_short', 50_000, true),
    );
  });

  it('wins over detection and over a declared long hold (first match wins)', () => {
    const zero = { ...KNOBS, earlyCommitMs: 0 };
    expect(stream({ knobs: zero, headers: { 'x-polyrouter-bridge-hold': '120' } })).toEqual(
      decision('stream_short', 50_000, true),
    );
    expect(stream({ knobs: zero, headers: CLAUDE_CODE_SESSION })).toEqual(
      decision('stream_short', 50_000, true),
    );
  });

  it('takes the same bounds as every pre-header hold, and polls on a declared 0', () => {
    const zero = { ...KNOBS, heartbeatMs: 0 };
    expect(stream({ knobs: zero, headers: { 'x-stainless-timeout': '30' } })).toEqual(
      decision('stream_short', 20_000, true),
    );
    expect(stream({ knobs: zero, headers: { 'x-polyrouter-bridge-hold': '0' } })).toEqual(
      decision('poll', 0, true),
    );
  });
});

describe('a stream declaring a hold below the reap floor, or Claude Code with none (row 3)', () => {
  it('a declared 50 on an instance whose hold is 30 000 is a pre-header hold clamped to 30 s', () => {
    // Compared only with the 60 s floor, never with the knob, so it is the same class everywhere.
    const knobs = { ...KNOBS, nonstreamHoldMs: 30_000 };
    expect(stream({ knobs, headers: { 'x-polyrouter-bridge-hold': '50' } })).toEqual(
      decision('stream_short', 30_000, true),
    );
    // And on the stock instance it is the same class, bounded at the declared value's clamp.
    expect(stream({ headers: { 'x-polyrouter-bridge-hold': '50' } })).toEqual(
      decision('stream_short', 50_000, true),
    );
  });

  it('is the same class for every declared value from 1 s to just under the floor', () => {
    for (const knob of [1_000, 30_000, 59_999]) {
      for (const seconds of ['1', '30', '50', '59', '59.9']) {
        const d = stream({
          knobs: { ...KNOBS, nonstreamHoldMs: knob },
          headers: { 'x-polyrouter-bridge-hold': seconds },
        });
        expect({ knob, seconds, kind: d.kind, cancel: d.cancelEarlyCommit }).toEqual({
          knob,
          seconds,
          kind: 'stream_short',
          cancel: true,
        });
        expect(d.boundMs).toBe(Math.min(knob, Math.round(Number(seconds) * 1000)));
      }
    }
  });

  it('Claude Code, by its session header or a claude-cli/ User-Agent, gets the short hold at the full bound', () => {
    for (const headers of [CLAUDE_CODE_SESSION, CLAUDE_CODE_UA]) {
      expect(stream({ headers })).toEqual(decision('stream_short', 50_000, true));
    }
  });

  it('Claude Code gets the short hold whatever the early-commit delay', () => {
    for (const earlyCommitMs of [1, 5_000, 20_000, 59_000]) {
      const d = stream({ headers: CLAUDE_CODE_SESSION, knobs: { ...KNOBS, earlyCommitMs } });
      expect(d).toEqual(decision('stream_short', 50_000, true));
    }
  });

  it('a declared value beats detection in both directions', () => {
    // Claude Code declaring 120: the long hold, bounded at 120 s.
    expect(
      stream({ headers: { ...CLAUDE_CODE_SESSION, 'x-polyrouter-bridge-hold': '120' } }),
    ).toEqual(decision('stream_long', 120_000, false));
    expect(stream({ headers: { ...CLAUDE_CODE_UA, 'x-polyrouter-bridge-hold': '60' } })).toEqual(
      decision('stream_long', 60_000, false),
    );
    // Claude Code declaring under the floor: the short hold bounded by the declaration.
    expect(
      stream({ headers: { ...CLAUDE_CODE_SESSION, 'x-polyrouter-bridge-hold': '30' } }),
    ).toEqual(decision('stream_short', 30_000, true));
    // A non-Claude-Code client declaring under the floor is short too.
    expect(stream({ headers: { 'x-polyrouter-bridge-hold': '30' } })).toEqual(
      decision('stream_short', 30_000, true),
    );
  });

  it("detects Claude Code by the User-Agent's first product only, case-insensitively", () => {
    expect(stream({ headers: { 'user-agent': 'CLAUDE-CLI/2.0.0' } }).kind).toBe('stream_short');
    expect(stream({ headers: { 'user-agent': 'Anthropic/JS 0.60.0' } }).kind).toBe('stream_long');
    expect(stream({ headers: { 'user-agent': 'curl/8.0 claude-cli/1' } }).kind).toBe('stream_long');
    expect(stream({ headers: { 'x-claude-code-session-id': '' } }).kind).toBe('stream_long');
  });

  it('is bounded by a Stainless deadline too, and polls on a declared 0', () => {
    expect(stream({ headers: { ...CLAUDE_CODE_SESSION, 'x-stainless-timeout': '30' } })).toEqual(
      decision('stream_short', 20_000, true),
    );
    expect(
      stream({ headers: { ...CLAUDE_CODE_SESSION, 'x-polyrouter-bridge-hold': '0' } }),
    ).toEqual(decision('poll', 0, true));
    expect(stream({ headers: { 'x-polyrouter-bridge-hold': '0' } })).toEqual(
      decision('poll', 0, true),
    );
  });
});

describe('every other stream gets the long hold (row 4)', () => {
  it('is unbounded with no declared hold, and nothing is cancelled', () => {
    expect(stream()).toEqual(decision('stream_long', null, false));
    // A Stainless deadline does not bound a long hold: the preamble keeps the client's stream alive.
    expect(stream({ headers: { 'x-stainless-timeout': '30' } })).toEqual(
      decision('stream_long', null, false),
    );
  });

  it('a declared hold at or above the reap floor bounds it in-stream at that many seconds', () => {
    expect(INTERMEDIARY_REAP_FLOOR_MS).toBe(60_000);
    expect(stream({ headers: { 'x-polyrouter-bridge-hold': '60' } })).toEqual(
      decision('stream_long', 60_000, false),
    );
    expect(stream({ headers: { 'x-polyrouter-bridge-hold': '3600' } })).toEqual(
      decision('stream_long', 3_600_000, false),
    );
    expect(stream({ headers: { 'x-polyrouter-bridge-hold': '60.5' } })).toEqual(
      decision('stream_long', 60_500, false),
    );
  });
});

describe('an early commit that fired first leaves an in-stream bound', () => {
  it('turns every pre-header decision of a stream into the long hold bounded at the pre-header bound', () => {
    const fired = { earlyCommitFired: true };
    expect(stream({ ...fired, headers: CLAUDE_CODE_SESSION })).toEqual(
      decision('stream_long', 50_000, false),
    );
    expect(
      stream({
        ...fired,
        headers: { 'x-polyrouter-bridge-hold': '50' },
        knobs: { ...KNOBS, nonstreamHoldMs: 30_000 },
      }),
    ).toEqual(decision('stream_long', 30_000, false));
    expect(stream({ ...fired, knobs: { ...KNOBS, heartbeatMs: 0 } })).toEqual(
      decision('stream_long', 50_000, false),
    );
    expect(
      stream({ ...fired, headers: { ...CLAUDE_CODE_SESSION, 'x-stainless-timeout': '30' } }),
    ).toEqual(decision('stream_long', 20_000, false));
  });

  it('a declared 0 with the preamble out is an in-stream bound of 0: an immediate in-stream frame', () => {
    expect(
      stream({ earlyCommitFired: true, headers: { 'x-polyrouter-bridge-hold': '0' } }),
    ).toEqual(decision('stream_long', 0, false));
  });

  it('changes nothing for a stream already on the long hold, and nothing for a buffered request', () => {
    expect(stream({ earlyCommitFired: true })).toEqual(decision('stream_long', null, false));
    expect(
      stream({ earlyCommitFired: true, headers: { 'x-polyrouter-bridge-hold': '120' } }),
    ).toEqual(decision('stream_long', 120_000, false));
    expect(hold({ earlyCommitFired: true })).toEqual(decision('buffered', 50_000, false));
  });
});

describe('a malformed or negative hold header is ignored as absent', () => {
  const HEADERS = ['x-polyrouter-bridge-hold', 'x-stainless-timeout', 'x-stainless-read-timeout'];
  const BAD: Array<string | string[]> = [
    '',
    '   ',
    'abc',
    '-5',
    '-0.5',
    '+5',
    'NaN',
    'Infinity',
    '1e3',
    '0x10',
    '5s',
    '5 6',
    '1,2',
    ['5', '6'],
  ];
  /** The requests the rule treats differently, each with a distinct answer without the header. */
  const REQUESTS: Array<[string, Partial<HoldInput>]> = [
    ['a buffered request', {}],
    ['a stream that is not Claude Code', { stream: true }],
    ['a Claude Code stream', { stream: true, headers: CLAUDE_CODE_SESSION }],
    ['a Claude Code stream (User-Agent)', { stream: true, headers: CLAUDE_CODE_UA }],
    ['a stream with a keepalive knob at 0', { stream: true, knobs: { ...KNOBS, heartbeatMs: 0 } }],
    [
      'a stream whose early commit fired',
      { stream: true, earlyCommitFired: true, headers: CLAUDE_CODE_SESSION },
    ],
  ];

  it.each(HEADERS)(
    '%s with "", "abc" and "-5" gives exactly the result of the same request without it',
    (name) => {
      for (const [label, over] of REQUESTS) {
        const baseHeaders = (over.headers ?? {}) as RequestHeaders;
        const without = hold(over);
        for (const bad of ['', 'abc', '-5']) {
          const withBad = hold({ ...over, headers: { ...baseHeaders, [name]: bad } });
          expect({ name, label, bad, d: withBad }).toEqual({ name, label, bad, d: without });
        }
      }
    },
  );

  it('every kind of malformed value is ignored, for every header and every request shape', () => {
    for (const name of HEADERS) {
      for (const [label, over] of REQUESTS) {
        const baseHeaders = (over.headers ?? {}) as RequestHeaders;
        const without = hold(over);
        for (const bad of BAD) {
          const withBad = hold({ ...over, headers: { ...baseHeaders, [name]: bad } });
          expect({ name, label, bad, d: withBad }).toEqual({ name, label, bad, d: without });
        }
      }
    }
  });

  it('a non-Claude-Code stream with x-polyrouter-bridge-hold: abc takes the long hold', () => {
    expect(stream({ headers: { 'x-polyrouter-bridge-hold': 'abc' } })).toEqual(
      decision('stream_long', null, false),
    );
  });

  it('Claude Code with x-polyrouter-bridge-hold: -5 keeps its detected short hold', () => {
    expect(
      stream({ headers: { ...CLAUDE_CODE_SESSION, 'x-polyrouter-bridge-hold': '-5' } }),
    ).toEqual(decision('stream_short', 50_000, true));
  });

  it('a buffered request with x-stainless-timeout: -5 or x-stainless-read-timeout: "" is held the full knob', () => {
    expect(hold({ headers: { 'x-stainless-timeout': '-5' } })).toEqual(
      decision('buffered', 50_000, false),
    );
    expect(hold({ headers: { 'x-stainless-read-timeout': '' } })).toEqual(
      decision('buffered', 50_000, false),
    );
  });

  it('a valid header next to a malformed one still counts', () => {
    expect(
      hold({ headers: { 'x-stainless-timeout': '-5', 'x-polyrouter-bridge-hold': '20' } }),
    ).toEqual(decision('buffered', 20_000, false));
  });

  it('a lone value in a repeated header is read; a list of several is malformed', () => {
    expect(hold({ headers: { 'x-polyrouter-bridge-hold': ['20'] } })).toEqual(
      decision('buffered', 20_000, false),
    );
    expect(hold({ headers: { 'x-polyrouter-bridge-hold': ['20', '30'] } })).toEqual(
      decision('buffered', 50_000, false),
    );
  });
});

describe('the rule is total, and never refuses', () => {
  it('answers every combination of request shape, knobs and header values with a decision', () => {
    const values: Array<string | undefined> = [
      undefined,
      '',
      'abc',
      '-1',
      '0',
      '1',
      '30',
      '59.999',
      '60',
      '120',
      '86400',
    ];
    const knobVariants: HoldKnobs[] = [
      KNOBS,
      { ...KNOBS, earlyCommitMs: 0 },
      { ...KNOBS, heartbeatMs: 0 },
      { nonstreamHoldMs: 1_000, earlyCommitMs: 59_999, heartbeatMs: 59_999 },
    ];
    const clients: RequestHeaders[] = [{}, CLAUDE_CODE_SESSION, CLAUDE_CODE_UA];
    let seen = 0;
    for (const isStream of [false, true]) {
      for (const fired of [false, true]) {
        for (const knobs of knobVariants) {
          for (const client of clients) {
            for (const h of values) {
              for (const t of values) {
                const headers: Record<string, string | readonly string[] | undefined> = {
                  ...client,
                };
                if (h !== undefined) headers['x-polyrouter-bridge-hold'] = h;
                if (t !== undefined) headers['x-stainless-timeout'] = t;
                const d = hold({ stream: isStream, earlyCommitFired: fired, knobs, headers });
                seen += 1;
                expect(['buffered', 'stream_short', 'stream_long', 'poll']).toContain(d.kind);
                // A bound is a non-negative whole number of ms; no bound has no instant.
                if (d.boundMs === null) {
                  expect(d.boundAt).toBeNull();
                  expect(d.kind).toBe('stream_long');
                } else {
                  expect(Number.isInteger(d.boundMs) && d.boundMs >= 0).toBe(true);
                  expect(d.boundAt?.getTime()).toBe(ARRIVED.getTime() + d.boundMs);
                }
                // A non-stream never has a stream kind, and nothing is cancelled for it.
                if (!isStream) {
                  expect(['buffered', 'poll']).toContain(d.kind);
                  expect(d.cancelEarlyCommit).toBe(false);
                }
                // The early commit is only cancelled when no header can have gone out.
                if (fired) expect(d.cancelEarlyCommit).toBe(false);
                // A pre-header decision of a stream always cancels the early commit.
                if (isStream && !fired && (d.kind === 'stream_short' || d.kind === 'poll')) {
                  expect(d.cancelEarlyCommit).toBe(true);
                }
                // A pre-header hold never outlasts the knob.
                if (d.kind !== 'stream_long') {
                  expect(d.boundMs as number).toBeLessThanOrEqual(knobs.nonstreamHoldMs);
                }
              }
            }
          }
        }
      }
    }
    expect(seen).toBeGreaterThan(1_000);
  });
});

describe('the hold rule is pure', () => {
  const source = readFileSync(join(__dirname, 'hold-rule.ts'), 'utf8');
  const specifiers = [
    ...source.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s+['"]([^'"]+)['"]/gms),
  ].map((m) => m[1] as string);

  it('imports only the reap floor and the shared header readers, and makes no clock, network or database call', () => {
    expect(specifiers).toEqual(['../intermediary', './client-signals']);
    expect(source).not.toMatch(/\bfetch\s*\(/);
    expect(source).not.toMatch(/Date\.now\s*\(/);
    expect(source).not.toMatch(/setTimeout|setInterval|Math\.random/);
  });

  it('does not read the clock: the answer is a function of its input at any time of day', () => {
    jest.useFakeTimers();
    try {
      jest.setSystemTime(new Date('2020-01-01T00:00:00.000Z'));
      const early = hold({ stream: true, headers: CLAUDE_CODE_SESSION });
      jest.setSystemTime(new Date('2040-01-01T00:00:00.000Z'));
      expect(hold({ stream: true, headers: CLAUDE_CODE_SESSION })).toEqual(early);
    } finally {
      jest.useRealTimers();
    }
  });
});
