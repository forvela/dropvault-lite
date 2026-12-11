import { randomBytes } from 'node:crypto';
import { fork, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { closePool, connect, migrate, seed } from '../api/db.js';
import { makeApp } from '../api/app.js';
import { createMockCheckout } from '../api/mock-provider.js';

const holdMinutes = Number(process.env.HOLD_MINUTES ?? '5');
if (!Number.isFinite(holdMinutes) || holdMinutes <= 0 || holdMinutes > 60)
  throw new Error('HOLD_MINUTES must be above 0 and at most 60.');
const port = Number(process.env.PORT ?? '3000');
if (!Number.isInteger(port) || port < 0 || port > 65535)
  throw new Error('PORT must be an integer from 0 to 65535.');
const closeSignals = ['SIGINT', 'SIGTERM'] as const;
async function startLocalPostgres() {
  // embedded-postgres installs signal hooks when imported. This launcher owns
  // shutdown order: drain HTTP and the pool before terminating PostgreSQL.
  const prior = closeSignals.map((signal) => new Set(process.rawListeners(signal)));
  const { temporaryPostgres } = await import('../api/local-postgres.js');
  closeSignals.forEach((signal, i) => {
    for (const listener of process.rawListeners(signal)) {
      if (!prior[i].has(listener)) process.removeListener(signal, listener);
    }
  });
  return temporaryPostgres();
}
const externalUrl = process.env.DATABASE_URL;
const local = externalUrl ? null : await startLocalPostgres();
const db = connect(externalUrl ?? local!.url);
let origin = '',
  providerOrigin = '';
const webhookSecret = process.env.WEBHOOK_SECRET ?? randomBytes(32).toString('hex');
const merchantKey = randomBytes(32).toString('hex');
let provider: ChildProcess | undefined;
function startProvider() {
  const child = fork(fileURLToPath(new URL('./provider-process.ts', import.meta.url)), [], {
    execArgv: ['--import', 'tsx'],
  });
  provider = child;
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Mock provider startup timed out.')), 8000);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error('Mock provider exited before startup: ' + code));
    });
    child.once('message', (message: unknown) => {
      clearTimeout(timer);
      if (
        typeof message !== 'object' ||
        !message ||
        !('origin' in message) ||
        typeof message.origin !== 'string' ||
        !/^http:\/\/127\.0\.0\.1:\d+$/.test(message.origin)
      )
        return reject(new Error('Mock provider returned an invalid listener.'));
      resolve(message.origin);
    });
    child.send({ merchantKey, webhookSecret, storeOrigin: origin });
  });
}
async function stopProvider() {
  const child = provider;
  if (!child || child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => child.kill('SIGKILL'), 7000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill('SIGTERM');
  });
}
const app = await makeApp({
  pool: db,
  holdMs: holdMinutes * 60_000,
  sessionSecret: process.env.SESSION_SECRET ?? randomBytes(32).toString('hex'),
  webhookSecret,
  assets: fileURLToPath(new URL('../web/dist', import.meta.url)),
  createCheckout: (checkout) => createMockCheckout(providerOrigin, merchantKey, checkout),
});
let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  try {
    await Promise.all([app.close(), stopProvider()]);
  } finally {
    await closePool(db);
    await local?.stop();
  }
}
for (const signal of closeSignals) {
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
  providerOrigin = await startProvider();
  console.log(
    'DropVault Lite: ' +
      origin +
      (local ? ' (temporary local PostgreSQL)' : ' (configured PostgreSQL)'),
  );
} catch (error) {
  await shutdown();
  throw error;
}
