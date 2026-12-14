type ClientVersionParts = readonly [major: number, minor: number, patch: number];

// The final assertion excludes every trailing character, including line terminators.
const CLIENT_VERSION_PATTERN = /^(\d{1,4})\.(\d{1,4})\.(\d{1,4})(?![\s\S])/;

export function parseClientVersion(value: unknown): ClientVersionParts | undefined {
  if (typeof value !== 'string') return undefined;
  const parts = CLIENT_VERSION_PATTERN.exec(value);
  return parts ? [Number(parts[1]), Number(parts[2]), Number(parts[3])] : undefined;
}

export function isClientVersion(value: unknown): value is string {
  return parseClientVersion(value) !== undefined;
}

export function compareClientVersions(left: ClientVersionParts, right: ClientVersionParts): number {
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
}

export function encodeClientVersion(value: unknown): string | undefined {
  return isClientVersion(value) ? encodeURIComponent(value) : undefined;
}

export const CLIENT_VERSION_MODES = ['pinned', 'latest'] as const;
export type ClientVersionMode = (typeof CLIENT_VERSION_MODES)[number];

export const CLIENT_VERSION_PINS = ['codex', 'claude-code'] as const;
export type ClientVersionPin = (typeof CLIENT_VERSION_PINS)[number];

export interface EffectiveClientVersion {
  readonly version: string;
  readonly source: 'bundled' | 'override' | 'resolved';
  readonly lastResolvedAt: string | null;
}

export interface ClientVersionSettings {
  readonly mode: ClientVersionMode;
  readonly hardOff: boolean;
  readonly disabledReason: 'MODE=cloud' | 'CLIENT_VERSION_RESOLUTION_ENABLED=false' | null;
  readonly pins: Readonly<Record<ClientVersionPin, EffectiveClientVersion>>;
}
