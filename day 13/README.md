# Day 13 — Realtime campaign progress

## Feature

Show campaign progress changes on the donation portal dashboard without requiring a page refresh. The database remains authoritative; realtime events update the display, not donation records.

## WebSocket contract

Connect over `wss://` to `/ws`, authenticate with the portal's secure session cookie, then subscribe to a campaign. Omit `afterSequence` on the initial page load:

```json
{ "type": "campaign.progress.subscribe", "campaignId": "cmp_42", "afterSequence": 18 }
```

If no cursor is supplied or it is outside the replay window, the server sends `campaign.progress.snapshot`. Otherwise it replays each missed `campaign.progress.updated` event in sequence order. It then streams new updates:

```json
{
  "type": "campaign.progress.updated",
  "eventId": "evt_01J...",
  "campaignId": "cmp_42",
  "sequence": 19,
  "raisedAmountMinor": 1250000,
  "goalAmountMinor": 2000000,
  "donorCount": 84,
  "currency": "USD",
  "updatedAt": "2026-12-08T04:30:00Z"
}
```

Amounts are integer minor units, never floating-point values. The snapshot uses the same fields and event type `campaign.progress.snapshot`; its `sequence` is the latest committed campaign sequence. Events contain aggregate data only—never donor names, contact details, or payment information.

## Delivery and recovery decisions

- Publish an update only after the donation transaction commits. Use a transactional outbox so a process restart cannot silently lose a committed progress update.
- Assign a monotonically increasing `sequence` per campaign and a stable `eventId` per update. Keep a bounded replay window; on subscribe, replay events after `afterSequence` in order when available. Otherwise send a fresh snapshot and continue from its sequence.
- The client remembers the latest applied sequence per campaign. Ignore an event whose `eventId` was already applied or whose sequence is not greater than the latest sequence. If the next sequence is not exactly latest + 1, pause applying deltas and resubscribe without `afterSequence` to request a fresh snapshot; never calculate totals by adding event amounts.
- On disconnect, reconnect with exponential backoff and jitter (starting at 500 ms, capped at 30 s). Resubscribe with the last applied sequence. Reset the backoff after a successful connection. If the connection remains unavailable, keep the last values marked as stale and show the last update time; refresh by normal HTTP request when possible.
- The portal's persisted campaign totals and sequence are the source of truth. A snapshot repairs gaps, stale state, and reconnects beyond the replay window.

## Authorization

- Require an authenticated portal session during the WebSocket handshake; use TLS and validate the `Origin` against the portal's allowed origins.
- Authorize read access to the requested campaign on every subscription, not just at connection time. Reject unauthorized subscriptions without disclosing whether a campaign exists. Recheck or terminate subscriptions when the session expires or access is revoked.
- Limit subscriptions per connection and apply normal connection/message rate limits. Do not put bearer tokens in URLs or log session credentials.

## Setup and decisions

This folder is a design deliverable and has no runtime dependencies. To implement it, connect the portal's donation-commit path to a transactional outbox, expose the authenticated `/ws` endpoint, and have the dashboard subscribe to the campaign currently being viewed. Keep the existing HTTP campaign endpoint for initial page load and fallback refresh.

WebSockets are chosen for the dashboard's server-to-browser updates. Snapshot plus ordered replay makes reconnect behavior explicit; sequence checking and idempotent application make duplicates and delayed/out-of-order messages safe. No donor-level event is needed for this feature.
