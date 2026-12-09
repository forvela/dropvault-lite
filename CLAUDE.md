# Repository instructions for coding agents

This file is a project guide, not a claim about which tool authored the project.

- Begin with `openspec/changes/build-dropvault/`; keep acceptance scenarios and implementation aligned without adding optional product scope.
- Validate a change with `npm test`, `npm run spec` and `npm run build`. The concurrency proof must use actual PostgreSQL and 200 distinct players, not mocked database calls.
- All inventory writes take the offer lock before reading availability/deadlines. Browser redirects never create orders. Do not extend an existing reservation.
- Scope purchase history and reservation reads to authenticated identity. Keep mock data and payments local; do not add real keys or deployment infrastructure.
- Use small, coherent commits. Record real instructions, outcomes and corrections in `AI_LOG.md`.
