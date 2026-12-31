import { constants, openSync, closeSync, fstatSync, readFileSync } from 'node:fs';
import Fastify, { type FastifyInstance } from 'fastify';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { AppEnv } from '../config/env.js';
import type { Database } from '../db/pool.js';
import { DomainError } from '../domain/errors.js';
import type { ServiceCredential } from '../private-api.js';
import { createAlipayProvider, parseAlipayForm, type PaymentMode } from './alipay.js';
import type { PurchaseApproval } from './restricted-purchase.js';
import { AlipayOrders } from './orders.js';

function privateText(path: string, maxBytes: number): string {
  if (!path.startsWith('/')) throw new Error('Alipay files require absolute private paths');
  const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stats = fstatSync(file);
    if (!stats.isFile() || stats.mode & 0o077 || !stats.size || stats.size > maxBytes) {
      throw new Error('Unsafe Alipay configuration or key file');
    }
    return readFileSync(file, 'utf8');
  } finally { closeSync(file); }
}

type Config = {
  mode: PaymentMode; appId: string; sellerId: string; notifyUrl: string; returnUrl: string;
  privateKeyPath: string; publicKeyPath: string; checkoutTitle: string; callbackPort: number; subjects: string[];
  termsRevision: string; approval?: PurchaseApproval;
};
const keys = ['mode', 'appId', 'sellerId', 'notifyUrl', 'returnUrl', 'privateKeyPath', 'publicKeyPath',
  'checkoutTitle', 'callbackPort', 'subjects', 'termsRevision'];

export function configuredAlipay(db: Database, env: AppEnv, variables = process.env) {
  const sandbox = variables.CREDITS_ALIPAY_SANDBOX_CONFIG;
  const production = variables.CREDITS_ALIPAY_PRODUCTION_CONFIG;
  if (!sandbox && !production) return undefined;
  const disposable = /(?:^|_)(?:tests?|sandbox)(?:_|$)/.test(env.mysql.database);
  if (env.host !== '127.0.0.1' || (sandbox && production) || Boolean(sandbox) !== disposable ||
      (production && (env.nodeEnv !== 'production' || variables.CREDITS_ALIPAY_APPROVED_RESTRICTED_LIVE !== 'yes'))) {
    throw new Error('Alipay checkout environment is not approved or isolated');
  }
  const raw: unknown = JSON.parse(privateText(sandbox ?? production!, 16384));
  if (!raw || typeof raw !== 'object') throw new Error('Invalid Alipay checkout configuration');
  const config = raw as Config;
  const mode: PaymentMode = sandbox ? 'sandbox' : 'production';
  const required = production ? [...keys, 'approval'] : keys;
  if (Object.keys(config).length !== required.length ||
      !required.every(key => Object.hasOwn(config, key)) || config.mode !== mode ||
      ![config.appId, config.sellerId, config.notifyUrl, config.returnUrl, config.privateKeyPath,
        config.publicKeyPath, config.termsRevision].every(value => typeof value === 'string') ||
      !Number.isInteger(config.callbackPort) || config.callbackPort < 1024 || config.callbackPort > 65535 ||
      config.callbackPort === env.port || typeof config.checkoutTitle !== 'string' ||
      config.checkoutTitle.length < 2 || config.checkoutTitle.length > 60 || !Array.isArray(config.subjects)) {
    throw new Error('Invalid Alipay checkout configuration');
  }
  const notify = new URL(config.notifyUrl), back = new URL(config.returnUrl);
  const path = mode === 'sandbox' ? /^\/alipay-sandbox\/[a-f0-9]{32}$/ : /^\/alipay\/notify\/[a-f0-9]{32}$/;
  if ([notify, back].some(url => url.protocol !== 'https:' || url.username || url.password || url.hash || url.port) ||
      !path.test(notify.pathname) || notify.search || notify.origin !== back.origin ||
      config.privateKeyPath === config.publicKeyPath) {
    throw new Error('Invalid Alipay callback or return URL');
  }
  const provider = createAlipayProvider({
    ...config, mode, privateKey: privateText(config.privateKeyPath, 16384),
    alipayPublicKey: privateText(config.publicKeyPath, 16384),
  });
  return { orders: new AlipayOrders(db, provider, config.subjects, config.termsRevision, Date.now, config.approval), callbackPath: notify.pathname, port: config.callbackPort };
}

const digest = (text: string) => createHash('sha256').update(text).digest();
const errors: Record<string, number> = { bad_request: 400, forbidden: 403, not_found: 404, conflict: 409 };

export function registerAlipayOrderRoute(app: FastifyInstance, orders: AlipayOrders, credentials: ServiceCredential[]) {
  app.post<{ Body: { subject: string; kind: 'single' | 'bundle'; quoteId: string; termsRevision: string } }>('/v1/checkout/orders', {
    schema: {
      body: {
        type: 'object', additionalProperties: false, required: ['subject', 'kind', 'quoteId', 'termsRevision'],
        properties: { subject: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,191}$' },
          kind: { enum: ['single', 'bundle'] }, quoteId: { type: 'string', pattern: '^[a-f0-9-]{36}$' },
          termsRevision: { type: 'string', pattern: '^[A-Za-z0-9._-]{1,64}$' } },
      },
    },
  }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const token = request.headers.authorization;
    const caller = typeof token === 'string' && /^Bearer [A-Za-z0-9_-]{43,128}$/.test(token)
      ? credentials.find(credential => timingSafeEqual(digest(credential.token), digest(token.slice(7)))) : undefined;
    if (!caller) return reply.code(401).send({ error: 'unauthorized' });
    const { subject, kind, quoteId, termsRevision } = request.body;
    if (caller.identityMode !== 'company' || !caller.permissions.includes('checkout') ||
        !caller.permissions.includes(kind === 'bundle' ? 'bundles' : 'commercial')) {
      return reply.code(403).send({ error: 'forbidden' });
    }
    if (kind === 'bundle' && caller.application !== 'simulation') return reply.code(403).send({ error: 'forbidden' });
    try { return await orders.open({ issuer: caller.issuer, application: caller.application, subject }, kind, quoteId, termsRevision); }
    catch (error) {
      if (error instanceof DomainError) return reply.code(errors[error.code] ?? 400).send({ error: error.code });
      return reply.code(503).send({ error: 'checkout_unavailable' });
    }
  });
}

export function buildAlipayCallback(orders: AlipayOrders, path: string) {
  const app = Fastify({ logger: false, bodyLimit: 8192, requestTimeout: 10_000 });
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_request, body, done) => done(null, body));
  let active = 0;
  app.post<{ Body: string }>(path, async (request, reply) => {
    reply.type('text/plain').header('Cache-Control', 'no-store');
    if (!/^application\/x-www-form-urlencoded(?:\s*;|$)/i.test(request.headers['content-type'] ?? '') ||
        typeof request.body !== 'string') return reply.code(415).send('failure');
    if (active >= 8) return reply.code(503).send('failure');
    active++;
    try {
      await orders.notify(parseAlipayForm(request.body));
      return reply.send('success');
    } catch (error) {
      return reply.code(error instanceof DomainError ? errors[error.code] ?? 400 : 503).send('failure');
    } finally { active--; }
  });
  return app;
}
