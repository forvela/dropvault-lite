CREATE TABLE IF NOT EXISTS players (
  id uuid PRIMARY KEY,
  email text UNIQUE NOT NULL,
  password_hash text NOT NULL
);
CREATE TABLE IF NOT EXISTS offers (
  id uuid PRIMARY KEY,
  game text NOT NULL,
  category text NOT NULL CHECK (category IN ('Currency pack', 'Skin', 'Bundle')),
  name text NOT NULL,
  price_cents integer NOT NULL CHECK (price_cents >= 0),
  opens_at timestamptz NOT NULL,
  stock integer NOT NULL CHECK (stock >= 0)
);
CREATE TABLE IF NOT EXISTS reservations (
  id uuid PRIMARY KEY,
  player_id uuid NOT NULL REFERENCES players (id),
  offer_id uuid NOT NULL REFERENCES offers (id),
  quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 3),
  unit_price_cents integer NOT NULL CHECK (unit_price_cents >= 0),
  expires_at timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','completed','declined','expired'))
);
CREATE INDEX IF NOT EXISTS reservations_offer_active ON reservations (offer_id, expires_at) WHERE state = 'pending';
CREATE TABLE IF NOT EXISTS orders (
  reservation_id uuid PRIMARY KEY REFERENCES reservations (id),
  confirmed_at timestamptz NOT NULL
);

-- Expired and superseded legacy holds remain addressable for late webhooks.
WITH ranked AS (
  SELECT id, row_number() OVER (
    PARTITION BY player_id,offer_id ORDER BY expires_at,id
  ) AS position
  FROM reservations WHERE state='pending' AND expires_at > CURRENT_TIMESTAMP
)
UPDATE reservations SET state='expired'
WHERE state='pending' AND (
  expires_at <= CURRENT_TIMESTAMP OR id IN (SELECT id FROM ranked WHERE position > 1)
);
CREATE UNIQUE INDEX IF NOT EXISTS reservations_player_offer_pending
  ON reservations (player_id,offer_id) WHERE state='pending';
CREATE INDEX IF NOT EXISTS reservations_player_offer
  ON reservations (player_id,offer_id);

CREATE TABLE IF NOT EXISTS payments (
  provider_payment_id text PRIMARY KEY,
  reservation_id uuid NOT NULL REFERENCES reservations (id),
  amount_cents integer NOT NULL CHECK (amount_cents >= 0),
  status text NOT NULL CHECK (status IN ('failed','succeeded','refund_pending')),
  recorded_at timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS webhook_events (
  event_id text PRIMARY KEY,
  body_digest text NOT NULL,
  response_status text
);

-- Migrate the original one-order-per-reservation schema without losing orders.
-- Multiple captures of one reservation must be tracked separately for refunds.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS id uuid DEFAULT gen_random_uuid() NOT NULL;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_id text REFERENCES payments (provider_payment_id);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS status text DEFAULT 'confirmed' NOT NULL
  CHECK (status IN ('confirmed','refund_pending'));
ALTER TABLE orders ADD COLUMN IF NOT EXISTS refund_reason text;
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid='orders'::regclass AND contype='p'
      AND pg_get_constraintdef(oid)='PRIMARY KEY (reservation_id)'
  ) THEN
    ALTER TABLE orders DROP CONSTRAINT orders_pkey, ADD PRIMARY KEY (id);
  END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS orders_payment_unique ON orders (payment_id);
CREATE UNIQUE INDEX IF NOT EXISTS orders_confirmed_reservation
  ON orders (reservation_id) WHERE status='confirmed';
