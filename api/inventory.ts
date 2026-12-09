import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { transaction } from './db.js';

export class DomainError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export const missing = () => new DomainError(404, 'NOT_FOUND', 'Not found.');
export type Clock = () => Date;

// Completed units live in orders, active units in pending reservations, never both.
const remaining = `
  (o.stock
    - COALESCE((SELECT sum(r.quantity) FROM reservations r JOIN orders p ON p.reservation_id=r.id WHERE r.offer_id=o.id),0)
    - COALESCE((SELECT sum(r.quantity) FROM reservations r WHERE r.offer_id=o.id AND r.state='pending' AND r.expires_at>$1),0)
  )::int`;

async function lockOffer(client: PoolClient, id: string) {
  const { rows } = await client.query<{ stock: number; opens_at: Date; price_cents: number }>(
    'SELECT stock,opens_at,price_cents FROM offers WHERE id=$1 FOR UPDATE',
    [id],
  );
  if (!rows[0]) throw missing();
  return rows[0];
}

export async function offers(pool: Pool, now: Date) {
  const { rows } = await pool.query(
    `
    SELECT o.id,o.name,o.game,o.category,o.price_cents AS "priceCents",o.opens_at AS "opensAt",
      o.stock,${remaining} AS available FROM offers o ORDER BY o.opens_at,o.id`,
    [now],
  );
  return rows;
}

export async function reserve(
  pool: Pool,
  playerId: string,
  offerId: string,
  quantity: number,
  holdMs: number,
  clock: Clock,
) {
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 3) {
    throw new DomainError(400, 'INVALID_QUANTITY', 'Choose one to three units.');
  }

  return transaction(pool, async (client) => {
    const offer = await lockOffer(client, offerId);
    // Evaluate time after the lock, not while the request is waiting for it.
    const now = clock();

    if (offer.opens_at > now) throw new DomainError(409, 'NOT_OPEN', 'This drop is not open yet.');

    const {
      rows: [{ available }],
    } = await client.query<{ available: number }>(
      `SELECT ${remaining} AS available FROM offers o WHERE o.id=$2`,
      [now, offerId],
    );

    if (available < quantity)
      throw new DomainError(409, 'INSUFFICIENT_STOCK', 'Not enough units remain.');

    const id = randomUUID();
    const expiresAt = new Date(now.getTime() + holdMs);
    await client.query(
      `INSERT INTO reservations (id,player_id,offer_id,quantity,unit_price_cents,expires_at)
      VALUES ($1,$2,$3,$4,$5,$6)`,
      [id, playerId, offerId, quantity, offer.price_cents, expiresAt],
    );

    return {
      id,
      offerId,
      quantity,
      unitPriceCents: offer.price_cents,
      expiresAt,
      state: 'pending',
      serverNow: now,
    };
  });
}

export async function reservation(pool: Pool, id: string, playerId: string, clock: Clock) {
  const now = clock();
  const { rows } = await pool.query(
    `
    SELECT r.id,r.offer_id AS "offerId",r.quantity,r.unit_price_cents AS "unitPriceCents",
      r.expires_at AS "expiresAt",o.name,
      CASE WHEN r.state='pending' AND r.expires_at <= $3 THEN 'expired' ELSE r.state END AS state
    FROM reservations r JOIN offers o ON o.id=r.offer_id WHERE r.id=$1 AND r.player_id=$2`,
    [id, playerId, now],
  );
  if (!rows[0]) throw missing();
  return { ...rows[0], serverNow: now };
}

export async function payment(
  pool: Pool,
  id: string,
  outcome: 'succeeded' | 'failed',
  clock: Clock,
) {
  return transaction(pool, async (client) => {
    const result = await client.query<{ offer_id: string }>(
      'SELECT offer_id FROM reservations WHERE id=$1',
      [id],
    );
    if (!result.rows[0]) throw missing();
    await lockOffer(client, result.rows[0].offer_id);
    const now = clock();
    const {
      rows: [hold],
    } = await client.query<{ expires_at: Date; state: string }>(
      'SELECT state,expires_at FROM reservations WHERE id=$1',
      [id],
    );

    if (hold.state !== 'pending') return { status: hold.state };
    if (hold.expires_at <= now) {
      await client.query("UPDATE reservations SET state='expired' WHERE id=$1", [id]);
      return { status: 'expired' };
    }

    if (outcome === 'failed') {
      await client.query("UPDATE reservations SET state='declined' WHERE id=$1", [id]);
      return { status: 'declined' };
    }

    await client.query('INSERT INTO orders(reservation_id,confirmed_at) VALUES ($1,$2)', [id, now]);
    await client.query("UPDATE reservations SET state='completed' WHERE id=$1", [id]);
    return { status: 'completed' };
  });
}
