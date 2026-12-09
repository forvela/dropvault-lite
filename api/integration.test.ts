import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { closePool, connect, demoTestPlayers, migrate, seed } from './db.js';
import { makeApp, sessionCookie, webhookSignature } from './app.js';
import { temporaryPostgres } from './local-postgres.js';

const start = Date.UTC(2026, 11, 9, 12);
const holdMs = 5 * 60_000;
const sessionSecret = 'isolated-test-session-key';
const webhookSecret = 'isolated-test-webhook-key';
let time = start,
  hostname = '';
const clock = () => new Date(time);
let db: Pool;
let pg: Awaited<ReturnType<typeof temporaryPostgres>>;
let app: Awaited<ReturnType<typeof makeApp>>;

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
      sendWebhook: async (body, signature) => {
        const result = await json('/api/payment-webhook', { body, signature });
        assert.equal(result.status, 200);
        return result.data;
      },
    });
    hostname = await app.listen({ host: '127.0.0.1', port: 0 });
    const engine = await db.query('SELECT version()');
    assert.match(engine.rows[0].version, /PostgreSQL 17/);
  },
  { timeout: 30_000 },
);
after(async () => {
  try {
    await app?.close();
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
  opts: { body?: object; player?: string; cookie?: string; signature?: string } = {},
) {
  const headers: Record<string, string> = {};
  if (opts.body) headers['content-type'] = 'application/json';
  if (opts.player) headers.cookie = sessionCookie(opts.player, sessionSecret, clock());
  if (opts.cookie) headers.cookie = opts.cookie;
  if (opts.signature) headers['x-dropvault-signature'] = opts.signature;
  const response = await fetch(hostname + path, {
    method: opts.body ? 'POST' : 'GET',
    headers,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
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
const receipt = (id: string, outcome: 'succeeded' | 'failed' = 'succeeded') => {
  const body = { reservationId: id, outcome };
  return json('/api/payment-webhook', { body, signature: webhookSignature(webhookSecret, body) });
};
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
    replies.filter((x) => x.status === 201).map((x) => receipt(x.data.id)),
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

test('controlled time reclaims expired stock; late and duplicate success cannot create extra orders', async () => {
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
  assert.equal((await receipt(first.data.id)).data.status, 'expired');
  const replay = await Promise.all([receipt(second.data.id), receipt(second.data.id)]);
  assert.deepEqual(
    replay.map((x) => [x.status, x.data.status]),
    [
      [200, 'completed'],
      [200, 'completed'],
    ],
  );
  assert.equal(await available(id), 0);
  assert.equal((await json('/api/purchases', { player: a })).data.purchases.length, 0);
  assert.equal((await json('/api/purchases', { player: b })).data.purchases[0].quantity, 2);
  const {
    rows: [orders],
  } = await db.query('SELECT count(*)::int AS n FROM orders WHERE reservation_id=ANY($1::uuid[])', [
    [first.data.id, second.data.id],
  ]);
  assert.equal(orders.n, 1);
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
  const body = { reservationId: own.data.id, outcome: 'succeeded' };
  assert.equal((await json('/api/payment-webhook', { body, signature: 'false' })).status, 401);
  assert.equal((await json('/api/mock-payment', { player: b, body })).status, 404);
  assert.equal((await json('/api/reservations/' + own.data.id, { player: b })).status, 404);
  assert.equal((await json('/api/purchases', { player: a })).data.purchases.length, 0);
  assert.equal((await json('/api/mock-payment', { player: a, body })).data.status, 'completed');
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
  assert.equal((await receipt(held.data.id, 'failed')).data.status, 'declined');
  assert.equal((await receipt(held.data.id)).data.status, 'declined');
  assert.equal(await available(id), 1);
});
