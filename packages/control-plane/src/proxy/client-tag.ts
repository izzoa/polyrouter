/**
 * The client tag (add-request-id-echo-and-tag): a short label a client puts on a request with
 * `x-polyrouter-tag`, recorded on its row. A value is taken whole or not at all, never trimmed,
 * truncated or re-cased, so one job's rows never split across two spellings. A repeated header
 * reaches Node joined with `, `, and both characters are outside the grammar.
 */
export const CLIENT_TAG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/;

export function parseClientTag(raw: string | string[] | undefined): string | null {
  return typeof raw === 'string' && CLIENT_TAG_PATTERN.test(raw) ? raw : null;
}
