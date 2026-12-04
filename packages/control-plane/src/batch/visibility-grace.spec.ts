import { insideVisibilityGrace, visibilityGraceEndsAt } from './visibility-grace';

const SUBMITTED = new Date('2026-12-04T10:00:00.000Z');
const T0 = SUBMITTED.getTime();
const CREATE_MS = 120_000;
const LAG_MS = 60_000;

describe('visibilityGraceEndsAt (fix-openrouter-batch-visibility-lag D2)', () => {
  it('is submitted_at + the create timeout + the lag: 180 s for 120 s + 60 s', () => {
    expect(visibilityGraceEndsAt(SUBMITTED, CREATE_MS, LAG_MS)).toBe(T0 + 180_000);
  });

  it('has no end for a lag that is not a finite number above 0', () => {
    for (const lag of [0, -1, NaN, Infinity, -Infinity, undefined]) {
      expect(visibilityGraceEndsAt(SUBMITTED, CREATE_MS, lag)).toBeNaN();
    }
  });
});

describe('insideVisibilityGrace', () => {
  it('is never inside for lag 0, undefined or NaN, however young the job is', () => {
    for (const lag of [0, undefined, NaN]) {
      expect(insideVisibilityGrace(T0, SUBMITTED, CREATE_MS, lag)).toBe(false);
      expect(insideVisibilityGrace(T0 + 1, SUBMITTED, CREATE_MS, lag)).toBe(false);
    }
  });

  it('is inside from the submit to the instant before the end', () => {
    expect(insideVisibilityGrace(T0, SUBMITTED, CREATE_MS, LAG_MS)).toBe(true);
    expect(insideVisibilityGrace(T0 + 4_000, SUBMITTED, CREATE_MS, LAG_MS)).toBe(true);
    expect(insideVisibilityGrace(T0 + 179_999, SUBMITTED, CREATE_MS, LAG_MS)).toBe(true);
  });

  it('is over AT the boundary instant (exclusive) and after it', () => {
    expect(insideVisibilityGrace(T0 + 180_000, SUBMITTED, CREATE_MS, LAG_MS)).toBe(false);
    expect(insideVisibilityGrace(T0 + 180_001, SUBMITTED, CREATE_MS, LAG_MS)).toBe(false);
    expect(insideVisibilityGrace(T0 + 3_600_000, SUBMITTED, CREATE_MS, LAG_MS)).toBe(false);
  });

  it('treats a clock before submitted_at as inside (a skewed clock never ends the grace early)', () => {
    expect(insideVisibilityGrace(T0 - 5_000, SUBMITTED, CREATE_MS, LAG_MS)).toBe(true);
  });

  it('follows the create timeout it is given', () => {
    expect(insideVisibilityGrace(T0 + 100_000, SUBMITTED, 30_000, LAG_MS)).toBe(false);
    expect(insideVisibilityGrace(T0 + 89_999, SUBMITTED, 30_000, LAG_MS)).toBe(true);
  });

  it('is never inside when an input is not a finite number', () => {
    expect(insideVisibilityGrace(T0, SUBMITTED, NaN, LAG_MS)).toBe(false);
    expect(insideVisibilityGrace(NaN, SUBMITTED, CREATE_MS, LAG_MS)).toBe(false);
    expect(insideVisibilityGrace(T0, new Date(NaN), CREATE_MS, LAG_MS)).toBe(false);
  });
});
