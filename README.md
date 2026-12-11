# DropVault Lite

A small storefront for limited in-game drops. Reserve pooled inventory, pay through a simulated provider, and see purchases confirmed by the webhook.

## Run locally

Requires Git (for cloning), **Node.js 22.20+** and npm. From the repository directory:

```sh
npm ci
npm start
```

Open **http://127.0.0.1:3000**. No Docker or external service is required for the default Linux/macOS setup: the npm distribution starts a temporary local PostgreSQL 17 process on loopback. Run under a normal user, not root. The temporary database is recreated on restart; purchases in it are intentionally not durable. Alternatively, set `DATABASE_URL` to an empty dedicated PostgreSQL database before running `npm start`; schema and data then persist there. Tested on Linux x64; macOS was not independently run.

Seeded players (same password **`demo-dropvault`**):

- `nova@dropvault.test`
- `ember@dropvault.test`

Try **First Light Bundle**: on a fresh start it opens about 45 seconds after seeding. To buy immediately, select any live offer, reserve up to three units, and open the mock provider checkout. Choose **Simulate success** on the provider page, then return to DropVault. Sign out and sign in as the other player to check isolation. **Simulate failure** on the provider page releases the hold. A successful payment received after expiry appears in purchase history as **Refund pending** rather than selling stock again. **Refresh stock** reloads availability; the API is authoritative even when a card is stale.

## Verify

```sh
npm test
npm run spec
npm run format:check
npm run lint
```

The HTTP integration suite creates a separate real PostgreSQL database. The integration suite covers inventory contention, per-player limits, late payment accounting, signed webhook delivery and replays, provider checkout, and login concurrency. It also checks pre-opening requests, private purchases, and hold release. The test clock advances in-process, never through an HTTP endpoint. `npm run build` type-checks and builds the React app.

Run `npm run format` to apply the shared Prettier style. ESLint checks TypeScript and React Hooks independently of formatting.

Optional local settings: `PORT` (3000), `HOLD_MINUTES` (5; fractional values help a quick demo), `DATABASE_URL`, `SESSION_SECRET`, and `WEBHOOK_SECRET`. The latter two default to separate ephemeral random secrets. This is a local demo, not a production authentication or payment system.

## Layout and scope

- `web/`: React storefront, account, checkout handoff and purchase history.
- `api/`: Fastify HTTP endpoints, PostgreSQL schema, inventory and payment state transitions, and tests.
- `openspec/`: proposal, design, requirements, acceptance scenarios and task log.
- `DECISIONS.md` and `AI_LOG.md`: design trade-offs and actual development workflow.

Out of scope: QR receipts, admin, realtime stock delivery, background cleanup and actual payment/refund processing. A refund-pending order is an accounting and reconciliation state; the demo does not issue a real refund.
