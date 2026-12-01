/** The rejection message (explain-base-url-rejection), through the REAL guard: only the
 * DNS lookup is faked. `dns/promises` is the specifier the built shared package requires. */
import { lookup } from 'dns/promises';
import { UnprocessableEntityException } from '@nestjs/common';
import { normalizeAndGateBaseUrl } from './base-url-gate';

jest.mock('dns/promises', () => ({ lookup: jest.fn() }));
const dns = lookup as unknown as jest.Mock;

const GENERIC = 'base_url failed SSRF validation';

function answers(...addresses: string[]): void {
  dns.mockResolvedValue(addresses.map((address) => ({ address })));
}

function fails(code: string): void {
  dns.mockRejectedValue(Object.assign(new Error('getaddrinfo'), { code }));
}

async function refusal(url: string, mode: 'selfhosted' | 'cloud' = 'selfhosted'): Promise<string> {
  try {
    await normalizeAndGateBaseUrl(mode, 'custom', url);
  } catch (err) {
    expect(err).toBeInstanceOf(UnprocessableEntityException);
    return (err as UnprocessableEntityException).message;
  }
  throw new Error(`accepted: ${url}`);
}

describe('normalizeAndGateBaseUrl rejection message', () => {
  beforeEach(() => {
    dns.mockReset();
  });

  it.each([
    ['EAI_AGAIN', 'could not look up api.example.com (EAI_AGAIN, temporary DNS failure)'],
    ['ENOTFOUND', 'api.example.com was not found in DNS (ENOTFOUND)'],
    ['ESERVFAIL', 'could not look up api.example.com (ESERVFAIL)'],
  ])('names a lookup that failed with %s', async (code, reason) => {
    fails(code);
    await expect(refusal('https://api.example.com/v1')).resolves.toBe(`${GENERIC}: ${reason}`);
  });

  it('names a lookup that answered with nothing', async () => {
    answers();
    await expect(refusal('https://api.example.com/v1')).resolves.toBe(
      `${GENERIC}: api.example.com has no address`,
    );
  });

  it('names the non-public address among a host’s answers, and never the path', async () => {
    answers('93.184.216.34', '198.18.0.7');
    await expect(refusal('https://api.example.com/secret-path')).resolves.toBe(
      `${GENERIC}: api.example.com resolves to 198.18.0.7, which is not a public address`,
    );
  });

  it.each([
    ['https://10.0.0.1/v1', '10.0.0.1'],
    ['https://[fd00::1]/v1', 'fd00::1'],
  ])('names a literal non-public address (%s)', async (url, host) => {
    await expect(refusal(url)).resolves.toBe(`${GENERIC}: ${host} is not a public address`);
  });

  // The guard checks http before the address, so one sentence has to be true for both.
  it.each(['http://93.184.216.34/v1', 'http://192.168.1.50:11434/v1'])(
    'names disallowed plain http without promising https will pass (%s)',
    async (url) => {
      await expect(refusal(url)).resolves.toBe(
        `${GENERIC}: plain http is only allowed for a local provider on a loopback address; any other address needs https and must be public`,
      );
    },
  );

  it('names an unsupported scheme', async () => {
    await expect(refusal('ftp://93.184.216.34/v1')).resolves.toBe(
      `${GENERIC}: only http and https URLs are supported`,
    );
  });

  it('says the same generic thing in cloud mode for every rejection', async () => {
    fails('ENOTFOUND');
    await expect(refusal('https://internal.example/v1', 'cloud')).resolves.toBe(GENERIC);
    answers('10.0.0.5');
    await expect(refusal('https://internal.example/v1', 'cloud')).resolves.toBe(GENERIC);
    await expect(refusal('http://93.184.216.34/v1', 'cloud')).resolves.toBe(GENERIC);
  });

  it('still accepts a public host, returning the normalized URL', async () => {
    answers('93.184.216.34');
    await expect(
      normalizeAndGateBaseUrl('selfhosted', 'custom', 'https://API.example.com/v1'),
    ).resolves.toBe('https://api.example.com/v1');
  });
});
