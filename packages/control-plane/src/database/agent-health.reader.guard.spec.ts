// add-agent-health-alerts, owner decision on open question 8: the cross-owner read stays
// reachable from the sweep alone. A source guard, so a new caller is a deliberate act.
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const SRC = join(__dirname, '..');

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts') ? [path] : [];
  });
}

const filesMatching = (pattern: RegExp): string[] =>
  sources(SRC)
    .filter((path) => pattern.test(readFileSync(path, 'utf8')))
    .map((path) => relative(SRC, path).split(sep).join('/'))
    .sort();

describe('the agent-health reader’s callers', () => {
  it('only the silence scheduler names the cross-owner listing', () => {
    expect(filesMatching(/listSilentAgents/)).toEqual([
      'database/agent-health.reader.ts',
      'producers/agent-silence.scheduler.ts',
    ]);
  });

  it('only the module that builds it, the scheduler and the failure alert import it', () => {
    expect(filesMatching(/from '[^']*agent-health\.reader'/)).toEqual([
      'database/database.module.ts',
      'producers/agent-silence.scheduler.ts',
      // Through the `AgentLabelReader` type, which holds the owner-predicated `labelOf` alone.
      'producers/notification-producers.ts',
    ]);
  });
});
