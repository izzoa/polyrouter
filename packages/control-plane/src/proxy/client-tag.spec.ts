import { parseClientTag } from './client-tag';

describe('parseClientTag', () => {
  it.each(['a', 'Z', '7', 'a.b', 'a_b', 'a:b', 'a/b', 'a-b', 'Nightly:Summarize', 'x'.repeat(64)])(
    'returns %p unchanged',
    (value) => {
      expect(parseClientTag(value)).toBe(value);
    },
  );

  it.each([
    ['empty', ''],
    ['65 characters', 'x'.repeat(65)],
    ['a leading -', '-a'],
    ['a leading .', '.a'],
    ['a space', 'a b'],
    ['a leading space', ' a'],
    ['a trailing space', 'a '],
    ['a repeated header joined by Node', 'a, b'],
    ['a comma', 'a,b'],
    ['non-ASCII', 'café'],
    ['a trailing newline', 'a\n'],
  ])('ignores %s whole', (_name, value) => {
    expect(parseClientTag(value)).toBeNull();
  });

  it('ignores an array value and an absent header', () => {
    expect(parseClientTag(['a', 'b'])).toBeNull();
    expect(parseClientTag(['a'])).toBeNull();
    expect(parseClientTag(undefined)).toBeNull();
  });
});
