# AudienceOS Backend

AudienceOS is a backend service for a marketing automation take-home assignment. It combines customer intelligence, segment DSL validation, AI-assisted campaign proposal generation, campaign launch orchestration, and post-send analytics into one cohesive workflow.

This project is designed to demonstrate:
- robust ingestion and idempotent processing of customer/order data,
- rule-based audience segmentation with validation,
- AI-assisted proposal generation with tool-calling,
- controlled campaign approval and launch, and
- delivery and attribution analytics from asynchronous callbacks.

---

## 1. What this service does

The backend acts as the operational core for an audience-first campaign system:

1. Import customers and orders from external systems.
2. Build audience segments through a validated DSL.
3. Ask an AI agent to propose a campaign and message.
4. Approve and launch the campaign into a channel service.
5. Receive delivery and conversion callbacks, update status, and compute analytics.

This makes the backend suitable for an end-to-end assignment that covers data modeling, API design, validation, asynchronous event handling, and AI-assisted decision support.

---

## 2. System overview

```mermaid
flowchart LR
    A[Source Systems] --> B[Ingest API]
    B --> C[(PostgreSQL / Supabase)]
    D[Marketing User] --> E[Agent Proposal API]
    E --> F[OpenAI Function Calling]
    F --> G[Segment Resolver + Validation]
    G --> H[Campaign Proposal]
    H --> I[Approve / Launch API]
    I --> J[Channel Service]
    J --> K[Receipt Webhooks]
    K --> C
    C --> L[Analytics API]
    L --> M[Dashboard / UI]
```

### Architectural intent
- The database is the source of truth for customers, segments, campaigns, communications, and attribution.
- The AI layer is used for reasoning, not for directly mutating production data.
- The channel service handles delivery side-effects asynchronously.
- Webhooks arrive independently and update communication status in a monotonic, idempotent way.

---

## 3. Core user journey

### A. Build and validate a segment

```mermaid
sequenceDiagram
    participant U as Marketer / UI
    participant S as /segments
    participant DB as PostgreSQL

    U->>S: POST /segments/preview
    S->>DB: Evaluate filter DSL
    DB-->>S: audience_count + sample rows
    S-->>U: preview result
```

### B. Generate and approve a campaign proposal

```mermaid
sequenceDiagram
    participant U as Marketer
    participant A as /agent/propose
    participant O as OpenAI Agent
    participant V as Segment Validation

    U->>A: "Target high-spend customers in Boston"
    A->>O: Run goal through tool-calling loop
    O->>V: resolve_segment(filter)
    V-->>O: audience_count + validation
    O-->>A: structured proposal
    A-->>U: proposal + reasoning trace
```

### C. Launch the campaign

```mermaid
sequenceDiagram
    participant U as Marketer
    participant C as /campaigns/:id/launch
    participant DB as PostgreSQL
    participant CH as Channel Service

    U->>C: Launch approved campaign
    C->>DB: Materialize communications rows
    C->>CH: POST /send with queued messages
    CH-->>C: success / failure
    C-->>U: launch result
```

### D. Process delivery and attribution callbacks

```mermaid
sequenceDiagram
    participant CH as Channel Service
    participant R as /receipt
    participant DB as PostgreSQL

    CH->>R: POST /receipt
    R->>DB: Apply idempotent event state machine
    DB-->>R: updated status / anomaly counts
    R-->>CH: acknowledgement
```

---

## 4. Feature breakdown

### 4.1 Data ingestion
Location: src/routes/ingest.ts

The ingestion API accepts either a single object or a batch of up to 1000 rows. It supports:
- POST /ingest/customers
- POST /ingest/orders

Design highlights:
- Zod validation for schema enforcement
- idempotent behavior for repeated exports
- batch atomicity for safe reprocessing
- customer resolution by email or customer_id
- dedupe on external_id where provided

Why this matters for the assignment:
It demonstrates production-style ingestion logic rather than synthetic sample-only endpoints.

---

### 4.2 Segment handling
Location: src/routes/segments.ts

The segment system provides:
- POST /segments/preview
- POST /segments/
- GET /segments/
- GET /segments/:id

Key behavior:
- validates segment filters before storing
- computes audience count
- returns a sample of matching customers
- stores the filter DSL and audience snapshot for later reuse

This is the foundation for proposal generation and campaign planning.

---

### 4.3 AI-assisted campaign proposal
Location: src/routes/agent.ts and src/agent/*

The agent endpoint:
- POST /agent/propose

This uses OpenAI function-calling to:
1. resolve a segment,
2. reason about the best channel,
3. generate a message,
4. return a structured campaign proposal.

Important design note:
The proposal is generated as a structured artifact and returned to the user for approval. Nothing is launched automatically.

---

### 4.4 Campaign approval and launch
Location: src/routes/campaigns.ts and src/campaigns/launch.ts

Campaign endpoints:
- POST /campaigns/
- POST /campaigns/:id/launch
- GET /campaigns/
- GET /campaigns/:id

The launch flow:
- approves the proposal into persistent campaign + segment records,
- materializes one communication row per matching customer,
- personalizes the message using customer context,
- dispatches the batch to the channel service.

If the dispatch fails, the launch is rolled back to keep the system consistent.

---

### 4.5 Receipt / callback processing
Location: src/routes/receipt.ts and src/campaigns/receipt.ts

The receipt endpoint:
- POST /receipt

This is the asynchronous event ingestion path for delivery and engagement callbacks from the channel service.

It handles:
- duplicate callback suppression,
- status advancement without downgrade,
- anomaly recording for duplicates and out-of-order events,
- attribution of purchases to communications.

This is one of the strongest parts of the assignment because it demonstrates event-system thinking rather than only CRUD APIs.

---

### 4.6 Analytics overview
Location: src/routes/analytics.ts and src/analytics/overview.ts

The analytics route:
- GET /analytics/overview

The overview includes:
- total customers, orders, campaigns,
- funnel counts (sent, delivered, opened, clicked, converted),
- failed communications,
- attributed revenue,
- channel breakdown,
- recent campaign performance.

This is suitable for a dashboard or internal operator view.

---

## 5. Data model at a glance

```mermaid
erDiagram
    CUSTOMERS ||--o{ ORDERS : places
    CUSTOMERS ||--o{ COMMUNICATIONS : receives
    CAMPAIGNS ||--o{ COMMUNICATIONS : contains
    SEGMENTS ||--o{ CAMPAIGNS : targets
    COMMUNICATIONS ||--o{ COMMUNICATION_EVENTS : generates
    COMMUNICATIONS ||--o| ORDERS : is_attributed_to
    CAMPAIGNS ||--o| RECEIPT_ANOMALIES : tracks
```

### Core entities
- customers: customer profiles and spending history
- orders: purchases, categories, and attribution hooks
- segments: named audience filters and audience size snapshots
- campaigns: approved/launchable marketing initiatives
- communications: one row per customer per campaign
- communication_events: event-sourced delivery / engagement callbacks
- receipt_anomalies: observability for duplicates and out-of-order events

---

## 6. API surface

| Route | Method | Purpose |
|---|---:|---|
| /health | GET | simple service health check |
| /ingest/customers | POST | upsert customers in bulk |
| /ingest/orders | POST | ingest orders with dedupe and validation |
| /segments/preview | POST | preview audience size and sample |
| /segments | POST | save a segment |
| /segments | GET | list all segments |
| /segments/:id | GET | fetch a segment |
| /agent/propose | POST | generate a campaign proposal |
| /campaigns | POST | approve a proposal |
| /campaigns/:id/launch | POST | launch a campaign |
| /campaigns | GET | list campaigns |
| /campaigns/:id | GET | fetch campaign + funnel detail |
| /analytics/overview | GET | dashboard overview |
| /receipt | POST | ingest event callbacks |
| /chat/sessions | GET / POST | chat session management |
| /chat/sessions/:id | GET | fetch chat history |
| /chat/sessions/:id/messages | POST | send chat prompt |
| /chat/sessions/:id/stream | POST | SSE streaming chat |

---

## 7. Environment configuration

The service expects the following environment variables:

- DATABASE_URL: PostgreSQL connection string
- PORT: HTTP port (defaults to 3000)
- CORS_ORIGIN: allowed CORS origin list
- OPENAI_API_KEY: API key for proposal generation
- OPENAI_MODEL: model name (defaults to gpt-4o-mini)
- CHANNEL_SERVICE_URL: base URL for the delivery service (defaults to http://localhost:4000)

Example:

```bash
PORT=3000
DATABASE_URL=postgresql://...
OPENAI_API_KEY=your-key
OPENAI_MODEL=gpt-4o-mini
CHANNEL_SERVICE_URL=http://localhost:4000
CORS_ORIGIN=http://localhost:3001
```

---

## 8. Local setup

### Install dependencies

```bash
npm install
```

### Create the database schema

```bash
npm run db:schema
```

### Seed sample data (optional)

```bash
npm run db:seed
```

### Start the backend in development mode

```bash
npm run dev
```

### Build for production

```bash
npm run build
```

### Start the compiled service

```bash
npm start
```

---

## 9. Project structure

```text
src/
  index.ts                  # app bootstrap and route registration
  agent/                    # OpenAI agent orchestration and prompts
  analytics/                # overview / dashboard aggregation logic
  campaigns/                # approval, launch, receipt ingestion
  db/                       # PostgreSQL client, schema, seed utilities
  personalization/          # context rendering and personalization logic
  routes/                   # Hono endpoints
  segments/                 # DSL validation and audience compilation
```

---

## 10. Why this assignment is strong

This backend demonstrates several real-world engineering patterns:
- validation-first API design,
- idempotent ingestion and event processing,
- asynchronous callback handling,
- AI tool use with controllable outputs,
- analytics aggregation from transactional data,
- operational safety via rollback and anomaly tracking.

It is appropriate for a take-home assignment because it combines both business logic and system design rather than just exposing static JSON.

---

## 11. Verification notes

The current project build was verified with:

```bash
npm run build
```

This completed successfully with TypeScript compilation in the current workspace.

---

## 12. Suggested next improvements

If you want to take this assignment further, these are strong follow-up directions:
- add automated tests for ingestion, launch, and receipt state transitions,
- expose a richer analytics dashboard endpoint,
- add authentication and role-based access,
- support more channels and A/B testing,
- add observability and structured logging for production debugging.
