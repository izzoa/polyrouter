// add-sticky-auto-routing tasks 4.1/4.3: the hold step and the pin write, driven on a bare
// service with a fake store; and the guard that every success record site reaches the write.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { userPrincipal } from '@polyrouter/shared/server';
import { ProxyService } from './proxy.service';
import { buildRoutingConfig } from './routing.config';
import type { StickyRead, StickyWrite } from './sticky/sticky-routing.store';

const SNAPSHOT = {
  tiers: [
    {
      id: 't1',
      key: 'heavy',
      interactiveMode: 'refuse',
      bridgeDrainUntil: null,
      bridgeAttemptDeadlineMs: 1_000,
      bridgeCacheTtl: 'keep',
    },
  ],
  entriesByTierId: new Map([['t1', [{ modelId: 'm1', position: 0, mode: 'any' }]]]),
  rules: [],
  models: [{ id: 'm1', providerId: 'p1', externalModelId: 'gpt-x', variant: null }],
};

const text = (role: string, value: string): unknown => ({
  role,
  content: [{ type: 'text', text: value }],
});
const FIRST = [text('user', 'hello')];
const LATER = [text('user', 'hello'), text('assistant', 'hi'), text('user', 'more')];

function harness(read: StickyRead = { kind: 'miss' }, write: StickyWrite = 'written') {
  const outcomes: string[] = [];
  const store = {
    keyFor: jest.fn((): string | null => 'sticky:v1:u1:a1:digest'),
    get: jest.fn(() => Promise.resolve(read)),
    put: jest.fn(() => Promise.resolve(write)),
  };
  const svc = Object.create(ProxyService.prototype) as ProxyService;
  Object.assign(svc, {
    metrics: { recordStickyRouting: (o: string) => outcomes.push(o) },
    sticky: store,
  });
  const hold = (messages: unknown[], headers: Record<string, string> = {}) =>
    (
      svc as unknown as {
        holdFor: (...a: unknown[]) => Promise<{
          decision?: { decisionLayer: string; routingReason: string; tierKey: string | null };
          intent?: { key: string; overwrite: boolean };
        }>;
      }
    ).holdFor(
      store,
      userPrincipal('u1'),
      'a1',
      { model: 'auto', messages, params: {} },
      headers,
      SNAPSHOT,
    );
  const served = (p: unknown, meta: unknown, status: string): Promise<void> => {
    (svc as unknown as { holdOnServed: (...a: unknown[]) => void }).holdOnServed(p, meta, status);
    return new Promise((r) => setImmediate(r));
  };
  return { hold, served, store, outcomes };
}

describe('ProxyService.holdFor (add-sticky-auto-routing)', () => {
  it('bypasses the hold for an image anywhere, without a key or a read', async () => {
    const h = harness();
    const image = { role: 'user', content: [{ type: 'image', source: {} }] };
    await expect(h.hold([image, text('assistant', 'a cat')])).resolves.toEqual({});
    expect(h.outcomes).toEqual(['vision_bypass']);
    expect(h.store.keyFor).not.toHaveBeenCalled();
  });

  it('does nothing when there is nothing to key on', async () => {
    const h = harness();
    h.store.keyFor.mockReturnValueOnce(null);
    await expect(h.hold(LATER)).resolves.toEqual({});
    expect(h.outcomes).toEqual(['no_key']);
  });

  it('passes the owner, agent and session header to the key', async () => {
    const h = harness();
    await h.hold(FIRST, { 'X-Polyrouter-Session': 's1' });
    expect(h.store.keyFor).toHaveBeenCalledWith(
      expect.objectContaining({ owner: 'u1', agent: 'a1', header: 's1' }),
    );
  });

  it('reads nothing on a first turn and pins over whatever is there', async () => {
    const h = harness();
    await expect(h.hold(FIRST)).resolves.toEqual({
      intent: { key: 'sticky:v1:u1:a1:digest', overwrite: true },
    });
    expect(h.store.get).not.toHaveBeenCalled();
    expect(h.outcomes).toEqual(['first_turn']);
  });

  it('holds a later turn on a usable pin', async () => {
    const h = harness({ kind: 'hit', pin: { target: 'tier:heavy', layer: 'cascade' } });
    const res = await h.hold(LATER);
    expect(res.intent).toBeUndefined();
    expect(res.decision).toMatchObject({ decisionLayer: 'sticky', tierKey: 'heavy' });
    expect(res.decision!.routingReason).toContain('sticky: held tier:heavy (set by cascade)');
    expect(h.outcomes).toEqual(['hit']);
  });

  it('routes as usual on a miss, pinning with NX', async () => {
    const h = harness({ kind: 'miss' });
    await expect(h.hold(LATER)).resolves.toMatchObject({ intent: { overwrite: false } });
    expect(h.outcomes).toEqual(['miss']);
  });

  it.each<StickyRead>([
    { kind: 'invalid' },
    { kind: 'hit', pin: { target: 'tier:gone', layer: 'structural' } },
    { kind: 'hit', pin: { target: 'model:gone', layer: 'structural' } },
  ])('replaces a dead pin %j', async (read) => {
    const h = harness(read);
    const res = await h.hold(LATER);
    expect(res.decision).toBeUndefined();
    expect(res.intent).toMatchObject({ overwrite: true });
    expect(h.outcomes).toEqual(['unresolvable']);
  });

  it('writes nothing after a fault, and never throws', async () => {
    const h = harness({ kind: 'fault' });
    await expect(h.hold(LATER)).resolves.toEqual({});
    h.store.keyFor.mockImplementationOnce(() => {
      throw new Error('boom');
    });
    await expect(h.hold(LATER)).resolves.toEqual({});
    expect(h.outcomes).toEqual(['fault', 'fault']);
  });
});

describe('ProxyService.holdOnServed', () => {
  const prepared = (over: object = {}) => ({
    stickyIntent: { key: 'k', overwrite: false },
    decision: { decisionLayer: 'structural' },
    ...over,
  });
  const tierMeta = { tierKey: 'heavy', modelId: 'm1' };

  it.each(['success', 'fallback'])('pins the serving tier on %s', async (status) => {
    const h = harness();
    await h.served(prepared(), tierMeta, status);
    expect(h.store.put).toHaveBeenCalledWith(
      'k',
      { target: 'tier:heavy', layer: 'structural' },
      { overwrite: false },
    );
    expect(h.outcomes).toEqual(['pinned']);
  });

  it('pins a model without a tier, and names cascade for a cascade leg', async () => {
    const h = harness();
    await h.served(prepared({ cascade: {} }), { tierKey: null, modelId: 'm9' }, 'success');
    expect(h.store.put).toHaveBeenCalledWith(
      'k',
      { target: 'model:m9', layer: 'cascade' },
      { overwrite: false },
    );
  });

  it.each(['error', 'cancelled'])('pins nothing on %s', async (status) => {
    const h = harness();
    await h.served(prepared(), tierMeta, status);
    expect(h.store.put).not.toHaveBeenCalled();
  });

  it('pins nothing without an intent (a held or unengaged request)', async () => {
    const h = harness();
    await h.served(prepared({ stickyIntent: undefined }), tierMeta, 'success');
    expect(h.store.put).not.toHaveBeenCalled();
  });

  it.each<[StickyWrite, string[]]>([
    ['exists', []],
    ['fault', ['pin_fault']],
  ])('counts a %s write', async (write, expected) => {
    const h = harness({ kind: 'miss' }, write);
    await h.served(prepared(), tierMeta, 'success');
    expect(h.outcomes).toEqual(expected);
  });
});

describe('the settings read behind the switch', () => {
  const effective = (get: () => Promise<unknown>): Promise<{ sticky: boolean }> => {
    const svc = Object.create(ProxyService.prototype) as ProxyService;
    Object.assign(svc, {
      routingConfig: buildRoutingConfig({
        ROUTING_AUTO_LAYERS: 'structural',
        ROUTING_STRUCTURAL_HIGH_THRESHOLD: 0.6,
        ROUTING_STRUCTURAL_LOW_THRESHOLD: 0.25,
        ROUTING_STRUCTURAL_BASELINE_ALPHA: 0.2,
        ROUTING_CASCADE_QUALITY_THRESHOLD: 0.5,
        ROUTING_CASCADE_CHEAP_TIMEOUT_MS: 30_000,
      }),
      semanticClassifier: { available: false },
      db: { routingSettings: { get } },
    });
    return (
      svc as unknown as { effectiveAutoLayers: (p: unknown) => Promise<{ sticky: boolean }> }
    ).effectiveAutoLayers(userPrincipal('u1'));
  };
  const on = { structuralEnabled: true, cascadeEnabled: true, stickyEnabled: true };

  it('is on for a stored switch', async () => {
    await expect(effective(() => Promise.resolve(on))).resolves.toMatchObject({ sticky: true });
  });

  it.each([
    ['no row', () => Promise.resolve(null)],
    ['a thrown read', () => Promise.reject(new Error('db'))],
    ['a read that never settles', () => new Promise(() => undefined)],
  ])('is off for %s', async (_name, get) => {
    await expect(effective(get)).resolves.toMatchObject({ sticky: false });
  });
});

describe('every success record site reaches the pin write (source guard)', () => {
  const source = readFileSync(join(__dirname, 'proxy.service.ts'), 'utf8');

  it('follows each non-failure recorder.record with holdOnServed before the next one', () => {
    const sites = source.split('this.recorder.record(').slice(1);
    const failure = /status: 'error'|'cancelled' : 'error',\n\s*outputChars|cheapCancelOutcome\(/;
    let guarded = 0;
    for (const site of sites) {
      // The record call's own argument list, up to its closing parenthesis.
      let depth = 1;
      let end = 0;
      for (; end < site.length && depth > 0; end++) {
        if (site[end] === '(') depth++;
        else if (site[end] === ')') depth--;
      }
      if (failure.test(site.slice(0, end))) continue;
      expect({ site: site.slice(0, 120), pins: site.includes('this.holdOnServed(') }).toEqual({
        site: site.slice(0, 120),
        pins: true,
      });
      guarded++;
    }
    // Buffered, streamed, and the four cascade success sites.
    expect(guarded).toBe(6);
  });
});
