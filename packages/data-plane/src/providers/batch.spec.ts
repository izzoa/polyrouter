/**
 * The batch seam's content limit (prepare-bridge-seams, design D6).
 *
 * `violatesBatchLimits` is the ONE function the `/v1/batches` ingress, the one-item
 * submission and the bridge's pre-flight call. It decides a violation with
 * `capabilityDemandOf` — the image walk the router's deliverability already reads —
 * so these cases pin the shapes the IR can carry an image in, and that the test never
 * touches the request it inspects.
 */
import type { NormalizedRequest } from '../proxy/translate';
import { BatchCancelRefusedError, violatesBatchLimits, type BatchLimits } from './batch';
import { ProviderError } from './errors';
import { OPENAI_ADMISSION_PROFILE } from './batch/admission-profiles';

const limits = (textOnly: boolean): BatchLimits => ({
  maxItems: null,
  maxBytes: null,
  customIdPattern: null,
  completionWindowMs: 86_400_000,
  textOnly,
  echoesJobId: false,
  cacheLevers: { ttl: false, cacheKey: false },
  admission: OPENAI_ADMISSION_PROFILE,
  idVisibilityLagMs: 0,
});

const TEXT_ONLY = limits(true);
const ACCEPTS_IMAGES = limits(false);

const text = (t: string) => ({ type: 'text' as const, text: t });
const imageUrl = { type: 'image' as const, url: 'https://example.test/cat.png' };
const imageData = {
  type: 'image' as const,
  data: 'aGVsbG8=',
  mediaType: 'image/png',
};

const req = (over: Partial<NormalizedRequest> = {}): NormalizedRequest => ({
  model: 'm',
  messages: [{ role: 'user', content: [text('hello')] }],
  params: {},
  ...over,
});

describe('BatchLimits — every seam states its cache levers (add-bridge-cache-policy)', () => {
  it('cannot be written without the declaration', () => {
    // @ts-expect-error `cacheLevers` is REQUIRED, so a new factory states it at compile time.
    const missing: BatchLimits = {
      maxItems: null,
      maxBytes: null,
      customIdPattern: null,
      completionWindowMs: 86_400_000,
      textOnly: false,
      echoesJobId: false,
      admission: OPENAI_ADMISSION_PROFILE,
      idVisibilityLagMs: 0,
    };
    expect(missing.cacheLevers).toBeUndefined();
  });
});

describe('BatchLimits — every seam states its admission profile (add-batch-admission-limits)', () => {
  it('cannot be written without the declaration', () => {
    // @ts-expect-error `admission` is REQUIRED, so a new factory states it at compile time.
    const missing: BatchLimits = {
      maxItems: null,
      maxBytes: null,
      customIdPattern: null,
      completionWindowMs: 86_400_000,
      textOnly: false,
      echoesJobId: false,
      cacheLevers: { ttl: false, cacheKey: false },
      idVisibilityLagMs: 0,
    };
    expect(missing.admission).toBeUndefined();
  });
});

describe('BatchLimits — every seam states its id-visibility lag (fix-openrouter-batch-visibility-lag)', () => {
  it('cannot be written without the declaration', () => {
    // @ts-expect-error `idVisibilityLagMs` is REQUIRED, so a new factory states it at compile time.
    const missing: BatchLimits = {
      maxItems: null,
      maxBytes: null,
      customIdPattern: null,
      completionWindowMs: 86_400_000,
      textOnly: false,
      echoesJobId: false,
      cacheLevers: { ttl: false, cacheKey: false },
      admission: OPENAI_ADMISSION_PROFILE,
    };
    expect(missing.idVisibilityLagMs).toBeUndefined();
  });
});

describe('BatchCancelRefusedError (fix-openrouter-batch-visibility-lag D6)', () => {
  it('carries the status only, and is not a ProviderError', () => {
    const err = new BatchCancelRefusedError(403);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(ProviderError);
    expect(err.name).toBe('BatchCancelRefusedError');
    expect(err.status).toBe(403);
    expect(err.message).toBe('the upstream refused the cancel request');
    // Own enumerable members: the class name and the numeric status, nothing else.
    expect(Object.keys(err).sort()).toEqual(['name', 'status']);
  });

  it('holds nothing from a hostile upstream body', () => {
    // The seam builds it from the status alone, so no body, header or credential can reach it.
    const err = new BatchCancelRefusedError(403);
    const dump = JSON.stringify({ ...err, message: err.message, stack: undefined });
    expect(dump).not.toMatch(/sk-|Bearer|organization|ignore previous/i);
  });
});

describe('violatesBatchLimits — a text-only batch seam', () => {
  it('is violated by an embedded-data image in a user message', () => {
    const r = req({ messages: [{ role: 'user', content: [text('look'), imageData] }] });
    expect(violatesBatchLimits(TEXT_ONLY, r)).toBe(true);
  });

  it('is violated by an image URL in a user message', () => {
    const r = req({ messages: [{ role: 'user', content: [imageUrl, text('look')] }] });
    expect(violatesBatchLimits(TEXT_ONLY, r)).toBe(true);
  });

  it('is violated by an image inside a tool result’s content', () => {
    const r = req({
      messages: [
        { role: 'user', content: [text('go')] },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'u1', name: 'shot', input: {} }],
        },
        {
          role: 'tool',
          content: [{ type: 'tool_result', toolUseId: 'u1', content: [text('ok'), imageData] }],
        },
      ],
    });
    expect(violatesBatchLimits(TEXT_ONLY, r)).toBe(true);
  });

  it('is violated by an image in the system prompt', () => {
    const r = req({ system: [text('be brief'), imageUrl] });
    expect(violatesBatchLimits(TEXT_ONLY, r)).toBe(true);
  });

  it('is not violated by text, tools, tool calls, or text tool results', () => {
    const r = req({
      system: [text('be brief')],
      tools: [{ name: 'lookup', parameters: { type: 'object' } }],
      messages: [
        { role: 'user', content: [text('find it')] },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'u1', name: 'lookup', input: { q: 'x' } }],
        },
        {
          role: 'tool',
          content: [{ type: 'tool_result', toolUseId: 'u1', content: [text('found')] }],
        },
      ],
    });
    expect(violatesBatchLimits(TEXT_ONLY, r)).toBe(false);
  });

  it('is not violated by a request-level cache marker or output controls', () => {
    const r = req({
      cacheControl: { type: 'ephemeral' },
      params: { maxOutputTokens: 64 },
      stream: true,
      includeUsage: true,
    });
    expect(violatesBatchLimits(TEXT_ONLY, r)).toBe(false);
  });
});

describe('violatesBatchLimits — a batch seam that accepts images', () => {
  it('is not violated by an image, wherever it sits', () => {
    expect(
      violatesBatchLimits(
        ACCEPTS_IMAGES,
        req({ messages: [{ role: 'user', content: [imageData] }] }),
      ),
    ).toBe(false);
    expect(violatesBatchLimits(ACCEPTS_IMAGES, req({ system: [imageUrl] }))).toBe(false);
    expect(
      violatesBatchLimits(
        ACCEPTS_IMAGES,
        req({
          messages: [
            {
              role: 'tool',
              content: [{ type: 'tool_result', toolUseId: 'u1', content: [imageUrl] }],
            },
          ],
        }),
      ),
    ).toBe(false);
  });
});

describe('violatesBatchLimits — the test inspects and never modifies', () => {
  it('leaves the request deep-equal before and after, for a violation and a pass', () => {
    const withImage = req({
      system: [imageUrl],
      messages: [{ role: 'user', content: [text('a'), imageData] }],
      tools: [{ name: 't', parameters: {} }],
    });
    const plain = req();
    for (const r of [withImage, plain]) {
      const before = structuredClone(r);
      violatesBatchLimits(TEXT_ONLY, r);
      violatesBatchLimits(ACCEPTS_IMAGES, r);
      expect(r).toEqual(before);
    }
  });
});
