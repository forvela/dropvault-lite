import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Pool, type PoolClient } from 'pg';

const closingPools = new WeakMap<Pool, Set<Promise<void>>>();
export function connect(url: string) {
  const pool = new Pool({ connectionString: url, max: 16, connectionTimeoutMillis: 5000 });
  const sockets = new Set<Promise<void>>();
  closingPools.set(pool, sockets);
  pool.on('connect', (client) => {
    const ended = new Promise<void>((resolve) => client.once('end', resolve));
    sockets.add(ended);
    void ended.then(() => sockets.delete(ended));
  });
  return pool;
}
export async function closePool(pool: Pool) {
  // Pool.end() drains borrowers, but individual TCP close events can follow.
  await pool.end();
  await Promise.all(closingPools.get(pool) ?? []);
}
export const migrate = async (pool: Pool) => {
  await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'));
};

export async function transaction<T>(
  pool: Pool,
  action: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    const result = await action(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString('hex');
  return salt + ':' + scryptSync(password, salt, 32).toString('hex');
}
export function checkPassword(password: string, hash: string): boolean {
  const [salt, encoded] = hash.split(':');
  return Boolean(
    salt &&
    encoded?.length === 64 &&
    timingSafeEqual(Buffer.from(encoded, 'hex'), scryptSync(password, salt, 32)),
  );
}

const seedId = (key: string) => {
  const hex = createHash('sha256')
    .update('dropvault:' + key)
    .digest('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join('-');
};

export async function seed(pool: Pool, now: Date) {
  await transaction(pool, async (client) => {
    for (const name of ['nova', 'ember']) {
      const email = name + '@dropvault.test';
      await client.query(
        'INSERT INTO players (id,email,password_hash) VALUES ($1,$2,$3) ON CONFLICT (email) DO NOTHING',
        [seedId(name), email, hashPassword('demo-dropvault')],
      );
    }
    const names = [
      'Comet',
      'Nebula',
      'Solar',
      'Orbit',
      'Echo',
      'Frost',
      'Rift',
      'Flux',
      'Nova',
      'Dusk',
    ];
    const categories = ['Currency pack', 'Skin', 'Bundle'];
    for (let i = 0; i < 40; i++) {
      const game = i < 20 ? 'Starforge' : 'Riftline';
      const category = categories[i % 3];
      const name =
        i === 0
          ? 'First Light Bundle'
          : names[i % names.length] + ' ' + category + ' ' + (Math.floor(i / 10) + 1);
      const offset = i === 0 ? 45_000 : i % 5 === 0 ? (20 + i) * 60_000 : -i * 3_600_000;
      await client.query(
        'INSERT INTO offers (id,game,category,name,price_cents,opens_at,stock) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (id) DO NOTHING',
        [
          seedId('offer' + i),
          game,
          i === 0 ? 'Bundle' : category,
          name,
          299 + i * 100,
          new Date(now.getTime() + offset),
          5 + (i % 16),
        ],
      );
    }
  });
}

export async function demoTestPlayers(pool: Pool, amount: number) {
  const ids = Array.from({ length: amount }, () => randomUUID());
  await pool.query(
    `INSERT INTO players(id,email,password_hash)
     SELECT id,id::text || '@tests.invalid','unused' FROM unnest($1::uuid[]) AS player(id)`,
    [ids],
  );
  return ids;
}
