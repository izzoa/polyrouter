// The PATCH allow-list is the key-safety boundary (add-model-listing-scope): validated here with
// the global pipe's own options.
import { ValidationPipe } from '@nestjs/common';
import { userPrincipal, type PersistencePort } from '@polyrouter/shared/server';
import { AgentsController } from './agents.controller';
import { PatchAgentDto } from './agents.dto';
import '../auth/auth.config';

const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
const validate = (body: object): Promise<unknown> =>
  pipe.transform(body, { type: 'body', metatype: PatchAgentDto }) as Promise<unknown>;

describe('PatchAgentDto', () => {
  it.each([
    { bridgeReady: true },
    { modelListing: 'tiers' },
    { modelListing: 'all' },
    { bridgeReady: false, modelListing: 'all' },
  ])('accepts %j', async (body) => {
    await expect(validate(body)).resolves.toMatchObject(body);
  });

  it.each([
    { modelListing: null },
    { modelListing: 'models' },
    { modelListing: 'TIERS' },
    { modelListing: 1 },
    { bridgeReady: null },
    { bridgeReady: 'yes' },
    { name: 'x' },
    { modelListing: 'tiers', name: 'x' },
  ])('rejects %j', async (body) => {
    await expect(validate(body)).rejects.toMatchObject({ status: 400 });
  });

  // `{}` passes the DTO (both fields optional); the controller refuses it.
  it('leaves an empty body to the controller, which refuses it', async () => {
    process.env['API_KEY_HMAC_SECRET'] = 'd'.repeat(64);
    process.env['MODE'] = 'selfhosted';
    const update = jest.fn();
    const controller = new AgentsController({ agents: { update } } as unknown as PersistencePort);
    await expect(
      controller.update(userPrincipal('u'), 'a', (await validate({})) as PatchAgentDto),
    ).rejects.toMatchObject({ status: 400 });
    expect(update).not.toHaveBeenCalled();
  });
});
