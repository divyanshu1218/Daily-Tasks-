# Day 14 — Safe file upload and storage

An executable sales-analytics import demo. An authenticated operator uploads a daily CSV, and the dashboard refreshes sales totals plus the visits-to-orders conversion funnel.

## Run locally

Requires Node.js 20 or newer.

```sh
cd "day 14"
export SESSION_SECRET="$(node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('hex'))")"
export DEMO_LOGIN_KEY="choose-a-local-demo-key"
npm start
```

Open [http://localhost:3000](http://localhost:3000) and sign in with `DEMO_LOGIN_KEY`. This demo login is not a replacement for the analytics panel's production identity provider. `ALLOWED_ORIGINS` is a comma-separated exact-origin allowlist and defaults to the two localhost URLs on port 3000.

The CSV schema is intentionally narrow:

```csv
date,visitors,orders,revenue_minor
2026-12-01,100,5,12500
2026-12-02,200,10,25000
```

`revenue_minor` uses the currency's integer minor units (for example, cents). The demo UI displays USD; production should bind the currency to the store or report rather than assume it.

Run the integration tests with:

```sh
npm test
```

## Upload flow

```mermaid
flowchart TD
    A[Operator selects sales CSV] --> B{Client extension, media type and size checks}
    B -->|Reject| X[Show actionable validation error]
    B -->|Pass| C[POST raw CSV with session cookie]
    C --> D{Origin and session authorized?}
    D -->|No| X
    D -->|Yes| E{Content-Type is text/csv and body <= 1 MB?}
    E -->|No| X
    E -->|Yes| F{UTF-8, exact schema, valid dates and safe metrics?}
    F -->|No| X
    F -->|Yes| G[Generate UUID; write private file with exclusive create]
    G -->|Storage error| Y[Return explicit retryable server error]
    G -->|Stored| H[Bind owner to server-generated upload ID]
    H --> I[Return sales totals and conversion funnel]
    I --> J[Authorized owner can list, view or download]
    J --> K{Owner matches session?}
    K -->|No| L[Return not found]
    K -->|Yes| M[Serve summary or private CSV with generated download name]
```

## Safety and trade-off

- The browser checks `.csv`, `text/csv`, and a 1 MB size limit for quick feedback; the server repeats the size check while reading and treats the client checks as untrusted.
- The server accepts only `text/csv`, validates UTF-8, the exact four-column header, ISO dates, whole-number metrics, safe integer totals, and `orders <= visitors`. Invalid, oversized, and unsupported uploads do not reach storage.
- The provided filename is never sent as a storage identifier. Each accepted report receives a UUID name, is exclusively created under `private-storage/` outside the static public directory, and uses restrictive directory/file permissions (`0700`/`0600`). Downloads use the generated ID in `Content-Disposition`.
- Uploads and downloads require a signed, unexpired HttpOnly/SameSite session; state-changing requests also require an exact allowed `Origin`. Each in-memory upload record is scoped to the session subject, and inaccessible IDs return the same not-found response.
- A failed file write returns an explicit error and does not create an upload record. No partial upload is exposed to the UI.
- **Trade-off:** this small demo keeps upload ownership and computed summaries in process memory, so a restart makes existing private files unavailable through the app; the files remain outside the web root and are not served statically. A production analytics panel should store metadata in its durable database, use object storage with private ACLs and lifecycle rules, enforce tenant/store permissions, scan uploads, and publish metrics only after a committed import.

## Test evidence

`npm test` exercises login and authorization, exact CSV-derived totals and conversion rate, generated private filenames and restrictive permissions, invalid/oversized media, cross-origin rejection, and owner-only downloads.

Latest run:

```text
tests 4
pass 4
fail 0
duration_ms 363.622604
```
