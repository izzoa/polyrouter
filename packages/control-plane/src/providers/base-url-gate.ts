import { UnprocessableEntityException } from '@nestjs/common';
import { SsrfError, assertUrlSafe } from '@polyrouter/shared/server';
import type { ProviderKind } from '@polyrouter/data-plane';

const REJECTED = 'base_url failed SSRF validation';

function lookupReason(host: string, dnsCode: string | undefined): string {
  if (dnsCode === undefined) return `${host} has no address`;
  if (dnsCode === 'ENOTFOUND') return `${host} was not found in DNS (ENOTFOUND)`;
  if (dnsCode === 'EAI_AGAIN') {
    return `could not look up ${host} (EAI_AGAIN, temporary DNS failure)`;
  }
  return `could not look up ${host} (${dnsCode})`;
}

/** Why the guard refused `url`, or `null` when there is nothing more to say. Names the
 * host and an address only — never the path. */
function rejectionReason(url: URL, err: SsrfError): string | null {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  switch (err.code) {
    case 'unresolvable':
      return lookupReason(host, err.dnsCode);
    case 'blocked_ip':
      if (err.address === undefined) return null;
      return err.address === host
        ? `${host} is not a public address`
        : `${host} resolves to ${err.address}, which is not a public address`;
    case 'not_https':
      // Checked before the address rules, so this must not promise that https will pass.
      return 'plain http is only allowed for a local provider on a loopback address; any other address needs https and must be public';
    case 'bad_protocol':
      return 'only http and https URLs are supported';
    default:
      return null; // the redirect codes come from fetching, never from validation
  }
}

/** Self-host names why. Cloud stays generic: a reason would let a tenant tell an internal
 * name that does not exist from one that resolves privately. */
function rejectionMessage(mode: 'selfhosted' | 'cloud', url: URL, err: SsrfError): string {
  if (mode !== 'selfhosted') return REJECTED;
  const reason = rejectionReason(url, err);
  return reason === null ? REJECTED : `${REJECTED}: ${reason}`;
}

/**
 * Reject userinfo/query/fragment, SSRF-gate the address with the per-kind context, reject
 * `local` outside self-host, and return the normalized URL (`new URL(x).href`).
 *
 * The ONE implementation behind provider create/update/actions AND the key-preset connect
 * path (add-key-subscription-presets, design D7 step 4): a preset's pinned `base_url` goes
 * through the same gate as a user-supplied one, as defense in depth.
 */
export async function normalizeAndGateBaseUrl(
  mode: 'selfhosted' | 'cloud',
  kind: ProviderKind,
  baseUrl: string,
): Promise<string> {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new UnprocessableEntityException('invalid base_url');
  }
  if (url.username !== '' || url.password !== '') {
    throw new UnprocessableEntityException('base_url must not contain embedded credentials');
  }
  if (url.search !== '' || url.hash !== '') {
    throw new UnprocessableEntityException('base_url must not contain a query or fragment');
  }
  if (kind === 'local' && mode !== 'selfhosted') {
    throw new UnprocessableEntityException('local providers require MODE=selfhosted');
  }
  try {
    await assertUrlSafe(url.href, { context: { mode, providerKind: kind } });
  } catch (err) {
    if (err instanceof SsrfError) {
      throw new UnprocessableEntityException(rejectionMessage(mode, url, err));
    }
    throw err;
  }
  return url.href;
}
