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

A pending hold SHALL stop consuming inventory at its expiration instant. A valid success webhook SHALL durably record the provider payment ID, amount and state and SHALL create at most one order per provider payment and at most one fulfilled order per reservation. A late capture SHALL produce a refund-pending order without consuming inventory.

#### Scenario: Expiration and retry

- **WHEN** a controlled clock reaches the hold deadline and the provider retries a prior valid success
- **THEN** the expired hold is reusable, a successful retry cannot duplicate a payment or order, and a late capture is accounted for without fulfilling the expired hold

### Requirement: Protect purchase history

The API SHALL derive identity from the authenticated session and restrict purchases to their owner.

#### Scenario: Another player signs in

- **WHEN** a second player requests purchase history
- **THEN** no records belonging to the first player are returned

### Requirement: Limit reservations by player and offer

The API SHALL reject a reservation that would exceed three unexpired held plus fulfilled units for a player and offer and SHALL allow at most one pending hold per player and offer. The checks SHALL run under the offer lock and expired pending rows SHALL not prevent a new hold.

#### Scenario: An account attempts to monopolize a drop

- **WHEN** a player with two fulfilled units requests two more units of that offer
- **THEN** the API refuses the hold and neither inventory nor the player's completed order changes

### Requirement: Authenticate and deduplicate provider events

The separate mock provider SHALL own its simulation interface. The app SHALL verify a signature over the exact webhook body, enforce provider event and payment identity, and compare the amount to the server's reservation price before fulfilment.

#### Scenario: A signed success is replayed

- **WHEN** the provider retries the same event or sends a second success event for the same provider payment ID
- **THEN** the payment does not allocate inventory or create a second order

### Requirement: Keep login responsive under load

The API SHALL verify passwords asynchronously and bound login attempts without blocking unrelated endpoints on a synchronous password calculation.

#### Scenario: Concurrent logins and repeated credential attempts

- **WHEN** many different players sign in concurrently and one login identity repeatedly submits credentials
- **THEN** repeat attempts receive a controlled rate-limit response and concurrent load does not produce HTTP 500 responses
