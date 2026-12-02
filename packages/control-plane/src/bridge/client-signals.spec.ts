// The header readers the hold rule and the retry rule share (add-batch-bridge, design D6, D11).
// A malformed value is absent, never an error (U5 A5).
import {
  BRIDGE_CACHE_TTL_HEADER,
  declaredMs,
  declaresCacheKeep,
  declaresFresh,
  isClaudeCode,
  stainlessRetryCount,
  type RequestHeaders,
} from './client-signals';

describe('declaredMs: a non-negative decimal number of seconds, as whole milliseconds', () => {
  const read = (value: string | readonly string[] | undefined): number | null =>
    declaredMs({ 'x-polyrouter-bridge-hold': value }, 'x-polyrouter-bridge-hold');

  it.each([
    ['0', 0],
    ['1', 1_000],
    ['50', 50_000],
    ['59.999', 59_999],
    ['60', 60_000],
    ['12.5', 12_500],
    ['0.1', 100],
    ['1.005', 1_005],
    [' 30 ', 30_000],
    ['007', 7_000],
  ])('reads %s as %d ms', (text, ms) => {
    expect(read(text)).toBe(ms);
  });

  it.each([
    '',
    '   ',
    'abc',
    '-5',
    '-0',
    '+5',
    'NaN',
    'Infinity',
    '1e3',
    '0x10',
    '5s',
    '5 6',
    '.5',
    '5.',
    '1,2',
  ])('reads %j as absent', (text) => {
    expect(read(text)).toBeNull();
  });

  it('reads a missing header and a repeated one: a lone value counts, several are malformed', () => {
    expect(declaredMs({}, 'x-polyrouter-bridge-hold')).toBeNull();
    expect(read(undefined)).toBeNull();
    expect(read(['20'])).toBe(20_000);
    expect(read(['20', '30'])).toBeNull();
    expect(read([])).toBeNull();
  });
});

describe('isClaudeCode', () => {
  it('is its session header or a claude-cli/ User-Agent product, and nothing else', () => {
    const cases: Array<[RequestHeaders, boolean]> = [
      [{}, false],
      [{ 'x-claude-code-session-id': 'abc' }, true],
      [{ 'x-claude-code-session-id': '' }, false],
      [{ 'x-claude-code-agent-id': 'abc' }, false],
      [{ 'user-agent': 'claude-cli/2.1.311 (external, cli)' }, true],
      [{ 'user-agent': 'Claude-CLI/1.0' }, true],
      [{ 'user-agent': ' claude-cli/1.0' }, true],
      [{ 'user-agent': 'claude-code/1.0' }, false],
      [{ 'user-agent': 'Anthropic/JS 0.60.0' }, false],
      [{ 'user-agent': 'OpenAI/Python 1.0 claude-cli/1' }, false],
      [{ 'user-agent': '' }, false],
    ];
    for (const [headers, expected] of cases) {
      expect({ headers, claudeCode: isClaudeCode(headers) }).toEqual({
        headers,
        claudeCode: expected,
      });
    }
  });
});

describe('stainlessRetryCount and declaresFresh', () => {
  it('reads the retry count as a whole number, or absent', () => {
    expect(stainlessRetryCount({ 'x-stainless-retry-count': '0' })).toBe(0);
    expect(stainlessRetryCount({ 'x-stainless-retry-count': '2' })).toBe(2);
    for (const bad of ['', 'x', '-1', '1.5', '0x1']) {
      expect(stainlessRetryCount({ 'x-stainless-retry-count': bad })).toBeNull();
    }
    expect(stainlessRetryCount({})).toBeNull();
  });

  it('declares fresh by any non-empty value other than an explicit off', () => {
    for (const on of ['1', 'true', 'yes', 'TRUE', 'anything']) {
      expect(declaresFresh({ 'x-polyrouter-bridge-fresh': on })).toBe(true);
    }
    for (const off of ['', '  ', '0', 'false', 'No', 'OFF']) {
      expect(declaresFresh({ 'x-polyrouter-bridge-fresh': off })).toBe(false);
    }
    expect(declaresFresh({})).toBe(false);
  });
});

describe('declaresCacheKeep: the one value keep, and nothing else (add-batch-admission-limits D17)', () => {
  const read = (value: string | readonly string[] | undefined): boolean =>
    declaresCacheKeep({ 'x-polyrouter-cache-ttl': value });

  it('names the header exactly as Node delivers it: lower-case', () => {
    expect(BRIDGE_CACHE_TTL_HEADER).toBe('x-polyrouter-cache-ttl');
  });

  it.each([['keep'], ['Keep'], ['KEEP'], [' keep '], ['\tkeep\t'], [['keep']]])(
    'reads %j as the declaration to keep',
    (value) => {
      expect(read(value)).toBe(true);
    },
  );

  it.each([
    [undefined],
    [''],
    ['   '],
    ['1h'],
    ['5m'],
    ['true'],
    ['yes'],
    ['1'],
    ['keeps'],
    ['keep;x'],
    ['kee p'],
    ['keep,keep'],
    [['keep', 'keep']],
    [['keep', '1h']],
    [[]],
  ])('reads %j as absent', (value) => {
    expect(read(value)).toBe(false);
  });

  it('reads a missing header as absent, and reads no other header', () => {
    expect(declaresCacheKeep({})).toBe(false);
    expect(declaresCacheKeep({ 'x-polyrouter-bridge-fresh': 'keep' })).toBe(false);
    expect(declaresCacheKeep({ 'x-polyrouter-bridge-hold': 'keep' })).toBe(false);
  });
});
