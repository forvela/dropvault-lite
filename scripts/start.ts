import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { closePool, connect, migrate, seed } from '../api/db.js';
import { makeApp } from '../api/app.js';

const holdMinutes = Number(process.env.HOLD_MINUTES ?? '5');
if (!Number.isFinite(holdMinutes) || holdMinutes <= 0 || holdMinutes > 60)
  throw new Error('HOLD_MINUTES must be above 0 and at most 60.');
const port = Number(process.env.PORT ?? '3000');
if (!Number.isInteger(port) || port < 0 || port > 65535)
  throw new Error('PORT must be an integer from 0 to 65535.');
const externalUrl = process.env.DATABASE_URL;
const local = externalUrl
  ? null
  : await (await import('../api/local-postgres.js')).temporaryPostgres();
const db = connect(externalUrl ?? local!.url);
let origin = '';
const app = await makeApp({
  pool: db,
  holdMs: holdMinutes * 60_000,
  sessionSecret: process.env.SESSION_SECRET ?? randomBytes(32).toString('hex'),
  webhookSecret: process.env.WEBHOOK_SECRET ?? randomBytes(32).toString('hex'),
  assets: fileURLToPath(new URL('../web/dist', import.meta.url)),
  sendWebhook: async (body, signature) => {
    const response = await fetch(origin + '/api/payment-webhook', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dropvault-signature': signature },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(6000),
    });
    if (!response.ok) throw new Error('Mock callback failed: ' + response.status);
    return (await response.json()) as { status: string };
  },
});
let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  try {
    await app.close();
  } finally {
    await closePool(db);
    await local?.stop();
  }
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void shutdown().catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
  });
}
try {
  await migrate(db);
  await seed(db, new Date());
  origin = await app.listen({ host: '127.0.0.1', port });
  console.log(
    'DropVault Lite: ' +
      origin +
      (local ? ' (temporary local PostgreSQL)' : ' (configured PostgreSQL)'),
  );
} catch (error) {
  await shutdown();
  throw error;
}
