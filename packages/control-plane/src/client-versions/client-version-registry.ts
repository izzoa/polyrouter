import { CHATGPT_CATALOG_CLIENT_VERSION } from '@polyrouter/data-plane';
import {
  compareClientVersions,
  parseClientVersion,
  type ClientVersionPin,
} from '@polyrouter/shared';
import { CLAUDE_CODE_CLIENT_VERSION } from '../providers/client-identity';
import type { ClientVersionsConfig } from './client-versions.config';

interface ClientVersionDefinition {
  readonly bundled: string;
  readonly override: keyof Pick<
    ClientVersionsConfig,
    'CHATGPT_CATALOG_CLIENT_VERSION' | 'CLAUDE_CODE_CLIENT_VERSION'
  >;
  readonly url: string;
}

export const CLIENT_VERSION_REGISTRY = {
  codex: {
    bundled: CHATGPT_CATALOG_CLIENT_VERSION,
    override: 'CHATGPT_CATALOG_CLIENT_VERSION',
    url: 'https://registry.npmjs.org/@openai%2Fcodex/latest',
  },
  'claude-code': {
    bundled: CLAUDE_CODE_CLIENT_VERSION,
    override: 'CLAUDE_CODE_CLIENT_VERSION',
    url: 'https://registry.npmjs.org/@anthropic-ai%2Fclaude-code/latest',
  },
} as const satisfies Record<ClientVersionPin, ClientVersionDefinition>;

export const CLIENT_VERSION_FRESHNESS_MS = 24 * 60 * 60 * 1000;

export interface ResolvedClientVersion {
  readonly version: string;
  readonly at: number;
}

export function versionMeetsFloor(pin: ClientVersionPin, version: string): boolean {
  const parts = parseClientVersion(version);
  const floor = parseClientVersion(CLIENT_VERSION_REGISTRY[pin].bundled);
  return parts !== undefined && floor !== undefined && compareClientVersions(parts, floor) >= 0;
}

export function lastResolvedKey(pin: ClientVersionPin): string {
  return `client-version:${pin}:last-resolution`;
}

export function resolvedKey(pin: ClientVersionPin): string {
  return `client-version:${pin}:value`;
}
