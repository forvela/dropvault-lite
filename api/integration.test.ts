import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Pool } from 'pg';
import { closePool, connect, demoTestPlayers, migrate, seed } from './db.js';
import { makeApp, sessionCookie } from './app.js';
import { createMockCheckout, makeMockProvider } from './mock-provider.js';
import { webhookSignature } from './provider-contract.js';
import type { PaymentEvent } from './inventory.js';
import { temporaryPostgres } from './local-postgres.js';

const start = Date.UTC(2026, 11, 9, 12);
const holdMs = 5 * 60_000;
const sessionSecret = 'isolated-test-session-key';
const webhookSecret = 'isolated-test-webhook-key';
const merchantKey = 'isolated-test-merchant-key';
let time = start,
  hostname = '',
  providerOrigin = '';
const clock = () => new Date(time);
let db: Pool;
let pg: Awaited<ReturnType<typeof temporaryPostgres>>;
let app: Awaited<ReturnType<typeof makeApp>>;
let provider: Awaited<ReturnType<typeof makeMockProvider>>;

before(
  async () => {
    pg = await temporaryPostgres();
    db = connect(pg.url);
    await migrate(db);
    await seed(db, clock());
    app = await makeApp({
      pool: db,
      sessionSecret,
      webhookSecret,
      holdMs,
      clock,
      createCheckout: (checkout) => createMockCheckout(providerOrigin, merchantKey, checkout),
    });
    provider = await makeMockProvider({ merchantKey, webhookSecret, storeOrigin: () => hostname });
    providerOrigin = await provider.listen({ host: '127.0.0.1', port: 0 });
    hostname = await app.listen({ host: '127.0.0.1', port: 0 });
    const engine = await db.query('SELECT version()');
    assert.match(engine.rows[0].version, /PostgreSQL 17/);
  },
  { timeout: 30_000 },
);
after(async () => {
  try {
    await Promise.all([app?.close(), provider?.close()]);
  } finally {
    try {
      if (db) await closePool(db);
    } finally {
      await pg?.stop();
    }
  }
});

async function json(
  path: string,
  opts: { body?: object | string; player?: string; cookie?: string; signature?: string } = {},
) {
  const headers: Record<string, string> = {};
  if (opts.body) headers['content-type'] = 'application/json';
  if (opts.player) headers.cookie = sessionCookie(opts.player, sessionSecret, clock());
  if (opts.cookie) headers.cookie = opts.cookie;
  if (opts.signature) headers['x-dropvault-signature'] = opts.signature;
  const response = await fetch(hostname + path, {
    method: opts.body ? 'POST' : 'GET',
    headers,
    body:
      typeof opts.body === 'string' ? opts.body : opts.body ? JSON.stringify(opts.body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  return {
    status: response.status,
    data: await response.json(),
    cookie: response.headers.get('set-cookie'),
  };
}
const reserve = (player: string, offerId: string, quantity = 1) =>
  json('/api/reservations', { player, body: { offerId, quantity } });
const paymentEvent = (
  reservationId: string,
  amountCents: number,
  outcome: PaymentEvent['outcome'] = 'succeeded',
): PaymentEvent => ({
  eventId: randomUUID(),
  paymentId: randomUUID(),
  reservationId,
  amountCents,
  outcome,
});
const sendEvent = (event: PaymentEvent, pretty = false) => {
  const body = JSON.stringify(event, null, pretty ? 2 : undefined);
  return json('/api/payment-webhook', { body, signature: webhookSignature(webhookSecret, body) });
};
const makeCheckout = (player: string, reservationId: string) =>
  json('/api/checkouts', { player, body: { reservationId } });
const decide = (url: string, decision: 'approve' | 'decline') =>
  fetch(url + '/' + decision, {
    method: 'POST',
    body: new URLSearchParams(),
    redirect: 'manual',
    signal: AbortSignal.timeout(6000),
  });
async function offer(stock: number, opensAt = clock()) {
  const id = randomUUID();
  await db.query(
    "INSERT INTO offers (id,name,game,category,price_cents,opens_at,stock) VALUES ($1,'Test drop','Tests','Bundle',150,$2,$3)",
    [id, opensAt, stock],
  );
  return id;
}
async function available(id: string) {
  const { status, data } = await json('/api/offers');
  assert.equal(status, 200);
  return data.offers.find((item: { id: string }) => item.id === id).available as number;
}

test('200 distinct concurrent HTTP clients reserve exactly 20 units; 180 conflict', async () => {
  const id = await offer(20);
  const players = await demoTestPlayers(db, 200);
  const replies = await Promise.all(players.map((player) => reserve(player, id)));
  assert.equal(replies.filter((result) => result.status === 201).length, 20);
  assert.equal(
    replies.filter((result) => result.status === 409 && result.data.code === 'INSUFFICIENT_STOCK')
      .length,
    180,
  );
  const {
    rows: [inventory],
  } = await db.query(
    'SELECT count(*)::int AS holds,sum(quantity)::int AS units FROM reservations WHERE offer_id=$1',
    [id],
  );
  assert.deepEqual(inventory, { holds: 20, units: 20 });
  assert.equal(await available(id), 0);
  const confirmed = await Promise.all(
    replies.filter((x) => x.status === 201).map((x) => sendEvent(paymentEvent(x.data.id, 150))),
  );
  assert.ok(confirmed.every((x) => x.data.status === 'completed'));
  const {
    rows: [final],
  } = await db.query(
    `SELECT count(*)::int AS orders,sum(r.quantity)::int AS units
    FROM reservations r JOIN orders p ON p.reservation_id=r.id WHERE r.offer_id=$1`,
    [id],
  );
  assert.deepEqual(final, { orders: 20, units: 20 });
  assert.equal(await available(id), 0);
});

test('late success records a refund without taking stock; repeated events and payments are idempotent', async () => {
  const id = await offer(2);
  const [a, b] = await demoTestPlayers(db, 2);
  const first = await reserve(a, id, 2);
  assert.equal(first.status, 201);
  assert.equal(await available(id), 0);
  time += holdMs - 1;
  assert.equal(await available(id), 0);
  time += 1;
  assert.equal(await available(id), 2);
  assert.equal(
    (await json('/api/reservations/' + first.data.id, { player: a })).data.state,
    'expired',
  );
  const second = await reserve(b, id, 2);
  assert.equal(second.status, 201);
  const late = paymentEvent(first.data.id, 300);
  const completed = paymentEvent(second.data.id, 300);
  assert.equal((await sendEvent(late)).data.status, 'refund_pending');
  const replay = await Promise.all([sendEvent(completed), sendEvent(completed)]);
  assert.deepEqual(
    replay.map((x) => [x.status, x.data.status]),
    [
      [200, 'completed'],
      [200, 'completed'],
    ],
  );
  assert.equal(replay.filter((x) => x.data.replay === true).length, 1);
  assert.equal((await sendEvent({ ...completed, eventId: randomUUID() })).data.status, 'completed');
  assert.equal((await sendEvent(late)).data.replay, true);
  assert.equal(await available(id), 0);
  assert.equal(
    (await json('/api/reservations/' + first.data.id, { player: a })).data.state,
    'refund_pending',
  );
  const [refund] = (await json('/api/purchases', { player: a })).data.purchases;
  assert.equal(refund.status, 'refund_pending');
  assert.equal(refund.amountCents, 300);
  const [fulfilled] = (await json('/api/purchases', { player: b })).data.purchases;
  assert.equal(fulfilled.status, 'confirmed');
  assert.equal(fulfilled.quantity, 2);
  const ledger = await db.query(
    `SELECT p.provider_payment_id,p.amount_cents,p.status,o.status AS order_status,o.refund_reason
       FROM payments p JOIN orders o ON o.payment_id=p.provider_payment_id
       WHERE p.reservation_id=ANY($1::uuid[]) ORDER BY p.status`,
    [[first.data.id, second.data.id]],
  );
  assert.deepEqual(ledger.rows, [
    {
      provider_payment_id: late.paymentId,
      amount_cents: 300,
      status: 'refund_pending',
      order_status: 'refund_pending',
      refund_reason: 'hold_expired',
    },
    {
      provider_payment_id: completed.paymentId,
      amount_cents: 300,
      status: 'succeeded',
      order_status: 'confirmed',
      refund_reason: null,
    },
  ]);
});

test('opening boundary, all-or-nothing quantity, checkout ownership, and callback trust', async () => {
  const id = await offer(2, new Date(time + 1000));
  const { data: initial } = await json('/api/offers');
  assert.ok(initial.offers.length >= 40);
  assert.ok(initial.offers.some((item: { name: string }) => item.name === 'First Light Bundle'));
  const [a, b] = await demoTestPlayers(db, 2);
  assert.equal((await reserve(a, id)).data.code, 'NOT_OPEN');
  time += 1000;
  assert.equal((await reserve(a, id, 3)).status, 409);
  assert.equal(await available(id), 2);
  const own = await reserve(a, id, 2);
  assert.equal(own.status, 201);
  const body = paymentEvent(own.data.id, 300);
  assert.equal((await json('/api/payment-webhook', { body, signature: 'false' })).status, 401);
  assert.equal((await makeCheckout(b, own.data.id)).status, 404);
  assert.equal((await json('/api/reservations/' + own.data.id, { player: b })).status, 404);
  assert.equal((await json('/api/purchases', { player: a })).data.purchases.length, 0);
  const checkout = await makeCheckout(a, own.data.id);
  assert.equal(checkout.status, 201);
  assert.equal(new URL(checkout.data.checkoutUrl).origin, providerOrigin);
  assert.notEqual(new URL(checkout.data.checkoutUrl).origin, hostname);
  const providerPage = await fetch(checkout.data.checkoutUrl);
  assert.equal(providerPage.status, 200);
  assert.match(await providerPage.text(), /Mock payment provider/);
  const decision = await decide(checkout.data.checkoutUrl, 'approve');
  assert.equal(decision.status, 303);
  assert.equal(decision.headers.get('location'), hostname + '/?checkout=' + own.data.id);
  assert.equal(
    (await json('/api/reservations/' + own.data.id, { player: a })).data.state,
    'completed',
  );
  assert.equal((await json('/api/purchases', { player: b })).data.purchases.length, 0);
  assert.equal((await json('/api/purchases')).status, 401);
  const login = await json('/api/login', {
    body: { email: 'nova@dropvault.test', password: 'demo-dropvault' },
  });
  assert.equal(login.status, 200);
  assert.match(login.cookie ?? '', /HttpOnly; SameSite=Strict/);
  assert.equal(
    (await json('/api/session', { cookie: login.cookie!.split(';')[0] })).data.player.email,
    'nova@dropvault.test',
  );
});

test('a provider decline is terminal and immediately restores availability', async () => {
  const id = await offer(1);
  const [player] = await demoTestPlayers(db, 1);
  const held = await reserve(player, id);
  assert.equal(held.status, 201);
  const checkout = await makeCheckout(player, held.data.id);
  assert.equal((await decide(checkout.data.checkoutUrl, 'decline')).status, 303);
  assert.equal((await decide(checkout.data.checkoutUrl, 'approve')).status, 303);
  assert.equal(
    (await json('/api/reservations/' + held.data.id, { player })).data.state,
    'declined',
  );
  assert.equal(await available(id), 1);
  const { rows } = await db.query(
    'SELECT status,amount_cents FROM payments WHERE reservation_id=$1',
    [held.data.id],
  );
  assert.deepEqual(rows, [{ status: 'failed', amount_cents: 150 }]);
});

test('one player cannot monopolize an offer; paid units remain counted and stale holds can be replaced', async () => {
  const id = await offer(30);
  const [player] = await demoTestPlayers(db, 1);
  const replies = await Promise.all(Array.from({ length: 30 }, () => reserve(player, id)));
  assert.equal(replies.filter((x) => x.status === 201).length, 1);
  assert.equal(replies.filter((x) => x.status === 409 && x.data.code === 'HOLD_EXISTS').length, 29);
  assert.equal(await available(id), 29);
  const pending = replies.find((x) => x.status === 201)!;
  time += holdMs;
  const next = await reserve(player, id, 2);
  assert.equal(next.status, 201);
  assert.equal(
    (await json('/api/reservations/' + pending.data.id, { player })).data.state,
    'expired',
  );
  assert.equal((await sendEvent(paymentEvent(next.data.id, 300))).data.status, 'completed');
  assert.equal((await reserve(player, id, 2)).data.code, 'PLAYER_LIMIT');
  const last = await reserve(player, id);
  assert.equal(last.status, 201);
  assert.equal((await reserve(player, id)).data.code, 'PLAYER_LIMIT');
  assert.equal((await sendEvent(paymentEvent(last.data.id, 150))).data.status, 'completed');
  assert.equal((await reserve(player, id)).data.code, 'PLAYER_LIMIT');
  assert.equal(await available(id), 27);
});

test('server price comparison records the actual captured amount but never fulfils it', async () => {
  const id = await offer(1);
  const [player] = await demoTestPlayers(db, 1);
  const held = await reserve(player, id);
  const captured = paymentEvent(held.data.id, 149);
  // A non-canonical but correctly signed body exercises byte-preserving parsing.
  const response = await sendEvent(captured, true);
  assert.equal(response.status, 200);
  assert.equal(response.data.status, 'refund_pending');
  const { rows } = await db.query(
    `SELECT amount_cents,o.status,refund_reason FROM payments p JOIN orders o
       ON o.payment_id=p.provider_payment_id WHERE p.reservation_id=$1`,
    [held.data.id],
  );
  assert.deepEqual(rows, [
    { amount_cents: 149, status: 'refund_pending', refund_reason: 'amount_mismatch' },
  ]);
  assert.equal((await json('/api/purchases', { player })).data.purchases[0].amountCents, 149);
  assert.equal(await available(id), 1);
});

test('a late second capture on a fulfilled reservation is recorded without a second shipment', async () => {
  const id = await offer(2);
  const [player] = await demoTestPlayers(db, 1);
  const held = await reserve(player, id);
  const charged = paymentEvent(held.data.id, 150);
  assert.equal((await sendEvent(charged)).data.status, 'completed');
  assert.equal(
    (await sendEvent({ ...charged, eventId: randomUUID(), outcome: 'failed' })).data.status,
    'completed',
  );
  time += holdMs;
  assert.equal((await sendEvent(paymentEvent(held.data.id, 150))).data.status, 'refund_pending');
  const purchases = (await json('/api/purchases', { player })).data.purchases;
  assert.deepEqual(
    purchases.map((x: { status: string }) => x.status),
    ['refund_pending', 'confirmed'],
  );
  assert.equal(await available(id), 1);
});

test('schema upgrade preserves existing fulfilled orders and keeps displaced holds addressable', async () => {
  const client = await db.connect();
  const schema = await readFile(new URL('./schema.sql', import.meta.url), 'utf8');
  const [legacySchema] = schema.split('-- Expired and superseded legacy holds');
  const [player, id, order, hold1, hold2] = Array.from({ length: 5 }, () => randomUUID());
  try {
    await client.query('BEGIN');
    await client.query('CREATE SCHEMA legacy_upgrade');
    await client.query('SET LOCAL search_path TO legacy_upgrade');
    await client.query(legacySchema);
    await client.query("INSERT INTO players VALUES ($1,'legacy@example.test','unused')", [player]);
    await client.query("INSERT INTO offers VALUES ($1,'Game','Bundle','Old offer',100,now(),5)", [
      id,
    ]);
    await client.query(
      `INSERT INTO reservations VALUES
       ($1,$4,$5,1,100,now(),'completed'),
       ($2,$4,$5,1,100,now()+interval '10 minutes','pending'),
       ($3,$4,$5,1,100,now()+interval '20 minutes','pending')`,
      [order, hold1, hold2, player, id],
    );
    await client.query('INSERT INTO orders VALUES ($1,now())', [order]);
    await client.query(schema);
    await client.query(schema);
    assert.deepEqual((await client.query('SELECT reservation_id,status FROM orders')).rows, [
      { reservation_id: order, status: 'confirmed' },
    ]);
    const result = await client.query(
      'SELECT state FROM reservations WHERE id=$1 OR id=$2 ORDER BY expires_at',
      [hold1, hold2],
    );
    assert.deepEqual(result.rows, [{ state: 'pending' }, { state: 'expired' }]);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
});
