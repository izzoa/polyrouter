import { readFileSync } from 'node:fs';
import { join } from 'node:path';

describe('Docker Compose sticky routing settings', () => {
  it.each([
    'ROUTING_AUTO_STICKY',
    'ROUTING_AUTO_STICKY_TTL_SECONDS',
    'ROUTING_AUTO_STICKY_TIMEOUT_MS',
  ])('forwards %s when set and leaves it unset otherwise', (variable) => {
    const compose = readFileSync(join(__dirname, '../../../../../docker-compose.yml'), 'utf8');
    expect(compose).toMatch(new RegExp(`^      ${variable}:$`, 'm'));
  });
});
