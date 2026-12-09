import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { randomBytes } from 'node:crypto';
import EmbeddedPostgres from 'embedded-postgres';

async function freePort(): Promise<number> {
  const socket = createServer();
  return new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.listen(0, '127.0.0.1', () => {
      const bound = socket.address();
      if (!bound || typeof bound === 'string')
        return socket.close(() => reject(new Error('Cannot allocate database port')));
      socket.close((error) => (error ? reject(error) : resolve(bound.port)));
    });
  });
}

export async function temporaryPostgres() {
  const port = await freePort();
  const dir = await mkdtemp(join(tmpdir(), 'dropvault-db-'));
  const password = randomBytes(24).toString('hex');
  const postgres = new EmbeddedPostgres({
    databaseDir: join(dir, 'data'),
    user: 'dropvault',
    password,
    port,
    persistent: true,
    authMethod: 'scram-sha-256',
    autoRehydrateSymlinks: true,
    initdbFlags: ['--locale=C', '--encoding=UTF8'],
    postgresFlags: ['-h', '127.0.0.1', '-c', 'unix_socket_directories='],
    onLog: (message) => {
      if (process.env.PG_DEBUG === '1') console.error(message);
    },
    onError: (message) => console.error(message),
  });
  let started = false;
  const stop = async () => {
    try {
      if (started) await postgres.stop();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
  try {
    await postgres.initialise();
    await postgres.start();
    started = true;
  } catch (error) {
    await stop();
    throw new Error('Could not start local PostgreSQL. Set PG_DEBUG=1 for details.', {
      cause: error,
    });
  }
  return { url: 'postgresql://dropvault:' + password + '@127.0.0.1:' + port + '/postgres', stop };
}
