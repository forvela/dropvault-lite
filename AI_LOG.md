# AI development log

Tool used: Dotter, an OpenAI coding assistant. This is a chronological record of the actual work. Requests below are paraphrased for clarity and privacy; they are not verbatim transcripts.

## 1. Specification and verification workflow

Development request: Start with an empty local Git repository. Use OpenSpec to define requirements, design decisions and acceptance tests. Implement in focused commits and verify each stage.

Result: initialized the repository and recorded scope and measurable acceptance criteria in OpenSpec before implementation.

## 2. Inventory and callback proof

Development request: Implement atomic reservations and idempotent payment confirmation. Verify concurrent requests, expiration and duplicate callbacks against a real database.

Result: schema, lock-per-offer transactions, signed mock callbacks and a test suite exercising real HTTP and PostgreSQL. During verification PostgreSQL could listen on TCP but failed to open a Unix socket in the workspace; the launcher now binds only to loopback TCP. The first valid scenario run also surfaced a shutdown race: all assertions passed, but asynchronous administrator-termination errors still made the overall suite fail. Waiting for the pool client sockets to close before stopping the temporary database gave a clean exit. No failing tests were suppressed.

## 3. UI and final verification

Development request: Finish the storefront, checkout and purchase history. Verify the complete browser flow and repeat the documented install and startup from a clean clone.

Result: verified a fresh local clone with `npm ci`, `npm test`, `npm run spec` and `npm start`: HTTP health, HTML and 40 seeded offers all returned successfully. A separate Chromium walkthrough verified search and four filters, the upcoming-to-live transition, a two-unit payment, a second player's empty purchase history, decline and expiration. The first browser run did not locate the native select through the exact accessible name; the Game and Category controls now expose stable labels and the repeated run passed. Browser tooling was used for local verification only and is not required by the submitted project.
