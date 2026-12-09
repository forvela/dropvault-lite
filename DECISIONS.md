# Decisions

## Inventory and concurrency

**Options:** conditional counter update, PostgreSQL row lock, Redis script. **Choice:** lock the offer row with `SELECT … FOR UPDATE` for reservation and payment, then compute sold plus active holds in the same READ COMMITTED transaction. The stock read is a separate SQL statement after lock acquisition so it observes the prior committer; time is sampled after the wait too. Reject incomplete multi-unit requests. **Trade-off:** serialized writes per hot offer and aggregate reads, in exchange for one source of truth and no counter reconciliation.

## Expiry

**Options:** job/sweeper, external TTL, derive active holds on demand. **Choice:** an offer counts only pending holds whose server-side deadline is strictly in the future. Equality means expired. Any stock reader or competing reservation can observe release without waiting for a worker. Client timers are display only. **Trade-off:** expired rows remain for audit; no expiry notifications or background archival.

## Webhook

**Options:** deduplicate by provider event ID alone, or enforce one order per reservation. **Choice:** mock provider sends a signed server-to-server callback; the offer lock makes the terminal transition atomic, and `orders.reservation_id` is the primary key. Replays return the stored terminal status; contradictory later outcomes do not overwrite it. A success received at or after the deadline creates no order and cannot touch stock since it may already be held by someone else. The mock reports late payment; there are no real funds to refund. **Trade-off:** real PSP integration would need durable payment-attempt and event tracking, refunds/reconciliation and stricter production secret management.

## AI workflow

The coding assistant first turned the brief into an OpenSpec proposal and acceptance scenarios, then implemented and checked each increment locally. See `AI_LOG.md` for the actual tool and candidate directions; no unrun checks were written up as passes.

**One correction:** the initial cleanup assumed awaiting `pool.end()` closed every socket before PostgreSQL stopped. The first real integration run passed the domain assertions but still exited 1 with asynchronous connection termination errors. We traced the shutdown order, waited for client end events before stopping PostgreSQL and reran the same suite to a clean exit. This is why a green assertion count alone was not considered successful verification.
