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
