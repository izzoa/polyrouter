// Golden contract tests for a bridged result's rendering (add-batch-bridge task 9.1, design D13):
// a delivered result must equal, byte for byte, what the synchronous path renders for the same
// `NormalizedResponse`, for every client protocol x provider protocol x buffered and streaming.
//
// The provider side of each case is a real wire response from the translate module's committed
// golden fixtures (`packages/data-plane/src/proxy/translate/golden/`), parsed to the IR by the
// PROVIDER's adapter exactly as a batch adapter parses a results line. The expected side is
// computed independently, straight from the translate module's own `responseOut` /
// `streamSerialize`, the calls the synchronous path makes (`core.ts`), so the delivery path
// cannot drift from them without failing here.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  getAdapter,
  responseToStreamEvents,
  type BatchItemOutcome,
  type NormalizedResponse,
  type NormalizedStreamEvent,
  type ProtocolAdapter,
} from '@polyrouter/data-plane';
import type { BatchJobRow, Principal } from '@polyrouter/shared/server';
import { userPrincipal } from '@polyrouter/shared/server';
import { bridgedCustomId } from '../batch/bridged-outcome';
import { deliverTerminal, type DeliveryDeps, type DeliveryResult } from './bridge-delivery';

const GOLDEN = join(__dirname, '../../../data-plane/src/proxy/translate/golden');
const PROTOCOLS = ['openai', 'anthropic'] as const;
type Protocol = (typeof PROTOCOLS)[number];

/** The provider-side wire responses, one per fixture, keyed by the provider's own protocol. */
const FIXTURES: ReadonlyArray<{ readonly protocol: Protocol; readonly name: string }> = [
  { protocol: 'openai', name: 'plain' },
  { protocol: 'openai', name: 'tools-multiturn' },
  { protocol: 'openai', name: 'cache-write' },
  { protocol: 'anthropic', name: 'plain' },
  { protocol: 'anthropic', name: 'tools-multiturn' },
  { protocol: 'anthropic', name: 'automatic-caching' },
];

const wireOf = (protocol: Protocol, name: string): unknown =>
  (
    JSON.parse(readFileSync(join(GOLDEN, protocol, `${name}.json`), 'utf8')) as {
      response: unknown;
    }
  ).response;

const P: Principal = userPrincipal('owner-1');
const SUBMITTED = new Date('2026-11-25T10:00:00.000Z');
const CREATED = Math.floor(SUBMITTED.getTime() / 1000);

const job = (): BatchJobRow =>
  ({
    id: 'job-golden',
    providerId: 'prov-1',
    upstreamBatchId: 'up-1',
    status: 'completed',
    completedCount: 1,
    failedCount: 0,
    bridgeEchoUnverified: false,
    bridgeClosedAt: null,
    resultsExpireAt: null,
    submittedAt: SUBMITTED,
  }) as unknown as BatchJobRow;

/** Deps whose upstream holds exactly `outcome` for the job's derived `custom_id`. */
const depsHolding = (outcome: BatchItemOutcome): DeliveryDeps => ({
  db: { providers: { findById: () => Promise.resolve({ id: 'prov-1' }) } } as never,
  batch: {
    batchFor: () =>
      Promise.resolve({
        results: () =>
          (async function* () {
            await Promise.resolve();
            yield outcome;
          })(),
      }),
  } as never,
});

const deliver = (
  response: NormalizedResponse,
  over: { protocol: Protocol; stream: boolean; includeUsage?: boolean },
): Promise<DeliveryResult> =>
  deliverTerminal(
    depsHolding({
      customId: bridgedCustomId('job-golden'),
      ok: true,
      statusCode: 200,
      response,
    }),
    {
      principal: P,
      job: job(),
      protocol: over.protocol,
      stream: over.stream,
      includeUsage: over.includeUsage ?? false,
      retryAfterS: 10,
      signal: new AbortController().signal,
    },
  );

async function collect(frames: AsyncGenerator<string>): Promise<string[]> {
  const out: string[] = [];
  for await (const f of frames) out.push(f);
  return out;
}

async function* events(
  list: readonly NormalizedStreamEvent[],
): AsyncGenerator<NormalizedStreamEvent> {
  await Promise.resolve();
  for (const e of list) yield e;
}

/** What the SYNCHRONOUS path writes for a buffered answer: `core.ts` calls exactly this. */
const syncWire = (client: ProtocolAdapter, ir: NormalizedResponse): unknown =>
  client.responseOut(ir, { created: CREATED });

/** What the synchronous path writes for the same response as a stream (the cascade replay). */
async function syncFrames(
  client: ProtocolAdapter,
  ir: NormalizedResponse,
  includeUsage: boolean,
): Promise<string[]> {
  const out: string[] = [];
  for await (const f of client.streamSerialize(events(responseToStreamEvents(ir)), {
    created: CREATED,
    includeUsage,
  })) {
    out.push(f);
  }
  return out;
}

it('delivers a provider-reported reasoning count to a Chat client', async () => {
  const response = getAdapter('openai').responseIn({
    id: 'reasoned',
    model: 'fixture',
    choices: [{ message: { role: 'assistant', content: 'Done' }, finish_reason: 'stop' }],
    usage: {
      prompt_tokens: 5,
      completion_tokens: 4,
      completion_tokens_details: { reasoning_tokens: 3 },
    },
  });
  const delivery = await deliver(response, { protocol: 'openai', stream: false });
  expect(delivery).toMatchObject({
    kind: 'wire',
    wire: { usage: { completion_tokens: 4, completion_tokens_details: { reasoning_tokens: 3 } } },
  });
});

describe('a delivered bridged result equals the synchronous rendering (task 9.1, D13)', () => {
  for (const provider of FIXTURES) {
    for (const clientProtocol of PROTOCOLS) {
      const label = `${provider.protocol}:${provider.name} -> ${clientProtocol} client`;
      const ir = (): NormalizedResponse =>
        getAdapter(provider.protocol).responseIn(wireOf(provider.protocol, provider.name));
      const client = getAdapter(clientProtocol);

      it(`${label}, buffered: the body is the synchronous body, and a redelivery is identical`, async () => {
        const first = await deliver(ir(), { protocol: clientProtocol, stream: false });
        const again = await deliver(ir(), { protocol: clientProtocol, stream: false });
        expect(first.kind).toBe('wire');
        expect(again.kind).toBe('wire');
        if (first.kind !== 'wire' || again.kind !== 'wire') return;
        expect(first.wire).toEqual(syncWire(client, ir()));
        // Byte-identical across deliveries: no clock, no counter, no fresh id.
        expect(JSON.stringify(again.wire)).toBe(JSON.stringify(first.wire));
      });

      for (const includeUsage of [false, true]) {
        it(`${label}, streaming (include_usage ${String(includeUsage)}): the frames are the synchronous frames`, async () => {
          const delivered = await deliver(ir(), {
            protocol: clientProtocol,
            stream: true,
            includeUsage,
          });
          expect(delivered.kind).toBe('frames');
          if (delivered.kind !== 'frames') return;
          const frames = await collect(delivered.frames);
          expect(frames).toEqual(await syncFrames(client, ir(), includeUsage));
          expect(frames.length).toBeGreaterThan(0);
        });
      }

      it(`${label}, streaming: the first frame is the result's own, and the stream carries its content`, async () => {
        const response = ir();
        const delivered = await deliver(response, { protocol: clientProtocol, stream: true });
        if (delivered.kind !== 'frames') throw new Error('expected frames');
        const frames = await collect(delivered.frames);
        // The very first byte is a frame of the delivered result (its id), never a preamble or a
        // placeholder event: nothing model-shaped is sent before it.
        expect(frames[0]).toContain(response.id);
        // And the frames read back, through the CLIENT protocol's own stream parser, as the same
        // content the buffered answer holds.
        const text: string[] = [];
        const tools: string[] = [];
        async function* chunks(): AsyncGenerator<string> {
          await Promise.resolve();
          for (const f of frames) yield f;
        }
        for await (const e of client.streamParse(chunks())) {
          if (e.type === 'text_delta') text.push(e.text);
          if (e.type === 'tool_use_start') tools.push(e.name);
        }
        expect(text.join('')).toBe(
          response.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join(''),
        );
        expect(tools).toEqual(
          response.content.flatMap((b) => (b.type === 'tool_use' ? [b.name] : [])),
        );
      });
    }
  }

  it('a stream built from a result is complete before any frame is handed out', async () => {
    // `replayBufferedStream` materialises every frame first: the generator is a replay of an
    // array, so a client that stops reading cannot leave a half-rendered answer, and a
    // serialization fault surfaces before the first byte rather than in the middle of a stream.
    const response = getAdapter('openai').responseIn(wireOf('openai', 'tools-multiturn'));
    const delivered = await deliver(response, { protocol: 'anthropic', stream: true });
    if (delivered.kind !== 'frames') throw new Error('expected frames');
    const first = await delivered.frames.next();
    expect(first.done).toBe(false);
    const rest = await collect(delivered.frames);
    expect([first.value as string, ...rest]).toEqual(
      await syncFrames(getAdapter('anthropic'), response, false),
    );
  });

  it("a stream's `created` is the job's submission time, never the clock", async () => {
    const response = getAdapter('anthropic').responseIn(wireOf('anthropic', 'plain'));
    const delivered = await deliver(response, { protocol: 'openai', stream: true });
    if (delivered.kind !== 'frames') throw new Error('expected frames');
    const frames = await collect(delivered.frames);
    const chunk = JSON.parse(frames[0]!.replace(/^data: /, '').trim()) as { created: number };
    expect(chunk.created).toBe(CREATED);
  });
});
