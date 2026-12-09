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

Try **First Light Bundle**: on a fresh start it opens about 45 seconds after seeding. To buy immediately, select any live offer, reserve up to three units, and choose **Simulate success**. Sign out and sign in as the other player to check isolation. **Simulate failure** releases the hold. **Refresh stock** reloads availability; the API is authoritative even when a card is stale.

## Verify

```sh
npm test
npm run spec
npm run format:check
npm run lint
```

The HTTP integration suite creates a separate real PostgreSQL database. The required proofs are 20 successful holds from 200 simultaneous requests and deterministic expiration plus replay-safe webhook delivery. It also checks a pre-opening request, atomic multi-unit holds, private purchases, invalid callback signatures and failure release. The test clock advances in-process, never through an HTTP endpoint. `npm run build` type-checks and builds the React app.

Run `npm run format` to apply the shared Prettier style. ESLint checks TypeScript and React Hooks independently of formatting.

Optional local settings: `PORT` (3000), `HOLD_MINUTES` (5; fractional values help a quick demo), `DATABASE_URL`, `SESSION_SECRET`, and `WEBHOOK_SECRET`. The latter two default to separate ephemeral random secrets. This is a local demo, not a production authentication or payment system.

## Layout and scope

- `web/`: React storefront, account and fake payment screens.
- `api/`: Fastify HTTP endpoints, PostgreSQL schema, inventory state transitions and proof tests.
- `openspec/`: proposal, design, requirements, acceptance scenarios and task log.
- `DECISIONS.md` and `AI_LOG.md`: design trade-offs and actual development workflow.

Cut QR receipts, admin, per-player limits, realtime stock delivery, background cleanup, and real payment/refund processing. The UI shows confirmed purchases only; failed/expired outcomes are shown at checkout and do not become orders.
