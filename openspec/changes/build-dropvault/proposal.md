## Why

Give players a small, runnable storefront for time-limited game offers without overselling under concurrent demand.

## What Changes

- Seed a searchable catalog with upcoming and live drops.
- Hold pooled inventory atomically for a bounded duration.
- Confirm orders only from a replay-safe mock payment webhook.
- Provide seeded sign-in, private purchase history, and reproducible proof tests.

## Capabilities

### New Capabilities

- `limited-drops`: Catalog, reservation lifecycle, mock checkout and private orders.

### Modified Capabilities

None.

## Impact

New React SPA, TypeScript HTTP API, PostgreSQL schema, mock provider and local launch scripts. No real payment integration.
