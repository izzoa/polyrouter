/** Read LiteLLM pricing through the shared, bounded JSON transport. */
import { fetchGuardedJson, readCappedResponse } from '@polyrouter/shared/server';

export interface LiteLlmFetchOptions {
  readonly mode: 'selfhosted' | 'cloud';
  readonly timeoutMs: number;
  readonly maxBytes: number;
  /** Injected in tests to drive connect-time (rebinding) refusal. */
  readonly resolve?: (hostname: string) => Promise<string[]>;
}

export function readCapped(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<string> {
  return readCappedResponse(body, maxBytes, 'pricing refresh');
}

export function fetchLiteLlmCatalog(url: string, opts: LiteLlmFetchOptions): Promise<unknown> {
  return fetchGuardedJson(url, { ...opts, label: 'pricing refresh' });
}
