import Fastify from 'fastify';
import statics from '@fastify/static';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { Pool } from 'pg';
import { checkPassword } from './db.js';
import { createLoginRateLimit } from './login-rate-limit.js';
import {
  DomainError,
  missing,
  offers,
  payment,
  reservation,
  reserve,
  type Clock,
} from './inventory.js';

import {
  parseProviderEvent,
  uuidPattern,
  validWebhookSignature,
  webhookSignature,
  type CheckoutLink,
  type CheckoutRequest,
} from './provider-contract.js';

const uuid = (value: string) => {
  if (!uuidPattern.test(value)) throw missing();
  return value;
};
const mac = (secret: string, value: string) =>
  createHmac('sha256', secret).update(value).digest('hex');
const validMac = (actual: unknown, expected: string) =>
  typeof actual === 'string' &&
  /^[a-f0-9]{64}$/.test(actual) &&
  timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex'));

export function sessionCookie(playerId: string, secret: string, now: Date) {
  const expiry = now.getTime() + 8 * 3_600_000;
  const value = playerId + '.' + expiry;
  return 'dv_session=' + value + '.' + mac(secret, value);
}

interface AppOptions {
  pool: Pool;
  sessionSecret: string;
  webhookSecret: string;
  holdMs: number;
  clock?: Clock;
  assets?: string;
  createCheckout?: (checkout: CheckoutRequest) => Promise<CheckoutLink>;
}
const idSchema = { type: 'string', pattern: uuidPattern.source };
const simple = (properties: object, required: string[]) => ({
  type: 'object',
  additionalProperties: false,
  properties,
  required,
});
const flags = '; HttpOnly; SameSite=Strict; Path=/';

export async function makeApp(opts: AppOptions) {
  const { pool, sessionSecret, webhookSecret } = opts;
  const clock = opts.clock ?? (() => new Date());
  const loginRateLimit = createLoginRateLimit();
  const app = Fastify({
    logger: false,
    bodyLimit: 16_384,
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false } },
  });
  if (opts.assets) await app.register(statics, { root: opts.assets });

  const identity = (cookie?: string) => {
    const value = cookie
      ?.split(';')
      .map((x) => x.trim())
      .find((x) => x.startsWith('dv_session='))
      ?.slice(11);
    const [id, expiry, signature, trailing] = value?.split('.') ?? [];
    if (
      !id ||
      !uuidPattern.test(id) ||
      trailing !== undefined ||
      !/^\d{13}$/.test(expiry ?? '') ||
      Number(expiry) <= clock().getTime() ||
      !validMac(signature, mac(sessionSecret, id + '.' + expiry))
    )
      return null;
    return id;
  };

  const requirePlayer = (cookie?: string) => {
    const id = identity(cookie);
    if (!id) throw new DomainError(401, 'LOGIN_REQUIRED', 'Sign in to continue.');
    return id;
  };

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof DomainError)
      return reply.code(err.status).send({ code: err.code, message: err.message });
    if (
      err &&
      typeof err === 'object' &&
      'statusCode' in err &&
      typeof err.statusCode === 'number' &&
      err.statusCode < 500
    ) {
      return reply
        .code(err.statusCode)
        .send({ code: 'BAD_REQUEST', message: 'Check the request and try again.' });
    }
    req.log.error(err);
    return reply.code(500).send({ code: 'INTERNAL_ERROR', message: 'Something went wrong.' });
  });

  app.get('/api/health', async () => {
    await pool.query('SELECT 1');
    return { ok: true };
  });

  app.get('/api/session', async (req) => {
    const id = identity(req.headers.cookie);
    if (!id) return { player: null };
    const { rows } = await pool.query('SELECT id,email FROM players WHERE id=$1', [id]);
    return { player: rows[0] ?? null };
  });
  app.post<{ Body: { email: string; password: string } }>(
    '/api/login',
    {
      schema: {
        body: simple(
          {
            email: { type: 'string', minLength: 1, maxLength: 120 },
            password: { type: 'string', minLength: 1, maxLength: 128 },
          },
          ['email', 'password'],
        ),
      },
    },
    async (req, reply) => {
      const email = req.body.email.trim().toLowerCase();
      const retryAfter = loginRateLimit(req.ip, email, clock().getTime());
      if (retryAfter !== null) {
        reply.header('retry-after', String(retryAfter));
        throw new DomainError(
          429,
          'LOGIN_RATE_LIMITED',
          'Too many login attempts. Try again shortly.',
        );
      }
      const {
        rows: [player],
      } = await pool.query<{ id: string; email: string; password_hash: string }>(
        'SELECT id,email,password_hash FROM players WHERE email=$1',
        [email],
      );
      if (!player || !(await checkPassword(req.body.password, player.password_hash)))
        throw new DomainError(401, 'BAD_LOGIN', 'Incorrect email or password.');
      reply.header(
        'set-cookie',
        sessionCookie(player.id, sessionSecret, clock()) + flags + '; Max-Age=28800',
      );
      return { player: { id: player.id, email: player.email } };
    },
  );

  app.post('/api/logout', async (_req, reply) => {
    reply.header('set-cookie', 'dv_session=' + flags + '; Max-Age=0');
    return { ok: true };
  });

  app.get('/api/offers', async () => {
    const serverNow = clock();
    return { serverNow, offers: await offers(pool, serverNow) };
  });
  app.post<{ Body: { offerId: string; quantity: number } }>(
    '/api/reservations',
    {
      schema: {
        body: simple({ offerId: idSchema, quantity: { type: 'integer', minimum: 1, maximum: 3 } }, [
          'offerId',
          'quantity',
        ]),
      },
    },
    async (req, reply) => {
      const held = await reserve(
        pool,
        requirePlayer(req.headers.cookie),
        req.body.offerId,
        req.body.quantity,
        opts.holdMs,
        clock,
      );
      return reply.code(201).send(held);
    },
  );
  app.get<{ Params: { id: string } }>('/api/reservations/:id', async (req) =>
    reservation(pool, uuid(req.params.id), requirePlayer(req.headers.cookie), clock),
  );

  app.post<{ Body: { reservationId: string } }>(
    '/api/checkouts',
    { schema: { body: simple({ reservationId: idSchema }, ['reservationId']) } },
    async (req, reply) => {
      const hold = await reservation(
        pool,
        req.body.reservationId,
        requirePlayer(req.headers.cookie),
        clock,
      );
      if (hold.state !== 'pending')
        throw new DomainError(409, 'HOLD_UNAVAILABLE', 'This reservation is no longer available.');
      if (!opts.createCheckout)
        throw new DomainError(503, 'PROVIDER_UNAVAILABLE', 'Mock payment is not available.');
      const checkout = await opts.createCheckout({
        reservationId: req.body.reservationId,
        amountCents: hold.unitPriceCents * hold.quantity,
      });
      return reply.code(201).send(checkout);
    },
  );

  // Scope the byte-preserving parser to one route; the rest of the app still uses Fastify JSON.
  await app.register(async (webhooks) => {
    webhooks.removeContentTypeParser('application/json');
    webhooks.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) =>
      done(null, body),
    );
    webhooks.post<{ Body: Buffer }>('/api/payment-webhook', async (req) => {
      const raw = req.body;
      if (
        !Buffer.isBuffer(raw) ||
        !validWebhookSignature(
          req.headers['x-dropvault-signature'],
          webhookSignature(webhookSecret, raw),
        )
      ) {
        throw new DomainError(401, 'INVALID_SIGNATURE', 'Invalid mock provider signature.');
      }
      const event = parseProviderEvent(raw);
      if (!event) throw new DomainError(400, 'INVALID_EVENT', 'Invalid payment event.');
      return payment(pool, event, createHash('sha256').update(raw).digest('hex'), clock);
    });
  });

  app.get('/api/purchases', async (req) => {
    const playerId = requirePlayer(req.headers.cookie);
    const { rows } = await pool.query(
      `
      SELECT o.name AS offer,r.quantity,p.confirmed_at AS time,p.status,
        p.id,r.unit_price_cents AS "unitPriceCents",
        COALESCE(pay.amount_cents, r.unit_price_cents * r.quantity)::int AS "amountCents"
      FROM orders p JOIN reservations r ON r.id=p.reservation_id JOIN offers o ON o.id=r.offer_id
      LEFT JOIN payments pay ON pay.provider_payment_id=p.payment_id
      WHERE r.player_id=$1 ORDER BY p.confirmed_at DESC,p.id`,
      [playerId],
    );
    return { purchases: rows };
  });
  return app;
}
