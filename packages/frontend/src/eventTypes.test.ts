/**
 * The dashboard's event list against the server's (add-bridge-cache-policy task 11.1). The
 * server's list lives in a server-only module the frontend cannot import, so it is read as
 * text: a name added there without a subscription and a label here fails.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { EVENT_LABELS } from './components/Modals';
import { EVENT_TYPES } from './data/api';

const SRC = dirname(fileURLToPath(import.meta.url));

function serverEventTypes(): string[] {
  const source = readFileSync(
    join(SRC, '../../control-plane/src/notifications/notification.types.ts'),
    'utf8',
  );
  const list = /export const EVENT_TYPES[^=]*=\s*\[([^\]]*)\]/.exec(source)?.[1];
  if (list === undefined) throw new Error('the server EVENT_TYPES array was not found');
  return [...list.matchAll(/'([^']+)'/g)].map((m) => m[1]!);
}

describe('the dashboard event list mirrors the server', () => {
  it('lists exactly the server’s event types', () => {
    const server = serverEventTypes();
    expect(server).toContain('bridge_cache_below_breakeven');
    expect([...EVENT_TYPES]).toEqual(server);
  });

  it('gives every server event type a channel label', () => {
    const labels: Readonly<Record<string, string | undefined>> = EVENT_LABELS;
    for (const type of serverEventTypes()) {
      expect(labels[type]?.trim(), `label for ${type}`).toBeTruthy();
    }
  });
});
