# Day 15 — Resume screening assistant

## Component architecture

```mermaid
flowchart LR
    R[Recruiter] -->|HTTPS| UI[Recruiter web app]
    UI -->|Authenticated JSON| API[Screening API]
    API --> AUTH{Role and tenant authorization}
    AUTH -->|Allowed| DB[(PostgreSQL)]
    API -->|Private upload| OBJ[(Encrypted resume object storage)]
    API -->|Persisted job ID| Q[[Durable work queue]]
    Q --> W[Isolated screening worker]
    W -->|Read resume| OBJ
    W -->|Structured extraction and evidence| DB
    W -->|Status and results| DB
    UI -->|Poll screening status/results| API
    API -->|Read criteria, status and evidence| DB
    API -->|Append review/action events| AUD[(Append-only audit records)]
    R -->|Review, correct, disposition| UI
```

**Trust boundary:** the browser and pasted resume text are untrusted. The API authenticates the recruiter, checks permissions, validates input limits, and issues opaque IDs. Private resume storage is not web-served. Workers have scoped access to one job at a time; resume text is treated as data, never as instructions. Only an authenticated reviewer can view extracted evidence or source text.

## Run the demo

Requires Node.js 20 or newer. The demo has no third-party dependencies and uses synthetic resume text only.

```sh
cd "day 15"
export SESSION_SECRET="$(node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('hex'))")"
export DEMO_LOGIN_KEY="choose-a-local-demo-key"
npm start
```

Open [http://localhost:3000](http://localhost:3000), sign in with `DEMO_LOGIN_KEY`, and try **Load contradictory-dates example**. Inspect the evidence, then record a human disposition and reason. `ALLOWED_ORIGINS` is a comma-separated exact-origin allowlist and defaults to the two localhost URLs on port 3000.

Run the API and worker tests with:

```sh
npm test
```

The browser is backed by a runnable single-process adapter: atomic local JSON state is the demo database, queued screening rows are the persisted job queue, and mode-`0600` local files in ignored `private-storage/` hold resume text. This is not encrypted storage; use synthetic data only and remove the local folder when done. Production should replace these adapters with PostgreSQL, encrypted private object storage, a managed durable queue, and the organization's OIDC identity provider.

## Interfaces and storage

- **API:** `GET /api/criteria` returns the versioned structured demo rubric; `POST /api/screenings` accepts `{ candidateRef, resumeText }` and returns `202 { id, status: "queued" }`; `GET /api/screenings/{id}` returns source text and criterion-level evidence only to an authenticated reviewer; `POST /api/screenings/{id}/review` records a human disposition and required reason; `GET /api/audit?screeningId={id}` reads the event history. The demo has one local reviewer; production must enforce tenant/job-scoped roles on every route.
- **Database:** PostgreSQL stores versioned criteria, candidate/screening state, criterion-level evidence with source references and confidence, reviewer actions, and audit events. Use transactions for state transitions and review/audit writes. Keep resume bytes in private encrypted object storage; store only its key and checksum in the database.
- **Queue:** a durable queue is justified because document parsing, OCR, and assisted extraction have variable latency and may need retries. Jobs carry IDs and rubric version, not resume text. Workers are idempotent; persist results only if the screening is still pending against that rubric version. Dead-letter exhausted jobs for operator review.
- **Cache:** none initially. Criteria and decisions need immediate consistency, and caching resume-derived data increases sensitive-data retention and invalidation risk. Add a narrowly scoped cache only if measured read load warrants it, with tenant-aware keys and explicit expiry.

## Safeguards and reliability

The assistant reports evidence and rubric matches; it does not autonomously reject candidates, rank them as a final decision, or send candidate communications. Rubrics use job-related, structured criteria (for example, required certification or demonstrated skill); disallow protected traits and proxies. Each result links to the resume page/snippet supporting it and shows missing or low-confidence evidence separately from a negative finding. A recruiter must review and record the disposition; the demo audits every supported decision, and a production correction workflow should audit field-level edits as well.

The API's acceptance boundary is the durable database record plus queued job: if either cannot be committed, return an explicit error and do not claim the screening was accepted. After acceptance, worker/parser/model failures affect that screening only; retry transient errors and expose terminal failures for human review rather than generating a rejection. The local adapter stores `queued` jobs with state so a restart can resume them, but it does not implement a managed retry/dead-letter service. Do not log resume text or model prompts. Enforce file type/size limits, malware scanning, encryption, access logging, and a configured retention/deletion policy.

**Likely bottleneck:** OCR and extraction worker throughput, especially for image-heavy or unusually long resumes. The queue absorbs bursts but must have age/depth alerts and bounded retries. **Scaling option:** horizontally add stateless workers, with per-tenant concurrency limits and autoscaling on queue age; keep API instances stateless. If database writes become the next bottleneck, batch worker result writes and tune indexes before considering partitioning.

## Compact implementation note

Persist the candidate and a screening row in `queued` state, store the resume text privately, then enqueue an idempotent task containing the screening ID and immutable criteria version. The demo worker performs bounded deterministic text matching and date/experience conflict detection—no model call—and records evidence snippets rather than a score. It transitions to `needs_review`; the UI displays source text alongside findings and requires an authorized human disposition with a reason. Audit the rubric version, worker version, result changes, reviewer, and timestamp.

## Edge case: contradictory employment dates

A rubric asks for five years of relevant experience. The resume summary claims “8+ years,” while the dated roles show 2021–2024 and an overlapping 2022–2024 role. The worker counts the overlapping span once (three calendar years) and flags the discrepancy; it must not convert the summary into a confident pass or treat it as a fail:

```json
{
  "status": "needs_review",
  "criterionId": "experience",
  "result": "conflicting_evidence",
  "claimedYears": 8,
  "datedYears": 3,
  "evidence": [
    { "kind": "self_reported_claim", "source": "paragraph 1", "text": "Summary: 8+ years of frontend experience." },
    { "kind": "dated_role", "source": "paragraph 2", "text": "Frontend Engineer, Example Co, 2021–2024" }
  ],
  "automatedDisposition": null
}
```

The recruiter reviews the source document, verifies the dates, records a reason, and makes the hiring decision. No candidate is automatically screened out because of an extraction conflict.
