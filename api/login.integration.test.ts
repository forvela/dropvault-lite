import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { makeApp } from './app.js';
import { closePool, connect, hashPassword, migrate } from './db.js';
import { temporaryPostgres } from './local-postgres.js';

const start = Date.UTC(2026, 11, 11, 12);
const sharedPassword = 'login-integration-test-passphrase';
const playerCount = 300;
const emails = Array.from({ length: playerCount }, (_, index) => `player-${index}@login.test`);
let time = start;
let host: string;
let postgres: Awaited<ReturnType<typeof temporaryPostgres>> | undefined;
let pool: ReturnType<typeof connect> | undefined;
let app: Awaited<ReturnType<typeof makeApp>> | undefined;
let watchArrivals: (() => void) | undefined;

before(
  async () => {
    postgres = await temporaryPostgres();
    pool = connect(postgres.url);
    await migrate(pool);
    const result = await pool.query<{ server_version_num: string }>('SHOW server_version_num');
    assert.match(result.rows[0].server_version_num, /^17/);
    const hash = await hashPassword(sharedPassword);
    await pool.query(
      'INSERT INTO players(id, email, password_hash) SELECT gen_random_uuid(), email, $2 FROM unnest($1::text[]) AS accounts(email)',
      [emails, hash],
    );
    app = await makeApp({
      pool,
      sessionSecret: 'login-integration-cookie',
      webhookSecret: 'login-integration-webhook',
      holdMs: 300_000,
      clock: () => new Date(time),
    });
    app.addHook('onRequest', async (request) => {
      if (request.url === '/api/login') watchArrivals?.();
    });
    host = await app.listen({ host: '127.0.0.1', port: 0 });
  },
  { timeout: 30_000 },
);

after(async () => {
  try {
    await app?.close();
  } finally {
    try {
      if (pool) await closePool(pool);
    } finally {
      await postgres?.stop();
    }
  }
});

const login = (email: string, password = sharedPassword) =>
  fetch(host + '/api/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
    signal: AbortSignal.timeout(90_000),
  });

test(
  '300 simultaneous HTTP logins succeed while the health route stays responsive',
  { timeout: 95_000 },
  async () => {
    let arrived = 0;
    let completed = 0;
    const observed = new Promise<void>((resolve) => {
      watchArrivals = () => {
        if (++arrived >= 32) resolve();
      };
    });

    const burst = Promise.all(
      emails.map(async (email) => {
        const response = await login(email);
        const body = await response.json();
        completed++;
        return { status: response.status, cookie: response.headers.get('set-cookie'), body, email };
      }),
    );

    try {
      await Promise.race([observed, burst]);
      const health = await fetch(host + '/api/health', { signal: AbortSignal.timeout(6000) });
      assert.equal(health.status, 200);
      assert.deepEqual(await health.json(), { ok: true });
      assert.ok(completed < playerCount, 'health must respond before the login burst drains');

      const responses = await burst;
      for (const response of responses) {
        assert.equal(response.status, 200, JSON.stringify(response.body));
        assert.equal(response.body.player.email, response.email);
        assert.match(response.cookie ?? '', /dv_session=.*HttpOnly/);
      }
    } finally {
      watchArrivals = undefined;
      await burst;
    }
  },
);

test(
  'one identity is rate-limited with Retry-After, other identities still sign in',
  { timeout: 30_000 },
  async () => {
    const email = 'missing@login.test';
    const attempts = await Promise.all(Array.from({ length: 8 }, () => login(email, 'incorrect')));
    for (const response of attempts) {
      assert.equal(response.status, 401);
      assert.equal((await response.json()).code, 'BAD_LOGIN');
    }

    const limited = await login('  MISSING@LOGIN.TEST  ', 'incorrect');
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get('retry-after'), '60');
    assert.equal((await limited.json()).code, 'LOGIN_RATE_LIMITED');

    const unaffected = await login(emails[0]);
    assert.equal(unaffected.status, 200);
    await unaffected.json();

    time += 60_000;
    const afterWindow = await login(email, 'incorrect');
    assert.equal(afterWindow.status, 401);
    assert.equal((await afterWindow.json()).code, 'BAD_LOGIN');
  },
);
