import { describe, expect, it } from 'vitest';
import {
  compareClientVersions,
  encodeClientVersion,
  isClientVersion,
  parseClientVersion,
} from '../src/client-version';

describe('client versions', () => {
  it.each([
    '0.178.0-alpha.1',
    'v0.177.4',
    '0.177',
    '0.177.4 ',
    '0.177.4\n',
    '0.177.12345',
    '1e3.0.0',
    '0.177.4+extra',
    '0.177.4&model=other',
    null,
  ])('rejects %j', (value) => {
    expect(parseClientVersion(value)).toBeUndefined();
    expect(isClientVersion(value)).toBe(false);
    expect(encodeClientVersion(value)).toBeUndefined();
  });

  it('encodes strict versions and compares the numeric parts against a floor', () => {
    expect(encodeClientVersion('0.177.4')).toBe('0.177.4');
    expect(parseClientVersion('0.177.4')).toEqual([0, 177, 4]);
    expect(compareClientVersions([0, 99, 99], [0, 177, 4])).toBeLessThan(0);
    expect(compareClientVersions([0, 177, 4], [0, 177, 4])).toBe(0);
    expect(compareClientVersions([0, 177, 10], [0, 177, 4])).toBeGreaterThan(0);
  });
});
