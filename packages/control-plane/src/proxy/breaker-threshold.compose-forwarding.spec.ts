import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** A value set in `.env` reaches the container only if compose forwards it. */
describe('docker-compose forwards the breaker threshold env key', () => {
  it('app.environment carries PROXY_BREAKER_THRESHOLD', () => {
    const compose = readFileSync(join(__dirname, '../../../../docker-compose.yml'), 'utf8');
    expect(compose).toMatch(/^ {6}PROXY_BREAKER_THRESHOLD:$/m);
  });
});
