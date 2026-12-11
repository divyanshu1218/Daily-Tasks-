# Day 16 — Marketplace queue and background jobs

## Component diagram

```mermaid
flowchart LR
    U[Seller / buyer] -->|HTTPS JSON| UI[Marketplace web app]
    UI --> API[Marketplace API]
    API --> AUTH{Signed session and authorization}
    AUTH -->|Create listing| TX[Atomic listing + job transaction]
    TX --> DB[(Marketplace database)]
    DB --> Q[[Durable listing-index queue]]
    Q --> W[Search indexing worker]
    W -->|Idempotent upsert by listing ID + version| SI[(Search index)]
    W -->|Job and listing status| DB
    UI -->|Poll status| API
    API -->|Search indexed listings only| SI
    API -->|Order + inventory transaction| DB
    U -->|Search and place order| UI
```

## Chosen asynchronous task

**Index a seller's listing for marketplace search.** Saving a listing and creating its job are one transaction. Parsing, tokenizing, or updating the search index can be slower or temporarily unavailable, but should not block the seller's save request. Orders and stock reservation remain synchronous and atomic: a buyer must not receive a successful order while inventory is still uncertain.

The demo API uses `POST /api/listings` with an `Idempotency-Key`. It immediately returns `202 Accepted` with a listing in `indexing` state and a job ID. `GET /api/jobs/{jobId}` exposes the job state and attempt count. Search (`GET /api/search?q=...`) excludes unindexed listings and reports how many are still processing. The seller's listing card shows `queued`, `processing`, retry timing, or terminal failure. A buyer cannot order a listing until indexing succeeds.

### Job contract and delivery rules

```json
{
  "id": "job-uuid",
  "type": "listing.search_index",
  "payload": {
    "listingId": "listing-uuid",
    "listingVersion": 1,
    "idempotencyKey": "listing:listing-uuid:v1"
  },
  "attempt": 0,
  "maxAttempts": 3,
  "status": "queued"
}
```

- **Retry/backoff:** transient worker errors retry up to three attempts with exponential backoff (`1s`, `2s`, …, capped at `30s`) and ±20% jitter. The attempt counter is persisted before work begins. Validation/permanent errors should be classified and sent directly to the dead-letter queue in production.
- **Dead letter:** after the final failed attempt, retain the job, listing ID/version, attempt count, and bounded error in the dead-letter view; mark the listing `index_failed` and keep it out of search. The demo exposes explicit redrive to its sole signed-in user; production must restrict this action to an operator role. The UI makes the failed state visible; it never tells the seller indexing succeeded.
- **Idempotency:** listing creation requires a client idempotency key; repeating the same key and payload returns the original listing/job, while reusing it for different input returns `409`. Worker upserts are keyed by listing ID plus version, so duplicate deliveries and crash recovery cannot create duplicate search documents. Order creation also uses an idempotency key; stock decrement and order creation commit together.
- **Failure boundary:** listing and queued job commit together. If that write fails, the API returns an error and does not claim acceptance. Once accepted, search-index failures do not roll back the listing or order data; they retry and then become visible for operator action. If a worker stops mid-job, startup recovery retries that persisted job. A successful order and stock change are one database transaction, independent of the search worker.
- **Scaling option / bottleneck:** search indexing is the expected bottleneck during listing bursts. In production, scale stateless workers horizontally from queue age/depth, partition by listing ID to preserve per-listing order, and upsert into a dedicated search service. Apply per-seller concurrency limits. Keep the durable database as source of truth; do not make search availability a prerequisite for accepting the listing.

No cache is added: the search index itself serves search reads, and caching indexing state would create avoidable stale status. The running demo uses one Node process, atomic local JSON as its database/queue, and a local search-index array; this demonstrates the workflow, not multi-instance queue guarantees. Production should use a transactional outbox or database-backed queue, a managed durable broker, persistent dead-letter storage, and a real search service.

## Order lifecycle

The demo supports `placed → seller_accepted → shipped → delivered`; an order can be cancelled before shipment and stock is restored in the same transaction. Search results show current stock. Order create is replay-safe and never decrements stock twice for a duplicate idempotency key. A single demo identity represents both buyer and seller; production must enforce their distinct roles and resource ownership.

## Run and verify

Requires Node.js 20 or newer. No third-party packages are needed. Use synthetic marketplace data only; the demo writes unencrypted local JSON state under ignored `private-storage/`.

```sh
cd "day 16"
export SESSION_SECRET="$(node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('hex'))")"
export DEMO_LOGIN_KEY="choose-a-local-demo-key"
npm start
```

Open [http://localhost:3000](http://localhost:3000), create a listing, and watch it appear in search after indexing. Place an order from a result and advance it through fulfillment. `ALLOWED_ORIGINS` is a comma-separated exact-origin allowlist and defaults to the two localhost URLs on port 3000.

Run the integration tests with:

```sh
npm test
```

The tests cover seller-visible pending state, search visibility after indexing, duplicate delivery/idempotency, exponential retry, dead-letter and explicit redrive, order lifecycle and inventory consistency, input/origin checks, and recovery after restart.

Verification from the completed implementation:

```text
tests 3
pass 3
fail 0
```
