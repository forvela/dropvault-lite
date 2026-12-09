## ADDED Requirements

### Requirement: Discover limited drops

The storefront SHALL list seeded offers and support name, game, category, opening date range and live-only filters.

#### Scenario: An upcoming drop opens

- **WHEN** a player views an upcoming offer
- **THEN** a countdown is shown and the server refuses reservations until its opening time

### Requirement: Reserve inventory atomically

The API SHALL hold one to three units atomically, never selling and reserving more than the initial stock.

#### Scenario: Contention over the last twenty units

- **WHEN** 200 distinct players concurrently request one unit of a live offer with 20 units
- **THEN** exactly 20 reservations succeed and no stock remains available

### Requirement: Release expired holds and confirm orders only by webhook

A pending hold SHALL stop consuming inventory at its expiration instant. A valid success webhook SHALL create at most one order for an unexpired hold.

#### Scenario: Expiration and retry

- **WHEN** a controlled clock reaches the hold deadline and the provider retries a prior valid success
- **THEN** the expired hold is reusable, the original successful order is unique and an expired hold cannot be converted into a new order

### Requirement: Protect purchase history

The API SHALL derive identity from the authenticated session and restrict purchases to their owner.

#### Scenario: Another player signs in

- **WHEN** a second player requests purchase history
- **THEN** no records belonging to the first player are returned
