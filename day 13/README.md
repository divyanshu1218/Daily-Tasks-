# Day 13 — Live campaign progress

An executable donation-portal demo: donors can record a demo contribution and every authorized campaign dashboard receives the committed aggregate progress over WebSockets.

## Run locally

Requires Node.js 20 or newer.

```sh
cd "day 13"
npm install
export SESSION_SECRET="$(node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('hex'))")"
export DEMO_LOGIN_KEY="choose-a-local-demo-key"
npm start
```

Open [http://localhost:3000](http://localhost:3000) and sign in with `DEMO_LOGIN_KEY`. The login key creates an HttpOnly, SameSite session cookie; it is a local demo login, not a replacement for the portal's production identity provider. `ALLOWED_ORIGINS` is a comma-separated exact-origin allowlist and defaults to the two localhost URLs on port 3000.

Run the unit and integration tests with:

```sh
npm test
```

## Realtime protocol

Connect to `/ws` using the authenticated session cookie and an allowed `Origin`. Subscribe to a campaign; omit the cursor for an initial snapshot:

```json
{ "type": "campaign.progress.subscribe", "campaignId": "spring-relief", "afterSequence": 18 }
```

If the cursor is valid and in the replay window, the server sends each missed `campaign.progress.updated` event in sequence order. With no cursor or an unavailable cursor, it sends `campaign.progress.snapshot`. Both messages carry the aggregate state:

```json
{
  "type": "campaign.progress.updated",
  "eventId": "unique-event-id",
  "campaignId": "spring-relief",
  "sequence": 19,
  "raisedAmountMinor": 1250000,
  "goalAmountMinor": 2000000,
  "donorCount": 84,
  "currency": "USD",
  "updatedAt": "2026-12-08T04:30:00Z"
}
```

Amounts are integer minor units. Messages contain campaign aggregates only—no donor identities or payment details.

## Reliability and authorization decisions

- The donation handler validates the aggregate and writes the new totals, sequence, and bounded event journal to an atomically replaced local state file before broadcasting. The single-process demo restores that state and replay window after restart.
- The browser applies only the next sequence. It ignores repeated event IDs and old sequences; on a gap, it pauses updates and requests a snapshot. It reconnects with exponential backoff and jitter (500 ms to 30 s), resubscribes from its last applied sequence, and labels retained values as potentially stale while disconnected.
- HTTP snapshots and WebSocket subscriptions require a signed, unexpired session. Each campaign subscription is separately authorized; unknown and unauthorized campaigns return the same error. WebSocket handshakes and state-changing requests require an allowed `Origin`. The server limits payload size, subscriptions per connection, and session lifetime.
- The local JSON state file is a single-process demo store, not a transactional donation database or multi-instance event bus. For production, connect the update to the donation database transaction and a transactional outbox, publish outbox events after commit, and fan them out across instances. Replace the demo login with the portal's existing identity provider and configure HTTPS/WSS, secure cookies, allowed origins, and authorization revocation.
