import { readFileSync } from 'node:fs';
import { join } from 'node:path';

describe('Docker Compose client version settings', () => {
  it.each([
    'CHATGPT_CATALOG_CLIENT_VERSION',
    'CLAUDE_CODE_CLIENT_VERSION',
    'CLIENT_VERSION_RESOLUTION_ENABLED',
  ])('forwards %s when set and leaves it unset otherwise', (variable) => {
    const compose = readFileSync(join(__dirname, '../../../../docker-compose.yml'), 'utf8');
    expect(compose).toMatch(new RegExp(`^      ${variable}:$`, 'm'));
  });
});
