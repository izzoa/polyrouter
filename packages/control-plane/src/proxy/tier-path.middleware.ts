import { NotFoundException } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { asProxyError, protocolForPath, writeProxyError } from './proxy-errors';

/** `/tier/<key>/v1…`: the literals match case-insensitively, as `isV1Path` matches `/v1`;
 * the key is taken verbatim (no percent-decoding, no case folding). */
const PREFIX = /^\/tier\/([^/?#]+)(?=\/v1(?:[/?]|$))/i;

/** The only paths served under a prefix, anchored as Express's non-strict, case-insensitive
 * routing matches their `/v1` forms. A model id may span several segments. */
const SERVED = /^\/v1\/(?:chat\/completions|messages|responses|models(?:\/.*)?)\/?$/i;

/** The `scheme://authority` of an absolute-form request target, which Express routes by
 * pathname like the origin form. */
const ORIGIN = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i;

type TierPinned = Request & { tierPin?: string };

/** The tier the request's base URL pinned. Only {@link tierPathMiddleware} sets it, so no
 * header a client sends can stand in for it. */
export function tierPinOf(req: Request): string | undefined {
  return (req as TierPinned).tierPin;
}

/**
 * A tier path prefix pins a tier for the whole connection (add-tier-path-prefix). It rewrites
 * `/tier/<key>/v1/…` to `/v1/…` and carries `<key>` as a request attachment, so every `/v1`
 * rule (body limit, error envelope, guard, drain gate) applies without a second route. It
 * MUST be registered before body parsing, and ahead of the root span that reads
 * `originalUrl` (which Express does not update when `url` changes). Anything else under a
 * prefix is answered 404 here rather than served with the pin silently dropped. Every other
 * URL passes through untouched.
 */
export function tierPathMiddleware(req: Request, res: Response, next: NextFunction): void {
  const target = req.url.replace(ORIGIN, '');
  const match = PREFIX.exec(target);
  if (match === null) {
    next();
    return;
  }
  const url = target.slice(match[0].length);
  const path = url.split('?')[0] ?? '';
  if (!SERVED.test(path)) {
    writeProxyError(res, asProxyError(new NotFoundException()), protocolForPath(path));
    return;
  }
  req.url = url;
  req.originalUrl = url;
  (req as TierPinned).tierPin = match[1]!;
  next();
}
