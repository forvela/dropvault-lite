import Fastify from 'fastify';
import { randomUUID } from 'node:crypto';
import type { PaymentEvent } from './inventory.js';
import {
  uuidPattern,
  webhookSignature,
  type CheckoutLink,
  type CheckoutRequest,
} from './provider-contract.js';

type Outcome = PaymentEvent['outcome'];
type Checkout = {
  token: string;
  request: CheckoutRequest;
  paymentId: string;
  expiresAt: number;
  event?: PaymentEvent;
  delivery?: Promise<void>;
};

interface ProviderOptions {
  merchantKey: string;
  webhookSecret: string;
  storeOrigin: () => string;
}

export async function makeMockProvider(options: ProviderOptions) {
  const app = Fastify({ logger: false, bodyLimit: 256 });
  const sessions = new Map<string, Checkout>();
  const byReservation = new Map<string, Checkout>();
  app.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'buffer' },
    (_req, _body, done) => done(null, undefined),
  );
  app.addHook('onSend', async (_req, reply) => {
    reply.header('cache-control', 'no-store');
    reply.header('referrer-policy', 'no-referrer');
  });

  app.post<{ Body: CheckoutRequest }>(
    '/merchant/checkouts',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['reservationId', 'amountCents'],
          properties: {
            reservationId: { type: 'string', pattern: uuidPattern.source },
            amountCents: { type: 'integer', minimum: 0, maximum: 2_147_483_647 },
          },
        },
      },
    },
    async (req, reply) => {
      if (req.headers.authorization !== 'Bearer ' + options.merchantKey)
        return reply.code(401).send({ message: 'Merchant authorization required.' });
      const now = Date.now();
      for (const [token, session] of sessions) {
        if (session.expiresAt <= now) {
          sessions.delete(token);
          byReservation.delete(session.request.reservationId);
        }
      }
      const existing = byReservation.get(req.body.reservationId);
      if (existing) return reply.code(201).send({ token: existing.token });
      if (sessions.size >= 1000) return reply.code(503).send({ message: 'Mock provider busy.' });
      const session: Checkout = {
        token: randomUUID(),
        request: req.body,
        paymentId: randomUUID(),
        expiresAt: now + 2 * 3_600_000,
      };
      sessions.set(session.token, session);
      byReservation.set(req.body.reservationId, session);
      return reply.code(201).send({ token: session.token });
    },
  );

  const lookup = (token: string) => {
    const session = sessions.get(token);
    return session && session.expiresAt > Date.now() ? session : undefined;
  };
  app.get<{ Params: { token: string } }>('/checkout/:token', async (req, reply) => {
    const session = lookup(req.params.token);
    if (!session) return reply.code(404).send({ message: 'Checkout not found.' });
    const target = '/checkout/' + session.token;
    const amount = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(
      session.request.amountCents / 100,
    );
    return reply.type('text/html; charset=utf-8').send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Mock payment provider</title></head>
<body><main><h1>Mock payment provider</h1><p>Payment amount: <strong>${amount}</strong>. No money is charged.</p>
<form method="post" action="${target}/approve"><button>Simulate success</button></form>
<form method="post" action="${target}/decline"><button>Simulate failure</button></form>
</main></body></html>`);
  });

  async function deliver(event: PaymentEvent) {
    // The provider generates IDs and amount server-side, signs this exact byte sequence,
    // and does not rely on any client request to declare a payment in the store.
    const raw = JSON.stringify(event);
    const response = await fetch(options.storeOrigin() + '/api/payment-webhook', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-dropvault-signature': webhookSignature(options.webhookSecret, raw),
      },
      body: raw,
      signal: AbortSignal.timeout(6000),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error('Store rejected callback: ' + response.status);
  }

  for (const [path, outcome] of [
    ['approve', 'succeeded'],
    ['decline', 'failed'],
  ] as const satisfies readonly (readonly [string, Outcome])[]) {
    app.post<{ Params: { token: string } }>('/checkout/:token/' + path, async (req, reply) => {
      const session = lookup(req.params.token);
      if (!session) return reply.code(404).send({ message: 'Checkout not found.' });
      session.event ??= {
        ...session.request,
        paymentId: session.paymentId,
        eventId: randomUUID(),
        outcome,
      };
      session.delivery ??= deliver(session.event).catch((error: unknown) => {
        session.delivery = undefined; // Reuse the same event ID on a delivery retry.
        throw error;
      });
      try {
        await session.delivery;
      } catch {
        return reply
          .code(502)
          .send({ message: 'Callback could not be delivered. Retry this checkout.' });
      }
      return reply
        .code(303)
        .redirect(options.storeOrigin() + '/?checkout=' + session.request.reservationId);
    });
  }
  return app;
}

export async function createMockCheckout(
  origin: string,
  merchantKey: string,
  checkout: CheckoutRequest,
): Promise<CheckoutLink> {
  const response = await fetch(origin + '/merchant/checkouts', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + merchantKey, 'content-type': 'application/json' },
    body: JSON.stringify(checkout),
    signal: AbortSignal.timeout(6000),
  });
  const payload = (await response.json()) as { token?: string };
  if (!response.ok || !payload.token || !uuidPattern.test(payload.token))
    throw new Error('Mock provider checkout could not be created.');
  return { checkoutUrl: origin + '/checkout/' + payload.token };
}
