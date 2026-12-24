import { getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { MODEL_LISTING_MODES } from '../src/index';
import { agents } from '../src/server/db/schema';

describe('model listing modes (add-model-listing-scope)', () => {
  it('is the closed pair, `all` first', () => {
    expect(MODEL_LISTING_MODES).toEqual(['all', 'tiers']);
  });

  it('is held by a named CHECK on a defaulted, non-null agent column', () => {
    const { checks, columns } = getTableConfig(agents);
    expect(checks.map((c) => c.name)).toContain('agent_model_listing_valid');
    const column = columns.find((c) => c.name === 'model_listing')!;
    expect([column.notNull, column.default]).toEqual([true, 'all']);
  });
});
