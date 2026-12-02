// add-bridge-cache-policy task 4.6: the cache-policy golden fixtures. Each `cache-policy.json`
// case is `{ name, tier, request, applied, wire, openai, outcome }`, committed like the
// `tool-schema-nulls` pair because the transform DELIBERATELY changes what reaches the wire
// (golden/README.md). `canon` is not taught to erase it.
import { anthropicAdapter } from './anthropic';
import { openaiAdapter } from './openai';
import { createResponsesAdapter } from './responses';
import { canonRequest } from './canon';
import { checkCacheLayout, checkRequestCacheLayout } from './cache-layout';
import { applyCachePolicy, cacheMarkersOf, type CachePolicyOutcome } from './cache-policy';
import type { NormalizedRequest } from './ir';
import type { AntRequest } from './wire/anthropic';
import policyFx from './golden/anthropic/cache-policy.json';
import automatic from './golden/anthropic/automatic-caching.json';
import keyFx from './golden/openai/prompt-cache-key.json';

const ant = anthropicAdapter;
const oai = openaiAdapter;

type Obj = Record<string, unknown>;

interface Case {
  readonly name: string;
  readonly tier: 'keep' | '1h';
  /** The case's tool result is text only, so the serializer joins it into one string. */
  readonly flattens?: boolean;
  readonly request: Obj;
  readonly applied: NormalizedRequest;
  readonly wire: AntRequest;
  readonly openai: unknown;
  readonly outcome: CachePolicyOutcome;
}

const cases = policyFx as unknown as readonly Case[];
const named = cases.map((c) => [c.name, c] as const);

const synchronous = (request: unknown): unknown => ant.requestOut(ant.requestIn(request));

const applyTo = (c: Case) =>
  applyCachePolicy(ant.requestIn(c.request), { ttl: c.tier, promptCacheKey: null });

/** The declared divergence, stated on the wire: `ttl: "1h"` on every marker without one. */
function upgraded(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(upgraded);
  if (typeof node !== 'object' || node === null) return node;
  return Object.fromEntries(
    Object.entries(node).map(([key, value]) => [
      key,
      key === 'cache_control' ? { ttl: '1h', ...(value as Obj) } : upgraded(value),
    ]),
  );
}

/** A second, independent reading of the serialized wire, for the cross-check. */
function readWireMarkers(wire: unknown): unknown[] {
  const found: unknown[] = [];
  const own = (node: Obj): void => {
    const marker = node['cache_control'];
    if (marker !== undefined && marker !== null) found.push(marker);
  };
  const block = (node: Obj): void => {
    if (Array.isArray(node['content'])) (node['content'] as Obj[]).forEach(block);
    own(node);
  };
  const body = wire as Obj;
  ((body['tools'] ?? []) as Obj[]).forEach(own);
  if (Array.isArray(body['system'])) (body['system'] as Obj[]).forEach(block);
  for (const message of body['messages'] as Obj[]) {
    if (Array.isArray(message['content'])) (message['content'] as Obj[]).forEach(block);
  }
  own(body);
  return found;
}

describe('golden cache-policy (add-bridge-cache-policy)', () => {
  it('covers every shape the policy distinguishes (the fixture is not vacuous)', () => {
    expect(new Set(cases.map((c) => c.outcome))).toStrictEqual(
      new Set(['applied', 'unchanged', 'no_markers']),
    );
    expect(cases.some((c) => c.flattens === true)).toBe(true);
    expect(cases.some((c) => c.tier === 'keep')).toBe(true);
    for (const c of cases.filter((x) => x.outcome === 'applied')) {
      expect(c.wire).not.toStrictEqual(synchronous(c.request));
    }
  });

  // BR-8: the shape Claude Code 2.1.333 sends (probe P-K1): three plain markers, the third on
  // the text block of a trailing system-role message. The per-case checks run it with no new
  // code; this one states the shape, so an edit to the fixture cannot quietly turn it into
  // something else.
  it('system-role-message-marker-upgraded is the Claude Code shape and stays a system message', () => {
    const c = cases.find((x) => x.name === 'system-role-message-marker-upgraded');
    if (c === undefined) throw new Error('the system-role cache-policy case is missing');
    expect([c.tier, c.outcome]).toStrictEqual(['1h', 'applied']);
    const requestMessages = c.request['messages'] as Obj[];
    expect(requestMessages.at(-1)?.['role']).toBe('system');
    expect((c.request['system'] as Obj[]).map((b) => 'cache_control' in b)).toStrictEqual([
      false,
      true,
      true,
    ]);
    const lifetime = { type: 'ephemeral', ttl: '1h' };
    expect(readWireMarkers(c.request)).toHaveLength(3);
    expect(readWireMarkers(c.wire)).toStrictEqual([lifetime, lifetime, lifetime]);
    expect(cacheMarkersOf(c.applied)).toStrictEqual([lifetime, lifetime, lifetime]);
    expect(c.wire.messages.map((m) => m.role)).toStrictEqual(['user', 'system']);
    expect(
      (c.openai as { messages: { role: string }[] }).messages.map((m) => m.role),
    ).toStrictEqual(['system', 'user', 'system']);
  });

  it.each(named)('%s: the transform and the serializer give the recorded output', (_name, c) => {
    const { request, report } = applyTo(c);
    expect(request).toStrictEqual(c.applied);
    expect(report.outcome).toBe(c.outcome);
    expect(ant.requestOut(request)).toStrictEqual(c.wire);
  });

  it.each(named)('%s: the only divergence from the synchronous wire is the ttl', (_name, c) => {
    const sync = synchronous(c.request);
    expect(c.wire).toStrictEqual(c.outcome === 'applied' ? upgraded(sync) : sync);
  });

  it.each(named)('%s: crossing to OpenAI drops every marker, as before', (_name, c) => {
    const crossed = oai.requestOut(applyTo(c).request);
    expect(crossed).toStrictEqual(c.openai);
    expect(crossed).toStrictEqual(oai.requestOut(ant.requestIn(c.request)));
    expect(JSON.stringify(crossed)).not.toContain('cache_control');
  });

  it.each(named)("%s: the client's own request still round-trips", (_name, c) => {
    const sync = synchronous(c.request);
    if (c.flattens === true) {
      // The documented loss that predates the policy: a text-only tool result is one string.
      expect(synchronous(sync)).toStrictEqual(sync);
      return;
    }
    expect(canonRequest('anthropic', sync)).toEqual(canonRequest('anthropic', c.request));
  });

  it.each([
    ...named.map(([name, c]) => [name, c.request] as const),
    ['automatic-caching', automatic.request] as const,
  ])('%s: the policy walk and the serialized wire agree on the markers', (_name, body) => {
    const ir = ant.requestIn(body);
    expect(cacheMarkersOf(ir)).toStrictEqual(readWireMarkers(synchronous(body)));
    const rewritten = applyCachePolicy(ir, { ttl: '1h', promptCacheKey: null }).request;
    expect(cacheMarkersOf(rewritten)).toStrictEqual(readWireMarkers(ant.requestOut(rewritten)));
  });

  // The pin behind `policy_invalid_fallback`: a policy bug shows up here, and at submission
  // it only ever discards the policy's output.
  it('never turns a layout the provider accepts into one it rejects', () => {
    const accepted = cases.filter((c) => checkRequestCacheLayout(ant.requestIn(c.request)).ok);
    expect(accepted.filter((c) => c.outcome === 'applied')).toStrictEqual(
      cases.filter((c) => c.outcome === 'applied'),
    );
    for (const c of accepted) {
      expect([c.name, checkRequestCacheLayout(applyTo(c).request)]).toStrictEqual([
        c.name,
        { ok: true },
      ]);
      expect(checkCacheLayout(c.wire)).toStrictEqual({ ok: true });
    }
  });
});

describe('golden prompt-cache-key (add-bridge-cache-policy)', () => {
  const normalized = keyFx.normalized as unknown as NormalizedRequest;

  it('emits the key on the Chat Completions wire and drops it on the other two', () => {
    expect(oai.requestOut(normalized)).toStrictEqual(keyFx.openai);
    expect(ant.requestOut(normalized)).toStrictEqual(keyFx.anthropic);
    expect(createResponsesAdapter().requestOut(normalized)).toStrictEqual(keyFx.responses);
    expect(keyFx.openai.prompt_cache_key).toBe(keyFx.normalized.promptCacheKey);
    expect(JSON.stringify([keyFx.anthropic, keyFx.responses])).not.toContain('pck_');
  });

  it('is what the policy sets on a copy', () => {
    const { promptCacheKey, ...bare } = normalized;
    expect(
      applyCachePolicy(bare, { ttl: 'keep', promptCacheKey: promptCacheKey ?? null }).request,
    ).toStrictEqual(normalized);
  });

  it("never reads a client's own key", () => {
    const { request, normalized: expected, openai } = keyFx.clientKey;
    expect(request.prompt_cache_key).toBe('client-chosen');
    const ir = oai.requestIn(request);
    expect(ir).toStrictEqual(expected);
    expect(oai.requestOut(ir)).toStrictEqual(openai);
  });
});
