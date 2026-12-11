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
    - COALESCE((SELECT sum(r.quantity) FROM reservations r JOIN orders p ON p.reservation_id=r.id WHERE r.offer_id=o.id AND p.status='confirmed'),0)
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

    // Expiration is time-dependent; remove stale pending entries from the
    // partial index before checking availability and inserting a new hold.
    await client.query(
      "UPDATE reservations SET state='expired' WHERE offer_id=$1 AND player_id=$2 AND state='pending' AND expires_at <= $3",
      [offerId, playerId, now],
    );
    const {
      rows: [playerUnits],
    } = await client.query<{ active: number; paid: number }>(
      `SELECT
       COALESCE(sum(quantity) FILTER (WHERE state='pending' AND expires_at>$3),0)::int AS active,
       COALESCE(sum(quantity) FILTER (WHERE state='completed'),0)::int AS paid
       FROM reservations WHERE offer_id=$1 AND player_id=$2`,
      [offerId, playerId, now],
    );
    if (playerUnits.active + playerUnits.paid + quantity > 3)
      throw new DomainError(
        409,
        'PLAYER_LIMIT',
        'You can purchase up to three units of this offer.',
      );
    if (playerUnits.active > 0)
      throw new DomainError(409, 'HOLD_EXISTS', 'You already have an active hold for this offer.');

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
      CASE WHEN r.state='completed' THEN 'completed'
      WHEN EXISTS (
        SELECT 1 FROM orders ord WHERE ord.reservation_id=r.id AND ord.status='refund_pending'
      ) THEN 'refund_pending'
      WHEN r.state='pending' AND r.expires_at <= $3 THEN 'expired' ELSE r.state END AS state
    FROM reservations r JOIN offers o ON o.id=r.offer_id WHERE r.id=$1 AND r.player_id=$2`,
    [id, playerId, now],
  );
  if (!rows[0]) throw missing();
  return { ...rows[0], serverNow: now };
}

export type PaymentEvent = {
  eventId: string;
  paymentId: string;
  reservationId: string;
  amountCents: number;
  outcome: 'succeeded' | 'failed';
};

export async function payment(pool: Pool, event: PaymentEvent, bodyDigest: string, clock: Clock) {
  const { eventId, paymentId, reservationId, amountCents, outcome } = event;
  return transaction(pool, async (client) => {
    const insertedEvent = await client.query(
      `INSERT INTO webhook_events(event_id,body_digest) VALUES ($1,$2)
       ON CONFLICT (event_id) DO NOTHING`,
      [eventId, bodyDigest],
    );
    if (!insertedEvent.rowCount) {
      const {
        rows: [previous],
      } = await client.query<{ body_digest: string; response_status: string }>(
        'SELECT body_digest,response_status FROM webhook_events WHERE event_id=$1',
        [eventId],
      );
      if (previous.body_digest !== bodyDigest)
        throw new DomainError(409, 'EVENT_CONFLICT', 'Provider event ID already recorded.');
      return { status: previous.response_status, replay: true };
    }

    const {
      rows: [lookup],
    } = await client.query<{ offer_id: string }>('SELECT offer_id FROM reservations WHERE id=$1', [
      reservationId,
    ]);
    if (!lookup) throw missing();
    await lockOffer(client, lookup.offer_id);
    const now = clock();
    const {
      rows: [hold],
    } = await client.query<{
      expires_at: Date;
      state: string;
      quantity: number;
      unit_price_cents: number;
    }>('SELECT state,expires_at,quantity,unit_price_cents FROM reservations WHERE id=$1', [
      reservationId,
    ]);
    const late = hold.expires_at <= now;
    const validAmount = amountCents === hold.unit_price_cents * hold.quantity;

    // ON CONFLICT serializes even an accidental payment ID reuse across offers.
    await client.query(
      `INSERT INTO payments(provider_payment_id,reservation_id,amount_cents,status,recorded_at)
       VALUES ($1,$2,$3,'failed',$4) ON CONFLICT (provider_payment_id) DO NOTHING`,
      [paymentId, reservationId, amountCents, now],
    );
    const {
      rows: [record],
    } = await client.query<{
      reservation_id: string;
      amount_cents: number;
      status: string;
    }>(
      'SELECT reservation_id,amount_cents,status FROM payments WHERE provider_payment_id=$1 FOR UPDATE',
      [paymentId],
    );
    const mayRecordFirstCapture = record.status === 'failed' && outcome === 'succeeded';
    if (
      record.reservation_id !== reservationId ||
      (record.amount_cents !== amountCents && !mayRecordFirstCapture)
    )
      throw new DomainError(409, 'PAYMENT_CONFLICT', 'Provider payment ID already recorded.');

    let status: string;
    if (record.status === 'succeeded' || record.status === 'refund_pending') {
      // A failure arriving after a captured payment cannot undo that capture.
      status = record.status === 'succeeded' ? 'completed' : 'refund_pending';
    } else if (outcome === 'succeeded') {
      const refundReason = !validAmount
        ? 'amount_mismatch'
        : late || hold.state === 'expired'
          ? 'hold_expired'
          : hold.state !== 'pending'
            ? 'hold_unavailable'
            : null;
      await client.query(
        'UPDATE payments SET status=$2,amount_cents=$3,recorded_at=$4 WHERE provider_payment_id=$1',
        [paymentId, refundReason ? 'refund_pending' : 'succeeded', amountCents, now],
      );
      await client.query(
        'INSERT INTO orders(reservation_id,payment_id,confirmed_at,status,refund_reason) VALUES ($1,$2,$3,$4,$5)',
        [
          reservationId,
          paymentId,
          now,
          refundReason ? 'refund_pending' : 'confirmed',
          refundReason,
        ],
      );
      if (!refundReason) {
        await client.query("UPDATE reservations SET state='completed' WHERE id=$1", [
          reservationId,
        ]);
      } else if (hold.state === 'pending') {
        await client.query('UPDATE reservations SET state=$2 WHERE id=$1', [
          reservationId,
          late ? 'expired' : 'declined',
        ]);
      }
      status = refundReason ? 'refund_pending' : 'completed';
    } else {
      if (!validAmount)
        throw new DomainError(
          422,
          'AMOUNT_MISMATCH',
          'Provider amount differs from the reserved price.',
        );
      status = hold.state;
      if (hold.state === 'pending') {
        status = late ? 'expired' : 'declined';
        await client.query('UPDATE reservations SET state=$2 WHERE id=$1', [reservationId, status]);
      }
    }
    await client.query('UPDATE webhook_events SET response_status=$2 WHERE event_id=$1', [
      eventId,
      status,
    ]);
    return { status, replay: false };
  });
}
