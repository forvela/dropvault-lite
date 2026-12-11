# Decisions

## Inventory and concurrency

**Options:** conditional counter update, PostgreSQL row lock, Redis script. **Choice:** lock the offer row with `SELECT … FOR UPDATE` for reservation and payment, then compute sold plus active holds in the same READ COMMITTED transaction. The stock read is a separate SQL statement after lock acquisition so it observes the prior committer; time is sampled after the wait too. Reject incomplete multi-unit requests and cap unexpired held plus fulfilled units at three per player and offer. A partial unique index allows only one pending hold per player and offer; expiry state is reconciled under the same offer lock before inserting its replacement. **Trade-off:** serialized writes per hot offer and aggregate reads, in exchange for one source of truth and no counter reconciliation.

## Expiry

**Options:** job/sweeper, external TTL, derive active holds on demand. **Choice:** an offer counts only pending holds whose server-side deadline is strictly in the future. Equality means expired. Any stock reader or competing reservation can observe release without waiting for a worker. Client timers are display only. **Trade-off:** expired rows remain for audit; creating a new hold reconciles stale pending rows for that player and offer, without a periodic sweeper.

## Webhook

**Choice:** a separate mock provider owns the simulation page and signs its server-to-server callback over the exact request bytes. A unique event ID makes delivery replay-safe; provider payment IDs account for money independently of stock. The app compares the captured amount to the server's frozen reservation price. An eligible capture confirms the order; a capture after expiry is recorded with a refund-pending order and does not consume stock. Actual PSP refunds and settlement reconciliation are outside this demo.

## Login

Passwords are checked with asynchronous scrypt so a login does not block the HTTP event loop. An in-memory limiter bounds repeated attempts. It is intentionally single-process for the demo; an internet-facing deployment needs a trusted proxy policy, shared limits and operational monitoring.

## AI workflow

The coding assistant first turned the brief into an OpenSpec proposal and acceptance scenarios, then implemented and checked each increment locally. See `AI_LOG.md` for the actual tool and candidate directions; no unrun checks were written up as passes.

**One correction:** the initial cleanup assumed awaiting `pool.end()` closed every socket before PostgreSQL stopped. The first real integration run passed the domain assertions but still exited 1 with asynchronous connection termination errors. We traced the shutdown order, waited for client end events before stopping PostgreSQL and reran the same suite to a clean exit. This is why a green assertion count alone was not considered successful verification.
