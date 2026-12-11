import { makeMockProvider } from '../api/mock-provider.js';

interface Boot {
  merchantKey: string;
  webhookSecret: string;
  storeOrigin: string;
}
const isBoot = (value: unknown): value is Boot => {
  if (!value || typeof value !== 'object') return false;
  const message = value as Partial<Boot>;
  return ['merchantKey', 'webhookSecret', 'storeOrigin'].every(
    (key) => typeof message[key as keyof Boot] === 'string',
  );
};

// This local demo worker is orchestrated by npm start, not a public CLI.
if (!process.send) throw new Error('Start the mock provider through npm start.');
process.once('message', (message) => {
  void run(message);
});

async function run(message: unknown) {
  if (!isBoot(message)) throw new Error('Invalid mock provider configuration.');
  const app = await makeMockProvider({
    merchantKey: message.merchantKey,
    webhookSecret: message.webhookSecret,
    storeOrigin: () => message.storeOrigin,
  });
  let closing = false;
  const stop = () => {
    if (closing) return;
    closing = true;
    void app.close().finally(() => {
      if (process.connected) process.disconnect?.();
    });
  };
  process.once('disconnect', stop);
  process.once('SIGTERM', stop);
  try {
    const origin = await app.listen({ host: '127.0.0.1', port: 0 });
    process.send?.({ origin });
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
    stop();
  }
}
