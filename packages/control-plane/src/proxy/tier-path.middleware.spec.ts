import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Request, Response } from 'express';
import { configureApp } from '../app.setup';
import { tierPathMiddleware, tierPinOf } from './tier-path.middleware';

function run(url: string) {
  const req = { url, originalUrl: url } as Request;
  const sent: { status?: number; body?: unknown } = {};
  const res = {
    headersSent: false,
    setHeader: () => undefined,
    status(code: number) {
      sent.status = code;
      return this;
    },
    json(body: unknown) {
      sent.body = body;
      return this;
    },
  } as unknown as Response;
  const next = jest.fn();
  tierPathMiddleware(req, res, next);
  return { req, sent, next };
}

describe('tierPathMiddleware', () => {
  it.each([
    ['/tier/heavy/v1/chat/completions', '/v1/chat/completions', 'heavy'],
    ['/tier/heavy/v1/messages', '/v1/messages', 'heavy'],
    ['/tier/heavy/v1/responses', '/v1/responses', 'heavy'],
    ['/tier/heavy/v1/models', '/v1/models', 'heavy'],
    ['/tier/heavy/v1/models/', '/v1/models/', 'heavy'],
    ['/tier/heavy/v1/chat/completions/', '/v1/chat/completions/', 'heavy'],
    [
      '/tier/heavy/v1/models/openai:openai/gpt-6-astra',
      '/v1/models/openai:openai/gpt-6-astra',
      'heavy',
    ],
    ['/TIER/Heavy/V1/Chat/Completions', '/V1/Chat/Completions', 'Heavy'],
    ['/tier/a%20b/v1/messages', '/v1/messages', 'a%20b'],
    [
      '/tier/k/v1/chat/completions?beta=true&x=/tier/',
      '/v1/chat/completions?beta=true&x=/tier/',
      'k',
    ],
    ['http://router.local:8080/tier/k/v1/messages?a=1', '/v1/messages?a=1', 'k'],
  ])('rewrites %s', (url, rewritten, pin) => {
    const { req, sent, next } = run(url);
    expect(next).toHaveBeenCalledTimes(1);
    expect(sent).toEqual({});
    expect(req.url).toBe(rewritten);
    expect(req.originalUrl).toBe(rewritten);
    expect(tierPinOf(req)).toBe(pin);
  });

  it.each([
    '/tier/k/chat/completions',
    '/tier//v1/x',
    '/tier/a/b/v1/x',
    '/tierx/k/v1/x',
    '/tier/k/v10/messages',
    '/tier/k',
    '/api/tier/k/v1/messages',
    '/v1/chat/completions',
    '/v1/tier/k/v1/messages',
    'http://router.local/v1/chat/completions',
    '/v1/models?next=http://router.local/tier/k/v1/models',
  ])('leaves %s untouched', (url) => {
    const { req, sent, next } = run(url);
    expect(next).toHaveBeenCalledTimes(1);
    expect(sent).toEqual({});
    expect(req).toStrictEqual({ url, originalUrl: url });
  });

  const openai = {
    error: { message: 'invalid request', type: 'invalid_request_error', code: null },
  };
  const anthropic = {
    type: 'error',
    error: { type: 'invalid_request_error', message: 'invalid request' },
  };
  it.each([
    ['/tier/k/v1/batches', openai],
    ['/tier/k/v1/batches/abc', openai],
    ['/tier/k/v1/responses/resp_1', openai],
    ['/tier/k/v1', openai],
    ['/tier/k/v1/', openai],
    ['/tier/k/v1/embeddings?x=1', openai],
    // the envelope follows the path, as it does on `/v1`
    ['/tier/k/v1/x/messages', anthropic],
  ])('answers 404 for %s', (url, body) => {
    const { sent, next } = run(url);
    expect(next).not.toHaveBeenCalled();
    expect(sent.status).toBe(404);
    expect(sent.body).toEqual(body);
  });
});

describe('configureApp', () => {
  it('registers the tier path rewrite before any other middleware', async () => {
    const moduleRef = await Test.createTestingModule({}).compile();
    const app: INestApplication = moduleRef.createNestApplication<NestExpressApplication>();
    const use = jest.spyOn(app, 'use');
    configureApp(app as NestExpressApplication, { NODE_ENV: 'test' });
    expect(use.mock.calls[0]).toEqual([tierPathMiddleware]);
    await app.close();
  });
});
