import { createHmac, timingSafeEqual } from 'node:crypto';
import type { PaymentEvent } from './inventory.js';

export const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export const webhookSignature = (secret: string, rawBody: Buffer | string) =>
  createHmac('sha256', secret).update(rawBody).digest('hex');

export const validWebhookSignature = (actual: unknown, expected: string) =>
  typeof actual === 'string' &&
  /^[a-f0-9]{64}$/.test(actual) &&
  timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex'));

export type CheckoutRequest = { reservationId: string; amountCents: number };
export type CheckoutLink = { checkoutUrl: string };

export function parseProviderEvent(raw: Buffer): PaymentEvent | null {
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const event = payload as Record<string, unknown>;
  const providerId = (id: unknown): id is string =>
    typeof id === 'string' && /^[a-zA-Z0-9_:-]{1,128}$/.test(id);
  if (
    Object.keys(event).length !== 5 ||
    !providerId(event.eventId) ||
    !providerId(event.paymentId) ||
    typeof event.reservationId !== 'string' ||
    !uuidPattern.test(event.reservationId) ||
    typeof event.amountCents !== 'number' ||
    !Number.isInteger(event.amountCents) ||
    event.amountCents < 0 ||
    event.amountCents > 2_147_483_647 ||
    (event.outcome !== 'succeeded' && event.outcome !== 'failed')
  )
    return null;
  return {
    eventId: event.eventId,
    paymentId: event.paymentId,
    reservationId: event.reservationId,
    amountCents: event.amountCents,
    outcome: event.outcome,
  };
}
