import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  CreateProviderDto,
  UpdateModelPricingDto,
  UpdateProviderDto,
  providerMaxTokensQuirks,
  resolveMaxTokensSpelling,
} from './providers.dto';

// The global ValidationPipe uses these options (app.setup); a constraint failure here
// is exactly what maps to a 400 at the HTTP boundary (validation.e2e-spec).
const PIPE = { whitelist: true, forbidNonWhitelisted: true } as const;

async function propsWithErrors<T extends object>(
  cls: new () => T,
  obj: Record<string, unknown>,
): Promise<string[]> {
  const errs = await validate(plainToInstance(cls, obj), PIPE);
  return errs.map((e) => e.property);
}

const validCreate = {
  name: 'p',
  kind: 'api_key',
  protocol: 'openai_compatible',
  baseUrl: 'https://api.example/v1',
} as const;

describe('resolveMaxTokensSpelling', () => {
  it('passes an explicit value through unchanged', () => {
    expect(resolveMaxTokensSpelling('local', 'max_completion_tokens')).toBe(
      'max_completion_tokens',
    );
    expect(resolveMaxTokensSpelling('api_key', 'max_tokens')).toBe('max_tokens');
  });

  it('derives `auto` from kind — local→max_tokens, everything else→max_completion_tokens', () => {
    expect(resolveMaxTokensSpelling('local', 'auto')).toBe('max_tokens');
    for (const kind of ['api_key', 'subscription', 'custom'] as const) {
      expect(resolveMaxTokensSpelling(kind, 'auto')).toBe('max_completion_tokens');
    }
  });
});

describe('providerMaxTokensQuirks', () => {
  it('emits the resolved quirk only for openai_compatible', () => {
    expect(providerMaxTokensQuirks('openai_compatible', 'local', 'auto')).toEqual({
      maxTokensSpelling: 'max_tokens',
    });
    expect(providerMaxTokensQuirks('openai_compatible', 'api_key', 'auto')).toEqual({
      maxTokensSpelling: 'max_completion_tokens',
    });
  });

  it('is inert (undefined) for other protocols', () => {
    expect(providerMaxTokensQuirks('anthropic_compatible', 'local', 'max_tokens')).toBeUndefined();
    expect(providerMaxTokensQuirks('openai_responses', 'api_key', 'auto')).toBeUndefined();
  });
});

describe('maxTokensSpelling DTO validation (add-max-tokens-spelling)', () => {
  it('accepts each enum value and an omitted field on create', async () => {
    for (const v of ['auto', 'max_completion_tokens', 'max_tokens']) {
      expect(
        await propsWithErrors(CreateProviderDto, { ...validCreate, maxTokensSpelling: v }),
      ).not.toContain('maxTokensSpelling');
    }
    expect(await propsWithErrors(CreateProviderDto, { ...validCreate })).not.toContain(
      'maxTokensSpelling',
    );
  });

  it('rejects an invalid value and an explicit null on create (→ 400)', async () => {
    expect(
      await propsWithErrors(CreateProviderDto, { ...validCreate, maxTokensSpelling: 'bogus' }),
    ).toContain('maxTokensSpelling');
    expect(
      await propsWithErrors(CreateProviderDto, { ...validCreate, maxTokensSpelling: null }),
    ).toContain('maxTokensSpelling');
  });

  it('on update, an omitted field is fine but an explicit null is rejected', async () => {
    expect(await propsWithErrors(UpdateProviderDto, {})).not.toContain('maxTokensSpelling');
    expect(
      await propsWithErrors(UpdateProviderDto, { maxTokensSpelling: 'max_tokens' }),
    ).not.toContain('maxTokensSpelling');
    expect(await propsWithErrors(UpdateProviderDto, { maxTokensSpelling: null })).toContain(
      'maxTokensSpelling',
    );
  });
});

describe('billingMode DTO validation (stop-pricing-subscriptions D13)', () => {
  const VALUES = ['per_token', 'flat_rate', 'free'];

  it('accepts each of the three values and an omitted field on create', async () => {
    for (const v of VALUES) {
      expect(
        await propsWithErrors(CreateProviderDto, { ...validCreate, billingMode: v }),
      ).not.toContain('billingMode');
    }
    expect(await propsWithErrors(CreateProviderDto, { ...validCreate })).not.toContain(
      'billingMode',
    );
  });

  it('rejects an unknown value, a near-miss spelling and an explicit null on create (400)', async () => {
    for (const v of [
      'bogus',
      'FLAT_RATE',
      'flat-rate',
      'flat_rate ',
      '',
      'included',
      'notional',
      0,
      true,
    ]) {
      expect(
        await propsWithErrors(CreateProviderDto, { ...validCreate, billingMode: v }),
      ).toContain('billingMode');
    }
    expect(
      await propsWithErrors(CreateProviderDto, { ...validCreate, billingMode: null }),
    ).toContain('billingMode');
  });

  it('on update, an omitted field is fine, the three values are accepted, null and bogus are rejected', async () => {
    expect(await propsWithErrors(UpdateProviderDto, {})).not.toContain('billingMode');
    for (const v of VALUES) {
      expect(await propsWithErrors(UpdateProviderDto, { billingMode: v })).not.toContain(
        'billingMode',
      );
    }
    expect(await propsWithErrors(UpdateProviderDto, { billingMode: null })).toContain(
      'billingMode',
    );
    expect(await propsWithErrors(UpdateProviderDto, { billingMode: 'bogus' })).toContain(
      'billingMode',
    );
  });
});

describe('autoPruneUnlisted DTO validation (add-auto-prune-unlisted-models)', () => {
  it('accepts true, false and an omitted field on create and update', async () => {
    for (const v of [true, false]) {
      expect(
        await propsWithErrors(CreateProviderDto, { ...validCreate, autoPruneUnlisted: v }),
      ).not.toContain('autoPruneUnlisted');
      expect(await propsWithErrors(UpdateProviderDto, { autoPruneUnlisted: v })).not.toContain(
        'autoPruneUnlisted',
      );
    }
    expect(await propsWithErrors(CreateProviderDto, { ...validCreate })).not.toContain(
      'autoPruneUnlisted',
    );
    expect(await propsWithErrors(UpdateProviderDto, {})).not.toContain('autoPruneUnlisted');
  });

  // `IsOptional` would skip `null` and let it reach a NOT NULL column; the field must use
  // `ValidateIf(!undefined)` so `null` is a 400 rather than a database error.
  it('rejects an explicit null and non-booleans on create and update (→ 400)', async () => {
    for (const v of [null, 'true', 1, 'yes']) {
      expect(
        await propsWithErrors(CreateProviderDto, { ...validCreate, autoPruneUnlisted: v }),
      ).toContain('autoPruneUnlisted');
      expect(await propsWithErrors(UpdateProviderDto, { autoPruneUnlisted: v })).toContain(
        'autoPruneUnlisted',
      );
    }
  });
});

describe('imitateClientIdentity DTO validation (allow-preset-client-identity)', () => {
  it('UpdateProviderDto accepts true, false and an omitted field', async () => {
    for (const v of [true, false]) {
      expect(await propsWithErrors(UpdateProviderDto, { imitateClientIdentity: v })).toEqual([]);
    }
    expect(await propsWithErrors(UpdateProviderDto, {})).toEqual([]);
  });

  it('UpdateProviderDto rejects null and non-booleans (null must not reach a NOT NULL column)', async () => {
    for (const v of [null, 'true', 1, 'yes', {}]) {
      expect(await propsWithErrors(UpdateProviderDto, { imitateClientIdentity: v })).toContain(
        'imitateClientIdentity',
      );
    }
  });

  it('CreateProviderDto rejects the field, even a valid boolean', async () => {
    for (const v of [true, false]) {
      expect(
        await propsWithErrors(CreateProviderDto, { ...validCreate, imitateClientIdentity: v }),
      ).toContain('imitateClientIdentity');
    }
  });

  it('create and update reject clientIdentity, extraHeaders and userAgent (no API field supplies identity values)', async () => {
    const bodies: Array<Record<string, unknown>> = [
      { clientIdentity: { label: 'x' } },
      { extraHeaders: { 'User-Agent': 'x' } },
      { userAgent: 'x' },
    ];
    for (const body of bodies) {
      const prop = Object.keys(body)[0]!;
      expect(await propsWithErrors(CreateProviderDto, { ...validCreate, ...body })).toContain(prop);
      expect(await propsWithErrors(UpdateProviderDto, body)).toContain(prop);
    }
  });
});

describe('UpdateModelPricingDto.reasoningEfforts (add-reasoning-effort-mapping)', () => {
  const bad = (reasoningEfforts: unknown) =>
    propsWithErrors(UpdateModelPricingDto, { reasoningEfforts });

  it.each([
    [['low', 'medium']],
    [['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']],
    [[]],
    [null],
  ])('accepts %j', async (value) => {
    expect(await bad(value)).toEqual([]);
  });

  it('accepts the field absent, alone, and beside a price pair', async () => {
    expect(await propsWithErrors(UpdateModelPricingDto, {})).toEqual([]);
    expect(
      await propsWithErrors(UpdateModelPricingDto, {
        inputPricePer1m: 1,
        outputPricePer1m: 2,
        reasoningEfforts: ['high'],
      }),
    ).toEqual([]);
  });

  it.each([
    [['low', 'extreme']],
    [['low', 'low']],
    ['low'],
    [['HIGH']],
    [['ultra']],
    [[1]],
    [{ low: true }],
  ])('refuses %j, naming reasoningEfforts', async (value) => {
    expect(await bad(value)).toEqual(['reasoningEfforts']);
  });
});
