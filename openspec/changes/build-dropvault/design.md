## Context

Short take-home: correct inventory, a working walkthrough and minimal operational overhead.

## Goals / Non-Goals

- Correct stock under parallel reservations and payment retries.
- Repeatable local startup and deterministic PostgreSQL integration tests.
- No real payments, realtime subscriptions, distributed locks or admin console.

## Decisions

1. Store pooled stock, reservations and orders in PostgreSQL. Serialize stock-changing operations by locking the offer row before observing time or reading quantities. Derive availability rather than maintain two counters.
2. Use server-side lazy expiry. A pending hold consumes inventory exactly while `now < expires_at`; no job is required to release it.
3. Accept confirmed payment only via the webhook. Make one order per reservation a database constraint. Late success is terminal with no order and no stock mutation.
4. Use one HTTP origin and seeded players with server-verifiable session cookies. The mock provider posts a signed callback; the browser is not the authority on payment outcome.

## Risks / Trade-offs

Offer-level serialization sacrifices throughput on a single hot offer. Lazy expiry keeps rows for audit. The mock doesn't implement monetary refunds.
