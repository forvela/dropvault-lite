# AI development log

Tool used: Dotter, an OpenAI coding assistant. Sections 1–3 are retrospective notes, not an exported transcript or verbatim prompts. Section 4 records actual inputs and observed actions for the follow-up. Private paths, credentials, and unrelated conversation are excluded.

## 1. Specification and verification workflow

Development request: Start with an empty local Git repository. Use OpenSpec to define requirements, design decisions and acceptance tests. Implement in focused commits and verify each stage.

Result: initialized the repository and recorded scope and measurable acceptance criteria in OpenSpec before implementation.

## 2. Inventory and callback proof

Development request: Implement atomic reservations and idempotent payment confirmation. Verify concurrent requests, expiration and duplicate callbacks against a real database.

Result: schema, lock-per-offer transactions, signed mock callbacks and a test suite exercising real HTTP and PostgreSQL. During verification PostgreSQL could listen on TCP but failed to open a Unix socket in the workspace; the launcher now binds only to loopback TCP. The first valid scenario run also surfaced a shutdown race: all assertions passed, but asynchronous administrator-termination errors still made the overall suite fail. Waiting for the pool client sockets to close before stopping the temporary database gave a clean exit. No failing tests were suppressed.

## 3. UI and final verification

Development request: Finish the storefront, checkout and purchase history. Verify the complete browser flow and repeat the documented install and startup from a clean clone.

Result: verified a fresh local clone with `npm ci`, `npm test`, `npm run spec` and `npm start`: HTTP health, HTML and 40 seeded offers all returned successfully. A separate Chromium walkthrough verified search and four filters, the upcoming-to-live transition, a two-unit payment, a second player's empty purchase history, decline and expiration. The first browser run did not locate the native select through the exact accessible name; the Game and Category controls now expose stable labels and the repeated run passed. Browser tooling was used for local verification only and is not required by the submitted project.


## 4. Appcharge follow-up (2026-12-11)

### Actual task inputs

Excerpts from Appcharge's feedback as pasted by the candidate (verbatim excerpts):

> Record late payments instead of dropping them. Add a payments table with the provider's payment ID, the amount and a status.

> Cap holds per player. Under the same offer lock, count the player's unexpired holds plus paid units for that offer, and refuse if the new request would go over a limit (for example 3).

> Make the webhook look like a real provider's. Include an eventId, paymentId and amountCents in the signed body, and sign the raw body rather than reservationId:outcome.

> Stop logins blocking the server. Swap scryptSync for the asynchronous scrypt (as checkPassword does now, just non-blocking) and add a simple login rate limit.

> One process point as well: commit as you go and keep the real prompts in AI_LOG.md. In this test, showing how you steered the AI counts as much as the code

The candidate directed Dotter to work from `main` in the cloud, remove a connectivity-only commit from the test branch, and not present simulated logs as real. This sentence summarizes spoken direction; it is not a quotation.

### Observed setup and decisions

- Verified GitHub could read and write a separate smoke-test branch. After the candidate requested cleanup, reset only that branch with a compare-and-set on its known test commit and read back its new head. The follow-up starts from the original `main` commit `2c488b3`, not the smoke commit.
- Matched the local cloud checkout against that same GitHub commit; cloned it into an isolated working copy and created `appcharge/followup`.
- Split the requested work into payment/reservation changes and login changes. The implementation uses `refund_pending` rather than late fulfilment, so a capture received after expiry cannot displace another player's hold.
